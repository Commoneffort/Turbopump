//! Vaults on the lean v2 engine (Stage 1, 2026-12-05). The v16 vault's job on the new engine:
//! the same depositors, epochs, share pricing, opener cut and work pool, with the engine calls
//! of `crate::lean`. See docs/DECENTRALIZATION-RUNBOOK-2026-12-05.md, "Stage 1".
//!
//! One canonical vault per (dex, feed): `["canon", dex, feed, 0]`, so `vault_seeds!` signs
//! for it unchanged (`VaultState::market` holds the dex, as it holds the market group on v16).
//! It owns, through its own addresses:
//! - its lean market's price: the market's oracle authority is `["lean_oracle", vault]`, fixed
//!   at creation forever. Only the router moves it (`LeanPushMark`, the median a fill is priced
//!   at), and anyone keeps a quiet market alive with the latest median (`LeanHeartbeat`): lean
//!   lets anyone wind down a market whose price is older than its `max_staleness`.
//! - its trading account: a lean portfolio owned by `["lean_lp", vault]`. It trades only through
//!   `LeanTrade`, which the router calls with the trader's side signed by the router.
//! - the market's fee rewards: `reward_recipient` is the vault; `LeanHarvest` collects them and
//!   gives `LEAN_BACKSTOP_BPS` of them to the market's bad-debt buffer (owned by no one).
//!
//! - the market's liquidations: of a trader under maintenance the vault takes over as much as
//!   makes its margin whole again (`LeanLiquidate`, anyone, paid the engine's liquidation fee)
//!   through a second portfolio (the engine's takeover joins the trader's side, so the LP itself
//!   cannot take it), then nets it against the LP in the same instruction.
//!
//! Nobody sets the funding: the engine charges it from the premium of trade prices over the mark.
//! Nobody can take a market's insurance or bad-debt buffer out: neither has a key.
//!
//! Instructions: 50 OpenLeanVault, 51 LeanPushMark, 52 LeanHeartbeat, 53 LeanTrade,
//! 54 LeanRollEpoch, 55 LeanHarvest, 56 LeanRequireFlat, 57 LeanTopUp, 58 LeanLiquidate.
use solana_program::{msg, program_error::ProgramError};

use super::*;
use crate::{lean, reporter};

pub const TAG_OPEN_LEAN_VAULT: u8 = 50;
pub const TAG_LEAN_PUSH_MARK: u8 = 51;
pub const TAG_LEAN_HEARTBEAT: u8 = 52;
pub const TAG_LEAN_TRADE: u8 = 53;
pub const TAG_LEAN_ROLL_EPOCH: u8 = 54;
pub const TAG_LEAN_HARVEST: u8 = 55;
pub const TAG_LEAN_REQUIRE_FLAT: u8 = 56;
pub const TAG_LEAN_TOP_UP: u8 = 57;
pub const TAG_LEAN_LIQUIDATE: u8 = 58;

pub const SEED_LEAN_LP: &[u8] = b"lean_lp";
pub const SEED_LEAN_ORACLE: &[u8] = b"lean_oracle";
pub const SEED_LEAN_PORTFOLIO: &[u8] = b"lean_pfl";
pub const SEED_LEAN_LIQ: &[u8] = b"lean_liq";
pub const SEED_LEAN_LIQ_PORTFOLIO: &[u8] = b"lean_liqp";

/// Lean trade fee (bps, charged to both sides by the engine).
pub const LEAN_TRADE_FEE_BPS: u64 = 5;
/// Share of the harvested trade fees `LeanHarvest` gives to the market's bad-debt buffer (the
/// engine pays every fee to the vault since percolator-lean 05ee246). The buffer has no
/// withdraw authority: owned by no one, it only ever absorbs bad debt, as the 20% of fees the
/// market's insurance kept before. A loss that empties it winds the market down, so it is kept
/// funded from the first harvest on.
pub const LEAN_BACKSTOP_BPS: u64 = 2_000;
/// A market without a price for this long (24 hours) may be wound down by anyone, at its last
/// price. Long enough that an outage of every keeper for some hours does not end a market, short
/// enough that nobody's money waits long if its reporters are gone for good. What needs a current
/// price is held to `PRICE_MAX_AGE_SLOTS` by the router, not to this.
pub const LEAN_MAX_STALENESS: u64 = 216_000;
/// How long after its last price an ending market's vault waits for the end before it pays its
/// leavers without it (7 days).
pub const ENDING_MAX_SLOTS: u64 = 1_512_000;
/// The oldest price (6 minutes) at which money leaves an account with a position open, or a
/// position grows, through our programs. The engine itself would take any price up to the market's
/// `max_staleness`: whoever saw the price move could leave at the old one.
pub const PRICE_MAX_AGE_SLOTS: u64 = 900;
/// Anyone may refresh a price this old (1 minute) with the reporters' median (`LeanHeartbeat`).
pub const HEARTBEAT_AGE_SLOTS: u64 = 150;
/// The engine's funding: the premium of trade prices over the mark, at most this much per 8 hours...
pub const LEAN_FUNDING_MAX_8H_BPS: u16 = 10;
/// ...a full premium fading to nothing in this time (4 hours) without trades. So moving the premium
/// with trades between two own accounts costs more in fees than it can earn.
pub const LEAN_FUNDING_FADE_SLOTS: u16 = 36_000;
/// Smallest maintenance requirement of a leg (0.1 USDC): the engine refuses 0 (dust griefing).
pub const LEAN_MIN_MM: u64 = 100_000;
/// A report is current enough to price a market for this many slots.
pub const REPORT_MAX_AGE_SLOTS: u64 = 10;

/// The engine margins of a tier: (initial, maintenance, liquidation fee), bps. They are the
/// router's own tier levels (`tier_levels`: 5%/3.5% majors, 10%/6% default, 20%/12% stocks): on
/// lean the engine's maintenance margin is the liquidation level, and anyone may liquidate there
/// (`LeanLiquidate`), with no router in between.
pub fn tier_margins(tier: u8) -> (u64, u64, u64) {
    match tier {
        crate::feeds::TIER_MAJOR => (500, 350, 50),
        crate::feeds::TIER_STOCK => (2_000, 1_200, 100),
        _ => (1_000, 600, 100),
    }
}

/// What a portfolio could withdraw as of its last refresh: free money, as far as money without open
/// gains stays over its initial margin (the engine's rule).
fn withdrawable(pv: &lean::PortfolioView) -> u64 {
    pv.collateral().saturating_sub(pv.total_im).min(pv.capital)
}

/// The immutable birth parameters of a vault's lean market, listed at `price`; `opener` gets the
/// account's rent back if the market is ever closed.
pub fn market_params(tier: u8, price: u64, vault: &Pubkey, opener: &Pubkey) -> lean::MarketParams {
    let (im, mm, liq) = tier_margins(tier);
    // The notional cap: max_oi × price ≤ the engine's per-market cap.
    let max_oi = ((lean::MAX_MKT_NOTIONAL as u128 * lean::POS_SCALE as u128) / price.max(1) as u128).min(lean::MAX_OI as u128) as u64;
    lean::MarketParams {
        im_bps: im,
        mm_bps: mm,
        liq_fee_bps: liq,
        trade_fee_bps: LEAN_TRADE_FEE_BPS,
        max_move_bps: lean::MarketParams::envelope_max_move(im, mm, liq, 1_500),
        max_oi,
        max_staleness: LEAN_MAX_STALENESS,
        min_mm: LEAN_MIN_MM,
        reward_recipient: *vault,
        funding_cfg: lean::MarketView::funding_cfg(LEAN_FUNDING_MAX_8H_BPS, LEAN_FUNDING_FADE_SLOTS),
        // No paying winners from insurance ahead of the losers' realized money (the market's
        // insurance gets nothing from fees anymore; any donation simply stays).
        max_front_bps: 0,
        insurance_auth: Pubkey::default(),
        buffer_auth: Pubkey::default(),
        rent_to: *opener,
    }
}

pub fn lean_vault_address(program_id: &Pubkey, dex: &Pubkey, feed: &[u8; 32]) -> (Pubkey, u8) {
    state::canonical_vault_address(program_id, dex, feed)
}
pub fn lp_owner_address(program_id: &Pubkey, vault: &Pubkey) -> (Pubkey, u8) {
    child_address(program_id, SEED_LEAN_LP, vault)
}
pub fn oracle_address(program_id: &Pubkey, vault: &Pubkey) -> (Pubkey, u8) {
    child_address(program_id, SEED_LEAN_ORACLE, vault)
}
pub fn lp_portfolio_address(program_id: &Pubkey, vault: &Pubkey) -> (Pubkey, u8) {
    child_address(program_id, SEED_LEAN_PORTFOLIO, vault)
}
pub fn liq_owner_address(program_id: &Pubkey, vault: &Pubkey) -> (Pubkey, u8) {
    child_address(program_id, SEED_LEAN_LIQ, vault)
}
pub fn liq_portfolio_address(program_id: &Pubkey, vault: &Pubkey) -> (Pubkey, u8) {
    child_address(program_id, SEED_LEAN_LIQ_PORTFOLIO, vault)
}

/// Whether a market's price moves only as our vaults' do (from the reporters' median): its price
/// authority is this program's oracle address of the vault its rewards go to. Anyone may open a
/// market of their own on the same dex, with a price key they hold.
#[inline(never)]
pub fn is_a_vaults_market(program_id: &Pubkey, m: &lean::MarketView) -> bool {
    m.oracle_auth == oracle_address(program_id, &m.reward_recipient).0
}

fn engine_is(ai: &AccountInfo) -> Result<(), VaultError> {
    key_is(ai, &lean::LEAN_PROGRAM_ID)
}

/// The router's current median for `feed` from its report account, if posted in the last
/// `REPORT_MAX_AGE_SLOTS` slots.
fn current_median(report: &AccountInfo, feed: &[u8; 32], now: u64) -> Result<u64, ProgramError> {
    if report.owner != &crate::ROUTER_PROGRAM_ID || *report.key != reporter::report_address(feed).0 {
        return Err(VaultError::BadOracle.into());
    }
    let d = report.try_borrow_data()?;
    let p = reporter::decode(&d)?;
    let (slot, _) = reporter::posted_slots(&d);
    if p.price <= 0 || now > slot.saturating_add(REPORT_MAX_AGE_SLOTS) {
        msg!("report from slot {} is not current (now {})", slot, now);
        return Err(VaultError::BadOracle.into());
    }
    Ok(p.price as u64)
}

/// The vault's lean market and LP portfolio as the engine has them now.
fn lean_views(market: &AccountInfo, lp: &AccountInfo) -> Result<(lean::MarketView, lean::PortfolioView), ProgramError> {
    let m = lean::market_view(&market.try_borrow_data()?)?;
    let p = lean::portfolio_view(&lp.try_borrow_data()?)?;
    Ok((m, p))
}

/// OpenLeanVault: the canonical vault of `feed` on `dex`, with its lean market (margins from the
/// feed's tier; it gets its first price from the first push or heartbeat, in a later slot) and its LP portfolio. Anyone may open
/// one for a listable feed, paying the same burned fee as a v16 market.
///
/// Accounts: 0 payer [s,w], 1 vault [w], 2 dex [w], 3 collateral mint, 4 share mint [w],
/// 5 buffer [w], 6 share escrow [w], 7 lean market [s, w] (allocated `lean::mkt_off::SIZE`, owned by
/// the engine, empty), 8 LP portfolio [w] (`["lean_pfl", vault]`), 9 LP owner, 10 oracle
/// authority, 11 the router's report for `feed`, 12 lean engine, 13 this program, 14 token
/// program, 15 system program, 16 incinerator [w], 17 liquidation portfolio [w]
/// (`["lean_liqp", vault]`), 18 its owner (`["lean_liq", vault]`). Data: feed [32].
pub fn open_lean_vault(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let feed: [u8; 32] = data.get(..32).ok_or(VaultError::InvalidInstruction)?.try_into().unwrap();
    let payer = acc(accounts, 0)?;
    let vault_ai = acc(accounts, 1)?;
    let dex = acc(accounts, 2)?;
    let collateral_mint = acc(accounts, 3)?;
    let share_mint = acc(accounts, 4)?;
    let buffer = acc(accounts, 5)?;
    let escrow = acc(accounts, 6)?;
    let market = acc(accounts, 7)?;
    let lp = acc(accounts, 8)?;
    let lp_owner = acc(accounts, 9)?;
    let oracle = acc(accounts, 10)?;
    let report = acc(accounts, 11)?;
    let engine = acc(accounts, 12)?;
    let this_program = acc(accounts, 13)?;
    let token = acc(accounts, 14)?;
    let system = acc(accounts, 15)?;
    let burn = acc(accounts, 16)?;
    let liq = acc(accounts, 17)?;
    let liq_owner = acc(accounts, 18)?;
    signer(payer)?;
    for w in [payer, vault_ai, dex, share_mint, buffer, escrow, market, lp, burn, liq] {
        writable(w)?;
    }
    engine_is(engine)?;
    key_is(token, &spl_token::ID)?;
    key_is(this_program, program_id)?;
    key_is(system, &system_program::ID)?;
    key_is(burn, &BURN)?;
    if !crate::feeds::listable(&feed) {
        return Err(VaultError::FeedNotListable.into());
    }
    // The dex: a lean dex whose collateral is `collateral_mint`.
    lean::expect(dex, lean::MAGIC_DEX, lean::dex_off::SIZE)?;
    {
        let d = dex.try_borrow_data()?;
        if d[lean::dex_off::QUOTE_MINT..lean::dex_off::QUOTE_MINT + 32] != collateral_mint.key.to_bytes() {
            return Err(VaultError::BadAccount.into());
        }
    }
    if collateral_mint.owner != &spl_token::ID {
        return Err(VaultError::BadAccount.into());
    }
    let collateral_decimals = Mint::unpack(&collateral_mint.try_borrow_data()?).map_err(|_| VaultError::BadAccount)?.decimals;
    let share_decimals = collateral_decimals.checked_add(3).ok_or(VaultError::InvalidParams)?;

    let now = Clock::get()?.slot;
    let price = current_median(report, &feed, now)?;
    let (vault_key, vault_bump) = lean_vault_address(program_id, dex.key, &feed);
    key_is(vault_ai, &vault_key)?;
    let (mint_key, mint_bump) = child_address(program_id, SEED_SHARES, &vault_key);
    let (buffer_key, buffer_bump) = child_address(program_id, SEED_BUFFER, &vault_key);
    let (escrow_key, escrow_bump) = child_address(program_id, SEED_ESCROW, &vault_key);
    let (lp_key, lp_bump) = lp_portfolio_address(program_id, &vault_key);
    let (lp_owner_key, lp_owner_bump) = lp_owner_address(program_id, &vault_key);
    let (oracle_key, oracle_bump) = oracle_address(program_id, &vault_key);
    key_is(share_mint, &mint_key)?;
    key_is(buffer, &buffer_key)?;
    key_is(escrow, &escrow_key)?;
    key_is(lp, &lp_key)?;
    key_is(lp_owner, &lp_owner_key)?;
    key_is(oracle, &oracle_key)?;
    let (liq_key, liq_bump) = liq_portfolio_address(program_id, &vault_key);
    let (liq_owner_key, liq_owner_bump) = liq_owner_address(program_id, &vault_key);
    key_is(liq, &liq_key)?;
    key_is(liq_owner, &liq_owner_key)?;

    invoke(&system_instruction::transfer(payer.key, burn.key, OPEN_MARKET_FEE_LAMPORTS), &[payer.clone(), burn.clone(), system.clone()])?;
    let zero = 0u64.to_le_bytes();
    let vault_signer: &[&[u8]] = &[SEED_CANONICAL, dex.key.as_ref(), &feed, &zero, &[vault_bump]];
    create_pda_account(payer, vault_ai, system, program_id, state::LEAN_VAULT_ACCOUNT_LEN, vault_signer)?;
    create_pda_account(payer, share_mint, system, &spl_token::ID, Mint::LEN, &[SEED_SHARES, vault_key.as_ref(), &[mint_bump]])?;
    invoke(&spl_token::instruction::initialize_mint2(&spl_token::ID, &mint_key, &vault_key, None, share_decimals)?, &[share_mint.clone()])?;
    create_pda_account(payer, buffer, system, &spl_token::ID, TokenAccount::LEN, &[SEED_BUFFER, vault_key.as_ref(), &[buffer_bump]])?;
    invoke(&spl_token::instruction::initialize_account3(&spl_token::ID, &buffer_key, collateral_mint.key, &vault_key)?, &[buffer.clone(), collateral_mint.clone()])?;
    create_pda_account(payer, escrow, system, &spl_token::ID, TokenAccount::LEN, &[SEED_ESCROW, vault_key.as_ref(), &[escrow_bump]])?;
    invoke(&spl_token::instruction::initialize_account3(&spl_token::ID, &escrow_key, &mint_key, &vault_key)?, &[escrow.clone(), share_mint.clone()])?;

    // The market: oracle authority = this vault's oracle address, rewards to the vault.
    let tier = crate::feeds::tier_of_feed(&feed);
    let params = market_params(tier, price, &vault_key, payer.key);
    invoke(
        &lean::create_market(dex.key, market.key, collateral_mint.key, &oracle_key, &params),
        &[dex.clone(), market.clone(), collateral_mint.clone(), oracle.clone(), engine.clone()],
    )?;
    let mv = lean::market_view(&market.try_borrow_data()?)?;
    // The LP portfolio, owned by the vault's LP address.
    create_pda_account(payer, lp, system, &lean::LEAN_PROGRAM_ID, lean::pfl_off::SIZE, &[SEED_LEAN_PORTFOLIO, vault_key.as_ref(), &[lp_bump]])?;
    invoke_signed(
        &lean::init_portfolio(dex.key, lp.key, &lp_owner_key),
        &[dex.clone(), lp.clone(), lp_owner.clone(), engine.clone()],
        &[&[SEED_LEAN_LP, vault_key.as_ref(), &[lp_owner_bump]], &[SEED_LEAN_PORTFOLIO, vault_key.as_ref(), &[lp_bump]]],
    )?;
    create_pda_account(payer, liq, system, &lean::LEAN_PROGRAM_ID, lean::pfl_off::SIZE, &[SEED_LEAN_LIQ_PORTFOLIO, vault_key.as_ref(), &[liq_bump]])?;
    invoke_signed(
        &lean::init_portfolio(dex.key, liq.key, &liq_owner_key),
        &[dex.clone(), liq.clone(), liq_owner.clone(), engine.clone()],
        &[&[SEED_LEAN_LIQ, vault_key.as_ref(), &[liq_owner_bump]], &[SEED_LEAN_LIQ_PORTFOLIO, vault_key.as_ref(), &[liq_bump]]],
    )?;

    let p = InitParams::canonical(feed, 0, 0);
    let v = VaultState {
        magic: VAULT_MAGIC,
        version: 1,
        status: STATUS_ACTIVE,
        vault_bump,
        portfolio_bump: lp_bump,
        share_mint_bump: mint_bump,
        buffer_bump,
        escrow_bump,
        share_decimals,
        market: *dex.key,
        creator: *payer.key,
        seed: 0,
        collateral_mint: *collateral_mint.key,
        share_mint: mint_key,
        buffer: buffer_key,
        share_escrow: escrow_key,
        lp_portfolio: lp_key,
        matcher_delegate: *market.key,
        portfolio_id: 0,
        asset_index: 0,
        spread_bps: p.spread_bps,
        unwind_spread_bps: 0,
        trade_fee_cap_bps: 0,
        backing_fee_cap_bps: 0,
        position_nav_bps: p.position_nav_bps,
        fill_nav_bps: p.fill_nav_bps,
        armed_closing: 0,
        armed_dial: 0,
        max_fill_abs: p.max_fill_abs,
        max_inventory_abs: p.max_inventory_abs,
        epoch_len_slots: p.epoch_len_slots,
        matcher_ttl_slots: 0,
        mode: MODE_OPERATE,
        oracle_leg_count: 1,
        oracle_leg_flags: 0,
        oracle_invert: 0,
        oracle_unit_scale: 0,
        oracle_conf_filter_bps: 0,
        vault_kind: KIND_CANONICAL,
        needs_flat: 0,
        requests_frozen_until: 0,
        oracle_max_staleness_secs: p.oracle_max_staleness_secs,
        oracle_soft_stale_slots: 0,
        oracle_ewma_halflife_slots: 0,
        armed_nav: 0,
        oracle_feeds: p.oracle_feeds,
        insurance_floor: 0,
        listing_fee_max: 0,
        asset_market_id: mv.market_id,
        inventory: 0,
        epoch: 0,
        epoch_start_slot: now,
        pending_deposit_assets: 0,
        pending_withdraw_shares: 0,
        reserved_assets: 0,
        last_nav: 0,
        created_slot: now,
        total_fills: 0,
        total_fees_harvested: 0,
        opener_fees_owed: 0,
        opener_fees_total: 0,
        listed_slot: now,
        armed_size: 0,
        armed_slot: 0,
        flat_required_slot: 0,
    };
    state::store_vault(vault_ai, &v)?;
    state::store_lean_ext(
        vault_ai,
        &state::LeanExt {
            magic: state::LEAN_EXT_MAGIC,
            market: *market.key,
            receipt: Pubkey::default(),
            tier,
            lp_owner_bump,
            oracle_bump,
            portfolio_bump: lp_bump,
            receipt_bump: 0,
            liq_owner_bump,
            liq_portfolio_bump: liq_bump,
            _pad: [0; 1],
            market_id: mv.market_id,
            lp_at_roll: 0,
            _reserved: [0; 56],
        },
    )
}

/// Loads an active lean vault and checks its market account.
fn active_lean(program_id: &Pubkey, vault_ai: &AccountInfo, market: &AccountInfo) -> Result<(VaultState, state::LeanExt), ProgramError> {
    let (v, x) = state::load_lean_vault(vault_ai, program_id)?;
    if v.status != STATUS_ACTIVE {
        return Err(VaultError::NotActive.into());
    }
    key_is(market, &x.market)?;
    if !is_the_market(market, &v, &x) {
        return Err(VaultError::BadAccount.into());
    }
    Ok((v, x))
}

/// Whether the vault's market still exists on the engine. Once it is resolved and empty anyone may
/// close it (the engine's op 26 deletes the account), and its address may then hold a market that is
/// not the vault's.
#[inline(never)]
fn is_the_market(market: &AccountInfo, v: &VaultState, x: &state::LeanExt) -> bool {
    lean::is_lean_market(market) && market.try_borrow_data().is_ok_and(|d| lean::market_view(&d).is_ok_and(|m| m.dex == v.market && m.market_id == x.market_id))
}

/// The vault's value for its limits: at the last roll, less what its LP lost on the engine since.
/// (A vault not rolled since that was recorded: its equity there now, scaled up by the share kept in
/// cash, as `live_nav` does on v16.)
#[inline(never)]
fn limit_nav(v: &VaultState, x: &state::LeanExt, m: &lean::MarketView, lp: &lean::PortfolioView, market: &Pubkey) -> u64 {
    let equity = lp_equity(lp, market, Some(m));
    if x.lp_at_roll == 0 {
        return v.last_nav.min(u64::try_from(equity as u128 * 10_000 / (10_000 - RESERVE_BPS as u128)).unwrap_or(u64::MAX));
    }
    v.last_nav.saturating_sub({ x.lp_at_roll }.saturating_sub(equity))
}
fn lp_equity(lp: &lean::PortfolioView, market: &Pubkey, m: Option<&lean::MarketView>) -> u64 {
    let pnl = m.and_then(|m| lp.leg(market).map(|l| lean::leg_pnl(l, m))).unwrap_or(0);
    u64::try_from((lp.collateral() as i128 + pnl).max(0)).unwrap_or(u64::MAX)
}
/// At the end of a roll: the LP's equity now (`LeanExt::lp_at_roll`).
#[inline(never)]
fn remember_lp(vault_ai: &AccountInfo, market: &AccountInfo, v: &VaultState, mut x: state::LeanExt, lp: &AccountInfo) -> ProgramResult {
    let pv = lean::portfolio_view(&lp.try_borrow_data()?)?;
    let m = if is_the_market(market, v, &x) { Some(lean::market_view(&market.try_borrow_data()?)?) } else { None };
    x.lp_at_roll = lp_equity(&pv, market.key, m.as_ref());
    state::store_lean_ext(vault_ai, &x)
}

/// Pushes `price`, the vault's oracle address signing.
fn push<'a>(vault_key: &Pubkey, x: &state::LeanExt, market: &AccountInfo<'a>, oracle: &AccountInfo<'a>, engine: &AccountInfo<'a>, price: u64) -> ProgramResult {
    invoke_signed(
        &lean::update_oracle(market.key, oracle.key, price),
        &[market.clone(), oracle.clone(), engine.clone()],
        &[&[SEED_LEAN_ORACLE, vault_key.as_ref(), &[x.oracle_bump]]],
    )
}

/// Settles a whole portfolio at its markets' prices (every one among `accounts`).
pub fn refresh<'a>(dex: &AccountInfo<'a>, portfolio: &AccountInfo<'a>, engine: &AccountInfo<'a>, accounts: &[AccountInfo<'a>]) -> ProgramResult {
    let markets = lean::portfolio_view(&portfolio.try_borrow_data()?)?.leg_markets();
    if markets.is_empty() {
        return Ok(());
    }
    let mut infos = vec![dex.clone(), portfolio.clone(), engine.clone()];
    push_markets(&mut infos, &markets, accounts)?;
    invoke(&lean::refresh(dex.key, portfolio.key, &markets), &infos)
}
/// Adds the account of each of `markets` to `infos`.
pub fn push_markets<'a>(infos: &mut Vec<AccountInfo<'a>>, markets: &[Pubkey], accounts: &[AccountInfo<'a>]) -> ProgramResult {
    for k in markets {
        infos.push(accounts.iter().find(|a| a.key == k).ok_or(ProgramError::NotEnoughAccountKeys)?.clone());
    }
    Ok(())
}

/// LeanPushMark: the router sets the market's price (the median a queued trade is priced at).
/// The engine moves its mark there at most `max_move_bps` a slot (all at once with no open
/// interest), once per slot.
///
/// Accounts: 0 router authority [s], 1 vault, 2 lean market [w], 3 oracle authority, 4 engine.
/// Data: price (u64, e6).
pub fn lean_push_mark(program_id: &Pubkey, accounts: &[AccountInfo], price: u64) -> ProgramResult {
    let router = acc(accounts, 0)?;
    let vault_ai = acc(accounts, 1)?;
    let market = acc(accounts, 2)?;
    let oracle = acc(accounts, 3)?;
    let engine = acc(accounts, 4)?;
    router_signed(router)?;
    writable(market)?;
    engine_is(engine)?;
    let (_, x) = active_lean(program_id, vault_ai, market)?;
    key_is(oracle, &oracle_address(program_id, vault_ai.key).0)?;
    push(vault_ai.key, &x, market, oracle, engine, price)
}

/// LeanHeartbeat: anyone refreshes a market's price with the reporters' current median (one step
/// toward it, as far as the engine's clamp allows), once the price is `HEARTBEAT_AGE_SLOTS` old (so
/// it hardly competes with the router's pushes) or when the market has none yet. So a trader never
/// waits for a keeper to withdraw.
///
/// Accounts: 0 vault, 1 lean market [w], 2 oracle authority, 3 the router's report, 4 engine.
pub fn lean_heartbeat(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let vault_ai = acc(accounts, 0)?;
    let market = acc(accounts, 1)?;
    let oracle = acc(accounts, 2)?;
    let report = acc(accounts, 3)?;
    let engine = acc(accounts, 4)?;
    writable(market)?;
    engine_is(engine)?;
    let (v, x) = active_lean(program_id, vault_ai, market)?;
    key_is(oracle, &oracle_address(program_id, vault_ai.key).0)?;
    let now = Clock::get()?.slot;
    let m = lean::market_view(&market.try_borrow_data()?)?;
    if m.mark != 0 && now < m.last_oracle_slot.saturating_add(HEARTBEAT_AGE_SLOTS) {
        return Err(VaultError::InvalidParams.into());
    }
    let price = current_median(report, &v.oracle_feeds[0], now)?;
    // One step toward it (the engine refuses a larger move; the next heartbeat goes on).
    push(vault_ai.key, &x, market, oracle, engine, m.next_step(now, price))
}

/// LeanTrade: the router fills a trader against the vault at the market's mark plus the vault's
/// spread, the trader's side signed by the router, the vault's by its LP address. The vault
/// holds every fill to its own limits (fill and position size against its value, the router's
/// risk dial on new exposure), whatever the router asked.
///
/// Accounts: 0 router authority [s], 1 vault [w], 2 dex, 3 lean market [w], 4 trader
/// portfolio [w], 5 trader portfolio owner [s], 6 LP portfolio [w], 7 LP owner, 8 engine, then
/// the markets of the trader's other legs [w] (the trader's account up to date in them:
/// the engine checks margin across every leg).
/// Data: size (i128, the trader's side: + buys), dial (u8), closing (u8: the fill only reduces
/// the trader's own position), and optionally tolerant (u8 = 1: a fill over the vault's limits
/// is cut to what fits, and one that fits nothing trades nothing, instead of failing), and
/// optionally u8 = 1: at the mark itself, no spread (the router's `LeanUnwind`).
pub fn lean_trade(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let size = i128::from_le_bytes(data.get(..16).ok_or(VaultError::InvalidInstruction)?.try_into().unwrap());
    let dial = *data.get(16).ok_or(VaultError::InvalidInstruction)?;
    let closing = *data.get(17).ok_or(VaultError::InvalidInstruction)? == 1;
    let tolerant = data.get(18) == Some(&1);
    let router = acc(accounts, 0)?;
    let vault_ai = acc(accounts, 1)?;
    let dex = acc(accounts, 2)?;
    let market = acc(accounts, 3)?;
    let trader = acc(accounts, 4)?;
    let trader_owner = acc(accounts, 5)?;
    let lp = acc(accounts, 6)?;
    let lp_owner = acc(accounts, 7)?;
    let engine = acc(accounts, 8)?;
    router_signed(router)?;
    for w in [vault_ai, market, trader, lp] {
        writable(w)?;
    }
    engine_is(engine)?;
    let (mut v, x) = active_lean(program_id, vault_ai, market)?;
    key_is(dex, &v.market)?;
    key_is(lp, &v.lp_portfolio)?;
    key_is(lp_owner, &lp_owner_address(program_id, vault_ai.key).0)?;
    if size == 0 || size.unsigned_abs() > u64::MAX as u128 {
        return Err(VaultError::InvalidParams.into());
    }
    let (m, pv) = lean_views(market, lp)?;
    let before = pv.leg(market.key).map_or(0, |l| lean::leg_size(l, &m));
    let mut size = size;
    let mut after = before.checked_sub(size).ok_or(VaultError::Overflow)?;
    // The vault's limits (as the v16 matcher's): a fill that grows its position is capped by
    // its value, less the fuller it is and divided by the dial.
    let grows = after.unsigned_abs() > before.unsigned_abs();
    // A vault that must get flat for its leavers (`LeanRequireFlat`) only takes fills that shrink
    // its position.
    if grows && v.needs_flat == 1 {
        return Err(VaultError::NotFlat.into());
    }
    if grows {
        let (max_fill, limit) = math::fill_caps(
            limit_nav(&v, &x, &m, &pv, market.key),
            math::dialed(v.position_nav_bps, dial),
            math::dialed(v.fill_nav_bps, dial),
            m.mark,
            before,
            if size > 0 { -1 } else { 1 },
            closing,
        );
        if size.unsigned_abs() > max_fill || after.unsigned_abs() > limit {
            if !tolerant {
                return Err(VaultError::FillTooLarge.into());
            }
            // What fits: the part that only shrinks the vault's position, plus growth up to both
            // limits.
            let shrink = if (before > 0) == (size < 0) || before == 0 { 0 } else { before.unsigned_abs().min(size.unsigned_abs()) };
            let room = limit.saturating_sub(before.unsigned_abs().saturating_sub(shrink));
            let fits = (shrink + max_fill.min(room)).min(size.unsigned_abs());
            if fits == 0 {
                msg!("fill over the vault's limits: nothing traded");
                return Ok(());
            }
            size = if size > 0 { fits as i128 } else { -(fits as i128) };
            after = before - size;
        }
    }
    let buys = size > 0;
    let at_the_mark = data.get(19) == Some(&1);
    // The side fee: a fill that makes the vault's position bigger pays `SIDE_FEE_BPS` more spread
    // (as v16's router ledger charged it on the growing part; the vault keeps it in the price).
    let grows_now = after.unsigned_abs() > before.unsigned_abs();
    lean::expect(trader, lean::MAGIC_PORTFOLIO, lean::pfl_off::SIZE)?;
    let tv = lean::portfolio_view(&trader.try_borrow_data()?)?;
    let exec = if at_the_mark || closes_at_the_mark(&tv, market.key, &m, size, v.spread_bps) {
        m.mark
    } else {
        math::quote_price(m.mark, buys, v.spread_bps.saturating_add(if grows_now { math::SIDE_FEE_BPS } else { 0 }))?
    };
    let (buyer, buyer_owner, seller, seller_owner) =
        if buys { (trader.key, trader_owner.key, lp.key, lp_owner.key) } else { (lp.key, lp_owner.key, trader.key, trader_owner.key) };
    let markets = lean::markets_of(&[&tv, &pv], Some((m.market_id, *market.key)));
    let mut infos = vec![dex.clone(), trader.clone(), trader_owner.clone(), lp.clone(), lp_owner.clone(), engine.clone()];
    push_markets(&mut infos, &markets, accounts)?;
    invoke_signed(
        &lean::trade(dex.key, market.key, buyer, buyer_owner, seller, seller_owner, size.unsigned_abs() as u64, exec, (false, false), &markets),
        &infos,
        &[&[SEED_LEAN_LP, vault_ai.key.as_ref(), &[x.lp_owner_bump]]],
    )?;
    v.inventory = after;
    v.total_fills = v.total_fills.saturating_add(1);
    state::store_vault(vault_ai, &v)
}

/// Whether a trader's trade of `size` only shrinks its position and it could not pay the spread for
/// it: then it trades at the mark, where the engine lets everybody out. (Who pays anything needs
/// every margin lock full and the money for it.)
fn closes_at_the_mark(tv: &lean::PortfolioView, market: &Pubkey, m: &lean::MarketView, size: i128, spread_bps: u16) -> bool {
    let Some(l) = tv.leg(market) else { return false };
    let held = lean::leg_size(l, m);
    if held == 0 || (held > 0) == (size > 0) || size.unsigned_abs() > held.unsigned_abs() {
        return false;
    }
    let due = l.pos_pnl as i128 - lean::leg_pnl(l, m);
    let free = tv.capital as i128 - due.max(0);
    // What the close surely frees of the lock: all of it, or nothing certain (a rest keeps at least
    // the market's smallest margin).
    let freed = if size.unsigned_abs() == held.unsigned_abs() {
        l.locked_mm
    } else {
        ((l.locked_mm as u128 * size.unsigned_abs() / held.unsigned_abs()) as u64).min(l.locked_mm.saturating_sub(m.min_mm))
    };
    let cost = (size.unsigned_abs() * m.mark as u128 / lean::POS_SCALE as u128 * (spread_bps as u128 + math::SIDE_FEE_BPS as u128)).div_ceil(10_000) as i128 + 2;
    tv.total_locked_mm < tv.total_mm || free < 0 || free + (freed as i128) < cost
}

/// The part of `fees` (claimed from the engine) that goes to the market's bad-debt buffer: nothing
/// once the market is resolved (it has no more losses to cover, and the engine takes no more in).
pub fn backstop_part(fees: u64, status: u8) -> u64 {
    if status == lean::STATUS_RESOLVED {
        return 0;
    }
    (fees as u128 * LEAN_BACKSTOP_BPS as u128 / 10_000) as u64
}

/// LeanHarvest: collects the fee rewards the market accrued to the vault into its buffer, gives
/// `LEAN_BACKSTOP_BPS` of them to the market's bad-debt buffer, and sets aside the opener's cut and the work pool's part as `HarvestFees` does. Anyone may call it.
///
/// Accounts: 0 vault [w], 1 dex, 2 lean market [w], 3 buffer [w], 4 dex token vault [w],
/// 5 collateral mint, 6 engine, 7 token program, 8 work pool [w].
pub fn lean_harvest(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let vault_ai = acc(accounts, 0)?;
    let dex = acc(accounts, 1)?;
    let market = acc(accounts, 2)?;
    let buffer = acc(accounts, 3)?;
    let dex_vault = acc(accounts, 4)?;
    let mint = acc(accounts, 5)?;
    let engine = acc(accounts, 6)?;
    let token = acc(accounts, 7)?;
    for w in [vault_ai, market, buffer, dex_vault] {
        writable(w)?;
    }
    engine_is(engine)?;
    key_is(token, &spl_token::ID)?;
    let (mut v, x) = state::load_lean_vault(vault_ai, program_id)?;
    if v.status != STATUS_ACTIVE && v.status != STATUS_TERMINAL {
        return Err(VaultError::NotActive.into());
    }
    key_is(market, &x.market)?;
    key_is(dex, &v.market)?;
    key_is(dex_vault, &lean::dex_vault(dex.key).0)?;
    key_is(mint, &v.collateral_mint)?;
    check_vault_token_account(buffer, &v.buffer, &v.collateral_mint, vault_ai.key)?;
    if !is_the_market(market, &v, &x) {
        return Err(VaultError::NothingToHarvest.into());
    }
    let (accrued, status) = {
        let m = lean::market_view(&market.try_borrow_data()?)?;
        (m.reward_accrued, m.status)
    };
    if accrued == 0 {
        return Err(VaultError::NothingToHarvest.into());
    }
    let before = token_amount(buffer)?;
    let bump = v.vault_bump;
    invoke_signed(
        &lean::claim_reward(dex.key, mint.key, market.key, vault_ai.key, buffer.key, 0),
        &[dex.clone(), market.clone(), vault_ai.clone(), buffer.clone(), mint.clone(), dex_vault.clone(), token.clone(), engine.clone()],
        &[vault_seeds!(v, bump)],
    )?;
    let claimed = sub(token_amount(buffer)?, before)?;
    // The bad-debt buffer's part, straight back into the engine (no withdraw authority).
    let backstop = backstop_part(claimed, status);
    if backstop > 0 {
        invoke_signed(
            &lean::deposit_buffer(dex.key, mint.key, market.key, vault_ai.key, buffer.key, backstop),
            &[dex.clone(), market.clone(), vault_ai.clone(), buffer.clone(), mint.clone(), dex_vault.clone(), token.clone(), engine.clone()],
            &[vault_seeds!(v, bump)],
        )?;
    }
    let received = sub(claimed, backstop)?;
    v.total_fees_harvested = v.total_fees_harvested.saturating_add(received);
    let cut = opener_cut(&v, received);
    v.opener_fees_owed = add(v.opener_fees_owed, cut)?;
    v.opener_fees_total = v.opener_fees_total.saturating_add(cut);
    v.reserved_assets = add(v.reserved_assets, cut)?;
    workpool::credit_harvest(program_id, acc(accounts, 8)?, vault_ai.key, &mut v, received)?;
    state::store_vault(vault_ai, &v)
}

/// LeanRollEpoch: settles the epoch's deposits and withdrawals at the vault's value, as
/// `RollEpoch` does on v16, with the value read from the lean engine:
/// - low  = cash in the buffer (less what is owed or queued) + the LP portfolio's collateral −
///          its open loss; withdrawals are priced here;
/// - high = low + its open gain + the rewards waiting to be harvested (depositors' part);
///          deposits are priced here.
/// Withdrawals are paid from the buffer, pulling capital back from the engine when the cash is
/// short (the engine refuses what would leave the LP below its initial margin: then the epoch
/// cannot roll until the position is smaller). What is not owed or kept in reserve goes back to
/// the engine as LP capital. Once the epoch is over, anyone may roll a flat vault (its value does
/// not depend on the price); a vault holding a position is rolled only by the router, at the
/// first price after a delay (its `Settle`), since at the mark as it stands whoever rolls would
/// know the price its deposits and withdrawals get (as on v16).
///
/// Accounts: 0 cranker [s,w], 1 vault [w], 2 dex, 3 lean market [w], 4 LP portfolio [w],
/// 5 LP owner, 6 buffer [w], 7 dex token vault [w], 8 collateral mint, 9 share mint [w],
/// 10 share escrow [w], 11 epoch record [w], 12 engine, 13 token program, 14 system program,
/// 15 router authority [s] (with a position open).
pub fn lean_roll_epoch(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let cranker = acc(accounts, 0)?;
    let vault_ai = acc(accounts, 1)?;
    let dex = acc(accounts, 2)?;
    let market = acc(accounts, 3)?;
    let lp = acc(accounts, 4)?;
    let lp_owner = acc(accounts, 5)?;
    let buffer = acc(accounts, 6)?;
    let dex_vault = acc(accounts, 7)?;
    let mint = acc(accounts, 8)?;
    let share_mint = acc(accounts, 9)?;
    let escrow = acc(accounts, 10)?;
    let record_ai = acc(accounts, 11)?;
    let engine = acc(accounts, 12)?;
    let token = acc(accounts, 13)?;
    let system = acc(accounts, 14)?;
    signer(cranker)?;
    for w in [cranker, vault_ai, market, lp, buffer, dex_vault, share_mint, escrow, record_ai] {
        writable(w)?;
    }
    engine_is(engine)?;
    key_is(token, &spl_token::ID)?;
    key_is(system, &system_program::ID)?;
    let (mut v, x) = state::load_lean_vault(vault_ai, program_id)?;
    if v.status != STATUS_ACTIVE {
        return Err(VaultError::NotActive.into());
    }
    key_is(market, &x.market)?;
    key_is(dex, &v.market)?;
    key_is(lp, &v.lp_portfolio)?;
    key_is(mint, &v.collateral_mint)?;
    key_is(share_mint, &v.share_mint)?;
    key_is(lp_owner, &lp_owner_address(program_id, vault_ai.key).0)?;
    key_is(dex_vault, &lean::dex_vault(dex.key).0)?;
    check_vault_token_account(buffer, &v.buffer, &v.collateral_mint, vault_ai.key)?;
    check_vault_token_account(escrow, &v.share_escrow, &v.share_mint, vault_ai.key)?;
    let now = Clock::get()?.slot;
    if now < v.epoch_start_slot.saturating_add(v.epoch_len_slots) {
        return Err(VaultError::EpochNotOver.into());
    }
    let vault_key = *vault_ai.key;
    let bump = v.vault_bump;
    let lp_seeds: &[&[u8]] = &[SEED_LEAN_LP, vault_key.as_ref(), &[x.lp_owner_bump]];

    // 1. Settle the LP's leg (realizes backed gains into capital, takes losses out of it).
    // (A market that ended may be gone from the chain: the LP then has no leg, and the vault still
    // pays its depositors out of its own money.)
    refresh(dex, lp, engine, accounts)?;
    let pv = lean::portfolio_view(&lp.try_borrow_data()?)?;
    let Settled { pnl, held, rewards } = settled(market, &v, &x, &pv)?;
    if held != 0 {
        router_signed(acc(accounts, 15)?)?;
    }
    let collateral = pv.collateral();

    // 2. Value.
    let buffer_now = token_amount(buffer)?;
    let cash = sub(sub(buffer_now, v.reserved_assets)?, v.pending_deposit_assets)?;
    let loss = u64::try_from((-pnl).max(0)).unwrap_or(u64::MAX);
    let deployed = collateral.saturating_sub(loss);
    let nav_low = add(cash, deployed)?;
    let unrealized = u64::try_from(pnl.max(0)).unwrap_or(u64::MAX);
    let excess = rewards;
    let pending_fees = excess - opener_cut(&v, excess);
    let supply = mint_supply(share_mint)?;
    let w = v.pending_withdraw_shares;
    let base_out = math::assets_for_shares(w, nav_low, supply)?;
    let with_fees = math::assets_for_shares(w, nav_low.saturating_add(pending_fees), supply)?;
    // (As on v16: a leaver's part of unharvested fees is paid from cash as far as it goes.)
    let assets_out = with_fees.min(base_out.max(cash));
    let assets_out = if v.needs_flat == 1 { assets_out - assets_out * EXIT_FEE_BPS / 10_000 } else { assets_out };
    let supply_after_burn = sub(supply, w)?;
    let nav_after_out_low = sub(nav_low, assets_out)?;
    let nav_high = nav_after_out_low.saturating_add(unrealized).saturating_add(pending_fees);
    let d = v.pending_deposit_assets;
    let (minted, refund) = if d == 0 {
        (0, false)
    } else if nav_high == 0 && supply_after_burn > 0 {
        (0, true)
    } else {
        match math::shares_for_assets(d, nav_high, supply_after_burn) {
            Some(0) | None => (0, true),
            Some(n) => (n, false),
        }
    };

    // 3. The record (created here: cannot be forged or replayed).
    let (record_key, record_bump) = epoch_address(program_id, &vault_key, v.epoch);
    key_is(record_ai, &record_key)?;
    let epoch_bytes = v.epoch.to_le_bytes();
    create_pda_account(cranker, record_ai, system, program_id, EPOCH_RECORD_LEN, &[SEED_EPOCH, vault_key.as_ref(), &epoch_bytes, &[record_bump]])?;
    state::store_epoch(
        record_ai,
        &EpochRecord {
            magic: EPOCH_MAGIC,
            vault: vault_key,
            epoch: v.epoch,
            deposit_assets: d,
            shares_minted: minted,
            withdraw_shares: w,
            assets_out,
            nav_low,
            nav_high,
            supply_before: supply,
            rolled_slot: now,
            deposits_refunded: refund as u8,
            bump: record_bump,
            _pad: [0; 6],
        },
    )?;
    if w > 0 {
        invoke_signed(
            &spl_token::instruction::burn(&spl_token::ID, escrow.key, share_mint.key, &vault_key, &[], w)?,
            &[escrow.clone(), share_mint.clone(), vault_ai.clone(), token.clone()],
            &[vault_seeds!(v, bump)],
        )?;
    }
    if minted > 0 {
        invoke_signed(
            &spl_token::instruction::mint_to(&spl_token::ID, share_mint.key, escrow.key, &vault_key, &[], minted)?,
            &[share_mint.clone(), escrow.clone(), vault_ai.clone(), token.clone()],
            &[vault_seeds!(v, bump)],
        )?;
    }
    let refunded = if refund { d } else { 0 };
    v.reserved_assets = add(add(v.reserved_assets, assets_out)?, refunded)?;
    v.pending_deposit_assets = 0;
    v.pending_withdraw_shares = 0;

    // 4. Pay what is owed from the buffer, pulling LP capital back when the cash is short.
    let short = v.reserved_assets.saturating_sub(buffer_now);
    if short > 0 {
        let pull = short.min(withdrawable(&pv));
        invoke_signed(
            &lean::withdraw(dex.key, mint.key, lp.key, lp_owner.key, buffer.key, pull, &pv.leg_markets()),
            &[dex.clone(), lp.clone(), lp_owner.clone(), buffer.clone(), mint.clone(), dex_vault.clone(), token.clone(), market.clone(), engine.clone()],
            &[lp_seeds],
        )?;
    }
    let buffer_after = token_amount(buffer)?;
    if buffer_after < v.reserved_assets {
        // The leavers are owed more than the vault can free with its position open: someone
        // calls `LeanRequireFlat`, and the roll goes through once the position is small enough.
        return Err(VaultError::NotFlat.into());
    }

    // 5. Deploy what is neither owed nor kept in reserve as LP capital.
    let nav_after = add(nav_after_out_low, if refund { 0 } else { d })?;
    let reserve = (nav_after as u128 * RESERVE_BPS as u128 / 10_000) as u64;
    let deployable = sub(buffer_after, v.reserved_assets)?.saturating_sub(reserve);
    if deployable > 0 {
        invoke_signed(
            &lean::deposit(dex.key, mint.key, lp.key, &vault_key, buffer.key, deployable),
            &[dex.clone(), lp.clone(), vault_ai.clone(), buffer.clone(), mint.clone(), dex_vault.clone(), token.clone(), engine.clone()],
            &[vault_seeds!(v, bump)],
        )?;
    }
    v.last_nav = nav_after.saturating_add(unrealized);
    v.inventory = held;
    v.needs_flat = 0;
    v.flat_required_slot = 0;
    v.requests_frozen_until = 0;
    v.epoch = add(v.epoch, 1)?;
    v.epoch_start_slot = now;
    remember_lp(vault_ai, market, &v, x, lp)?;
    state::store_vault(vault_ai, &v)
}

/// What the roll takes from the vault's market, its LP settled: the LP's open profit, its position,
/// and the rewards waiting for the vault (the buffer's part taken off). Nothing from one that is gone.
struct Settled {
    pnl: i128,
    held: i128,
    rewards: u64,
}
#[inline(never)]
fn settled(market: &AccountInfo, v: &VaultState, x: &state::LeanExt, lp: &lean::PortfolioView) -> Result<Settled, ProgramError> {
    if !is_the_market(market, v, x) {
        if lp.leg(market.key).is_some() {
            return Err(VaultError::BadAccount.into());
        }
        return Ok(Settled { pnl: 0, held: 0, rewards: 0 });
    }
    let m = lean::market_view(&market.try_borrow_data()?)?;
    let leg = lp.leg(market.key);
    // A market that is ending pays its vault last: the losers settle, it resolves, every account's
    // claim is made (`owed`), and with the last one what is left of its buffer becomes a reward.
    // Leavers paid before that would go without their part, so the roll waits for it. Every step is
    // anyone's to send; should one be stuck all the same, nobody waits longer than `ENDING_MAX_SLOTS`.
    let ending = m.status == lean::STATUS_WINDDOWN || (m.status == lean::STATUS_RESOLVED && m.owed > 0);
    if ending && Clock::get()?.slot <= m.last_oracle_slot.saturating_add(ENDING_MAX_SLOTS) {
        msg!("the market is still ending");
        return Err(VaultError::NotFlat.into());
    }
    if m.status == lean::STATUS_RESOLVED && (leg.is_some_and(|l| lean::leg_pnl(l, &m) > 0) || m.reward_accrued > 0) {
        // What a resolved market still owes the LP is paid by the engine's ClaimResolved (op 17), and
        // with the last claim what is left of its bad-debt buffer becomes a reward (`LeanHarvest`).
        // Both are anyone's to send, in the same transaction if need be: before them the leavers
        // would go without their part.
        msg!("ClaimResolved and LeanHarvest first");
        return Err(VaultError::NotFlat.into());
    }
    Ok(Settled {
        pnl: leg.map_or(0, |l| lean::leg_pnl(l, &m)),
        held: leg.map_or(0, |l| lean::leg_size(l, &m)),
        rewards: m.reward_accrued - backstop_part(m.reward_accrued, m.status),
    })
}

/// LeanRequireFlat: the epoch is over and its leavers are owed more than the vault's cash, its
/// deposits and what its LP can withdraw with the position open. The vault then takes only fills
/// that shrink its position, and after `UNWIND_GRACE_EPOCHS` anyone may close the traders on the other
/// side at the current price (`unwind_allowed_slot`, the router's `LeanUnwind`), as on v16. Those
/// leavers pay `EXIT_FEE_BPS`. Anyone may call it. The LP is settled first: profit it has not been
/// paid yet would otherwise look like money it cannot free.
///
/// Accounts: 0 vault [w], 1 lean market [w], 2 LP portfolio [w], 3 buffer, 4 share mint, 5 dex,
/// 6 engine.
pub fn lean_require_flat(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let vault_ai = acc(accounts, 0)?;
    let market = acc(accounts, 1)?;
    let lp = acc(accounts, 2)?;
    let buffer = acc(accounts, 3)?;
    let share_mint = acc(accounts, 4)?;
    let (dex, engine) = (acc(accounts, 5)?, acc(accounts, 6)?);
    for w in [vault_ai, market, lp] {
        writable(w)?;
    }
    engine_is(engine)?;
    let (mut v, _) = active_lean(program_id, vault_ai, market)?;
    key_is(dex, &v.market)?;
    key_is(lp, &v.lp_portfolio)?;
    key_is(share_mint, &v.share_mint)?;
    check_vault_token_account(buffer, &v.buffer, &v.collateral_mint, vault_ai.key)?;
    let now = Clock::get()?.slot;
    if now < v.epoch_start_slot.saturating_add(v.epoch_len_slots) {
        return Err(VaultError::EpochNotOver.into());
    }
    refresh(dex, lp, engine, accounts)?;
    let (m, pv) = lean_views(market, lp)?;
    let open = pv.leg(market.key).is_some_and(|l| lean::leg_size(l, &m) != 0);
    let pnl = pv.leg(market.key).map_or(0, |l| lean::leg_pnl(l, &m));
    let cash = sub(sub(token_amount(buffer)?, v.reserved_assets)?, v.pending_deposit_assets)?;
    let loss = u64::try_from((-pnl).max(0)).unwrap_or(u64::MAX);
    let nav_low = add(cash, pv.collateral().saturating_sub(loss))?;
    let owed = math::assets_for_shares(v.pending_withdraw_shares, nav_low, mint_supply(share_mint)?)?;
    let free = add(add(cash, v.pending_deposit_assets)?, withdrawable(&pv))?;
    if !open || owed <= free {
        return Err(VaultError::CanSettleOpen.into());
    }
    if v.needs_flat == 0 {
        v.flat_required_slot = now;
    }
    v.needs_flat = 1;
    state::store_vault(vault_ai, &v)
}

/// LeanTopUp: the LP's equity on the engine is under `TOPUP_BELOW_BPS` of the vault's value
/// while it holds a position: the cash reserve tops it back up to `TOPUP_TO_BPS` (as far as the
/// cash goes), so the vault is never the one liquidated. Anyone may call it (keeper-paid).
///
/// Accounts: 0 vault, 1 dex, 2 lean market, 3 LP portfolio [w], 4 buffer [w],
/// 5 dex token vault [w], 6 collateral mint, 7 engine, 8 token program.
pub fn lean_top_up(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let vault_ai = acc(accounts, 0)?;
    let dex = acc(accounts, 1)?;
    let market = acc(accounts, 2)?;
    let lp = acc(accounts, 3)?;
    let buffer = acc(accounts, 4)?;
    let dex_vault = acc(accounts, 5)?;
    let mint = acc(accounts, 6)?;
    let engine = acc(accounts, 7)?;
    let token = acc(accounts, 8)?;
    for w in [vault_ai, lp, buffer, dex_vault] {
        writable(w)?;
    }
    engine_is(engine)?;
    key_is(token, &spl_token::ID)?;
    let (v, mut x) = active_lean(program_id, vault_ai, market)?;
    key_is(dex, &v.market)?;
    key_is(lp, &v.lp_portfolio)?;
    key_is(mint, &v.collateral_mint)?;
    key_is(dex_vault, &lean::dex_vault(dex.key).0)?;
    check_vault_token_account(buffer, &v.buffer, &v.collateral_mint, vault_ai.key)?;
    let (m, pv) = lean_views(market, lp)?;
    let Some(leg) = pv.leg(market.key).filter(|l| lean::leg_size(l, &m) != 0) else {
        return Err(VaultError::MarginNotThin.into());
    };
    let equity = pv.collateral() as i128 + lean::leg_pnl(leg, &m);
    let nav = v.last_nav as i128;
    if equity >= nav * TOPUP_BELOW_BPS as i128 / 10_000 {
        return Err(VaultError::MarginNotThin.into());
    }
    let want = u64::try_from(nav * TOPUP_TO_BPS as i128 / 10_000 - equity).unwrap_or(u64::MAX);
    let cash = sub(token_amount(buffer)?, v.reserved_assets)?.saturating_sub(v.pending_deposit_assets);
    let amount = want.min(cash);
    if amount == 0 {
        return Err(VaultError::ZeroAmount.into());
    }
    if x.lp_at_roll != 0 {
        x.lp_at_roll = x.lp_at_roll.saturating_add(amount);
        state::store_lean_ext(vault_ai, &x)?;
    }
    let bump = v.vault_bump;
    invoke_signed(
        &lean::deposit(dex.key, mint.key, lp.key, vault_ai.key, buffer.key, amount),
        &[dex.clone(), lp.clone(), vault_ai.clone(), buffer.clone(), mint.clone(), dex_vault.clone(), token.clone(), engine.clone()],
        &[vault_seeds!(v, bump)],
    )
}

/// LeanLiquidate: of a trader on the vault's market under maintenance margin the vault takes over
/// what makes its margin whole again (the engine's rule; all of it when the rest would be tiny), in
/// one instruction:
/// 1. the LP and the trader are settled at the price; the LP lends the liquidation portfolio the
///    margin the position needs (via the buffer);
/// 2. the engine's takeover (at the mark) moves the contracts into the liquidation portfolio, with
///    the liquidation fee;
/// 3. the LP takes them over from that portfolio at the mark;
/// 4. the margin goes back to the LP, and the fee to the caller's token account.
/// The liquidation portfolio is empty again at the end. Where the vault does not hold the other side
/// (the trader traded with a maker) it takes the position on, up to its whole position limit, as any
/// close may use, and only at the current price: the mark within `LIQUIDATE_NEAR_BPS` of the
/// reporters' median (or on the vault's side of it). While the mark is still stepping toward a price
/// that moved, whoever saw it could otherwise hand the vault a position at the old one; the vault then
/// takes only what closes its own. A trader whose loss exceeds its money is not for this: anyone closes it with
/// the engine's op 12. Anyone may call this, at a price at most `PRICE_MAX_AGE_SLOTS` old.
///
/// Accounts: 0 liquidator's collateral token account [w], 1 vault [w], 2 dex,
/// 3 lean market [w], 4 the trader's portfolio [w], 5 LP portfolio [w], 6 LP owner,
/// 7 liquidation portfolio [w], 8 its owner, 9 buffer [w], 10 collateral mint,
/// 11 dex token vault [w], 12 engine, 13 token program, then the feed's report (optional: without
/// it the vault's position cannot grow) and the markets of the trader's other legs
/// [w]. Data: qty (u64, 0 = as much as the engine allows).
pub fn lean_liquidate(program_id: &Pubkey, accounts: &[AccountInfo], qty: u64) -> ProgramResult {
    let to = acc(accounts, 0)?;
    let vault_ai = acc(accounts, 1)?;
    let dex = acc(accounts, 2)?;
    let market = acc(accounts, 3)?;
    let victim = acc(accounts, 4)?;
    let lp = acc(accounts, 5)?;
    let lp_owner = acc(accounts, 6)?;
    let liq = acc(accounts, 7)?;
    let liq_owner = acc(accounts, 8)?;
    let buffer = acc(accounts, 9)?;
    let mint = acc(accounts, 10)?;
    let dex_vault = acc(accounts, 11)?;
    let engine = acc(accounts, 12)?;
    let token = acc(accounts, 13)?;
    for w in [to, vault_ai, market, victim, lp, liq, buffer, dex_vault] {
        writable(w)?;
    }
    engine_is(engine)?;
    key_is(token, &spl_token::ID)?;
    let (mut v, x) = active_lean(program_id, vault_ai, market)?;
    let vault_key = *vault_ai.key;
    key_is(dex, &v.market)?;
    key_is(lp, &v.lp_portfolio)?;
    key_is(mint, &v.collateral_mint)?;
    key_is(dex_vault, &lean::dex_vault(dex.key).0)?;
    key_is(lp_owner, &lp_owner_address(program_id, &vault_key).0)?;
    key_is(liq, &liq_portfolio_address(program_id, &vault_key).0)?;
    key_is(liq_owner, &liq_owner_address(program_id, &vault_key).0)?;
    check_vault_token_account(buffer, &v.buffer, &v.collateral_mint, &vault_key)?;
    lean::expect(victim, lean::MAGIC_PORTFOLIO, lean::pfl_off::SIZE)?;
    if victim.key == lp.key || victim.key == liq.key {
        return Err(VaultError::BadAccount.into());
    }
    // The vault's position grows here, so not at an old price (the engine takes one up to
    // `max_staleness` old): whoever saw the price move on could hand the vault a losing position.
    // Anyone refreshes it first (`LeanHeartbeat`, in the same transaction if need be).
    if !lean::market_view(&market.try_borrow_data()?)?.fresh_at(Clock::get()?.slot, PRICE_MAX_AGE_SLOTS) {
        return Err(VaultError::BadOracle.into());
    }
    let c = Liquidation { vault_ai, dex, market, victim, lp, lp_owner, liq, liq_owner, buffer, mint, dex_vault, engine, token, bumps: (x.lp_owner_bump, x.liq_owner_bump) };

    // 1. Settle: the LP first, so what it lost in this market can pay the trader's gain.
    refresh(dex, lp, engine, accounts)?;
    refresh(dex, victim, engine, accounts)?;
    let before = held_on(market, lp)?;
    let (ask, lend, limit) = c.what_to_take(&v, &x, before, qty, accounts)?;
    let buffer_before = token_amount(buffer)?;
    c.lend_margin(&v, lend)?;
    // 2. and 3.
    c.take_over(ask, accounts)?;
    let held = c.net_against_lp()?;
    // 4. The margin back to the LP, the fee to the caller.
    c.empty_portfolio()?;
    let back = sub(token_amount(buffer)?, buffer_before)?;
    let fee = back.saturating_sub(lend);
    c.pay_out(&v, to, fee, back - fee)?;
    let after = held_on(market, lp)?;
    if after.unsigned_abs() > before.unsigned_abs().max(limit) {
        return Err(VaultError::FillTooLarge.into());
    }
    msg!("liquidated {} into the vault: position {} -> {}, fee {}", held.unsigned_abs(), before, after, fee);
    v.inventory = after;
    state::store_vault(vault_ai, &v)
}

/// How far (bps) the mark may be from the reporters' median, against the vault, for it to take on a
/// liquidated position: a tenth of the smallest liquidation fee.
pub const LIQUIDATE_NEAR_BPS: u128 = 5;
/// Whether the mark is a price the vault can take a position at (a long one if `long`): within
/// `LIQUIDATE_NEAR_BPS` of the current median, or better than it for the vault. False without the
/// feed's report among `accounts`, or with one that is not current.
#[inline(never)]
fn at_current_price(v: &VaultState, m: &lean::MarketView, long: bool, accounts: &[AccountInfo]) -> Result<bool, ProgramError> {
    let feed = &v.oracle_feeds[0];
    let key = reporter::report_address(feed).0;
    let Some(report) = accounts.iter().skip(14).find(|a| *a.key == key) else { return Ok(false) };
    let Ok(median) = current_median(report, feed, Clock::get()?.slot) else { return Ok(false) };
    let better = if long { m.mark <= median } else { m.mark >= median };
    Ok(better || (m.mark as u128).abs_diff(median as u128) * 10_000 <= median as u128 * LIQUIDATE_NEAR_BPS)
}

/// A portfolio's signed position on `market`.
#[inline(never)]
fn held_on(market: &AccountInfo, portfolio: &AccountInfo) -> Result<i128, ProgramError> {
    lean::position(&portfolio.try_borrow_data()?, market.key, &market.try_borrow_data()?)
}

/// The accounts of `lean_liquidate`; its steps are functions of their own because of the 4 KB stack.
struct Liquidation<'x, 'a> {
    vault_ai: &'x AccountInfo<'a>,
    dex: &'x AccountInfo<'a>,
    market: &'x AccountInfo<'a>,
    victim: &'x AccountInfo<'a>,
    lp: &'x AccountInfo<'a>,
    lp_owner: &'x AccountInfo<'a>,
    liq: &'x AccountInfo<'a>,
    liq_owner: &'x AccountInfo<'a>,
    buffer: &'x AccountInfo<'a>,
    mint: &'x AccountInfo<'a>,
    dex_vault: &'x AccountInfo<'a>,
    engine: &'x AccountInfo<'a>,
    token: &'x AccountInfo<'a>,
    /// Of the LP's owner and the liquidation portfolio's.
    bumps: (u8, u8),
}
impl<'a> Liquidation<'_, 'a> {
    /// The contracts to ask for, at most what keeps the vault within its position limit (others may
    /// take the rest themselves), the margin for them (twice the initial margin, plus the engine's
    /// dust floor), and that limit.
    #[inline(never)]
    fn what_to_take(&self, v: &state::VaultState, x: &state::LeanExt, vault_holds: i128, qty: u64, accounts: &[AccountInfo]) -> Result<(u64, u64, u128), ProgramError> {
        let size = held_on(self.market, self.victim)?;
        if size == 0 {
            return Err(VaultError::InvalidParams.into());
        }
        let m = lean::market_view(&self.market.try_borrow_data()?)?;
        // A vault that must get flat for its leavers takes only what shrinks its position, and so
        // does any vault while the mark is not at the current price.
        let limit = if v.needs_flat == 1 || !at_current_price(v, &m, size > 0, accounts)? {
            0
        } else {
            let lp = lean::portfolio_view(&self.lp.try_borrow_data()?)?;
            math::nav_cap(limit_nav(v, x, &m, &lp, self.market.key), v.position_nav_bps, m.mark)
        };
        let held = vault_holds.unsigned_abs();
        let room = if vault_holds != 0 && (vault_holds > 0) != (size > 0) { held + limit } else { limit.saturating_sub(held) };
        let ask = (if qty == 0 { u64::MAX as u128 } else { qty as u128 }).min(size.unsigned_abs()).min(room);
        if ask == 0 {
            return Err(VaultError::FillTooLarge.into());
        }
        let notional = ask * m.mark as u128 / lean::POS_SCALE as u128;
        let lend = u64::try_from(notional * m.im_bps as u128 * 2 / 10_000).map_err(|_| VaultError::Overflow)?.saturating_add(2 * m.min_mm);
        Ok((ask as u64, lend, limit))
    }
    #[inline(never)]
    fn withdraw(&self, from: &AccountInfo<'a>, owner: &AccountInfo<'a>, seeds: &[&[u8]], amount: u64, markets: &[Pubkey]) -> ProgramResult {
        invoke_signed(
            &lean::withdraw(self.dex.key, self.mint.key, from.key, owner.key, self.buffer.key, amount, markets),
            &[self.dex.clone(), from.clone(), owner.clone(), self.buffer.clone(), self.mint.clone(), self.dex_vault.clone(), self.token.clone(), self.market.clone(), self.engine.clone()],
            &[seeds],
        )
    }
    #[inline(never)]
    fn deposit(&self, v: &state::VaultState, to: &AccountInfo<'a>, amount: u64) -> ProgramResult {
        invoke_signed(
            &lean::deposit(self.dex.key, self.mint.key, to.key, self.vault_ai.key, self.buffer.key, amount),
            &[self.dex.clone(), to.clone(), self.vault_ai.clone(), self.buffer.clone(), self.mint.clone(), self.dex_vault.clone(), self.token.clone(), self.engine.clone()],
            &[vault_seeds!(v, v.vault_bump)],
        )
    }
    #[inline(never)]
    fn lend_margin(&self, v: &state::VaultState, lend: u64) -> ProgramResult {
        let markets = lean::portfolio_view(&self.lp.try_borrow_data()?)?.leg_markets();
        self.withdraw(self.lp, self.lp_owner, &[SEED_LEAN_LP, self.vault_ai.key.as_ref(), &[self.bumps.0]], lend, &markets)?;
        self.deposit(v, self.liq, lend)
    }
    #[inline(never)]
    fn take_over(&self, ask: u64, accounts: &[AccountInfo<'a>]) -> ProgramResult {
        let markets = lean::portfolio_view(&self.victim.try_borrow_data()?)?.leg_markets();
        let mut infos = vec![self.dex.clone(), self.victim.clone(), self.liq.clone(), self.liq_owner.clone(), self.engine.clone()];
        push_markets(&mut infos, &markets, accounts)?;
        invoke_signed(
            &lean::takeover(self.dex.key, self.market.key, self.victim.key, self.liq.key, self.liq_owner.key, ask, &markets),
            &infos,
            &[&[SEED_LEAN_LIQ, self.vault_ai.key.as_ref(), &[self.bumps.1]]],
        )
    }
    /// The LP takes the contracts over from the liquidation portfolio at the mark. Returns them.
    #[inline(never)]
    fn net_against_lp(&self) -> Result<i128, ProgramError> {
        let held = held_on(self.market, self.liq)?;
        let (lp, liq) = ((self.lp.key, self.lp_owner.key), (self.liq.key, self.liq_owner.key));
        let (buyer, seller, closing) = if held > 0 { (lp, liq, (false, true)) } else { (liq, lp, (true, false)) };
        invoke_signed(
            &lean::trade(self.dex.key, self.market.key, buyer.0, buyer.1, seller.0, seller.1, held.unsigned_abs() as u64, 0, closing, &[*self.market.key]),
            &[self.dex.clone(), self.market.clone(), self.lp.clone(), self.lp_owner.clone(), self.liq.clone(), self.liq_owner.clone(), self.engine.clone()],
            &[&[SEED_LEAN_LP, self.vault_ai.key.as_ref(), &[self.bumps.0]], &[SEED_LEAN_LIQ, self.vault_ai.key.as_ref(), &[self.bumps.1]]],
        )?;
        Ok(held)
    }
    /// Everything out of the liquidation portfolio, which must be flat, into the vault's buffer.
    #[inline(never)]
    fn empty_portfolio(&self) -> ProgramResult {
        let lv = lean::portfolio_view(&self.liq.try_borrow_data()?)?;
        if !lv.legs.is_empty() || lv.total_locked_mm != 0 {
            return Err(VaultError::NotFlat.into());
        }
        self.withdraw(self.liq, self.liq_owner, &[SEED_LEAN_LIQ, self.vault_ai.key.as_ref(), &[self.bumps.1]], lv.capital, &[])
    }
    #[inline(never)]
    fn pay_out(&self, v: &state::VaultState, to: &AccountInfo<'a>, fee: u64, lp_gets: u64) -> ProgramResult {
        if fee > 0 {
            invoke_signed(
                &spl_token::instruction::transfer(&spl_token::ID, self.buffer.key, to.key, self.vault_ai.key, &[], fee)?,
                &[self.buffer.clone(), to.clone(), self.vault_ai.clone(), self.token.clone()],
                &[vault_seeds!(v, v.vault_bump)],
            )?;
        }
        self.deposit(v, self.lp, lp_gets)
    }
}
