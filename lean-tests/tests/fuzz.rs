//! Random calls on the certified engine binary, checked after every one that went through against
//! our own reading of the accounts:
//! - cash: the token vault holds exactly what the accounts and markets say is theirs;
//! - no money from nowhere: what everybody could claim (open gains and losses included) never
//!   exceeds the tokens;
//! - nobody loses by someone else's call: an account whose owner did not sign keeps its value (a
//!   takeover may cost it the liquidation fee, nothing more);
//! - equal open interest, margin locks that add up;
//! and at the end that everybody gets out: every market wound down by strangers, closed, resolved,
//! claimed, and every account withdrawn to nothing.
//! Calls are also tampered with (another account in a place, a flipped data byte, a missing
//! signature): most fail, and one that goes through must keep the same rules.
//!
//! FUZZ_SECS (default 4), FUZZ_THREADS (default 4), FUZZ_SEED.
mod common;
use common::*;
use solana_address::Address;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_signer::Signer;
use std::collections::BTreeMap;

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: u64) -> u64 {
        (self.next() >> 11) % n.max(1)
    }
    fn chance(&mut self, pct: u64) -> bool {
        self.below(100) < pct
    }
    /// 0..=max, spread over the sizes (small values as likely as large ones).
    fn sized(&mut self, max: u64) -> u64 {
        let bits = 64 - max.leading_zeros() as u64;
        let b = self.below(bits + 1);
        (self.next() & ((1u128 << b) - 1) as u64).min(max)
    }
}

struct World {
    e: Env,
    r: Rng,
    oracle: Keypair,
    boss: Keypair,
    markets: Vec<Address>,
    users: Vec<(Address, Keypair)>,
    /// Another dex's market and account, for tampering.
    foreign: (Address, Address, Address),
    /// Prices that keep going one way (a market each), and accounts at full leverage: what makes
    /// liquidations and bad debt.
    wild: bool,
    up: u64,
    done: BTreeMap<&'static str, (u64, u64)>,
}

/// What the accounts say.
struct Books {
    markets: Vec<(Address, lean::MarketView)>,
    equity: Vec<i128>,
    tokens: u64,
}

impl World {
    fn new(seed: u64) -> World {
        let mut r = Rng(seed | 1);
        let mut e = Env::new();
        let (oracle, boss) = (Keypair::new(), Keypair::new());
        // The foreign dex, on the same mint.
        let own = e.dex;
        let k = e.lean_account(lean::dex_off::SIZE);
        let ix = lean::init_dex(&k.pubkey(), &e.payer.pubkey(), &e.mint, false);
        e.send(&[ix], &[&k]).unwrap();
        e.dex = k.pubkey();
        let fm = e.create_market(&oracle, &params(), 100 * S);
        let fo = Keypair::new();
        let fp = e.open_portfolio(&fo);
        e.fund(&fp, &fo, 1_000 * S);
        let foreign = (e.dex, fm, fp);
        e.dex = own;
        let mut markets = vec![];
        for _ in 0..1 + r.below(3) {
            let im = 300 + r.below(2_700);
            let mm = im * (40 + r.below(40)) / 100;
            let liq = r.below(mm / 3 + 1).min(300);
            let mut p = params();
            p.im_bps = im;
            p.mm_bps = mm;
            p.liq_fee_bps = liq;
            p.trade_fee_bps = if r.chance(20) { 0 } else { r.below(60) };
            p.max_move_bps = lean::MarketParams::envelope_max_move(im, mm, liq, 1_500).max(1);
            p.max_oi = 1_000_000 * S;
            p.min_mm = 1 + r.sized(2 * S);
            p.max_staleness = 200;
            p.reward_recipient = boss.pubkey();
            p.insurance_auth = if r.chance(50) { boss.pubkey() } else { Address::default() };
            p.max_front_bps = if r.chance(50) { 0 } else { r.below(10_001) as u16 };
            p.funding_cfg = if r.chance(30) { 0 } else { lean::MarketView::funding_cfg(r.below(1_001) as u16, r.sized(60_000) as u16) };
            let price = 1 + r.sized(60_000 * S);
            let price = price.max(100);
            let k = e.lean_account(lean::mkt_off::SIZE);
            let ix = lean::create_market(&e.dex, &k.pubkey(), &e.mint, &oracle.pubkey(), &p);
            if e.send(&[ix], &[&k]).is_err() {
                continue; // margins the engine does not take
            }
            e.push(&k.pubkey(), &oracle, price).unwrap();
            let from = e.token_account(&boss.pubkey(), 1_000_000 * S);
            for (buffer, amount) in [(true, r.sized(10_000 * S)), (false, r.sized(10_000 * S))] {
                if amount > 0 {
                    let f = if buffer { lean::deposit_buffer } else { lean::deposit_insurance };
                    e.send(&[f(&e.dex, &e.mint, &k.pubkey(), &boss.pubkey(), &from, amount)], &[&boss]).unwrap();
                }
            }
            markets.push(k.pubkey());
        }
        let mut users = vec![];
        for _ in 0..3 + r.below(4) {
            let o = Keypair::new();
            let p = e.open_portfolio(&o);
            let amount = 10 * S + r.sized(100_000 * S);
            e.fund(&p, &o, amount);
            users.push((p, o));
        }
        let (wild, up) = (r.chance(70), r.next());
        World { e, r, oracle, boss, markets, users, foreign, wild, up, done: BTreeMap::new() }
    }

    fn books(&self) -> Books {
        let markets: Vec<_> = self.markets.iter().map(|k| (*k, self.e.market(k))).collect();
        let equity = self.users.iter().map(|(p, _)| lean::equity(&self.e.portfolio(p), &markets).unwrap()).collect();
        Books { markets, equity, tokens: self.e.token_balance(&lean::dex_vault(&self.e.dex).0) }
    }

    fn check(&self, before: &Books, signer: &[usize], may_cost: Option<(usize, i128)>, what: &str) {
        let now = self.books();
        let pfs: Vec<_> = self.users.iter().map(|(p, _)| self.e.portfolio(p)).collect();
        let held: u128 = pfs.iter().map(|p| p.collateral() as u128).sum::<u128>()
            + now.markets.iter().map(|(_, m)| m.pool as u128 + m.insurance as u128 + m.buffer as u128 + m.reward_accrued as u128).sum::<u128>();
        assert_eq!(held, now.tokens as u128, "{what}: the accounts say {held}, the vault holds {}", now.tokens);
        for p in &pfs {
            assert_eq!(p.legs.iter().map(|(_, l)| l.locked_mm).sum::<u64>(), p.total_locked_mm, "{what}: locks");
        }
        let active = now.markets.iter().all(|(_, m)| m.status == lean::STATUS_ACTIVE);
        for (k, m) in &now.markets {
            if m.status == lean::STATUS_ACTIVE {
                assert_eq!(m.oi_long, m.oi_short, "{what}: open interest");
                for (side, raw) in [(lean::SIDE_LONG, m.raw_basis_long), (lean::SIDE_SHORT, m.raw_basis_short)] {
                    let sum: u128 = pfs.iter().filter_map(|p| p.leg(k)).filter(|l| l.side == side).map(|l| l.raw_basis as u128).sum();
                    assert_eq!(sum, raw as u128, "{what}: the units of side {side}");
                }
            }
        }
        if active {
            let claims: i128 = now.equity.iter().sum::<i128>()
                + now.markets.iter().map(|(_, m)| m.insurance as i128 + m.lent as i128 + m.buffer as i128 + m.reward_accrued as i128).sum::<i128>();
            assert!(claims <= now.tokens as i128, "{what}: claims {claims} over the {} tokens", now.tokens);
        }
        for (i, (b, n)) in before.equity.iter().zip(&now.equity).enumerate() {
            if signer.contains(&i) || !active {
                continue;
            }
            // Rounding: an atom or two for each place.
            let mut slack = 2 * pfs[i].legs.len() as i128 + 4;
            if let Some((v, cost)) = may_cost {
                if v == i {
                    slack += cost;
                }
            }
            assert!(*n >= *b - slack || *b < 0, "{what}: account {i} fell from {b} to {n} without its owner");
        }
    }

    fn tamper(&mut self, ix: &mut Instruction) {
        let n = ix.accounts.len() as u64;
        match self.r.below(4) {
            0 => {
                let i = self.r.below(n) as usize;
                let mut pool = vec![self.foreign.0, self.foreign.1, self.foreign.2, self.e.dex, self.e.mint, lean::dex_vault(&self.foreign.0).0];
                pool.extend(&self.markets);
                pool.extend(self.users.iter().map(|u| u.0));
                if !ix.accounts[i].is_signer {
                    ix.accounts[i].pubkey = pool[self.r.below(pool.len() as u64) as usize];
                }
            }
            1 => {
                let i = self.r.below(ix.data.len() as u64 - 1) as usize + 1.min(ix.data.len() - 1);
                let bit = self.r.below(8);
                let at = i.min(ix.data.len() - 1);
                if at > 0 {
                    ix.data[at] ^= 1 << bit;
                }
            }
            2 => {
                let i = self.r.below(n) as usize;
                ix.accounts[i].is_signer = false;
            }
            _ => {
                let (i, j) = (self.r.below(n) as usize, self.r.below(n) as usize);
                if ix.accounts[i].is_signer == ix.accounts[j].is_signer {
                    ix.accounts.swap(i, j);
                }
            }
        }
    }

    /// `steps` random calls; in half of the worlds one market ends on the way.
    fn run(&mut self, steps: u64) {
        let ends = self.r.chance(50).then(|| (steps / 4 + self.r.below(steps / 2 + 1), self.r.below(self.markets.len() as u64) as usize));
        for i in 0..steps {
            match ends {
                Some((from, mk)) if i >= from && self.r.chance(40) => self.end_step(mk),
                _ => self.act(),
            }
        }
    }

    fn act(&mut self) {
        let before = self.books();
        let nu = self.users.len() as u64;
        let (i, mut j) = (self.r.below(nu) as usize, self.r.below(nu) as usize);
        if i == j {
            j = (j + 1) % nu as usize;
        }
        let mut mk = self.r.below(self.markets.len() as u64) as usize;
        let dice = self.r.below(100);
        let mut i = i;
        if (82..=94).contains(&dice) && self.r.chance(80) {
            // Liquidations look for the weakest account, and settle it and the taker first.
            let slack = |u: usize| { let p = self.e.portfolio(&self.users[u].0); if p.legs.is_empty() { i128::MAX } else { before.equity[u] - p.total_mm as i128 } };
            i = (0..self.users.len()).min_by_key(|u| slack(*u)).unwrap();
            if i == j {
                j = (j + 1) % nu as usize;
            }
            if let Some((_, l)) = self.e.portfolio(&self.users[i].0).legs.first() {
                mk = self.markets.iter().position(|k| *k == l.market).unwrap();
            }
            for u in [j, i] {
                let p = self.users[u].0;
                self.e.refresh(&p).ok();
            }
        }
        let before = self.books();
        let (m, mv) = before.markets[mk];
        let (dex, mint) = (self.e.dex, self.e.mint);
        let (pi, pj) = (self.users[i].0, self.users[j].0);
        let (vi, vj) = (self.e.portfolio(&pi), self.e.portfolio(&pj));
        let (ki, kj) = (Keypair::try_from(&self.users[i].1.to_bytes()[..]).unwrap(), Keypair::try_from(&self.users[j].1.to_bytes()[..]).unwrap());
        let (oracle, boss) = (Keypair::try_from(&self.oracle.to_bytes()[..]).unwrap(), Keypair::try_from(&self.boss.to_bytes()[..]).unwrap());
        let mut signers: Vec<Keypair> = vec![];
        let mut who: Vec<usize> = vec![];
        let mut cost = None;
        let (name, mut ix): (&'static str, Instruction) = match dice {
            0..=24 => {
                let s = 1 + self.r.below(3);
                let at = self.e.slot() + s;
                self.e.set_slot(at);
                if self.r.chance(2) {
                    self.up ^= 1 << mk; // the trend turns
                }
                let next = match if self.wild { self.up >> mk & 1 } else { self.r.below(5) } {
                    0 => mv.next_step(at, 1),
                    1 => mv.next_step(at, u64::MAX / 4),
                    _ => { let d = self.r.below(2 * mv.max_step(at) + 1); mv.mark.saturating_add(d).saturating_sub(mv.max_step(at)).max(1) }
                };
                signers.push(oracle);
                ("push", lean::update_oracle(&m, &signers[0].pubkey(), next))
            }
            25..=54 => {
                let most = (vi.collateral().max(1) as u128 * 10_000 / mv.im_bps.max(1) as u128 * lean::POS_SCALE as u128 / mv.mark.max(1) as u128).min(1u128 << 50) as u64;
                let held = vi.leg(&m).map_or(0, |l| lean::leg_size(l, &mv).unsigned_abs() as u64).max(vj.leg(&m).map_or(0, |l| lean::leg_size(l, &mv).unsigned_abs() as u64));
                let qty = match self.r.below(4) {
                    0 => held,
                    1 => self.r.sized(held.max(1)),
                    _ if self.wild => most / 2 + self.r.below(most / 2 + 1),
                    _ => self.r.sized(most.max(1)),
                }.max(1);
                let band = (mv.im_bps - mv.mm_bps) as u128 * mv.mark as u128 / 10_000;
                let off = self.r.sized(band as u64 + 1);
                let price = match self.r.below(3) { 0 => 0, 1 => mv.mark + off, _ => mv.mark.saturating_sub(off).max(1) };
                let closing = (self.r.chance(10), self.r.chance(10));
                let markets = lean::markets_of(&[&vi, &vj], Some((mv.market_id, m)));
                let ix = lean::trade(&dex, &m, &pi, &ki.pubkey(), &pj, &kj.pubkey(), qty, price, closing, &markets);
                signers.extend([ki, kj]);
                who.extend([i, j]);
                ("trade", ix)
            }
            55..=74 => ("refresh", lean::refresh(&dex, &pi, &vi.leg_markets())),
            75..=79 => {
                let to = self.e.token_account(&ki.pubkey(), 0);
                let free = vi.collateral().saturating_sub(vi.total_im).min(vi.capital);
                let amount = match self.r.below(3) { 0 => free, 1 => self.r.sized(vi.capital), _ => self.r.below(free.max(1)) }.max(1);
                let ix = lean::withdraw(&dex, &mint, &pi, &ki.pubkey(), &to, amount, &vi.leg_markets());
                signers.push(ki);
                who.push(i);
                ("withdraw", ix)
            }
            80..=81 => {
                let amount = 1 + self.r.sized(10_000 * S);
                let from = self.e.token_account(&kj.pubkey(), amount);
                let ix = lean::deposit(&dex, &mint, &pi, &kj.pubkey(), &from, amount);
                signers.push(kj);
                ("deposit", ix)
            }
            82..=86 => {
                cost = Some((i, i128::MAX / 4)); // checked by "claims" (a broke account has nothing)
                ("close broke", lean::close_broke(&dex, &pi, &vi.leg_markets()))
            }
            87..=94 => {
                let ask = match self.r.below(2) { 0 => u64::MAX >> 14, _ => 1 + self.r.sized(1 << 40) };
                let markets = lean::markets_of(&[&vi, &vj], Some((mv.market_id, m)));
                let size = vi.leg(&m).map_or(0, |l| lean::leg_size(l, &mv).unsigned_abs());
                let fee = (size * mv.mark as u128 * mv.liq_fee_bps as u128 / 10_000 / lean::POS_SCALE as u128 + 2) as i128;
                cost = Some((i, fee));
                let ix = lean::takeover(&dex, &m, &pi, &pj, &kj.pubkey(), ask, &markets);
                signers.push(kj);
                who.push(j);
                ("takeover", ix)
            }
            95 => {
                let to = self.e.token_account(&boss.pubkey(), 0);
                signers.push(boss);
                ("reward", lean::claim_reward(&dex, &mint, &m, &signers[0].pubkey(), &to, 0))
            }
            96 => {
                let to = self.e.token_account(&boss.pubkey(), 0);
                let amount = 1 + self.r.sized(mv.insurance);
                signers.push(boss);
                ("take insurance", lean::withdraw_insurance(&dex, &mint, &m, &signers[0].pubkey(), &to, amount))
            }
            97 => ("clear", lean::clear_dead_leg(&m, &pi)),
            98 => {
                if self.r.chance(3) {
                    let late = self.e.slot() + 201;
                    self.e.set_slot(late);
                }
                ("wind down", lean::start_wind_down(&m))
            }
            _ => ("claim", lean::claim_resolved(&m, &pi, self.r.below(8) as u8)),
        };
        let mut name = name;
        if self.r.chance(12) {
            self.tamper(&mut ix);
            name = "tampered";
            // A changed account can name another victim: whoever the call names may pay the fee of
            // a takeover (its size at the liquidation fee, never more than it has), nobody else.
            if ix.data.first() == Some(&15) {
                cost = self.users.iter().position(|u| u.0 == ix.accounts[1].pubkey).map(|u| {
                    let fee = self.e.portfolio(&self.users[u].0).legs.iter().map(|(_, l)| {
                        let mv = self.e.market(&l.market);
                        lean::leg_size(l, &mv).unsigned_abs() * mv.mark as u128 * mv.liq_fee_bps as u128 / 10_000 / lean::POS_SCALE as u128 + 2
                    }).max().unwrap_or(0);
                    (u, fee as i128)
                });
            }
        }
        // (What was taken out without a signature cannot be sent: only the ones still asked sign.)
        let needed: Vec<Address> = ix.accounts.iter().filter(|a| a.is_signer).map(|a| a.pubkey).collect();
        let sign: Vec<&Keypair> = signers.iter().filter(|k| needed.contains(&k.pubkey())).collect();
        let who: Vec<usize> = who.into_iter().filter(|u| needed.contains(&self.users[*u].1.pubkey())).collect();
        // Losers settled first in half of the cases, so gains can be paid.
        let ok = self.e.send(&[ix.clone()], &sign).is_ok();
        let c = self.done.entry(name).or_default();
        c.0 += 1;
        if ok {
            c.1 += 1;
            // A price moves everybody's value; funding with it.
            let moved = ix.data.first() == Some(&4);
            let all: Vec<usize> = (0..self.users.len()).collect();
            self.check(&before, if moved { &all } else { &who }, cost, &format!("{name} {dice} {:?}", ix.data));
        }
    }

    /// One step of a market's end while the others go on: it is wound down, its accounts are settled
    /// and cleared in any order, it is resolved, and what it owes is claimed one account at a time.
    fn end_step(&mut self, mk: usize) {
        let m = self.markets[mk];
        let mv = self.e.market(&m);
        let before = self.books();
        let n = self.users.len() as u64;
        let collateral = |w: &World| -> Vec<u64> { w.users.iter().map(|u| w.e.portfolio(&u.0).collateral()).collect() };
        let had = collateral(self);
        let (name, ok, whom) = if mv.status == lean::STATUS_ACTIVE {
            // Only this market goes without a price: the others get theirs in the same slot.
            let late = self.e.slot() + 201;
            self.e.set_slot(late);
            for k in self.markets.clone() {
                let v = self.e.market(&k);
                if k != m && v.status == lean::STATUS_ACTIVE {
                    let o = Keypair::try_from(&self.oracle.to_bytes()[..]).unwrap();
                    self.e.send(&[lean::update_oracle(&k, &o.pubkey(), v.mark)], &[&o]).ok();
                }
            }
            ("end: wind down", self.e.send(&[lean::start_wind_down(&m)], &[]).is_ok(), None)
        } else {
            // Mostly somebody who still has a leg there.
            let on: Vec<usize> = (0..self.users.len()).filter(|u| self.e.portfolio(&self.users[*u].0).leg(&m).is_some()).collect();
            let u = if on.is_empty() || self.r.chance(10) { self.r.below(n) as usize } else { on[self.r.below(on.len() as u64) as usize] };
            let p = self.users[u].0;
            let v = self.e.portfolio(&p);
            if mv.status != lean::STATUS_RESOLVED {
                match self.r.below(8) {
                    0..=2 => ("end: refresh", self.e.refresh(&p).is_ok(), Some(u)),
                    3..=5 => ("end: clear", self.e.send(&[lean::clear_dead_leg(&m, &p)], &[]).is_ok(), Some(u)),
                    6 => ("end: close broke", self.e.send(&[lean::close_broke(&self.e.dex, &p, &v.leg_markets())], &[]).is_ok(), Some(u)),
                    _ => ("end: resolve", self.e.send(&[lean::resolve_market(&m)], &[]).is_ok(), None),
                }
            } else {
                let at = v.leg_slot(&m).unwrap_or(self.r.below(8) as usize);
                let ok = self.e.send(&[lean::claim_resolved(&m, &p, at as u8)], &[]).is_ok();
                if ok {
                    assert!(self.e.portfolio(&p).leg(&m).is_none(), "claimed, and the leg is still there");
                    // Once is once.
                    self.e.next_slot();
                    let again = self.e.portfolio(&p).capital;
                    self.e.send(&[lean::claim_resolved(&m, &p, at as u8)], &[]).ok();
                    assert!(self.e.portfolio(&p).capital == again, "paid twice");
                }
                ("end: claim", ok, Some(u))
            }
        };
        let c = self.done.entry(name).or_default();
        c.0 += 1;
        if ok {
            c.1 += 1;
            let all: Vec<usize> = (0..self.users.len()).collect();
            self.check(&before, &all, None, name);
            for (i, (a, b)) in had.iter().zip(collateral(self)).enumerate() {
                let own = whom == Some(i);
                assert!(own || b == *a, "{name}: account {i} went from {a} to {b}, and the call was about {whom:?}");
                assert!(name != "end: claim" || b >= *a, "claim: account {i} fell from {a} to {b}");
            }
        }
    }

    /// Everybody out, by calls strangers may send and each owner's own withdrawal.
    fn everybody_out(&mut self) -> u64 {
        let late = self.e.slot() + 1_000;
        self.e.set_slot(late);
        for m in self.markets.clone() {
            if self.e.market(&m).status == lean::STATUS_ACTIVE {
                self.e.send(&[lean::start_wind_down(&m)], &[]).expect("wind down");
            }
        }
        let users: Vec<Address> = self.users.iter().map(|u| u.0).collect();
        for _ in 0..3 {
            for p in &users {
                let at = self.e.portfolio(p).leg_markets();
                if at.is_empty() {
                    continue;
                }
                if self.e.refresh(p).is_err() {
                    self.e.send(&[lean::close_broke(&self.e.dex, p, &at)], &[]).ok();
                }
                for m in &at {
                    self.e.send(&[lean::clear_dead_leg(m, p)], &[]).ok();
                }
            }
        }
        for m in self.markets.clone() {
            if self.e.market(&m).status != lean::STATUS_RESOLVED {
                let r = self.e.send(&[lean::resolve_market(&m)], &[]);
                assert!(r.is_ok(), "resolve: {r:?} {:?}", self.e.market(&m));
            }
        }
        let ended = |w: &World| w.markets.iter().all(|m| w.e.market(m).owed == 0);
        for u in 0..self.users.len() {
            let p = self.users[u].0;
            for (i, l) in self.e.portfolio(&p).legs {
                let r = self.e.send(&[lean::claim_resolved(&l.market, &p, i as u8)], &[]);
                assert!(r.is_ok(), "claim: {r:?} {l:?}");
            }
            let v = self.e.portfolio(&p);
            assert!(v.legs.is_empty() && v.total_locked_mm == 0, "stuck: {v:?}");
            let k = Keypair::try_from(&self.users[u].1.to_bytes()[..]).unwrap();
            if v.capital > 0 {
                let to = self.e.token_account(&k.pubkey(), 0);
                let ix = lean::withdraw(&self.e.dex, &self.e.mint, &p, &k.pubkey(), &to, v.capital, &[]);
                self.e.send(&[ix], &[&k]).expect("last withdrawal");
            }
            self.e.send(&[lean::close_portfolio(&p, &k.pubkey())], &[&k]).expect("close");
        }
        // (Our vault pays its leavers only then.)
        assert!(ended(self), "every claim was made, and something is still owed");
        let left = self.e.token_balance(&lean::dex_vault(&self.e.dex).0);
        let named: u64 = self.markets.iter().map(|m| { let v = self.e.market(m); v.insurance + v.buffer + v.reward_accrued + v.pool }).sum();
        assert_eq!(left, named, "what is left is the markets' own");
        self.markets.iter().map(|m| self.e.market(m).pool).max().unwrap_or(0)
    }
}

#[test]
fn random_calls_keep_the_money_right_and_everybody_gets_out() {
    let env = |k: &str, d: u64| std::env::var(k).ok().and_then(|v| v.parse().ok()).unwrap_or(d);
    let (secs, threads) = (env("FUZZ_SECS", 4), env("FUZZ_THREADS", 4));
    let seed = env("FUZZ_SEED", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos() as u64);
    println!("FUZZ_SEED={seed}");
    let steps = env("FUZZ_STEPS", 400);
    let end = std::time::Instant::now() + std::time::Duration::from_secs(secs);
    let jobs: Vec<_> = (0..threads)
        .map(|t| {
            std::thread::spawn(move || {
                let mut total: BTreeMap<&'static str, (u64, u64)> = BTreeMap::new();
                let (mut worlds, mut dust) = (0u64, 0u64);
                while std::time::Instant::now() < end {
                    let s = seed.wrapping_add(t.wrapping_mul(1_000_003)).wrapping_add(worlds.wrapping_mul(7_919)).wrapping_mul(0x9E37_79B9_7F4A_7C15);
                    let run = std::panic::catch_unwind(|| {
                        let mut w = World::new(s);
                        if w.markets.is_empty() {
                            return (w.done, 0);
                        }
                        w.run(steps);
                        let d = w.everybody_out();
                        (w.done, d)
                    });
                    match run {
                        Ok((done, d)) => {
                            dust = dust.max(d);
                            for (k, (a, b)) in done {
                                let c = total.entry(k).or_default();
                                c.0 += a;
                                c.1 += b;
                            }
                        }
                        Err(_) => panic!("world seed {s} (thread {t}, world {worlds}) broke a rule"),
                    }
                    worlds += 1;
                }
                (total, worlds, dust)
            })
        })
        .collect();
    let mut total: BTreeMap<&'static str, (u64, u64)> = BTreeMap::new();
    let (mut worlds, mut dust, mut broke) = (0, 0, 0);
    for j in jobs {
        match j.join() {
            Ok((t, w, d)) => {
                worlds += w;
                dust = dust.max(d);
                for (k, (a, b)) in t {
                    let c = total.entry(k).or_default();
                    c.0 += a;
                    c.1 += b;
                }
            }
            Err(_) => broke += 1,
        }
    }
    println!("{worlds} worlds; most left in a market's pool at the end: {dust} atoms");
    for (k, (a, b)) in &total {
        println!("  {k:<14} {a:>9} sent, {b:>9} went through");
    }
    assert_eq!(broke, 0, "a rule was broken: see above");
}

/// One world again, by the seed a failed run printed: FUZZ_WORLD=... (FUZZ_STEPS as in that run).
#[test]
fn one_world_again() {
    let env = |k: &str| std::env::var(k).ok().and_then(|v| v.parse::<u64>().ok());
    let Some(seed) = env("FUZZ_WORLD") else { return };
    let mut w = World::new(seed);
    w.run(env("FUZZ_STEPS").unwrap_or(400));
    w.everybody_out();
}
