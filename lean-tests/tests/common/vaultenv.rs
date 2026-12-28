//! Shared helpers of the lean vault and router tests: a lean dex with our vault program and a
//! router (the test stand-in or the real one), an opened lean vault, deposits, rolls, claims.
#![allow(dead_code)]
use super::*;
use litesvm::LiteSVM;
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_signer::Signer;

pub const VAULT_ID: Address = Address::from_str_const("BSync6F8gtJs3Wj4w8L6H3ZtS397w2XoCYGEAJGmeYX");
pub const ROUTER_ID: Address = Address::from_str_const("DkK9TSMpVXLq26HeqxTXLysXyRKDYHTKU94SLFDWgjw3");
pub const SYSTEM: Address = Address::from_str_const("11111111111111111111111111111111");
pub const BURN: Address = Address::from_str_const("1nc1nerator11111111111111111111111111111111");
pub const SYSVAR_IXS: Address = Address::from_str_const("Sysvar1nstructions1111111111111111111111111");
/// The vault test build's listable test feed (default tier: IM 10%, MM 6%, liq fee 1%).
pub const FEED: [u8; 32] = [7; 32];
pub const PRICE: u64 = 100 * S;

pub const TAG_REQUEST_DEPOSIT: u8 = 17;
pub const TAG_REQUEST_WITHDRAW: u8 = 18;
pub const TAG_CLAIM: u8 = 20;
pub const TAG_OPEN_WORK_POOL: u8 = 47;
pub const TAG_OPEN: u8 = 50;
pub const TAG_PUSH: u8 = 51;
pub const TAG_HEARTBEAT: u8 = 52;
pub const TAG_TRADE: u8 = 53;
pub const TAG_ROLL: u8 = 54;
pub const TAG_HARVEST: u8 = 55;
pub const TAG_REQUIRE_FLAT: u8 = 56;
pub const TAG_TOP_UP: u8 = 57;
pub const TAG_LIQUIDATE: u8 = 58;
/// `LeanExt`'s size (state.rs): magic, market, receipt, 8 B of tier/bumps, market id, reserved.
pub const LEAN_EXT_LEN: usize = 8 + 32 + 32 + 8 + 8 + 64;

pub fn pda(seeds: &[&[u8]], program: &Address) -> Address {
    Address::find_program_address(seeds, program).0
}
pub fn w(k: &Address) -> AccountMeta {
    AccountMeta::new(*k, false)
}
pub fn r(k: &Address) -> AccountMeta {
    AccountMeta::new_readonly(*k, false)
}
pub fn s(k: &Address) -> AccountMeta {
    AccountMeta::new(*k, true)
}

/// ComputeBudget SetComputeUnitLimit.
pub fn cu_limit(units: u32) -> Instruction {
    Instruction {
        program_id: Address::from_str_const("ComputeBudget111111111111111111111111111111"),
        accounts: vec![],
        data: [vec![2], units.to_le_bytes().to_vec()].concat(),
    }
}

pub fn so(rel: &str) -> Vec<u8> {
    let p = format!("{}/{rel}", env!("CARGO_MANIFEST_DIR"));
    std::fs::read(&p).unwrap_or_else(|e| panic!("{p}: {e} (run ./test.sh, or build-sbf the vault and lean-tests/router-stub)"))
}

/// One lean vault's addresses (and its feed).
#[derive(Clone, Copy)]
pub struct Keys {
    pub feed: [u8; 32],
    pub vault: Address,
    pub market: Address,
    pub lp: Address,
    pub lp_owner: Address,
    pub oracle: Address,
    pub share_mint: Address,
    pub buffer: Address,
    pub escrow: Address,
    pub report: Address,
    pub pool: Address,
    pub router_auth: Address,
    pub liq: Address,
    pub liq_owner: Address,
}

/// A test world: the lean dex (`e`) and the vaults opened on it; `cur` picks the one the helpers
/// act on (fields of `Keys` read through `V`).
pub struct V {
    pub e: Env,
    pub ks: Vec<Keys>,
    pub cur: usize,
}
impl core::ops::Deref for V {
    type Target = Keys;
    fn deref(&self) -> &Keys {
        &self.ks[self.cur]
    }
}

impl V {
    pub fn svm(&mut self) -> &mut LiteSVM {
        &mut self.e.svm
    }
    /// Writes the router's median report for `FEED` at `price`, posted in the current slot.
    pub fn report(&mut self, price: u64) {
        let slot = self.e.slot();
        let now = self.e.svm.get_sysvar::<solana_clock::Clock>().unix_timestamp;
        let mut d = vec![0u8; 88];
        d[0..8].copy_from_slice(&0x5052_4943_4552_5054u64.to_le_bytes());
        d[8..40].copy_from_slice(&self.feed);
        d[40..48].copy_from_slice(&price.to_le_bytes());
        // Publish times (what a Solana build orders prices by) and the posted slot (X1's slot time).
        d[48..56].copy_from_slice(&now.to_le_bytes());
        // (The previous post: long enough ago that this is the first price at or after any
        // pending target, as when a keeper posts only when a request needs a price.)
        d[56..64].copy_from_slice(&(now - 30).to_le_bytes());
        d[72..80].copy_from_slice(&slot.to_le_bytes());
        let k = self.report;
        self.svm().set_account(k, Account { lamports: 10_000_000, data: d, owner: ROUTER_ID, executable: false, rent_epoch: 0 }).unwrap();
    }
    /// An instruction of the vault program sent through the router stand-in (signed by the
    /// router's authority, which must be `accounts[0]`).
    pub fn via_router(&self, data: Vec<u8>, accounts: Vec<AccountMeta>) -> Instruction {
        let mut a = vec![r(&VAULT_ID)];
        a.extend(accounts);
        Instruction { program_id: ROUTER_ID, accounts: a, data }
    }
    pub fn push(&mut self, price: u64) -> Result<u64, String> {
        self.e.next_slot();
        let ix = self.via_router(
            [vec![TAG_PUSH], price.to_le_bytes().to_vec()].concat(),
            vec![r(&self.router_auth), r(&self.vault), w(&self.market), r(&self.oracle), r(&lean::LEAN_PROGRAM_ID)],
        );
        self.e.send(&[ix], &[])
    }
    /// Walks the market's price to `target` one clamped step a slot (router pushes).
    pub fn walk(&mut self, target: u64) {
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
    pub fn trade(&mut self, trader: &Address, owner: &Keypair, size: i128) -> Result<u64, String> {
        let mut d = vec![TAG_TRADE];
        d.extend_from_slice(&size.to_le_bytes());
        d.extend_from_slice(&[1, 0]);
        let ix = self.via_router(
            d,
            vec![
                r(&self.router_auth),
                w(&self.vault),
                r(&self.e.dex),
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
    pub fn ticket(&self, user: &Address) -> Address {
        pda(&[b"ticket", self.vault.as_ref(), user.as_ref()], &VAULT_ID)
    }
    pub fn request_deposit(&mut self, user: &Keypair, amount: u64) -> Address {
        let src = self.e.token_account(&user.pubkey(), amount);
        let ix = Instruction {
            program_id: VAULT_ID,
            accounts: vec![s(&user.pubkey()), w(&self.vault), w(&self.ticket(&user.pubkey())), w(&src), w(&self.buffer), r(&TOKEN_PROGRAM), r(&SYSTEM)],
            data: [vec![TAG_REQUEST_DEPOSIT], amount.to_le_bytes().to_vec()].concat(),
        };
        self.e.send(&[ix], &[user]).expect("RequestDeposit");
        src
    }
    pub fn epoch_record(&self, epoch: u64) -> Address {
        pda(&[b"epoch", self.vault.as_ref(), &epoch.to_le_bytes()], &VAULT_ID)
    }
    pub fn roll_ix(&self, epoch: u64) -> Instruction {
        Instruction {
            program_id: VAULT_ID,
            accounts: vec![
                s(&self.e.payer.pubkey()),
                w(&self.vault),
                r(&self.e.dex),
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
    pub fn roll_by_router(&mut self, epoch: u64) -> Result<u64, String> {
        let s = self.e.slot() + 25;
        self.e.set_slot(s);
        let mut accounts = self.roll_ix(epoch).accounts;
        accounts.push(r(&self.router_auth));
        let ix = self.via_router(vec![TAG_ROLL], accounts);
        self.e.send(&[ix], &[])
    }
    pub fn roll(&mut self, epoch: u64) -> Result<u64, String> {
        let s = self.e.slot() + 25;
        self.e.set_slot(s);
        let ix = self.roll_ix(epoch);
        self.e.send(&[ix], &[])
    }
    /// A user's shares token account (created empty) and Claim of `epoch` into it.
    pub fn claim(&mut self, user: &Keypair, epoch: u64, collateral: &Address, shares: &Address) -> Result<u64, String> {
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
    pub fn share_account(&mut self, owner: &Address) -> Address {
        let k = Keypair::new().pubkey();
        let mut d = vec![0u8; 165];
        d[0..32].copy_from_slice(self.share_mint.as_ref());
        d[32..64].copy_from_slice(owner.as_ref());
        d[108] = 1;
        self.svm().set_account(k, Account { lamports: 10_000_000, data: d, owner: TOKEN_PROGRAM, executable: false, rent_epoch: 0 }).unwrap();
        k
    }
    pub fn heartbeat_ix(&self) -> Instruction {
        Instruction {
            program_id: VAULT_ID,
            accounts: vec![r(&self.vault), w(&self.market), r(&self.oracle), r(&self.report), r(&lean::LEAN_PROGRAM_ID)],
            data: vec![TAG_HEARTBEAT],
        }
    }
    pub fn harvest_ix(&self) -> Instruction {
        Instruction {
            program_id: VAULT_ID,
            accounts: vec![
                w(&self.vault),
                r(&self.e.dex),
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

/// The router stand-in (vault tests) and the default vault build.
pub const STUB_SO: &str = "target/stub/router_stub.so";
pub const VAULT_SO: &str = "../target/deploy/percolator_vault.so";
/// The X1 builds (reported prices, slot time), for the router tests.
pub const ROUTER_X1_SO: &str = "../target/deploy-x1-test/percolator_router.so";
pub const VAULT_X1_SO: &str = "../target/deploy-x1-test/percolator_vault.so";
/// The builds the router tests run on: X1's (default), or with LEAN_ROUTER_BUILD=solana the
/// Solana build (prices ordered by publish time, Pyth elsewhere; Solana devnet runs it).
pub fn router_builds() -> (&'static str, &'static str) {
    match std::env::var("LEAN_ROUTER_BUILD").as_deref() {
        Ok("solana") => ("../target/deploy/percolator_router.so", VAULT_SO),
        _ => (ROUTER_X1_SO, VAULT_X1_SO),
    }
}

/// A lean dex, our vault program, a router, and an opened lean vault on `FEED`.
pub fn open_with(router_so: &str, vault_so: &str) -> V {
    let mut e = Env::new();
    e.svm.add_program(VAULT_ID, &so(vault_so)).expect("vault ELF");
    e.svm.add_program(ROUTER_ID, &so(router_so)).expect("router ELF");
    let mut v = V { e, ks: vec![], cur: 0 };
    v.add_vault(FEED, PRICE);
    v
}

impl V {
/// Opens another lean vault on the same dex, on `feed` at `price`, and makes it current.
pub fn add_vault(&mut self, feed: [u8; 32], price: u64) -> usize {
    let v = self;
    let dex = v.e.dex;
    let vault = pda(&[b"canon", dex.as_ref(), &feed, &0u64.to_le_bytes()], &VAULT_ID);
    let market_key = v.e.lean_account(lean::mkt_off::SIZE);
    let market = market_key.pubkey();
    v.ks.push(Keys {
        feed,
        vault,
        market,
        lp: pda(&[b"lean_pfl", vault.as_ref()], &VAULT_ID),
        lp_owner: pda(&[b"lean_lp", vault.as_ref()], &VAULT_ID),
        oracle: pda(&[b"lean_oracle", vault.as_ref()], &VAULT_ID),
        share_mint: pda(&[b"shares", vault.as_ref()], &VAULT_ID),
        buffer: pda(&[b"buffer", vault.as_ref()], &VAULT_ID),
        escrow: pda(&[b"escrow", vault.as_ref()], &VAULT_ID),
        report: pda(&[b"report", &feed], &ROUTER_ID),
        pool: pda(&[b"work_pool", vault.as_ref()], &VAULT_ID),
        router_auth: pda(&[b"authority"], &ROUTER_ID),
        liq: pda(&[b"lean_liqp", vault.as_ref()], &VAULT_ID),
        liq_owner: pda(&[b"lean_liq", vault.as_ref()], &VAULT_ID),
    });
    v.cur = v.ks.len() - 1;
    v.report(price);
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
            s(&v.market),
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
        data: [vec![TAG_OPEN], feed.to_vec()].concat(),
    };
    let cu = v.e.send(&[ix], &[&market_key]).expect("OpenLeanVault");
    println!("OpenLeanVault: {cu} CU");
    let tally = pda(&[b"tally", &feed], &ROUTER_ID);
    let ix = Instruction { program_id: VAULT_ID, accounts: vec![s(&payer), r(&v.vault), w(&v.pool), r(&SYSTEM), r(&tally)], data: vec![TAG_OPEN_WORK_POOL] };
    v.e.send(&[ix], &[]).expect("OpenWorkPool");
    // The market's first price: anyone brings it, a slot later.
    v.e.next_slot();
    v.report(price);
    let ix = v.heartbeat_ix();
    v.e.send(&[ix], &[]).expect("first price");
    v.cur
}

/// Funds the current vault with `amount` from a new depositor (rolled in, shares claimed).
pub fn fund_vault(&mut self, amount: u64) -> (Keypair, Address, Address) {
    let lp_user = Keypair::new();
    self.e.svm.airdrop(&lp_user.pubkey(), 1_000_000_000).unwrap();
    let coll = self.request_deposit(&lp_user, amount);
    self.roll(0).expect("first roll");
    let shares = self.share_account(&lp_user.pubkey());
    self.claim(&lp_user, 0, &coll, &shares).expect("claim shares");
    (lp_user, coll, shares)
}
}

/// Opens the vault and funds it with 10,000 USDC from one depositor (rolled in, shares claimed).
pub fn funded_with(mut v: V) -> (V, Keypair, Address, Address) {
    let (lp_user, coll, shares) = v.fund_vault(10_000 * S);
    (v, lp_user, coll, shares)
}

pub fn trader(v: &mut V, amount: u64) -> (Keypair, Address) {
    let owner = Keypair::new();
    v.e.svm.airdrop(&owner.pubkey(), 1_000_000_000).unwrap();
    let p = v.e.open_portfolio(&owner);
    v.e.fund(&p, &owner, amount);
    (owner, p)
}

