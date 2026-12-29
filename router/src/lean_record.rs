//! Track records for lean accounts (2026-12-06).
//!
//! A v16 record counts profit as equity less the deposits the router booked: every v16 deposit
//! goes through the router. On lean anyone can put money into any portfolio with the engine's own
//! deposit, past the router, so that figure would count a deposit as profit.
//!
//! Here the router keeps, beside the record, a snapshot of the account as of its last action
//! through the router: its equity and each leg's basis and the K index of its side. Between two
//! actions, trading moves equity by exactly what the engine's K indices say (a leg's PnL is
//! `basis × ΔK / (POS_SCALE × K_SCALE)`, ADL and liquidation-driven K moves included). So at the next action
//! the equity expected from trading alone is known, and:
//!   - equity above it came from outside trading (an engine deposit, a shield's step): booked as
//!     deposited, never as profit (nothing else raises an account's equity);
//!   - equity below it (a liquidation, which runs through the vault, not the router) is a loss.
//! Fills are bracketed (before and after the trade), so a fill's own costs count as trading.
//! The one approximation is conservative: a deposit and a liquidation loss in the same interval
//! net against each other, which can hide at most the trader's own (fully paid) loss.
//!
//! The record itself is the v16 `Stats` account at the same address (`stats_address(dex,
//! wallet)`), written by the same bookkeeping (`social::record_with`); the snapshot is its own
//! account, `["lean_snap", dex, wallet]`.
use bytemuck::{Pod, Zeroable};
use percolator_vault::lean;

use crate::state::*;
use crate::*;

pub const LEAN_SNAP_MAGIC: u64 = u64::from_le_bytes(*b"PRLSNAP1");
pub const SEED_LEAN_SNAP: &[u8] = b"lean_snap";
/// A difference this small (atoms) between equity and what trading explains is the engine's
/// rounding (gains floored, losses rounded up), not a deposit.
const ROUNDING_ATOMS: i128 = 16;

#[derive(Clone, Copy, Pod, Zeroable)]
#[repr(C)]
pub struct SnapLeg {
    pub market: Pubkey,
    pub basis: u64,
    pub k: u64,
    pub side: u8,
    pub _pad: [u8; 7],
}
#[derive(Clone, Copy, Pod, Zeroable)]
#[repr(C)]
pub struct LeanSnap {
    pub magic: u64,
    pub wallet: Pubkey,
    pub dex: Pubkey,
    pub equity: i64,
    pub count: u8,
    pub bump: u8,
    pub _pad: [u8; 6],
    pub legs: [SnapLeg; lean::MAX_LEGS],
}
pub const LEAN_SNAP_LEN: usize = core::mem::size_of::<LeanSnap>();

pub fn snap_address(program_id: &Pubkey, dex: &Pubkey, wallet: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_LEAN_SNAP, dex.as_ref(), wallet.as_ref()], program_id)
}

fn k_of(m: &lean::MarketView, side: u8) -> u64 {
    if side == lean::SIDE_SHORT { m.k_short } else { m.k_long }
}

/// The account's equity, and what trading alone made of the snapshot's equity by now (see
/// `expected`).
#[inline(never)]
fn equity_and_expected(program_id: &Pubkey, accounts: &[AccountInfo], portfolio: &AccountInfo, snap_ai: &AccountInfo, markets: &[(Pubkey, lean::MarketView)]) -> Result<(i128, i128), ProgramError> {
    let pv = lean::portfolio_view(&portfolio.try_borrow_data()?)?;
    let eq = lean::equity(&pv, markets)?;
    let now = |market: &Pubkey, side: u8| pv.legs.iter().find(|(_, l)| l.market == *market && l.side == side).map_or(0, |(_, l)| l.raw_basis);
    Ok((eq, expected(program_id, accounts, snap_ai, markets, &now)?))
}

/// The account's equity and its legs (every leg's market must be among `markets`).
#[inline(never)]
fn equity_and_legs(portfolio: &AccountInfo, markets: &[(Pubkey, lean::MarketView)]) -> Result<(i128, Box<[SnapLeg; lean::MAX_LEGS]>, u8), ProgramError> {
    let pv = lean::portfolio_view(&portfolio.try_borrow_data()?)?;
    let eq = lean::equity(&pv, markets)?;
    let mut legs = Box::new([SnapLeg::zeroed(); lean::MAX_LEGS]);
    let mut n = 0usize;
    for (_, l) in &pv.legs {
        let m = markets.iter().find(|(k, _)| *k == l.market).map(|(_, m)| m).ok_or(ProgramError::NotEnoughAccountKeys)?;
        legs[n] = SnapLeg { market: l.market, basis: l.raw_basis, k: k_of(m, l.side), side: l.side, _pad: [0; 7] };
        n += 1;
    }
    Ok((eq, legs, n as u8))
}

/// What trading alone made of the snapshot's equity by now: each leg's `basis × ΔK` (gains
/// floored, losses rounded up, as the engine settles them).
///
/// Every fill and withdrawal of an account with a record names it, so between two snapshots a
/// leg changes only by a liquidation (through the vault), which only shrinks it, at a moment the
/// router does not see. So a gain is counted on the smaller of the snapshot's and today's basis
/// and a loss on the larger: the expectation then never exceeds what trading can have made, and
/// a deposit is never hidden behind a gain the account did not hold the position for (a
/// liquidated account is at worst booked a deposit it did not make: a record reads worse, never
/// better).
fn expected(program_id: &Pubkey, accounts: &[AccountInfo], snap_ai: &AccountInfo, markets: &[(Pubkey, lean::MarketView)], basis_now: &dyn Fn(&Pubkey, u8) -> u64) -> Result<i128, ProgramError> {
    let snap: Box<LeanSnap> = Box::new(load(snap_ai, program_id, LEAN_SNAP_MAGIC)?);
    let mut e = snap.equity as i128;
    for l in &snap.legs[..snap.count as usize] {
        if l.basis == 0 {
            continue;
        }
        let Some(m) = markets.iter().find(|(k, _)| *k == l.market).map(|(_, m)| m) else {
            // A market that ended and was closed on the engine is still named, but tells nothing
            // more: without this the wallet could never withdraw again.
            if accounts.iter().any(|a| *a.key == l.market && a.owner != &lean::LEAN_PROGRAM_ID) {
                continue;
            }
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        let now = k_of(m, l.side);
        let s = lean::POS_SCALE as u128 * lean::K_SCALE as u128;
        let held = basis_now(&l.market, l.side);
        if now >= l.k {
            e += (l.basis.min(held) as u128 * (now - l.k) as u128 / s) as i128;
        } else {
            e -= (l.basis.max(held) as u128 * (l.k - now) as u128).div_ceil(s) as i128;
        }
    }
    Ok(e)
}

/// The record and snapshot of `t` among `accounts`, when it has a record: then they are
/// required (unlike v16, where a fill may leave the record out). A trade the snapshot did not
/// see would leave it predicting gains on a position the account no longer holds, and a deposit
/// as large as that phantom gain would then pass for profit.
fn find<'a, 'b>(program_id: &Pubkey, accounts: &'a [AccountInfo<'b>], t: &TraderState) -> Result<Option<(&'a AccountInfo<'b>, &'a AccountInfo<'b>)>, ProgramError> {
    if t.has_stats == 0 || t.sub != 0 {
        return Ok(None);
    }
    let sk = stats_address(program_id, &t.market, &t.wallet).0;
    let nk = snap_address(program_id, &t.market, &t.wallet).0;
    let (Some(stats), Some(snap)) = (accounts.iter().find(|a| *a.key == sk), accounts.iter().find(|a| *a.key == nk)) else {
        return Err(RouterError::BadAccount.into());
    };
    writable(stats)?;
    writable(snap)?;
    Ok(Some((stats, snap)))
}

/// Every lean market among `accounts` (each once).
fn markets_of(accounts: &[AccountInfo]) -> Result<Vec<(Pubkey, lean::MarketView)>, ProgramError> {
    let mut out = Vec::new();
    for a in accounts {
        if a.owner == &lean::LEAN_PROGRAM_ID && a.data_len() == lean::mkt_off::SIZE && !out.iter().any(|(k, _)| k == a.key) {
            out.push((*a.key, lean::market_view(&a.try_borrow_data()?)?));
        }
    }
    Ok(out)
}

/// Before an action through the router: books what raised the account's equity beyond what
/// trading explains since the snapshot as deposited. `accounts`: anything holding the record,
/// the snapshot and the market of every leg (now and in the snapshot).
#[inline(never)]
pub fn before(program_id: &Pubkey, accounts: &[AccountInfo], t: &TraderState, portfolio: &AccountInfo) -> ProgramResult {
    let Some((stats_ai, snap_ai)) = find(program_id, accounts, t)? else { return Ok(()) };
    let markets = markets_of(accounts)?;
    let (eq, exp) = equity_and_expected(program_id, accounts, portfolio, snap_ai, &markets)?;
    let extra = eq - exp;
    if extra > ROUNDING_ATOMS {
        let mut s: Stats = load(stats_ai, program_id, STATS_MAGIC)?;
        s.deposited = s.deposited.saturating_add(u64::try_from(extra).unwrap_or(u64::MAX));
        store(stats_ai, &s)?;
        msg!("record: {} put in outside trading", extra);
    }
    Ok(())
}

/// After the action: books `paid_out` (a withdrawal), the record's profit and day (and the fill,
/// when `traded` is not 0, under `asset`: the lean market's engine id), and takes the new snapshot.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn after(program_id: &Pubkey, accounts: &[AccountInfo], t: &TraderState, portfolio: &AccountInfo, asset: u16, traded: i128, price: u64, paid_out: u64) -> ProgramResult {
    let Some((stats_ai, snap_ai)) = find(program_id, accounts, t)? else { return Ok(()) };
    let markets = markets_of(accounts)?;
    let (eq, legs, count) = equity_and_legs(portfolio, &markets)?;
    if paid_out > 0 {
        let mut s: Stats = load(stats_ai, program_id, STATS_MAGIC)?;
        s.withdrawn = s.withdrawn.saturating_add(paid_out);
        store(stats_ai, &s)?;
    }
    social::record_with(program_id, stats_ai, t, eq, asset, traded, price, 0, 0);
    let mut snap: Box<LeanSnap> = Box::new(load(snap_ai, program_id, LEAN_SNAP_MAGIC)?);
    snap.equity = eq.clamp(i64::MIN as i128, i64::MAX as i128) as i64;
    snap.legs = *legs;
    snap.count = count;
    store(snap_ai, &*snap)
}

/// OpenStats for a lean main account: the record (from its equity now) and its snapshot.
///
/// Accounts: 0 payer [s, w], 1 trader [w], 2 trader wallet, 3 stats [w], 4 dex, 5 portfolio,
/// 6 system program, 7 snapshot [w], then the market of every leg.
#[inline(never)]
pub fn open(program_id: &Pubkey, accounts: &[AccountInfo], t: &mut TraderState) -> ProgramResult {
    let (payer, trader_ai, wallet, stats_ai, dex, portfolio, system, snap_ai) =
        (acc(accounts, 0)?, acc(accounts, 1)?, acc(accounts, 2)?, acc(accounts, 3)?, acc(accounts, 4)?, acc(accounts, 5)?, acc(accounts, 6)?, acc(accounts, 7)?);
    writable(snap_ai)?;
    key_is(dex, &t.market)?;
    key_is(portfolio, &t.portfolio)?;
    let (sk, sbump) = stats_address(program_id, &t.market, wallet.key);
    key_is(stats_ai, &sk)?;
    let (nk, nbump) = snap_address(program_id, &t.market, wallet.key);
    key_is(snap_ai, &nk)?;
    let markets = markets_of(accounts.get(8..).unwrap_or(&[]))?;
    let (eq, legs, count) = equity_and_legs(portfolio, &markets)?;
    create_pda(payer, stats_ai, system, program_id, STATS_LEN, 0, &[SEED_STATS, t.market.as_ref(), wallet.key.as_ref(), &[sbump]])?;
    create_pda(payer, snap_ai, system, program_id, LEAN_SNAP_LEN, 0, &[SEED_LEAN_SNAP, t.market.as_ref(), wallet.key.as_ref(), &[nbump]])?;
    let mut s = Stats::zeroed();
    s.magic = STATS_MAGIC;
    s.wallet = *wallet.key;
    s.market = t.market;
    s.bump = sbump;
    s.start_time = Clock::get()?.unix_timestamp;
    s.start_equity = eq.clamp(i64::MIN as i128, i64::MAX as i128) as i64;
    store(stats_ai, &s)?;
    let mut snap: Box<LeanSnap> = Box::new(LeanSnap::zeroed());
    snap.magic = LEAN_SNAP_MAGIC;
    snap.wallet = *wallet.key;
    snap.dex = t.market;
    snap.equity = s.start_equity;
    snap.legs = *legs;
    snap.count = count;
    snap.bump = nbump;
    store(snap_ai, &*snap)?;
    t.has_stats = 1;
    store(trader_ai, t)
}

/// RefreshRecord for a lean account (anyone): brings the record to the account's value now, as
/// an action would, trading nothing (so a position nobody touches still shows its losses).
///
/// Accounts: 0 trader, 1 portfolio, 2 dex, 3 (unused), 4 stats [w], 5 snapshot [w], then the
/// market of every leg (now and in the snapshot).
#[inline(never)]
pub fn refresh(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let (trader_ai, portfolio, dex) = (acc(accounts, 0)?, acc(accounts, 1)?, acc(accounts, 2)?);
    let t: TraderState = load(trader_ai, program_id, TRADER_MAGIC)?;
    key_is(portfolio, &t.portfolio)?;
    key_is(dex, &t.market)?;
    if t.has_stats == 0 {
        return Err(RouterError::BadAccount.into());
    }
    before(program_id, accounts, &t, portfolio)?;
    after(program_id, accounts, &t, portfolio, 0, 0, 0, 0)
}
