//! Everything the vault and the router know about the percolator-lean v2 engine: its program ID,
//! the account layouts they read, and encoders for the instructions they call. The lean
//! counterpart of `percolator.rs` (the Rust v16 engine), which stays for the markets still on it.
//!
//! Offsets are hardcoded from upstream `Percolator/Layout.lean` (percolator-lean 05ee246, built
//! unmodified from our fork github.com/Commoneffort/percolator-lean; see `LEAN_ENGINE.md`). `lean-tests/` runs that exact binary in LiteSVM
//! and checks every offset and encoder here against it, so a layout change upstream fails those
//! tests instead of being misread on chain.
//!
//! Shape (vs v16): one `Dex` per collateral mint (the shared vault of all its markets), one 464 B
//! `Market` per asset, one 976 B `Portfolio` per account with up to 8 legs (one per market).
//! Prices and sizes are E6. Every leg's PnL follows its side's cumulative `K` index.
use solana_program::{
    account_info::AccountInfo,
    instruction::{AccountMeta, Instruction},
    program_error::ProgramError,
    pubkey::Pubkey,
};

/// The lean engine. X1 testnet: the Stage 0 deploy (sBPF v3, bit-for-bit upstream). Mainnet and
/// Solana devnet get their own deploys before any lean market opens there.
pub const LEAN_PROGRAM_ID: Pubkey = solana_program::pubkey!("E3ZM3KmZuW2s6fn4cp9mnv3vKdKxsK9RDYwV2Kmqvwze");

pub const POS_SCALE: u64 = 1_000_000;
pub const ADL_ONE: u64 = 1_000_000_000;
/// Extra precision of the `K` indices: a leg's PnL is `basis × ΔK / (POS_SCALE × K_SCALE)`.
pub const K_SCALE: u64 = 10_000;
pub const BPS_DEN: u64 = 10_000;
pub const K_ZERO: u64 = 0x4000_0000_0000_0000;
pub const MAX_PRICE: u64 = 1_000_000_000_000;
pub const MAX_OI: u64 = 10_000_000_000_000;
pub const MAX_MKT_NOTIONAL: u64 = 100_000_000_000_000_000;
pub const MAX_STALENESS: u64 = 9_000;
/// Funding normalization window (8 hours at 400 ms a slot).
pub const SLOTS_PER_8H: u64 = 72_000;
pub const MIN_EXIT_WINDOW: u64 = 10;
pub const MAX_EXIT_WINDOW: u64 = 216_000;
pub const MAX_LEGS: usize = 8;
/// The Solana rent `InitDex` insists on for its vault token account (X1's rent is lower).
pub const DEX_VAULT_RENT_FLOOR: u64 = 2_039_280;

pub const MAGIC_DEX: u32 = 0x5845_4450;
pub const MAGIC_MARKET: u32 = 0x5054_4B4D;
pub const MAGIC_PORTFOLIO: u32 = 0x4F4C_4650;
pub const MAGIC_CLOSED: u32 = 0x4445_4144;

pub const STATUS_ACTIVE: u8 = 0;
pub const STATUS_WINDDOWN: u8 = 1;
pub const STATUS_RESOLVED: u8 = 2;
pub const SIDE_FLAT: u8 = 0;
pub const SIDE_LONG: u8 = 1;
pub const SIDE_SHORT: u8 = 2;

/// Engine errors (`PErr`), as Custom codes.
pub mod err {
    pub const INVALID_STATUS: u32 = 101;
    pub const INVALID_PARAMS: u32 = 103;
    pub const ORACLE_CLAMP: u32 = 104;
    pub const ORACLE_STALE: u32 = 106;
    pub const INSUFFICIENT_MARGIN: u32 = 107;
    pub const INSUFFICIENT_FUNDS: u32 = 108;
    pub const OI_LIMIT: u32 = 114;
    pub const ADL_HAIRCUT_ACTIVE: u32 = 115;
    pub const POSITION_HEALTHY: u32 = 116;
    pub const STALE_LEG: u32 = 122;
    pub const PORTFOLIO_FULL: u32 = 124;
    pub const ORACLE_SAME_SLOT: u32 = 126;
    pub const EXEC_PRICE_CLAMP: u32 = 130;
}

pub mod op {
    pub const INIT_DEX: u8 = 0;
    pub const CREATE_MARKET: u8 = 2;
    pub const UPDATE_ORACLE: u8 = 4;
    pub const INIT_PORTFOLIO: u8 = 5;
    pub const DEPOSIT: u8 = 6;
    pub const WITHDRAW: u8 = 7;
    pub const DEPOSIT_INSURANCE: u8 = 8;
    pub const WITHDRAW_INSURANCE: u8 = 9;
    pub const REFRESH_LEG: u8 = 10;
    pub const TRADE: u8 = 11;
    pub const LIQUIDATE: u8 = 12;
    pub const CLEAR_DEAD_LEG: u8 = 13;
    pub const START_WIND_DOWN: u8 = 14;
    pub const RESOLVE_MARKET: u8 = 16;
    pub const CLAIM_RESOLVED: u8 = 17;
    pub const CLOSE_ACCOUNT: u8 = 19;
    pub const CLAIM_REWARD: u8 = 21;
    pub const SET_PORTFOLIO_MATCHER: u8 = 22;
    pub const TRADE_WITH_MATCHER: u8 = 23;
    pub const DEPOSIT_BUFFER: u8 = 24;
    pub const WITHDRAW_BUFFER: u8 = 25;
}

/// `Trade` modes.
pub mod mode {
    pub const OPEN: u8 = 0;
    pub const REDUCE: u8 = 1;
    pub const HANDOFF_LONG: u8 = 2;
    pub const HANDOFF_SHORT: u8 = 3;
    /// Atomic netting: open, reduce or flip in one call (`qty` is the long side's change).
    pub const NET: u8 = 4;
}

pub mod dex_off {
    pub const SIZE: usize = 136;
    pub const MAGIC: usize = 0;
    pub const VERSION: usize = 4;
    pub const VAULT_BUMP: usize = 5;
    pub const DECIMALS: usize = 6;
    pub const QUOTE_MINT: usize = 8;
    pub const VAULT_PDA: usize = 40;
    pub const NEXT_MARKET_ID: usize = 72;
    pub const VAULT_BALANCE: usize = 88;
    pub const TOTAL_CAPITAL: usize = 96;
    pub const TOTAL_INSURANCE: usize = 104;
    pub const TOTAL_RESIDUAL: usize = 112;
    pub const TOTAL_REWARDS: usize = 120;
    pub const TOTAL_BUFFER: usize = 128;
}

pub mod mkt_off {
    pub const SIZE: usize = 464;
    pub const MAGIC: usize = 0;
    pub const STATUS: usize = 4;
    pub const MAX_FRONT_BPS: usize = 6;
    pub const MARKET_ID: usize = 8;
    pub const DEX: usize = 16;
    pub const ORACLE_AUTH: usize = 48;
    pub const MARK_PRICE: usize = 80;
    pub const LAST_ORACLE_SLOT: usize = 88;
    pub const WIND_DOWN_SLOT: usize = 96;
    pub const EXIT_WINDOW: usize = 104;
    pub const MAX_STALENESS: usize = 112;
    pub const IM_BPS: usize = 128;
    pub const MM_BPS: usize = 136;
    pub const LIQ_FEE_BPS: usize = 144;
    pub const TRADE_FEE_BPS: usize = 152;
    pub const MAX_MOVE_BPS: usize = 160;
    pub const MAX_OI: usize = 168;
    pub const REALIZED_POOL: usize = 176;
    pub const INSURANCE: usize = 184;
    pub const TOTAL_POS_PNL: usize = 192;
    pub const OI_LONG: usize = 208;
    pub const OI_SHORT: usize = 216;
    pub const RAW_BASIS_LONG: usize = 224;
    pub const RAW_BASIS_SHORT: usize = 232;
    pub const ADL_LONG: usize = 240;
    pub const ADL_SHORT: usize = 248;
    pub const K_LONG: usize = 256;
    pub const K_SHORT: usize = 264;
    pub const ACTIVE_LEGS: usize = 288;
    pub const MIN_MM: usize = 296;
    pub const REWARD_ACCRUED: usize = 304;
    pub const REWARD_RECIPIENT: usize = 312;
    pub const FUNDING_CFG: usize = 344;
    pub const PREMIUM_EWMA: usize = 352;
    pub const INS_FRONTED: usize = 360;
    pub const INSURANCE_AUTH: usize = 368;
    pub const BUFFER: usize = 400;
    pub const BUFFER_AUTH: usize = 408;
    pub const CUM_FRONTED: usize = 440;
    pub const CUM_REPAID: usize = 448;
    pub const CUM_BAD_DEBT_PAID: usize = 456;
}

pub mod pfl_off {
    pub const SIZE: usize = 976;
    pub const HEADER: usize = 144;
    pub const LEG_STRIDE: usize = 104;
    pub const MAGIC: usize = 0;
    pub const LEG_COUNT: usize = 4;
    pub const PORTFOLIO_ID: usize = 8;
    pub const TOTAL_LOCKED_MM: usize = 16;
    pub const DEX: usize = 24;
    pub const OWNER: usize = 56;
    pub const CAPITAL: usize = 88;
    pub const TOTAL_MM: usize = 96;
    pub const TOTAL_IM: usize = 104;
    pub const MATCHER_CTX: usize = 112;
}

pub mod leg_off {
    pub const ACTIVE: usize = 0;
    pub const SIDE: usize = 1;
    pub const MARKET_ID: usize = 8;
    pub const MARKET: usize = 16;
    pub const RAW_BASIS: usize = 48;
    pub const ENTRY_K: usize = 56;
    pub const POS_PNL: usize = 64;
    pub const CACHED_MM: usize = 72;
    pub const CACHED_IM: usize = 80;
    pub const LAST_REFRESH_SLOT: usize = 88;
    pub const LOCKED_MM: usize = 96;
}

fn bad() -> ProgramError {
    ProgramError::InvalidAccountData
}
fn u8_at(d: &[u8], o: usize) -> Result<u8, ProgramError> {
    d.get(o).copied().ok_or_else(bad)
}
fn u32_at(d: &[u8], o: usize) -> Result<u32, ProgramError> {
    Ok(u32::from_le_bytes(d.get(o..o + 4).ok_or_else(bad)?.try_into().unwrap()))
}
fn u64_at(d: &[u8], o: usize) -> Result<u64, ProgramError> {
    Ok(u64::from_le_bytes(d.get(o..o + 8).ok_or_else(bad)?.try_into().unwrap()))
}
fn key_at(d: &[u8], o: usize) -> Result<Pubkey, ProgramError> {
    Ok(Pubkey::new_from_array(d.get(o..o + 32).ok_or_else(bad)?.try_into().unwrap()))
}

/// The dex's token vault (`["dvlt", dex]`, owned by the SPL token program once initialized).
pub fn dex_vault(dex: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[b"dvlt", dex.as_ref()], &LEAN_PROGRAM_ID)
}

/// Checks an account is a lean account of `magic` with the exact size.
pub fn expect(ai: &AccountInfo, magic: u32, size: usize) -> Result<(), ProgramError> {
    if ai.owner != &LEAN_PROGRAM_ID || ai.data_len() != size || u32_at(&ai.try_borrow_data()?, 0)? != magic {
        return Err(bad());
    }
    Ok(())
}
pub fn is_lean_market(ai: &AccountInfo) -> bool {
    expect(ai, MAGIC_MARKET, mkt_off::SIZE).is_ok()
}
/// The same check on data alone (the owner checked elsewhere).
pub fn is_lean_market_data(d: &[u8]) -> bool {
    d.len() == mkt_off::SIZE && u32_at(d, 0).ok() == Some(MAGIC_MARKET)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MarketView {
    pub status: u8,
    pub market_id: u64,
    pub dex: Pubkey,
    pub oracle_auth: Pubkey,
    pub mark: u64,
    pub last_oracle_slot: u64,
    pub max_staleness: u64,
    pub im_bps: u64,
    pub mm_bps: u64,
    pub liq_fee_bps: u64,
    pub trade_fee_bps: u64,
    pub max_move_bps: u64,
    pub max_oi: u64,
    pub insurance: u64,
    pub oi_long: u64,
    pub oi_short: u64,
    pub raw_basis_long: u64,
    pub raw_basis_short: u64,
    pub adl_long: u64,
    pub adl_short: u64,
    pub k_long: u64,
    pub k_short: u64,
    pub min_mm: u64,
    pub reward_accrued: u64,
    pub reward_recipient: Pubkey,
    pub funding_cfg: u64,
    /// The market's bad-debt backstop: an uncovered loss is paid from it, and a loss that empties
    /// it winds the market down at once.
    pub buffer: u64,
}

pub fn market_view(d: &[u8]) -> Result<MarketView, ProgramError> {
    use mkt_off::*;
    if d.len() != SIZE || u32_at(d, MAGIC)? != MAGIC_MARKET {
        return Err(bad());
    }
    Ok(MarketView {
        status: u8_at(d, STATUS)?,
        market_id: u64_at(d, MARKET_ID)?,
        dex: key_at(d, DEX)?,
        oracle_auth: key_at(d, ORACLE_AUTH)?,
        mark: u64_at(d, MARK_PRICE)?,
        last_oracle_slot: u64_at(d, LAST_ORACLE_SLOT)?,
        max_staleness: u64_at(d, MAX_STALENESS)?,
        im_bps: u64_at(d, IM_BPS)?,
        mm_bps: u64_at(d, MM_BPS)?,
        liq_fee_bps: u64_at(d, LIQ_FEE_BPS)?,
        trade_fee_bps: u64_at(d, TRADE_FEE_BPS)?,
        max_move_bps: u64_at(d, MAX_MOVE_BPS)?,
        max_oi: u64_at(d, MAX_OI)?,
        insurance: u64_at(d, INSURANCE)?,
        oi_long: u64_at(d, OI_LONG)?,
        oi_short: u64_at(d, OI_SHORT)?,
        raw_basis_long: u64_at(d, RAW_BASIS_LONG)?,
        raw_basis_short: u64_at(d, RAW_BASIS_SHORT)?,
        adl_long: u64_at(d, ADL_LONG)?,
        adl_short: u64_at(d, ADL_SHORT)?,
        k_long: u64_at(d, K_LONG)?,
        k_short: u64_at(d, K_SHORT)?,
        min_mm: u64_at(d, MIN_MM)?,
        reward_accrued: u64_at(d, REWARD_ACCRUED)?,
        reward_recipient: key_at(d, REWARD_RECIPIENT)?,
        funding_cfg: u64_at(d, FUNDING_CFG)?,
        buffer: u64_at(d, BUFFER)?,
    })
}

impl MarketView {
    /// Fresh enough to trade or withdraw against at `slot` (the engine's `checkOracleFresh`).
    pub fn fresh_at(&self, slot: u64) -> bool {
        slot.saturating_sub(self.last_oracle_slot) <= self.max_staleness
    }
    /// The furthest one oracle step may move the mark at `slot` (halved on consecutive slots).
    pub fn max_step(&self, slot: u64) -> u64 {
        let bps = if slot == self.last_oracle_slot + 1 && self.max_move_bps > 1 { self.max_move_bps / 2 } else { self.max_move_bps };
        ((self.mark as u128 * bps as u128 / BPS_DEN as u128) as u64).max(1)
    }
    /// The price one oracle step at `slot` can set on the way to `target`: `target` itself on an
    /// empty market or within the step, else the mark moved by the largest step allowed (the
    /// engine refuses, rather than clamps, a step that is too large).
    pub fn next_step(&self, slot: u64, target: u64) -> u64 {
        if self.snaps() {
            return target;
        }
        let step = self.max_step(slot);
        if target > self.mark { self.mark.saturating_add(step).min(target) } else { self.mark.saturating_sub(step).max(target) }
    }
    /// What a push to `price` at `slot` leaves of the engine's step clamp for funding (the engine
    /// requires move + funding <= the step, unrounded; 0 on an empty market, which takes none).
    pub fn room(&self, slot: u64, price: u64) -> u64 {
        if self.snaps() {
            return 0;
        }
        let bps = if slot == self.last_oracle_slot + 1 && self.max_move_bps > 1 { self.max_move_bps / 2 } else { self.max_move_bps };
        let allowed = (self.mark as u128 * bps as u128 / BPS_DEN as u128) as u64;
        allowed.saturating_sub(self.mark.abs_diff(price))
    }
    /// The most funding a push at `slot` may carry by the market's funding config (0 when it is
    /// off): `maxFund8hBps` of the mark per 8 hours since the last push (at most 80 hours), as the
    /// engine's `handleUpdateOracle` computes it. The engine also requires move + funding within
    /// the step (`room`); it refuses, rather than clamps, more.
    pub fn funding_cap(&self, slot: u64) -> u64 {
        if self.funding_cfg == 0 {
            return 0;
        }
        let max_fund_e6 = ((self.funding_cfg >> 32) & 0xFFFF) as u128 * 100;
        let dt = slot.saturating_sub(self.last_oracle_slot).min(SLOTS_PER_8H * 10) as u128;
        (self.mark as u128 * (max_fund_e6 * dt) / (POS_SCALE as u128 * SLOTS_PER_8H as u128)).min(u64::MAX as u128) as u64
    }
    /// A funding config allowing oracle-supplied funding up to `max_8h_bps` of the price per 8 hours.
    pub fn funding_cfg_max(max_8h_bps: u16) -> u64 {
        (max_8h_bps as u64) << 32
    }
    /// An empty market (no open interest and no basis left on either side) takes any price at
    /// once; otherwise the price is clamped.
    pub fn snaps(&self) -> bool {
        self.oi_long == 0 && self.oi_short == 0 && self.raw_basis_long == 0 && self.raw_basis_short == 0
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Leg {
    pub side: u8,
    pub market_id: u64,
    pub market: Pubkey,
    pub raw_basis: u64,
    pub entry_k: u64,
    pub pos_pnl: u64,
    pub cached_mm: u64,
    pub cached_im: u64,
    pub last_refresh_slot: u64,
    pub locked_mm: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PortfolioView {
    pub portfolio_id: u64,
    pub dex: Pubkey,
    pub owner: Pubkey,
    /// Free shared collateral.
    pub capital: u64,
    pub total_locked_mm: u64,
    pub total_mm: u64,
    pub total_im: u64,
    pub matcher_ctx: Pubkey,
    /// The active legs (at most 8), with their slot index.
    pub legs: Vec<(usize, Leg)>,
}

pub fn portfolio_view(d: &[u8]) -> Result<PortfolioView, ProgramError> {
    use pfl_off::*;
    if d.len() != SIZE || u32_at(d, MAGIC)? != MAGIC_PORTFOLIO {
        return Err(bad());
    }
    let mut legs = Vec::new();
    for i in 0..MAX_LEGS {
        let b = HEADER + i * LEG_STRIDE;
        if u8_at(d, b + leg_off::ACTIVE)? == 0 {
            continue;
        }
        legs.push((i, Leg {
            side: u8_at(d, b + leg_off::SIDE)?,
            market_id: u64_at(d, b + leg_off::MARKET_ID)?,
            market: key_at(d, b + leg_off::MARKET)?,
            raw_basis: u64_at(d, b + leg_off::RAW_BASIS)?,
            entry_k: u64_at(d, b + leg_off::ENTRY_K)?,
            pos_pnl: u64_at(d, b + leg_off::POS_PNL)?,
            cached_mm: u64_at(d, b + leg_off::CACHED_MM)?,
            cached_im: u64_at(d, b + leg_off::CACHED_IM)?,
            last_refresh_slot: u64_at(d, b + leg_off::LAST_REFRESH_SLOT)?,
            locked_mm: u64_at(d, b + leg_off::LOCKED_MM)?,
        }));
    }
    Ok(PortfolioView {
        portfolio_id: u64_at(d, PORTFOLIO_ID)?,
        dex: key_at(d, DEX)?,
        owner: key_at(d, OWNER)?,
        capital: u64_at(d, CAPITAL)?,
        total_locked_mm: u64_at(d, TOTAL_LOCKED_MM)?,
        total_mm: u64_at(d, TOTAL_MM)?,
        total_im: u64_at(d, TOTAL_IM)?,
        matcher_ctx: key_at(d, MATCHER_CTX)?,
        legs,
    })
}

impl PortfolioView {
    pub fn leg(&self, market: &Pubkey) -> Option<&Leg> {
        self.legs.iter().map(|(_, l)| l).find(|l| &l.market == market)
    }
    pub fn leg_slot(&self, market: &Pubkey) -> Option<usize> {
        self.legs.iter().find(|(_, l)| &l.market == market).map(|(i, _)| *i)
    }
    /// The markets of the active legs: the trailing accounts `WithdrawCollateral` wants.
    pub fn leg_markets(&self) -> Vec<Pubkey> {
        self.legs.iter().map(|(_, l)| l.market).collect()
    }
    /// Collateral the account owns before open PnL: free capital plus the margin locked per leg.
    pub fn collateral(&self) -> u64 {
        self.capital.saturating_add(self.total_locked_mm)
    }
}

/// A leg's signed size in E6 units of the asset (+ long, − short), after the side's ADL scaling:
/// the engine's closeable quantity `⌊basis × oi_side / basis_side⌋` (`legCloseCap`).
pub fn leg_size(leg: &Leg, m: &MarketView) -> i128 {
    if leg.side == SIDE_FLAT || leg.raw_basis == 0 {
        return 0;
    }
    let (oi, raw) = if leg.side == SIDE_LONG { (m.oi_long, m.raw_basis_long) } else { (m.oi_short, m.raw_basis_short) };
    let q = if raw == 0 {
        0
    } else if oi >= raw {
        leg.raw_basis as i128
    } else {
        (leg.raw_basis as u128 * oi as u128 / raw as u128) as i128
    };
    if leg.side == SIDE_LONG { q } else { -q }
}

/// A leg's PnL not yet settled into the account: the stored positive PnL plus what the side's K
/// index moved since the leg last settled (gain floored, loss rounded up, as the engine does).
pub fn leg_pnl(leg: &Leg, m: &MarketView) -> i128 {
    let mut p = leg.pos_pnl as i128;
    if leg.side != SIDE_FLAT && leg.raw_basis > 0 {
        let k = if leg.side == SIDE_LONG { m.k_long } else { m.k_short };
        let raw = leg.raw_basis as u128;
        let s = POS_SCALE as u128 * K_SCALE as u128;
        if k > leg.entry_k {
            p += (raw * (k - leg.entry_k) as u128 / s) as i128;
        } else if leg.entry_k > k {
            p -= ((raw * (leg.entry_k - k) as u128).div_ceil(s)) as i128;
        }
    }
    p
}

/// The account's position on one market (0 without a leg there).
pub fn position(pfl: &[u8], market_key: &Pubkey, market: &[u8]) -> Result<i128, ProgramError> {
    let p = portfolio_view(pfl)?;
    let m = market_view(market)?;
    Ok(p.leg(market_key).map_or(0, |l| leg_size(l, &m)))
}

/// Equity = collateral + every leg's open PnL. `markets` must hold each leg's market; a leg whose
/// market is missing makes it an error (a partial sum would overstate a losing account).
pub fn equity(p: &PortfolioView, markets: &[(Pubkey, MarketView)]) -> Result<i128, ProgramError> {
    let mut e = p.collateral() as i128;
    for (_, l) in &p.legs {
        let m = markets.iter().find(|(k, _)| k == &l.market).ok_or(ProgramError::NotEnoughAccountKeys)?;
        e += leg_pnl(l, &m.1);
    }
    Ok(e)
}

// ---- instruction encoders ----

fn w(k: &Pubkey) -> AccountMeta {
    AccountMeta::new(*k, false)
}
fn r(k: &Pubkey) -> AccountMeta {
    AccountMeta::new_readonly(*k, false)
}
fn s(k: &Pubkey) -> AccountMeta {
    AccountMeta::new_readonly(*k, true)
}
fn ix(accounts: Vec<AccountMeta>, data: Vec<u8>) -> Instruction {
    Instruction { program_id: LEAN_PROGRAM_ID, accounts, data }
}
fn with_u64(op: u8, v: u64) -> Vec<u8> {
    let mut d = vec![op];
    d.extend_from_slice(&v.to_le_bytes());
    d
}

/// `InitDex`: the dex account must already exist (allocated `dex_off::SIZE`, owned by the engine).
pub fn init_dex(dex: &Pubkey, payer: &Pubkey, mint: &Pubkey, decimals: u8, allow_freeze: bool, rent: u64) -> Instruction {
    let (vault, bump) = dex_vault(dex);
    let mut d = vec![op::INIT_DEX, bump, decimals, allow_freeze as u8];
    d.extend_from_slice(&rent.max(DEX_VAULT_RENT_FLOOR).to_le_bytes());
    ix(vec![w(dex), AccountMeta::new(*payer, true), r(mint), w(&vault), r(&spl_token_id()), r(&solana_program::system_program::ID)], d)
}

/// A market's birth parameters: all immutable after `CreateMarket`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MarketParams {
    pub init_price: u64,
    pub im_bps: u64,
    pub mm_bps: u64,
    pub liq_fee_bps: u64,
    pub trade_fee_bps: u64,
    pub max_move_bps: u64,
    pub max_oi: u64,
    pub max_staleness: u64,
    pub min_mm: u64,
    /// Receives the whole trade fee (required when `trade_fee_bps` > 0).
    pub reward_recipient: Pubkey,
    /// 0 = built-in funding off.
    pub funding_cfg: u64,
    /// Cap (bps of the market's insurance) on paying winners from insurance before the losers'
    /// money is realized; 0 = never.
    pub max_front_bps: u16,
    /// May withdraw the market's unencumbered insurance; zero = donations only.
    pub insurance_auth: Pubkey,
    /// May withdraw the bad-debt buffer; zero = donations only (swept at resolution).
    pub buffer_auth: Pubkey,
}

impl MarketParams {
    /// The largest `max_move_bps` ≤ `cap` that passes the engine's K+1=5 envelope check for these
    /// margins (as upstream's test harness clamps it).
    /// The check only gets harder as the move grows, so this is a binary search (~11 steps; a
    /// count down from 1500 cost ~390k CU on chain).
    pub fn envelope_max_move(im_bps: u64, mm_bps: u64, liq_fee_bps: u64, cap: u64) -> u64 {
        let fits = |mv: u64| {
            let k5 = 5 * mv + (12 * mv * mv).div_ceil(10_000);
            let lp5 = liq_fee_bps + (liq_fee_bps * k5).div_ceil(10_000);
            k5 + lp5 <= mm_bps && mm_bps + mv <= im_bps
        };
        let (mut lo, mut hi) = (1u64, cap.clamp(1, 1500));
        if fits(hi) {
            return hi;
        }
        // Invariant: fits(lo) or lo == 1; !fits(hi).
        while hi - lo > 1 {
            let mid = lo + (hi - lo) / 2;
            if fits(mid) { lo = mid } else { hi = mid }
        }
        lo
    }
}

pub fn create_market(dex: &Pubkey, market: &Pubkey, mint: &Pubkey, oracle_auth: &Pubkey, creator: &Pubkey, p: &MarketParams) -> Instruction {
    // Bytes 57..65 (the exit window before 05ee246) are reserved: written as 0.
    let mut d = vec![op::CREATE_MARKET];
    for v in [p.init_price, p.im_bps, p.mm_bps, p.liq_fee_bps, p.trade_fee_bps, p.max_move_bps, p.max_oi, 0, p.max_staleness, p.min_mm] {
        d.extend_from_slice(&v.to_le_bytes());
    }
    d.extend_from_slice(p.reward_recipient.as_ref());
    d.extend_from_slice(&p.funding_cfg.to_le_bytes());
    d.extend_from_slice(&p.max_front_bps.to_le_bytes());
    d.extend_from_slice(p.insurance_auth.as_ref());
    d.extend_from_slice(p.buffer_auth.as_ref());
    ix(vec![w(dex), w(market), r(mint), r(oracle_auth), s(creator)], d)
}

/// `UpdateOracle`: one step per slot, clamped (see `MarketView::max_step`), with no funding.
pub fn update_oracle(market: &Pubkey, oracle_auth: &Pubkey, price: u64) -> Instruction {
    update_oracle_funded(market, oracle_auth, price, 0, 0)
}
/// `UpdateOracle` with funding from the oracle authority (our markets have built-in funding off,
/// so the engine takes it from the push): `sign` 0 = longs pay, `amount` in e6 of price per unit;
/// price move + amount must fit the step (see `MarketView::room`), and it must be 0 on an empty
/// market.
pub fn update_oracle_funded(market: &Pubkey, oracle_auth: &Pubkey, price: u64, sign: u8, amount: u64) -> Instruction {
    let mut d = with_u64(op::UPDATE_ORACLE, price);
    d.push(sign);
    d.extend_from_slice(&amount.to_le_bytes());
    ix(vec![w(market), s(oracle_auth)], d)
}

/// `InitPortfolio`: the portfolio account must already exist (`pfl_off::SIZE`, owned by the engine).
pub fn init_portfolio(dex: &Pubkey, portfolio: &Pubkey, owner: &Pubkey) -> Instruction {
    ix(vec![w(dex), w(portfolio), s(owner)], vec![op::INIT_PORTFOLIO])
}

/// `DepositCollateral`: permissionless; `token_owner` signs for `from`.
pub fn deposit(dex: &Pubkey, mint: &Pubkey, portfolio: &Pubkey, token_owner: &Pubkey, from: &Pubkey, amount: u64) -> Instruction {
    ix(vec![w(dex), w(portfolio), s(token_owner), w(from), r(mint), w(&dex_vault(dex).0), r(&spl_token_id())], with_u64(op::DEPOSIT, amount))
}

/// `WithdrawCollateral`: owner-signed; `leg_markets` = every active leg's market (fresh).
pub fn withdraw(dex: &Pubkey, mint: &Pubkey, portfolio: &Pubkey, owner: &Pubkey, to: &Pubkey, amount: u64, leg_markets: &[Pubkey]) -> Instruction {
    let mut a = vec![w(dex), w(portfolio), s(owner), w(to), r(mint), w(&dex_vault(dex).0), r(&spl_token_id())];
    a.extend(leg_markets.iter().map(r));
    ix(a, with_u64(op::WITHDRAW, amount))
}

/// `Trade` (op 11): both owners sign. `long_*` is the side that ends longer (the buyer), except
/// in `mode::REDUCE`, where it is the account long now (the seller) and `short_*` the one short
/// now (engine: "tradeCore(mode=1, fSeller, fBuyer, …)"). `exec_price` 0 =
/// at the mark; otherwise the difference moves between the two as a spread (clamped to
/// `max_move_bps` of the mark on opens).
#[allow(clippy::too_many_arguments)]
pub fn trade(dex: &Pubkey, market: &Pubkey, long_pfl: &Pubkey, long_owner: &Pubkey, short_pfl: &Pubkey, short_owner: &Pubkey, mode: u8, qty: u64, exec_price: u64) -> Instruction {
    let mut d = vec![op::TRADE, mode];
    d.extend_from_slice(&qty.to_le_bytes());
    d.extend_from_slice(&exec_price.to_le_bytes());
    let short_owner_meta = if short_owner == long_owner { s(long_owner) } else { s(short_owner) };
    ix(vec![w(dex), w(market), w(long_pfl), s(long_owner), w(short_pfl), short_owner_meta], d)
}

/// `trade` with trailing accounts: the markets of the two portfolios' other legs (the engine
/// checks margin across every leg, each refreshed in this slot).
#[allow(clippy::too_many_arguments)]
pub fn trade_with(dex: &Pubkey, market: &Pubkey, long_pfl: &Pubkey, long_owner: &Pubkey, short_pfl: &Pubkey, short_owner: &Pubkey, mode: u8, qty: u64, exec_price: u64, others: &[Pubkey]) -> Instruction {
    let mut i = trade(dex, market, long_pfl, long_owner, short_pfl, short_owner, mode, qty, exec_price);
    i.accounts.extend(others.iter().map(r));
    i
}

/// `RefreshLeg`: permissionless settle of one leg (`force_haircut` false).
pub fn refresh_leg(dex: &Pubkey, market: &Pubkey, portfolio: &Pubkey) -> Instruction {
    ix(vec![w(dex), w(market), w(portfolio)], vec![op::REFRESH_LEG, 0])
}

/// `Liquidate` mode 1, an account below maintenance but still solvent: `taker` (a portfolio whose
/// owner signs) takes the position over at the mark, with no ADL; the fee goes to
/// `liquidator_token`. The engine refuses a solvent liquidation without a taker. `qty` 0 = all.
#[allow(clippy::too_many_arguments)]
pub fn liquidate_takeover(dex: &Pubkey, mint: &Pubkey, market: &Pubkey, portfolio: &Pubkey, liquidator_token: &Pubkey, qty: u64, taker: &Pubkey, taker_owner: &Pubkey) -> Instruction {
    let mut d = vec![op::LIQUIDATE, 1];
    d.extend_from_slice(&qty.to_le_bytes());
    ix(vec![w(dex), w(market), w(portfolio), w(liquidator_token), r(mint), w(&dex_vault(dex).0), r(&spl_token_id()), w(taker), s(taker_owner)], d)
}

/// `Liquidate` mode 0, a bankrupt account (shortfall > 0): closes it against the market's OI with
/// the bad-debt buffer and, past that, ADL (or, once the buffer is empty, wind-down). Permissionless; the fee goes to `liquidator_token`.
pub fn liquidate_bankrupt(dex: &Pubkey, mint: &Pubkey, market: &Pubkey, portfolio: &Pubkey, liquidator_token: &Pubkey, qty: u64) -> Instruction {
    let mut d = vec![op::LIQUIDATE, 0];
    d.extend_from_slice(&qty.to_le_bytes());
    ix(vec![w(dex), w(market), w(portfolio), w(liquidator_token), r(mint), w(&dex_vault(dex).0), r(&spl_token_id())], d)
}

/// `DepositInsurance`: anyone adds to the market's insurance.
pub fn deposit_insurance(dex: &Pubkey, mint: &Pubkey, market: &Pubkey, depositor: &Pubkey, from: &Pubkey, amount: u64) -> Instruction {
    ix(vec![w(dex), w(market), s(depositor), w(from), r(mint), w(&dex_vault(dex).0), r(&spl_token_id())], with_u64(op::DEPOSIT_INSURANCE, amount))
}
/// `WithdrawInsurance`: the market's `insurance_auth` signs.
pub fn withdraw_insurance(dex: &Pubkey, mint: &Pubkey, market: &Pubkey, auth: &Pubkey, to: &Pubkey, amount: u64) -> Instruction {
    ix(vec![w(dex), w(market), s(auth), w(to), r(mint), w(&dex_vault(dex).0), r(&spl_token_id())], with_u64(op::WITHDRAW_INSURANCE, amount))
}
/// `DepositBuffer`: anyone adds to the market's bad-debt buffer.
pub fn deposit_buffer(dex: &Pubkey, mint: &Pubkey, market: &Pubkey, depositor: &Pubkey, from: &Pubkey, amount: u64) -> Instruction {
    ix(vec![w(dex), w(market), s(depositor), w(from), r(mint), w(&dex_vault(dex).0), r(&spl_token_id())], with_u64(op::DEPOSIT_BUFFER, amount))
}
/// `WithdrawBuffer`: the market's `buffer_auth` signs.
pub fn withdraw_buffer(dex: &Pubkey, mint: &Pubkey, market: &Pubkey, auth: &Pubkey, to: &Pubkey, amount: u64) -> Instruction {
    ix(vec![w(dex), w(market), s(auth), w(to), r(mint), w(&dex_vault(dex).0), r(&spl_token_id())], with_u64(op::WITHDRAW_BUFFER, amount))
}

/// `ClaimReward`: the market's `reward_recipient` signs; `amount` 0 = everything accrued.
pub fn claim_reward(dex: &Pubkey, mint: &Pubkey, market: &Pubkey, recipient: &Pubkey, to: &Pubkey, amount: u64) -> Instruction {
    ix(vec![w(dex), w(market), s(recipient), r(mint), w(&dex_vault(dex).0), w(to), r(&spl_token_id())], with_u64(op::CLAIM_REWARD, amount))
}

pub fn start_wind_down(market: &Pubkey, caller: &Pubkey) -> Instruction {
    ix(vec![w(market), s(caller)], vec![op::START_WIND_DOWN])
}
/// `ClearDeadLeg` (permissionless): on a wound-down market, closes a portfolio's leg at the mark
/// (on an active one, only a leg whose side ADL wiped out). `others`: the portfolio's other leg
/// markets, needed when the close leaves a shortfall.
pub fn clear_dead_leg(dex: &Pubkey, market: &Pubkey, portfolio: &Pubkey, others: &[Pubkey]) -> Instruction {
    let mut a = vec![w(dex), w(market), w(portfolio)];
    a.extend(others.iter().map(r));
    ix(a, vec![op::CLEAR_DEAD_LEG])
}
pub fn resolve_market(dex: &Pubkey, market: &Pubkey) -> Instruction {
    ix(vec![w(dex), w(market)], vec![op::RESOLVE_MARKET])
}
pub fn claim_resolved(dex: &Pubkey, market: &Pubkey, portfolio: &Pubkey) -> Instruction {
    ix(vec![w(dex), w(market), w(portfolio)], vec![op::CLAIM_RESOLVED])
}
pub fn close_account(account: &Pubkey, authority: &Pubkey, rent_to: &Pubkey) -> Instruction {
    ix(vec![w(account), s(authority), w(rent_to)], vec![op::CLOSE_ACCOUNT])
}

fn spl_token_id() -> Pubkey {
    solana_program::pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn envelope_matches_upstream_harness() {
        // upstream boring test 2: im 1000, mm 500, liq 100 → 82 (the spike's market)
        let mv = MarketParams::envelope_max_move(1000, 500, 100, 400);
        let k5 = 5 * mv + (12 * mv * mv).div_ceil(10_000);
        assert!(k5 + 100 + (100 * k5).div_ceil(10_000) <= 500);
        assert!(MarketParams::envelope_max_move(1000, 500, 100, mv + 1) == mv);
    }

    #[test]
    fn envelope_search_equals_the_countdown() {
        let countdown = |im: u64, mm: u64, liq: u64, cap: u64| {
            let mut mv = cap.min(1500);
            loop {
                let k5 = 5 * mv + (12 * mv * mv).div_ceil(10_000);
                let lp5 = liq + (liq * k5).div_ceil(10_000);
                if (k5 + lp5 <= mm && mm + mv <= im) || mv <= 1 {
                    return mv;
                }
                mv -= 1;
            }
        };
        for (im, mm, liq) in [(500, 250, 50), (1_000, 500, 100), (2_000, 1_100, 100), (1_000, 500, 0), (300, 10, 5), (10_000, 5_000, 500)] {
            for cap in [1, 2, 50, 82, 400, 1_500, 5_000] {
                assert_eq!(MarketParams::envelope_max_move(im, mm, liq, cap), countdown(im, mm, liq, cap), "{im} {mm} {liq} {cap}");
            }
        }
    }

    #[test]
    fn pnl_follows_k_with_engine_rounding() {
        let m = MarketView { status: 0, market_id: 1, dex: Pubkey::default(), oracle_auth: Pubkey::default(), mark: 0,
            last_oracle_slot: 0, max_staleness: 0, im_bps: 0, mm_bps: 0, liq_fee_bps: 0, trade_fee_bps: 0,
            max_move_bps: 0, max_oi: 0, insurance: 0, oi_long: 1_000_000, oi_short: 2_000_000, raw_basis_long: 2_000_000,
            raw_basis_short: 2_000_000, adl_long: ADL_ONE / 2, adl_short: ADL_ONE, k_long: K_ZERO + 30_000_010_000,
            k_short: K_ZERO - 30_000_010_000, min_mm: 0, reward_accrued: 0, reward_recipient: Pubkey::default(), funding_cfg: 0, buffer: 0 };
        let long = Leg { side: SIDE_LONG, raw_basis: 2_000_000, entry_k: K_ZERO, pos_pnl: 5, ..Leg::default() };
        let short = Leg { side: SIDE_SHORT, raw_basis: 2_000_000, entry_k: K_ZERO, ..Leg::default() };
        assert_eq!(leg_pnl(&long, &m), 5 + 6_000_002);
        assert_eq!(leg_pnl(&short, &m), -6_000_002);
        assert_eq!(leg_size(&long, &m), 1_000_000);
        assert_eq!(leg_size(&short, &m), -2_000_000);
    }
}
