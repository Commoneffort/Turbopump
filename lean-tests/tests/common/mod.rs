//! LiteSVM 0.18 harness running the real percolator-lean v2 binary (sBPF v3) at the address our
//! programs call (`lean::LEAN_PROGRAM_ID`), driven only through our own encoders in
//! `percolator_vault::lean`, so every test also checks those encoders and readers.
//!
//! Binary: $LEAN_SO, default ../../lean-engine/percolator-lean/build/percolator.so (upstream
//! 1ca436a9, SHA-256 66e48161…; see LEAN_ENGINE.md). Toolchain: `cargo +1.97.1 test` (LiteSVM 0.18 needs it).
#![allow(dead_code)]
use litesvm::LiteSVM;
#[path = "../../../src/lean.rs"]
pub mod lean;
pub mod vaultenv;
use solana_account::Account;
use solana_address::Address;
use solana_clock::Clock;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

pub type OldKey = Address;
pub use lean::MarketParams;

pub const S: u64 = 1_000_000;
pub const TOKEN_PROGRAM: Address = Address::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

// (`lean.rs` is compiled here against the shim, so its keys and instructions already are the
// LiteSVM types: these stay as no-ops so the tests read like the program code.)
pub fn a(k: &OldKey) -> Address {
    *k
}
pub fn o(k: &Address) -> OldKey {
    *k
}

pub struct Env {
    pub svm: LiteSVM,
    pub payer: Keypair,
    pub mint: Address,
    pub mint_auth: Keypair,
    pub dex: Address,
}

pub fn lean_so() -> Vec<u8> {
    let p = std::env::var("LEAN_SO").unwrap_or_else(|_| concat!(env!("CARGO_MANIFEST_DIR"), "/../../lean-engine/percolator-lean/build/percolator.so").into());
    std::fs::read(&p).unwrap_or_else(|e| panic!("lean binary {p}: {e}"))
}

impl Env {
    pub fn new() -> Env {
        let mut svm = LiteSVM::new();
        svm.add_program(a(&lean::LEAN_PROGRAM_ID), &lean_so()).expect("lean ELF");
        let payer = Keypair::new();
        svm.airdrop(&payer.pubkey(), 1_000_000_000_000).unwrap();
        let mint_auth = Keypair::new();
        let mint = Keypair::new().pubkey();
        let mut m = vec![0u8; 82];
        m[0..4].copy_from_slice(&1u32.to_le_bytes());
        m[4..36].copy_from_slice(mint_auth.pubkey().as_ref());
        m[44] = 6;
        m[45] = 1;
        svm.set_account(mint, Account { lamports: 10_000_000, data: m, owner: TOKEN_PROGRAM, executable: false, rent_epoch: 0 }).unwrap();
        let mut e = Env { svm, payer, mint, mint_auth, dex: Address::default() };
        e.set_slot(100);
        let dex = e.lean_account(lean::dex_off::SIZE);
        e.dex = dex.pubkey();
        let ix = lean::init_dex(&o(&e.dex), &o(&e.payer.pubkey()), &o(&mint), false);
        e.send(&[ix], &[&dex]).expect("InitDex");
        e
    }

    pub fn slot(&self) -> u64 {
        let c: Clock = self.svm.get_sysvar();
        c.slot
    }
    pub fn set_slot(&mut self, slot: u64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.slot = slot;
        // One second a slot: a Solana build (no slot time) orders prices by their publish times.
        c.unix_timestamp = 1_700_000_000 + slot as i64;
        self.svm.set_sysvar(&c);
        self.svm.expire_blockhash();
    }
    pub fn next_slot(&mut self) {
        let s = self.slot() + 1;
        self.set_slot(s);
    }

    /// An empty account of `size` owned by the engine (as a payer would allocate it); its key signs
    /// the instruction that first uses it.
    pub fn lean_account(&mut self, size: usize) -> Keypair {
        let key = Keypair::new();
        let k = key.pubkey();
        self.svm
            .set_account(k, Account { lamports: 100_000_000, data: vec![0; size], owner: a(&lean::LEAN_PROGRAM_ID), executable: false, rent_epoch: 0 })
            .unwrap();
        key
    }
    pub fn token_account(&mut self, owner: &Address, amount: u64) -> Address {
        let k = Keypair::new().pubkey();
        let mut d = vec![0u8; 165];
        d[0..32].copy_from_slice(self.mint.as_ref());
        d[32..64].copy_from_slice(owner.as_ref());
        d[64..72].copy_from_slice(&amount.to_le_bytes());
        d[108] = 1;
        self.svm.set_account(k, Account { lamports: 10_000_000, data: d, owner: TOKEN_PROGRAM, executable: false, rent_epoch: 0 }).unwrap();
        k
    }
    pub fn token_balance(&self, k: &Address) -> u64 {
        u64::from_le_bytes(self.svm.get_account(k).unwrap().data[64..72].try_into().unwrap())
    }
    pub fn data(&self, k: &Address) -> Vec<u8> {
        self.svm.get_account(k).unwrap().data
    }
    pub fn market(&self, k: &Address) -> lean::MarketView {
        lean::market_view(&self.data(k)).unwrap()
    }
    pub fn portfolio(&self, k: &Address) -> lean::PortfolioView {
        lean::portfolio_view(&self.data(k)).unwrap()
    }

    /// Sends old-style (Solana 1.18) instructions; returns the compute used, or the error text.
    pub fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<u64, String> {
        self.send_new(ixs, signers)
    }
    pub fn send_new(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<u64, String> {
        self.svm.expire_blockhash();
        let bh = self.svm.latest_blockhash();
        let msg = Message::new(ixs, Some(&self.payer.pubkey()));
        let mut all: Vec<&Keypair> = vec![&self.payer];
        all.extend_from_slice(signers);
        let tx = Transaction::new(&all, msg, bh);
        match self.svm.send_transaction(tx) {
            Ok(m) => {
                if std::env::var("LEAN_LOGS").is_ok() {
                    m.logs.iter().for_each(|l| println!("  {l}"));
                }
                Ok(m.compute_units_consumed)
            }
            Err(f) => {
                if std::env::var("LEAN_LOGS").is_ok() {
                    f.meta.logs.iter().for_each(|l| println!("  ! {l}"));
                }
                Err(format!("{:?} {:?}", f.err, f.meta.logs.last()))
            }
        }
    }

    /// A market with its first price (a slot after its creation: the engine takes none before).
    pub fn create_market(&mut self, oracle: &Keypair, p: &MarketParams, price: u64) -> Address {
        let k = self.lean_account(lean::mkt_off::SIZE);
        let m = k.pubkey();
        let ix = lean::create_market(&o(&self.dex), &o(&m), &o(&self.mint), &o(&oracle.pubkey()), p);
        self.send(&[ix], &[&k]).expect("CreateMarket");
        self.push(&m, oracle, price).expect("first price");
        m
    }
    /// `buyer` buys `qty` from `seller` on `market` at `price` (0 = the mark), all markets passed.
    pub fn trade(&mut self, market: &Address, buyer: (&Address, &Keypair), seller: (&Address, &Keypair), qty: u64, price: u64) -> Result<u64, String> {
        let ix = self.trade_ix(market, buyer, seller, qty, price);
        self.send(&[ix], &[buyer.1, seller.1])
    }
    pub fn trade_ix(&self, market: &Address, buyer: (&Address, &Keypair), seller: (&Address, &Keypair), qty: u64, price: u64) -> Instruction {
        let id = self.market(market).market_id;
        let markets = lean::markets_of(&[&self.portfolio(buyer.0), &self.portfolio(seller.0)], Some((id, *market)));
        lean::trade(&self.dex, market, buyer.0, &buyer.1.pubkey(), seller.0, &seller.1.pubkey(), qty, price, (false, false), &markets)
    }
    pub fn refresh(&mut self, pfl: &Address) -> Result<u64, String> {
        let ix = lean::refresh(&self.dex, pfl, &self.portfolio(pfl).leg_markets());
        self.send(&[ix], &[])
    }
    /// A portfolio owned by `owner` (who signs its creation).
    pub fn open_portfolio(&mut self, owner: &Keypair) -> Address {
        let p = self.lean_account(lean::pfl_off::SIZE);
        let ix = lean::init_portfolio(&o(&self.dex), &o(&p.pubkey()), &o(&owner.pubkey()));
        self.send(&[ix], &[&p, owner]).expect("InitPortfolio");
        p.pubkey()
    }
    /// Mints `amount` to a fresh token account of `owner` and deposits it into `pfl`.
    pub fn fund(&mut self, pfl: &Address, owner: &Keypair, amount: u64) {
        let tok = self.token_account(&owner.pubkey(), amount);
        let ix = lean::deposit(&o(&self.dex), &o(&self.mint), &o(pfl), &o(&owner.pubkey()), &o(&tok), amount);
        self.send(&[ix], &[owner]).expect("Deposit");
    }
    /// One oracle step in a new slot.
    pub fn push(&mut self, market: &Address, oracle: &Keypair, price: u64) -> Result<u64, String> {
        self.next_slot();
        let ix = lean::update_oracle(&o(market), &o(&oracle.pubkey()), price);
        self.send(&[ix], &[oracle])
    }
    /// Walks the mark to `target` one clamped step per slot.
    pub fn walk(&mut self, market: &Address, oracle: &Keypair, target: u64) {
        for _ in 0..2000 {
            let m = self.market(market);
            if m.mark == target {
                return;
            }
            let step = if m.snaps() { u64::MAX } else { m.max_step(self.slot() + 1) };
            let next = if target > m.mark { m.mark.saturating_add(step).min(target) } else { m.mark.saturating_sub(step).max(target) };
            self.push(market, oracle, next).expect("oracle step");
        }
        panic!("walk did not converge");
    }
}

/// A test market: IM 10%, MM 5%, liq fee 1%, trade fee 10 bps (paid to a
/// placeholder recipient: the engine requires one with a fee), the largest move the envelope
/// allows, staleness 50.
pub fn params() -> MarketParams {
    MarketParams {
        im_bps: 1000,
        mm_bps: 500,
        liq_fee_bps: 100,
        trade_fee_bps: 10,
        max_move_bps: MarketParams::envelope_max_move(1000, 500, 100, 400),
        max_oi: 1_000 * S,
        max_staleness: 50,
        min_mm: 1,
        reward_recipient: OldKey::new_from_array([7; 32]),
        funding_cfg: 0,
        max_front_bps: 0,
        insurance_auth: OldKey::default(),
        buffer_auth: OldKey::default(),
        rent_to: OldKey::new_from_array([7; 32]),
    }
}
