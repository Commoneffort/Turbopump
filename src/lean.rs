//! Everything the vault and the router know about the percolator-lean v2 engine: its program ID,
//! the account layouts they read, and encoders for the instructions they call. The lean
//! counterpart of `percolator.rs` (the Rust v16 engine), which stays for the markets still on it.
//!
//! Offsets are hardcoded from upstream `Percolator/Records.lean` (percolator-lean 1ca436a9, built
//! unmodified from our fork github.com/Commoneffort/percolator-lean; see `LEAN_ENGINE.md`). `lean-tests/` runs that exact binary in LiteSVM
//! and checks every offset and encoder here against it, so a layout change upstream fails those
//! tests instead of being misread on chain.
//!
//! Shape (vs v16): one 80 B `Dex` per collateral mint (the shared vault of all its markets; no trade
//! writes it, so markets run in parallel), one 456 B `Market` per asset, one 904 B `Portfolio` per
//! account with up to 8 legs (one per market). Every call on a portfolio passes all its markets, in
//! ascending market number (`markets_of`).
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
/// Longest `max_staleness` a market may choose (about a week).
pub const MAX_STALENESS: u64 = 1_512_000;
/// Funding normalization window (8 hours at 400 ms a slot).
pub const SLOTS_PER_8H: u64 = 72_000;
/// The stored premium (and funding owed) of 0.
pub const PREM_ZERO: u64 = 0x4000_0000_0000_0000;
/// 1 bp of premium.
pub const PREM_BP: u64 = 100_000_000;
pub const MAX_LEGS: usize = 8;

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
    pub const ORACLE_NOT_STALE: u32 = 105;
    pub const ORACLE_STALE: u32 = 106;
    pub const INSUFFICIENT_MARGIN: u32 = 107;
    pub const INSUFFICIENT_FUNDS: u32 = 108;
    pub const OI_LIMIT: u32 = 114;
    pub const POSITION_HEALTHY: u32 = 116;
    pub const LEG_NOT_FOUND: u32 = 125;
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
    /// Closes the broke positions of a portfolio (nobody is paid for it).
    pub const CLOSE_BROKE: u8 = 12;
    pub const CLEAR_DEAD_LEG: u8 = 13;
    pub const START_WIND_DOWN: u8 = 14;
    pub const TAKEOVER: u8 = 15;
    pub const RESOLVE_MARKET: u8 = 16;
    pub const CLAIM_RESOLVED: u8 = 17;
    pub const CLOSE_ACCOUNT: u8 = 19;
    pub const CLAIM_REWARD: u8 = 21;
    pub const SET_PORTFOLIO_MATCHER: u8 = 22;
    pub const TRADE_WITH_MATCHER: u8 = 23;
    pub const DEPOSIT_BUFFER: u8 = 24;
    pub const WITHDRAW_BUFFER: u8 = 25;
    pub const CLOSE_MARKET: u8 = 26;
}

pub mod dex_off {
    pub const SIZE: usize = 80;
    pub const MAGIC: usize = 0;
    pub const VAULT_BUMP: usize = 4;
    pub const DECIMALS: usize = 5;
    pub const ALLOW_FREEZE: usize = 6;
    pub const QUOTE_MINT: usize = 8;
    pub const VAULT_PDA: usize = 40;
    pub const NEXT_MARKET_ID: usize = 72;
}

pub mod mkt_off {
    pub const SIZE: usize = 456;
    pub const MAGIC: usize = 0;
    pub const STATUS: usize = 4;
    pub const MAX_FRONT_BPS: usize = 6;
    pub const MARKET_ID: usize = 8;
    pub const DEX: usize = 16;
    pub const ORACLE_AUTH: usize = 48;
    pub const REWARD_RECIPIENT: usize = 80;
    pub const INSURANCE_AUTH: usize = 112;
    pub const BUFFER_AUTH: usize = 144;
    pub const RENT_TO: usize = 176;
    pub const IM_BPS: usize = 208;
    pub const MM_BPS: usize = 216;
    pub const LIQ_FEE_BPS: usize = 224;
    pub const TRADE_FEE_BPS: usize = 232;
    pub const MAX_MOVE_BPS: usize = 240;
    pub const MAX_OI: usize = 248;
    pub const MIN_MM: usize = 256;
    pub const MAX_STALENESS: usize = 264;
    pub const FUNDING_CFG: usize = 272;
    pub const MARK_PRICE: usize = 280;
    pub const LAST_ORACLE_SLOT: usize = 288;
    pub const PREMIUM_EWMA: usize = 296;
    pub const K_LONG: usize = 304;
    pub const K_SHORT: usize = 312;
    pub const OI_LONG: usize = 320;
    pub const OI_SHORT: usize = 328;
    pub const RAW_BASIS_LONG: usize = 336;
    pub const RAW_BASIS_SHORT: usize = 344;
    pub const ACTIVE_LEGS: usize = 352;
    pub const REALIZED_POOL: usize = 360;
    pub const INSURANCE: usize = 368;
    pub const TOTAL_POS_PNL: usize = 376;
    pub const INS_FRONTED: usize = 384;
    pub const BUFFER: usize = 392;
    pub const REWARD_ACCRUED: usize = 400;
    pub const RESOLVED_NUM: usize = 408;
    pub const RESOLVED_DEN: usize = 416;
    pub const REM_LONG: usize = 424;
    pub const REM_SHORT: usize = 432;
    pub const PREMIUM_SLOT: usize = 440;
    pub const FUNDING_OWED: usize = 448;
}

pub mod pfl_off {
    pub const HEADER: usize = 136;
    pub const LEG_STRIDE: usize = 96;
    pub const SIZE: usize = HEADER + super::MAX_LEGS * LEG_STRIDE;
    pub const MAGIC: usize = 0;
    pub const DEX: usize = 8;
    pub const OWNER: usize = 40;
    pub const MATCHER_CTX: usize = 72;
    pub const CAPITAL: usize = 104;
    pub const TOTAL_LOCKED_MM: usize = 112;
    pub const TOTAL_MM: usize = 120;
    pub const TOTAL_IM: usize = 128;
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
    pub const LOCKED_MM: usize = 88;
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
    pub k_long: u64,
    pub k_short: u64,
    pub min_mm: u64,
    pub reward_accrued: u64,
    pub reward_recipient: Pubkey,
    pub funding_cfg: u64,
    /// The market's bad-debt backstop: an uncovered loss is paid from it, and a loss that empties
    /// it winds the market down at once.
    pub buffer: u64,
    /// The premium average that sets the engine's funding (`PREM_ZERO` + or - its size) and the
    /// slot of the trade that set it.
    pub premium: u64,
    pub premium_slot: u64,
    /// What can pay winners: losers' money waiting in the market, what the market owes, what of
    /// the insurance is lent, and the share of it that may be.
    pub pool: u64,
    pub owed: u64,
    pub lent: u64,
    pub max_front_bps: u64,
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
        k_long: u64_at(d, K_LONG)?,
        k_short: u64_at(d, K_SHORT)?,
        min_mm: u64_at(d, MIN_MM)?,
        reward_accrued: u64_at(d, REWARD_ACCRUED)?,
        reward_recipient: key_at(d, REWARD_RECIPIENT)?,
        funding_cfg: u64_at(d, FUNDING_CFG)?,
        buffer: u64_at(d, BUFFER)?,
        premium: u64_at(d, PREMIUM_EWMA)?,
        premium_slot: u64_at(d, PREMIUM_SLOT)?,
        pool: u64_at(d, REALIZED_POOL)?,
        owed: u64_at(d, TOTAL_POS_PNL)?,
        lent: u64_at(d, INS_FRONTED)?,
        max_front_bps: u64_at(d, MAGIC)? >> 48,
    })
}

impl MarketView {
    /// Has a price at most `max_age` slots old at `slot`, or needs none: a market that winds down
    /// keeps its last price for good. (A new market has no price at all, mark 0.)
    pub fn fresh_at(&self, slot: u64, max_age: u64) -> bool {
        self.status != STATUS_ACTIVE || (self.mark != 0 && slot.saturating_sub(self.last_oracle_slot) <= max_age.min(self.max_staleness))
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
    /// A funding config: the engine's own funding from the premium of trade prices over the mark,
    /// at most `max_8h_bps` per 8 hours, a full premium fading to nothing in `fade_slots`.
    pub fn funding_cfg(max_8h_bps: u16, fade_slots: u16) -> u64 {
        ((fade_slots as u64) << 48) | ((max_8h_bps as u64) << 32)
    }
    /// What the engine counts of an unpaid gain toward initial margins (`Settle.credit`): the
    /// share of everything the market owes that it could pay now.
    pub fn credit(&self, unpaid: u64) -> u64 {
        if self.status != STATUS_ACTIVE || self.owed == 0 {
            return 0;
        }
        let limit = (self.insurance.saturating_add(self.lent) as u128 * self.max_front_bps as u128 / BPS_DEN as u128) as u64;
        let funds = self.pool.saturating_add(self.insurance.min(limit.saturating_sub(self.lent)));
        (unpaid as u128 * funds.min(self.owed) as u128 / self.owed as u128) as u64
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
    pub locked_mm: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PortfolioView {
    pub dex: Pubkey,
    pub owner: Pubkey,
    /// Free shared collateral.
    pub capital: u64,
    pub total_locked_mm: u64,
    pub total_mm: u64,
    pub total_im: u64,
    pub matcher_ctx: Pubkey,
    /// The places in use (at most 8), with their index: open positions, and flat ones whose gain
    /// the market has not paid yet.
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
            locked_mm: u64_at(d, b + leg_off::LOCKED_MM)?,
        }));
    }
    Ok(PortfolioView {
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
    /// The markets of the places in use, ascending by number: what every call on the whole
    /// portfolio passes.
    pub fn leg_markets(&self) -> Vec<Pubkey> {
        markets_of(&[self], None)
    }
    /// Collateral the account owns before open PnL: free capital plus the margin locked per leg.
    pub fn collateral(&self) -> u64 {
        self.capital.saturating_add(self.total_locked_mm)
    }
}

/// The markets a call on these portfolios passes, each once, ascending by number (the engine
/// refuses any other order): every one a portfolio has a place for, and `also` (number, key).
pub fn markets_of(portfolios: &[&PortfolioView], also: Option<(u64, Pubkey)>) -> Vec<Pubkey> {
    let mut m: Vec<(u64, Pubkey)> = portfolios.iter().flat_map(|p| p.legs.iter().map(|(_, l)| (l.market_id, l.market))).collect();
    m.extend(also);
    m.sort_unstable();
    m.dedup();
    m.into_iter().map(|(_, k)| k).collect()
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

/// `InitDex`: the dex account must already exist (allocated `dex_off::SIZE`, owned by the engine)
/// and signs. The dex is for good: nothing in it but the market counter ever changes.
pub fn init_dex(dex: &Pubkey, payer: &Pubkey, mint: &Pubkey, allow_freeze: bool) -> Instruction {
    let (vault, _) = dex_vault(dex);
    ix(
        vec![AccountMeta::new(*dex, true), AccountMeta::new(*payer, true), r(mint), w(&vault), r(&spl_token_id()), r(&solana_program::system_program::ID)],
        vec![op::INIT_DEX, allow_freeze as u8],
    )
}

/// A market's birth parameters: all immutable after `CreateMarket`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MarketParams {
    pub im_bps: u64,
    pub mm_bps: u64,
    pub liq_fee_bps: u64,
    pub trade_fee_bps: u64,
    pub max_move_bps: u64,
    pub max_oi: u64,
    pub max_staleness: u64,
    pub min_mm: u64,
    /// Receives the whole trade fee.
    pub reward_recipient: Pubkey,
    /// `MarketView::funding_cfg`; 0 = no funding.
    pub funding_cfg: u64,
    /// Cap (bps of the market's insurance) on paying winners from insurance before the losers'
    /// money is realized; 0 = never.
    pub max_front_bps: u16,
    /// May withdraw the market's insurance at any time; zero = nobody, donations only.
    pub insurance_auth: Pubkey,
    /// May withdraw the bad-debt buffer; zero = nobody (what is left at the end goes to the
    /// reward recipient).
    pub buffer_auth: Pubkey,
    /// Gets the lamports of the market's account once it is resolved, empty and closed.
    pub rent_to: Pubkey,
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

/// `CreateMarket`: the market account must already exist (`mkt_off::SIZE`, owned by the engine) and
/// signs. The market has no price until its oracle's first push, in a later slot.
pub fn create_market(dex: &Pubkey, market: &Pubkey, mint: &Pubkey, oracle_auth: &Pubkey, p: &MarketParams) -> Instruction {
    let mut d = vec![op::CREATE_MARKET];
    for v in [p.im_bps, p.mm_bps, p.liq_fee_bps, p.trade_fee_bps, p.max_move_bps, p.max_oi, p.max_staleness, p.min_mm, p.funding_cfg, p.max_front_bps as u64] {
        d.extend_from_slice(&v.to_le_bytes());
    }
    for k in [&p.reward_recipient, &p.insurance_auth, &p.buffer_auth, &p.rent_to] {
        d.extend_from_slice(k.as_ref());
    }
    ix(vec![w(dex), AccountMeta::new(*market, true), r(mint), r(oracle_auth)], d)
}

/// `UpdateOracle`: one step per slot, clamped (see `MarketView::max_step`). The engine charges the
/// funding due itself.
pub fn update_oracle(market: &Pubkey, oracle_auth: &Pubkey, price: u64) -> Instruction {
    ix(vec![w(market), s(oracle_auth)], with_u64(op::UPDATE_ORACLE, price))
}

/// `InitPortfolio`: the portfolio account must already exist (`pfl_off::SIZE`, owned by the engine);
/// it and its owner sign.
pub fn init_portfolio(dex: &Pubkey, portfolio: &Pubkey, owner: &Pubkey) -> Instruction {
    ix(vec![r(dex), AccountMeta::new(*portfolio, true), s(owner)], vec![op::INIT_PORTFOLIO])
}

/// `DepositCollateral`: permissionless; `token_owner` signs for `from`.
pub fn deposit(dex: &Pubkey, mint: &Pubkey, portfolio: &Pubkey, token_owner: &Pubkey, from: &Pubkey, amount: u64) -> Instruction {
    ix(vec![r(dex), w(portfolio), s(token_owner), w(from), r(mint), w(&dex_vault(dex).0), r(&spl_token_id())], with_u64(op::DEPOSIT, amount))
}

/// `WithdrawCollateral`: owner-signed; the portfolio up to date (`refresh`), `leg_markets` its
/// markets.
pub fn withdraw(dex: &Pubkey, mint: &Pubkey, portfolio: &Pubkey, owner: &Pubkey, to: &Pubkey, amount: u64, leg_markets: &[Pubkey]) -> Instruction {
    let mut a = vec![r(dex), w(portfolio), s(owner), w(to), r(mint), w(&dex_vault(dex).0), r(&spl_token_id())];
    a.extend(leg_markets.iter().map(r));
    ix(a, with_u64(op::WITHDRAW, amount))
}

/// `Trade` (op 11), in one market: `buyer` buys `qty` from `seller` at `price` (0 = the mark), and
/// both owners sign. What each holds on the other side is closed, handed over or opened as it
/// comes. `markets`: `markets_of` both portfolios and the traded one; both portfolios up to date in
/// the others (`refresh`). `closing` = (the buyer, the seller) may only reduce.
#[allow(clippy::too_many_arguments)]
pub fn trade(dex: &Pubkey, market: &Pubkey, buyer: &Pubkey, buyer_owner: &Pubkey, seller: &Pubkey, seller_owner: &Pubkey, qty: u64, price: u64, closing: (bool, bool), markets: &[Pubkey]) -> Instruction {
    let mut d = vec![op::TRADE];
    let mut a = vec![r(dex), w(buyer), w(seller), s(buyer_owner), s(seller_owner)];
    for m in markets {
        let (b, c, q, p) = if m == market { (closing.0, closing.1, qty, price) } else { (false, false, 0, 0) };
        d.extend_from_slice(&[b as u8, c as u8]);
        d.extend_from_slice(&q.to_le_bytes());
        d.extend_from_slice(&p.to_le_bytes());
        a.push(w(m));
    }
    ix(a, d)
}

fn whole_portfolio(op: u8, dex: &Pubkey, portfolio: &Pubkey, markets: &[Pubkey]) -> Instruction {
    let mut a = vec![r(dex), w(portfolio)];
    a.extend(markets.iter().map(w));
    ix(a, vec![op])
}
/// `Refresh` (permissionless): settles a whole portfolio at its markets' prices. Refused (107) when
/// a position is broke: `close_broke` then.
pub fn refresh(dex: &Pubkey, portfolio: &Pubkey, markets: &[Pubkey]) -> Instruction {
    whole_portfolio(op::REFRESH_LEG, dex, portfolio, markets)
}
/// Op 12 (permissionless): closes every position whose loss the account cannot pay. The market's
/// buffer pays the rest; a loss that empties it winds the market down. Refused (116) otherwise.
pub fn close_broke(dex: &Pubkey, portfolio: &Pubkey, markets: &[Pubkey]) -> Instruction {
    whole_portfolio(op::CLOSE_BROKE, dex, portfolio, markets)
}

/// `Takeover` (op 15): `taker` takes up to `contracts` of the loser's position on `market` at the
/// mark, never more than what makes the loser's margin whole again, and earns the liquidation fee
/// into its free money. Both up to date; the taker holds nothing on the other side.
/// `markets`: `markets_of` both.
pub fn takeover(dex: &Pubkey, market: &Pubkey, loser: &Pubkey, taker: &Pubkey, taker_owner: &Pubkey, contracts: u64, markets: &[Pubkey]) -> Instruction {
    let mut d = vec![op::TAKEOVER];
    let mut a = vec![r(dex), w(loser), w(taker), s(taker_owner)];
    for m in markets {
        d.extend_from_slice(&(if m == market { contracts } else { 0 }).to_le_bytes());
        a.push(w(m));
    }
    ix(a, d)
}

/// `DepositInsurance`: anyone adds to the market's insurance.
pub fn deposit_insurance(dex: &Pubkey, mint: &Pubkey, market: &Pubkey, depositor: &Pubkey, from: &Pubkey, amount: u64) -> Instruction {
    ix(vec![r(dex), w(market), s(depositor), w(from), r(mint), w(&dex_vault(dex).0), r(&spl_token_id())], with_u64(op::DEPOSIT_INSURANCE, amount))
}
/// `WithdrawInsurance`: the market's `insurance_auth` signs.
pub fn withdraw_insurance(dex: &Pubkey, mint: &Pubkey, market: &Pubkey, auth: &Pubkey, to: &Pubkey, amount: u64) -> Instruction {
    ix(vec![r(dex), w(market), s(auth), w(to), r(mint), w(&dex_vault(dex).0), r(&spl_token_id())], with_u64(op::WITHDRAW_INSURANCE, amount))
}
/// `DepositBuffer`: anyone adds to the market's bad-debt buffer.
pub fn deposit_buffer(dex: &Pubkey, mint: &Pubkey, market: &Pubkey, depositor: &Pubkey, from: &Pubkey, amount: u64) -> Instruction {
    ix(vec![r(dex), w(market), s(depositor), w(from), r(mint), w(&dex_vault(dex).0), r(&spl_token_id())], with_u64(op::DEPOSIT_BUFFER, amount))
}
/// `WithdrawBuffer`: the market's `buffer_auth` signs.
pub fn withdraw_buffer(dex: &Pubkey, mint: &Pubkey, market: &Pubkey, auth: &Pubkey, to: &Pubkey, amount: u64) -> Instruction {
    ix(vec![r(dex), w(market), s(auth), w(to), r(mint), w(&dex_vault(dex).0), r(&spl_token_id())], with_u64(op::WITHDRAW_BUFFER, amount))
}

/// `ClaimReward`: the market's `reward_recipient` signs; `amount` 0 = everything accrued.
pub fn claim_reward(dex: &Pubkey, mint: &Pubkey, market: &Pubkey, recipient: &Pubkey, to: &Pubkey, amount: u64) -> Instruction {
    ix(vec![r(dex), w(market), s(recipient), w(to), r(mint), w(&dex_vault(dex).0), r(&spl_token_id())], with_u64(op::CLAIM_REWARD, amount))
}

/// Anyone, once a market's price is older than its `max_staleness`.
pub fn start_wind_down(market: &Pubkey) -> Instruction {
    ix(vec![w(market)], vec![op::START_WIND_DOWN])
}
/// `ClearDeadLeg` (permissionless): on a market that winds down, closes a portfolio's position at
/// the last price, once it is up to date there (`refresh`); on an active one, only a position worth
/// no contract any more.
pub fn clear_dead_leg(market: &Pubkey, portfolio: &Pubkey) -> Instruction {
    ix(vec![w(market), w(portfolio)], vec![op::CLEAR_DEAD_LEG])
}
/// Anyone, once a market that winds down has no position left.
pub fn resolve_market(market: &Pubkey) -> Instruction {
    ix(vec![w(market)], vec![op::RESOLVE_MARKET])
}
/// Pays the gain waiting in `place` of a portfolio from its resolved market (permissionless).
pub fn claim_resolved(market: &Pubkey, portfolio: &Pubkey, place: u8) -> Instruction {
    ix(vec![w(market), w(portfolio)], vec![op::CLAIM_RESOLVED, place])
}
/// The owner closes an empty portfolio and gets its lamports.
pub fn close_portfolio(portfolio: &Pubkey, owner: &Pubkey) -> Instruction {
    ix(vec![w(portfolio), AccountMeta::new(*owner, true)], vec![op::CLOSE_ACCOUNT])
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
            raw_basis_short: 2_000_000, k_long: K_ZERO + 30_000_010_000,
            k_short: K_ZERO - 30_000_010_000, min_mm: 0, reward_accrued: 0, reward_recipient: Pubkey::default(), funding_cfg: 0, buffer: 0,
            premium: PREM_ZERO, premium_slot: 0, pool: 0, owed: 0, lent: 0, max_front_bps: 0 };
        let long = Leg { side: SIDE_LONG, raw_basis: 2_000_000, entry_k: K_ZERO, pos_pnl: 5, ..Leg::default() };
        let short = Leg { side: SIDE_SHORT, raw_basis: 2_000_000, entry_k: K_ZERO, ..Leg::default() };
        assert_eq!(leg_pnl(&long, &m), 5 + 6_000_002);
        assert_eq!(leg_pnl(&short, &m), -6_000_002);
        assert_eq!(leg_size(&long, &m), 1_000_000);
        assert_eq!(leg_size(&short, &m), -2_000_000);
    }
}
