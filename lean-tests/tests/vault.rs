//! Our vault program (target/deploy/percolator_vault.so, default test build) on the real lean v2
//! engine: OpenLeanVault, LeanPushMark, LeanHeartbeat, LeanTrade, LeanRollEpoch, LeanHarvest, and
//! the engine-free handlers (deposit/withdraw requests, claim, work pool) on a lean vault.
//!
//! The router-gated instructions are sent through `router-stub` (loaded at the router's ID, it
//! signs as the router's authority): the real router's lean path is Milestone 3.
mod common;
use common::*;
use litesvm::LiteSVM;
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_signer::Signer;

const VAULT_ID: Address = Address::from_str_const("BSync6F8gtJs3Wj4w8L6H3ZtS397w2XoCYGEAJGmeYX");
const ROUTER_ID: Address = Address::from_str_const("DkK9TSMpVXLq26HeqxTXLysXyRKDYHTKU94SLFDWgjw3");
const SYSTEM: Address = Address::from_str_const("11111111111111111111111111111111");
const BURN: Address = Address::from_str_const("1nc1nerator11111111111111111111111111111111");
const SYSVAR_IXS: Address = Address::from_str_const("Sysvar1nstructions1111111111111111111111111");
/// The vault test build's listable test feed (default tier: IM 10%, MM 6%, liq fee 1%).
const FEED: [u8; 32] = [7; 32];
const PRICE: u64 = 100 * S;

const TAG_REQUEST_DEPOSIT: u8 = 17;
const TAG_REQUEST_WITHDRAW: u8 = 18;
const TAG_CLAIM: u8 = 20;
const TAG_OPEN_WORK_POOL: u8 = 47;
const TAG_OPEN: u8 = 50;
const TAG_PUSH: u8 = 51;
const TAG_HEARTBEAT: u8 = 52;
const TAG_TRADE: u8 = 53;
const TAG_ROLL: u8 = 54;
const TAG_HARVEST: u8 = 55;
const TAG_REQUIRE_FLAT: u8 = 56;
const TAG_TOP_UP: u8 = 57;
const TAG_LIQUIDATE: u8 = 58;
/// `LeanExt`'s size (state.rs): magic, market, receipt, 8 B of tier/bumps, market id, reserved.
const LEAN_EXT_LEN: usize = 8 + 32 + 32 + 8 + 8 + 64;

fn pda(seeds: &[&[u8]], program: &Address) -> Address {
    Address::find_program_address(seeds, program).0
}
fn w(k: &Address) -> AccountMeta {
    AccountMeta::new(*k, false)
}
fn r(k: &Address) -> AccountMeta {
    AccountMeta::new_readonly(*k, false)
}
fn s(k: &Address) -> AccountMeta {
    AccountMeta::new(*k, true)
}

/// ComputeBudget SetComputeUnitLimit.
fn cu_limit(units: u32) -> Instruction {
    Instruction {
        program_id: Address::from_str_const("ComputeBudget111111111111111111111111111111"),
        accounts: vec![],
        data: [vec![2], units.to_le_bytes().to_vec()].concat(),
    }
}

fn so(rel: &str) -> Vec<u8> {
    let p = format!("{}/{rel}", env!("CARGO_MANIFEST_DIR"));
    std::fs::read(&p).unwrap_or_else(|e| panic!("{p}: {e} (run ./test.sh, or build-sbf the vault and lean-tests/router-stub)"))
}

struct V {
    e: Env,
    vault: Address,
    market: Address,
    lp: Address,
    lp_owner: Address,
    oracle: Address,
    share_mint: Address,
    buffer: Address,
    escrow: Address,
    report: Address,
    pool: Address,
    router_auth: Address,
    liq: Address,
    liq_owner: Address,
}

impl V {
    fn svm(&mut self) -> &mut LiteSVM {
        &mut self.e.svm
    }
    /// Writes the router's median report for `FEED` at `price`, posted in the current slot.
    fn report(&mut self, price: u64) {
        let slot = self.e.slot();
        let mut d = vec![0u8; 88];
        d[0..8].copy_from_slice(&0x5052_4943_4552_5054u64.to_le_bytes());
        d[8..40].copy_from_slice(&FEED);
        d[40..48].copy_from_slice(&price.to_le_bytes());
        d[48..56].copy_from_slice(&(slot as i64).to_le_bytes());
        d[56..64].copy_from_slice(&(slot as i64 - 1).to_le_bytes());
        d[72..80].copy_from_slice(&slot.to_le_bytes());
        let k = self.report;
        self.svm().set_account(k, Account { lamports: 10_000_000, data: d, owner: ROUTER_ID, executable: false, rent_epoch: 0 }).unwrap();
    }
    /// An instruction of the vault program sent through the router stand-in (signed by the
    /// router's authority, which must be `accounts[0]`).
    fn via_router(&self, data: Vec<u8>, accounts: Vec<AccountMeta>) -> Instruction {
        let mut a = vec![r(&VAULT_ID)];
        a.extend(accounts);
        Instruction { program_id: ROUTER_ID, accounts: a, data }
    }
    fn push(&mut self, price: u64) -> Result<u64, String> {
        self.e.next_slot();
        let ix = self.via_router(
            [vec![TAG_PUSH], price.to_le_bytes().to_vec()].concat(),
            vec![r(&self.router_auth), r(&self.vault), w(&self.market), r(&self.oracle), r(&lean::LEAN_PROGRAM_ID)],
        );
        self.e.send(&[ix], &[])
    }
    /// Walks the market's price to `target` one clamped step a slot (router pushes).
    fn walk(&mut self, target: u64) {
        for _ in 0..2000 {
            let m = self.e.market(&self.market);
            if m.mark == target {
                return;
            }
            let step = if m.snaps() { u64::MAX } else { m.max_step(self.e.slot() + 1) };
            let next = if target > m.mark { m.mark.saturating_add(step).min(target) } else { m.mark.saturating_sub(step).max(target) };
            self.push(next).expect("push");
        }
        panic!("walk did not converge");
    }
    fn trade(&mut self, trader: &Address, owner: &Keypair, size: i128) -> Result<u64, String> {
        let mut d = vec![TAG_TRADE];
        d.extend_from_slice(&size.to_le_bytes());
        d.extend_from_slice(&[1, 0]);
        let ix = self.via_router(
            d,
            vec![
                r(&self.router_auth),
                w(&self.vault),
                w(&self.e.dex),
                w(&self.market),
                w(trader),
                s(&owner.pubkey()),
                w(&self.lp),
                r(&self.lp_owner),
                r(&lean::LEAN_PROGRAM_ID),
            ],
        );
        self.e.send(&[ix], &[owner])
    }
    fn ticket(&self, user: &Address) -> Address {
        pda(&[b"ticket", self.vault.as_ref(), user.as_ref()], &VAULT_ID)
    }
    fn request_deposit(&mut self, user: &Keypair, amount: u64) -> Address {
        let src = self.e.token_account(&user.pubkey(), amount);
        let ix = Instruction {
            program_id: VAULT_ID,
            accounts: vec![s(&user.pubkey()), w(&self.vault), w(&self.ticket(&user.pubkey())), w(&src), w(&self.buffer), r(&TOKEN_PROGRAM), r(&SYSTEM)],
            data: [vec![TAG_REQUEST_DEPOSIT], amount.to_le_bytes().to_vec()].concat(),
        };
        self.e.send(&[ix], &[user]).expect("RequestDeposit");
        src
    }
    fn epoch_record(&self, epoch: u64) -> Address {
        pda(&[b"epoch", self.vault.as_ref(), &epoch.to_le_bytes()], &VAULT_ID)
    }
    fn roll_ix(&self, epoch: u64) -> Instruction {
        Instruction {
            program_id: VAULT_ID,
            accounts: vec![
                s(&self.e.payer.pubkey()),
                w(&self.vault),
                w(&self.e.dex),
                w(&self.market),
                w(&self.lp),
                r(&self.lp_owner),
                w(&self.buffer),
                w(&lean::dex_vault(&self.e.dex).0),
                r(&self.e.mint),
                w(&self.share_mint),
                w(&self.escrow),
                w(&self.epoch_record(epoch)),
                r(&lean::LEAN_PROGRAM_ID),
                r(&TOKEN_PROGRAM),
                r(&SYSTEM),
            ],
            data: vec![TAG_ROLL],
        }
    }
    /// The roll of a vault holding a position: only the router (its delayed-price `Settle`).
    fn roll_by_router(&mut self, epoch: u64) -> Result<u64, String> {
        let s = self.e.slot() + 25;
        self.e.set_slot(s);
        let mut accounts = self.roll_ix(epoch).accounts;
        accounts.push(r(&self.router_auth));
        let ix = self.via_router(vec![TAG_ROLL], accounts);
        self.e.send(&[ix], &[])
    }
    fn roll(&mut self, epoch: u64) -> Result<u64, String> {
        let s = self.e.slot() + 25;
        self.e.set_slot(s);
        let ix = self.roll_ix(epoch);
        self.e.send(&[ix], &[])
    }
    /// A user's shares token account (created empty) and Claim of `epoch` into it.
    fn claim(&mut self, user: &Keypair, epoch: u64, collateral: &Address, shares: &Address) -> Result<u64, String> {
        let ix = Instruction {
            program_id: VAULT_ID,
            accounts: vec![
                s(&user.pubkey()),
                w(&self.vault),
                w(&self.ticket(&user.pubkey())),
                r(&self.epoch_record(epoch)),
                w(collateral),
                w(shares),
                w(&self.buffer),
                w(&self.escrow),
                r(&TOKEN_PROGRAM),
            ],
            data: vec![TAG_CLAIM],
        };
        self.e.send(&[ix], &[user])
    }
    fn share_account(&mut self, owner: &Address) -> Address {
        let k = Keypair::new().pubkey();
        let mut d = vec![0u8; 165];
        d[0..32].copy_from_slice(self.share_mint.as_ref());
        d[32..64].copy_from_slice(owner.as_ref());
        d[108] = 1;
        self.svm().set_account(k, Account { lamports: 10_000_000, data: d, owner: TOKEN_PROGRAM, executable: false, rent_epoch: 0 }).unwrap();
        k
    }
    fn harvest_ix(&self) -> Instruction {
        Instruction {
            program_id: VAULT_ID,
            accounts: vec![
                w(&self.vault),
                w(&self.e.dex),
                w(&self.market),
                w(&self.buffer),
                w(&lean::dex_vault(&self.e.dex).0),
                r(&self.e.mint),
                r(&lean::LEAN_PROGRAM_ID),
                r(&TOKEN_PROGRAM),
                w(&self.pool),
            ],
            data: vec![TAG_HARVEST],
        }
    }
}

/// A lean dex, our vault program, the router stand-in, and an opened lean vault on `FEED`.
fn open() -> V {
    let mut e = Env::new();
    e.svm.add_program(VAULT_ID, &so("../target/deploy/percolator_vault.so")).expect("vault ELF");
    e.svm.add_program(ROUTER_ID, &so("target/stub/router_stub.so")).expect("stub ELF");
    let dex = e.dex;
    let vault = pda(&[b"canon", dex.as_ref(), &FEED, &0u64.to_le_bytes()], &VAULT_ID);
    let market = e.lean_account(lean::mkt_off::SIZE);
    let mut v = V {
        vault,
        market,
        lp: pda(&[b"lean_pfl", vault.as_ref()], &VAULT_ID),
        lp_owner: pda(&[b"lean_lp", vault.as_ref()], &VAULT_ID),
        oracle: pda(&[b"lean_oracle", vault.as_ref()], &VAULT_ID),
        share_mint: pda(&[b"shares", vault.as_ref()], &VAULT_ID),
        buffer: pda(&[b"buffer", vault.as_ref()], &VAULT_ID),
        escrow: pda(&[b"escrow", vault.as_ref()], &VAULT_ID),
        report: pda(&[b"report", &FEED], &ROUTER_ID),
        pool: pda(&[b"work_pool", vault.as_ref()], &VAULT_ID),
        router_auth: pda(&[b"authority"], &ROUTER_ID),
        liq: pda(&[b"lean_liqp", vault.as_ref()], &VAULT_ID),
        liq_owner: pda(&[b"lean_liq", vault.as_ref()], &VAULT_ID),
        e,
    };
    v.report(PRICE);
    let payer = v.e.payer.pubkey();
    let ix = Instruction {
        program_id: VAULT_ID,
        accounts: vec![
            s(&payer),
            w(&v.vault),
            w(&dex),
            r(&v.e.mint),
            w(&v.share_mint),
            w(&v.buffer),
            w(&v.escrow),
            w(&v.market),
            w(&v.lp),
            r(&v.lp_owner),
            r(&v.oracle),
            r(&v.report),
            r(&lean::LEAN_PROGRAM_ID),
            r(&VAULT_ID),
            r(&TOKEN_PROGRAM),
            r(&SYSTEM),
            w(&BURN),
            w(&v.liq),
            r(&v.liq_owner),
        ],
        data: [vec![TAG_OPEN], FEED.to_vec()].concat(),
    };
    let cu = v.e.send(&[ix], &[]).expect("OpenLeanVault");
    println!("OpenLeanVault: {cu} CU");
    let tally = pda(&[b"tally", &FEED], &ROUTER_ID);
    let ix = Instruction { program_id: VAULT_ID, accounts: vec![s(&payer), r(&v.vault), w(&v.pool), r(&SYSTEM), r(&tally)], data: vec![TAG_OPEN_WORK_POOL] };
    v.e.send(&[ix], &[]).expect("OpenWorkPool");
    v
}

/// Opens the vault and funds it with 10,000 USDC from one depositor (rolled in, shares claimed).
fn funded() -> (V, Keypair, Address, Address) {
    let mut v = open();
    let lp_user = Keypair::new();
    v.e.svm.airdrop(&lp_user.pubkey(), 1_000_000_000).unwrap();
    let coll = v.request_deposit(&lp_user, 10_000 * S);
    v.roll(0).expect("first roll");
    let shares = v.share_account(&lp_user.pubkey());
    v.claim(&lp_user, 0, &coll, &shares).expect("claim shares");
    (v, lp_user, coll, shares)
}

fn trader(v: &mut V, amount: u64) -> (Keypair, Address) {
    let owner = Keypair::new();
    v.e.svm.airdrop(&owner.pubkey(), 1_000_000_000).unwrap();
    let p = v.e.open_portfolio(&owner);
    v.e.fund(&p, &owner, amount);
    (owner, p)
}

#[test]
fn open_wires_the_market_to_the_vault() {
    let mut v = open();
    let d = v.e.data(&v.vault);
    assert_eq!(&d[d.len() - LEAN_EXT_LEN..d.len() - LEAN_EXT_LEN + 8], b"PLLEAN01");
    let m = v.e.data(&v.market);
    let at = |o: usize| u64::from_le_bytes(m[o..o + 8].try_into().unwrap());
    assert_eq!(&m[lean::mkt_off::ORACLE_AUTH..lean::mkt_off::ORACLE_AUTH + 32], v.oracle.as_ref(), "oracle = the vault's oracle PDA");
    assert_eq!(&m[lean::mkt_off::REWARD_RECIPIENT..lean::mkt_off::REWARD_RECIPIENT + 32], v.vault.as_ref(), "rewards to the vault");
    assert_eq!((at(lean::mkt_off::IM_BPS), at(lean::mkt_off::MM_BPS), at(lean::mkt_off::LIQ_FEE_BPS)), (1_000, 600, 100), "default tier = the router's 10% / 6%");
    assert_eq!(at(lean::mkt_off::MARK_PRICE), PRICE);
    assert_eq!(at(lean::mkt_off::REWARD_BPS), 8_000);
    assert_eq!(at(lean::mkt_off::FUNDING_CFG), 0, "funding off");
    let lp = v.e.portfolio(&v.lp);
    assert_eq!(lp.owner, v.lp_owner);
    // Only one vault per (dex, feed).
    v.e.next_slot();
    v.report(PRICE);
    let again = Instruction { program_id: VAULT_ID, accounts: vec![], data: vec![TAG_OPEN] };
    assert!(v.e.send(&[again], &[]).is_err());
}

#[test]
fn only_the_router_moves_the_price_and_anyone_keeps_it_alive() {
    let mut v = open();
    // A stranger signing as "router" is refused.
    let fake = Keypair::new();
    let ix = Instruction {
        program_id: VAULT_ID,
        accounts: vec![s(&fake.pubkey()), r(&v.vault), w(&v.market), r(&v.oracle), r(&lean::LEAN_PROGRAM_ID)],
        data: [vec![TAG_PUSH], (101 * S).to_le_bytes().to_vec()].concat(),
    };
    v.e.next_slot();
    assert!(v.e.send(&[ix], &[&fake]).unwrap_err().contains("Custom(22040)"), "NotRouter");
    v.push(101 * S).expect("router push");
    assert_eq!(v.e.market(&v.market).mark, 101 * S, "no OI: snaps");
    // Heartbeat: refused while the price is young, accepted once half of max_staleness passed.
    let hb = |v: &V| Instruction {
        program_id: VAULT_ID,
        accounts: vec![r(&v.vault), w(&v.market), r(&v.oracle), r(&v.report), r(&lean::LEAN_PROGRAM_ID)],
        data: vec![TAG_HEARTBEAT],
    };
    v.e.next_slot();
    v.report(102 * S);
    let ix = hb(&v);
    assert!(v.e.send(&[ix], &[]).is_err(), "too early");
    let late = v.e.slot() + 4_600;
    v.e.set_slot(late);
    v.report(102 * S);
    let ix = hb(&v);
    v.e.send(&[ix], &[]).expect("heartbeat");
    assert_eq!(v.e.market(&v.market).mark, 102 * S);
    // A stale report is refused.
    let later = v.e.slot() + 4_600;
    v.e.set_slot(later);
    let ix = hb(&v);
    assert!(v.e.send(&[ix], &[]).is_err(), "report too old");
}

#[test]
fn deposit_roll_trade_harvest_withdraw() {
    let (mut v, lp_user, coll, shares) = funded();
    let lp = v.e.portfolio(&v.lp);
    assert_eq!(lp.capital, 9_000 * S, "90% deployed, 10% kept as reserve");
    assert_eq!(v.e.token_balance(&v.buffer), 1_000 * S);
    assert_eq!(v.e.token_balance(&shares), 10_000 * 1_000 * S, "first deposit: 1,000 shares a unit");

    // A trader buys 10 units from the vault, through the router.
    let (owner, tp) = trader(&mut v, 1_000 * S);
    let cu = v.trade(&tp, &owner, 10 * S as i128).expect("LeanTrade");
    println!("LeanTrade: {cu} CU");
    let m = v.e.market(&v.market);
    let t = v.e.portfolio(&tp);
    let l = v.e.portfolio(&v.lp);
    assert_eq!(lean::leg_size(t.leg(&v.market).unwrap(), &m), 10 * S as i128);
    assert_eq!(lean::leg_size(l.leg(&v.market).unwrap(), &m), -(10 * S as i128));
    assert!(m.reward_accrued > 0, "the fee's reward share accrued to the vault");
    // Too large for the vault's limits (2x NAV position, 0.5x NAV a fill): 60 units = $6,000.
    assert!(v.trade(&tp, &owner, 60 * S as i128).unwrap_err().contains("Custom(22051)"), "FillTooLarge");

    // Harvest: rewards into the buffer, 10% of them into the work pool.
    let before = v.e.token_balance(&v.buffer);
    let reward = m.reward_accrued;
    let ix = v.harvest_ix();
    v.e.send(&[ix], &[]).expect("LeanHarvest");
    assert_eq!(v.e.token_balance(&v.buffer), before + reward);
    assert_eq!(v.e.market(&v.market).reward_accrued, 0);
    let ix = v.harvest_ix();
    assert!(v.e.send(&[ix], &[]).is_err(), "nothing left to harvest");

    // The price falls 5%: the vault (short) gains. The trader closes; the vault is flat again.
    v.walk(95 * S);
    v.trade(&tp, &owner, -(10 * S as i128)).expect("close");
    let l = v.e.portfolio(&v.lp);
    assert!(l.leg(&v.market).is_none_or(|x| x.raw_basis == 0), "vault flat");

    // Withdraw everything: one roll pays it from the buffer and LP capital.
    let all = v.e.token_balance(&shares);
    let ix = Instruction {
        program_id: VAULT_ID,
        accounts: vec![s(&lp_user.pubkey()), w(&v.vault), w(&v.ticket(&lp_user.pubkey())), w(&shares), w(&v.escrow), r(&TOKEN_PROGRAM), r(&SYSTEM)],
        data: [vec![TAG_REQUEST_WITHDRAW], all.to_le_bytes().to_vec()].concat(),
    };
    v.e.send(&[ix], &[&lp_user]).expect("RequestWithdraw");
    v.roll(1).expect("withdraw roll");
    v.claim(&lp_user, 1, &coll, &shares).expect("claim");
    let out = v.e.token_balance(&coll);
    // 10,000 in, plus the trader's ~$50 loss and the depositors' share of the fees.
    println!("depositor got back {} (in 10,000)", out as f64 / S as f64);
    assert!(out > 10_040 * S && out < 10_060 * S, "{out}");
}

#[test]
fn roll_values_an_open_position() {
    let (mut v, _, _, _) = funded();
    let (owner, tp) = trader(&mut v, 1_000 * S);
    v.trade(&tp, &owner, 20 * S as i128).expect("open");
    v.walk(110 * S); // vault short 20 loses ~$200
    // A new depositor buys in at the high value (open gain only counts for deposits; loss counts
    // in both).
    let u2 = Keypair::new();
    v.e.svm.airdrop(&u2.pubkey(), 1_000_000_000).unwrap();
    let c2 = v.request_deposit(&u2, 1_000 * S);
    // Rolling a vault with a position open at the mark as it stands is the router's alone.
    assert!(v.roll(1).is_err(), "a stranger cannot roll a vault holding a position");
    v.roll_by_router(1).expect("roll with an open position");
    let sh2 = v.share_account(&u2.pubkey());
    v.claim(&u2, 1, &c2, &sh2).expect("claim");
    let got = v.e.token_balance(&sh2);
    // NAV ≈ 10,000 + fees − 200 ⇒ more than 1,000 shares per unit.
    println!("1,000 USDC bought {} shares", got as f64 / S as f64);
    assert!(got > 1_000 * 1_000 * S && got < 1_030 * 1_000 * S, "{got}");
    let lp = v.e.portfolio(&v.lp);
    assert!(lp.leg(&v.market).is_some(), "position untouched by the roll");
}

#[test]
fn v16_handlers_refuse_a_lean_vault() {
    let v = &mut open();
    // RollEpoch (19) of v16 on the lean vault: load_vault refuses the longer account.
    let ix = Instruction { program_id: VAULT_ID, accounts: vec![s(&v.e.payer.pubkey()), w(&v.vault)], data: vec![19, 0, 0, 0, 0, 0, 0, 0, 0] };
    assert!(v.e.send(&[ix], &[]).is_err());
    let _ = SYSVAR_IXS;
}

fn request_withdraw(v: &mut V, user: &Keypair, shares: &Address, amount: u64) {
    let ix = Instruction {
        program_id: VAULT_ID,
        accounts: vec![s(&user.pubkey()), w(&v.vault), w(&v.ticket(&user.pubkey())), w(shares), w(&v.escrow), r(&TOKEN_PROGRAM), r(&SYSTEM)],
        data: [vec![TAG_REQUEST_WITHDRAW], amount.to_le_bytes().to_vec()].concat(),
    };
    v.e.send(&[ix], &[user]).expect("RequestWithdraw");
}

#[test]
fn a_large_exit_makes_the_vault_close_only_until_it_can_pay() {
    let (mut v, lp_user, coll, shares) = funded();
    let (owner, tp) = trader(&mut v, 1_000 * S);
    v.trade(&tp, &owner, 40 * S as i128).expect("open 40");
    // Everyone leaves: 10,000 owed, 1,000 cash, the LP can free ~8,600 with 40 short open.
    let all = v.e.token_balance(&shares);
    request_withdraw(&mut v, &lp_user, &shares, all);
    let err = v.roll_by_router(1).unwrap_err();
    assert!(err.contains("Custom(22030)"), "NotFlat: {err}");
    let rf = |v: &V| Instruction {
        program_id: VAULT_ID,
        accounts: vec![w(&v.vault), r(&v.market), r(&v.lp), r(&v.buffer), r(&v.share_mint)],
        data: vec![TAG_REQUIRE_FLAT],
    };
    let ix = rf(&v);
    v.e.send(&[ix], &[]).expect("LeanRequireFlat");
    // Close-only: adding to the vault's short is refused, shrinking it is taken.
    v.e.next_slot();
    assert!(v.trade(&tp, &owner, S as i128).unwrap_err().contains("Custom(22030)"), "grows: refused");
    v.trade(&tp, &owner, -(40 * S as i128)).expect("trader closes");
    let ix = rf(&v);
    assert!(v.e.send(&[ix], &[]).unwrap_err().contains("Custom(22043)"), "flat: CanSettleOpen");
    let at = v.e.slot();
    v.e.set_slot(at + 1);
    let ix = v.roll_ix(1);
    v.e.send(&[ix], &[]).expect("roll once flat");
    v.claim(&lp_user, 1, &coll, &shares).expect("claim");
    let out = v.e.token_balance(&coll);
    println!("leaver got {} after the 0.5% exit fee", out as f64 / S as f64);
    assert!(out < 10_000 * S && out > 9_940 * S, "0.5% exit fee taken: {out}");
    // A fresh epoch is open for growth again.
    let (o2, t2) = trader(&mut v, 1_000 * S);
    assert!(v.trade(&t2, &o2, S as i128).is_err(), "no value left in the vault: no room");
}

#[test]
fn anyone_liquidates_a_trader_into_the_vault() {
    let (mut v, _, _, _) = funded();
    let (owner, tp) = trader(&mut v, 100 * S);
    v.trade(&tp, &owner, 9 * S as i128).expect("open 9 on 100");
    let keeper = Keypair::new();
    let fee_to = v.e.token_account(&keeper.pubkey(), 0);
    let liq = |v: &V| Instruction {
        program_id: VAULT_ID,
        accounts: vec![
            w(&fee_to),
            w(&v.vault),
            w(&v.e.dex),
            w(&v.market),
            w(&tp),
            w(&v.lp),
            r(&v.lp_owner),
            w(&v.liq),
            r(&v.liq_owner),
            w(&v.buffer),
            r(&v.e.mint),
            w(&lean::dex_vault(&v.e.dex).0),
            r(&lean::LEAN_PROGRAM_ID),
            r(&TOKEN_PROGRAM),
        ],
        data: [vec![TAG_LIQUIDATE], 0u64.to_le_bytes().to_vec()].concat(),
    };
    let ix = liq(&v);
    assert!(v.e.send(&[ix], &[]).is_err(), "healthy: refused");
    v.walk(94 * S);
    let lp_cap = v.e.portfolio(&v.lp).capital;
    let buf = v.e.token_balance(&v.buffer);
    let ix = liq(&v);
    let cu = v.e.send(&[ix], &[]).expect("LeanLiquidate");
    assert_eq!(v.e.token_balance(&v.buffer), buf, "the lent margin came back");
    assert_eq!(v.e.portfolio(&v.liq).capital, 0, "liquidation portfolio empty again");
    assert!(v.e.portfolio(&v.liq).legs.is_empty(), "and flat");
    println!("LP capital {} -> {}", lp_cap as f64 / S as f64, v.e.portfolio(&v.lp).capital as f64 / S as f64);
    println!("LeanLiquidate: {cu} CU, keeper fee {}", v.e.token_balance(&fee_to) as f64 / S as f64);
    assert!(v.e.token_balance(&fee_to) > 0, "fee to the caller");
    let m = v.e.market(&v.market);
    assert!(v.e.portfolio(&v.lp).leg(&v.market).is_none_or(|l| lean::leg_size(l, &m) == 0), "vault flat after taking over");
    assert!(v.e.portfolio(&tp).leg(&v.market).is_none_or(|l| lean::leg_size(l, &m) == 0), "trader closed");
}

#[test]
fn the_reserve_tops_up_a_thin_lp() {
    let (mut v, _, _, _) = funded();
    let (owner, tp) = trader(&mut v, 1_000 * S);
    v.trade(&tp, &owner, 40 * S as i128).expect("open 40");
    let top = |v: &V| Instruction {
        program_id: VAULT_ID,
        accounts: vec![
            r(&v.vault),
            w(&v.e.dex),
            r(&v.market),
            w(&v.lp),
            w(&v.buffer),
            w(&lean::dex_vault(&v.e.dex).0),
            r(&v.e.mint),
            r(&lean::LEAN_PROGRAM_ID),
            r(&TOKEN_PROGRAM),
        ],
        data: vec![TAG_TOP_UP],
    };
    let ix = top(&v);
    assert!(v.e.send(&[ix], &[]).unwrap_err().contains("Custom(22045)"), "not thin: MarginNotThin");
    v.walk(230 * S); // the vault's short loses ~5,200 of its ~9,000
    let cap = v.e.portfolio(&v.lp).capital;
    let cash = v.e.token_balance(&v.buffer);
    let ix = top(&v);
    v.e.send(&[ix], &[]).expect("LeanTopUp");
    assert_eq!(v.e.token_balance(&v.buffer), 0, "the whole reserve went in (want > cash)");
    assert_eq!(v.e.portfolio(&v.lp).capital, cap + cash);
}
