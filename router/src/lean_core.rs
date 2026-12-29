//! Trading on the lean v2 engine (Stage 1, Milestone 3, 2026-12-05). The router's job is the
//! same as on v16: a trade is a request first, and it fills at the first price after a delay that
//! nobody could know when it was sent. Only the engine underneath changes:
//!
//! - A trader's account on a lean dex (the shared pool of every lean market with one collateral,
//!   as a v16 market group) is a `TraderState` whose `market` is the dex, and whose lean
//!   portfolio is owned by the trader's program address (`LeanOpenAccount`). One portfolio holds
//!   up to 8 legs, one per lean market (one asset each), cross-margined.
//! - Money goes in with the engine's own `DepositCollateral` (anyone may fund any portfolio), and
//!   out only to the wallet (`LeanWithdraw`), as the engine allows: what keeps the account above
//!   its initial margin.
//! - `LeanRequest` queues a trade on a lean vault's book (the same book, queue and timing as v16:
//!   `enqueue`); `Advance` moves the vault's lean market toward each new price (one clamped step
//!   a slot, the engine's rule), and `LeanFill` trades at the mark through the vault's
//!   `LeanTrade` once the market has reached the price the request fills at.
//! - Liquidations need no router: the vault's `LeanLiquidate` is open to anyone at the engine's
//!   maintenance margin, which is the router's liquidation level of the asset's tier.
//! - A vault's epoch with a position open settles through the router at a delayed price, as on
//!   v16 (`RequestSettle` + `Settle`, which branch on the vault's engine).
//!
//! Not on lean (v16 only): the holding fee ledger, the sponsored-gas ledger, and orders on
//! liquidations or on another asset.
use super::*;
use percolator_vault::lean;
use percolator_vault::processor::lean_vault as lv;

pub const TAG_LEAN_OPEN_ACCOUNT: u8 = 60;
pub const TAG_LEAN_WITHDRAW: u8 = 61;
pub const TAG_LEAN_REQUEST: u8 = 62;
pub const TAG_LEAN_FILL: u8 = 64;

/// True when `ai` holds a lean vault (`VaultState` + `LeanExt`).
pub fn is_lean_vault(ai: &AccountInfo) -> bool {
    ai.data_len() == vstate::LEAN_VAULT_ACCOUNT_LEN && ai.owner == &percolator_vault::id()
}

/// An active lean vault and its extension.
/// A lean dex (engine-owned, the dex's size).
pub fn is_lean_dex(ai: &AccountInfo) -> bool {
    ai.owner == &lean::LEAN_PROGRAM_ID && ai.data_len() == lean::dex_off::SIZE
}

/// Whether an account's equity (every leg at its market's mark; every leg's market among
/// `markets`) is under its maintenance floor (each leg's maintenance margin, at least the market's
/// dust floor) plus `extra_bps` of it. False for an account with no position.
pub fn near_maintenance(portfolio: &AccountInfo, markets: &[AccountInfo], extra_bps: u16) -> Result<bool, ProgramError> {
    let pv = lean::portfolio_view(&portfolio.try_borrow_data()?)?;
    let ms = markets_in(markets)?;
    let mut floor: u128 = 0;
    for (_, l) in &pv.legs {
        let m = ms.iter().find(|(k, _)| *k == l.market).map(|(_, m)| m).ok_or(ProgramError::NotEnoughAccountKeys)?;
        let size = lean::leg_size(l, m);
        if size == 0 {
            continue;
        }
        let need = size.unsigned_abs() * m.mark as u128 / lean::POS_SCALE as u128 * m.mm_bps as u128 / 10_000;
        floor += need.max(m.min_mm as u128);
    }
    if floor == 0 {
        return Ok(false);
    }
    // (Here the floor is in collateral atoms already: v16's `near_liquidation` keeps its floor
    // in bps-scaled units and compares equity × 10,000.)
    let equity = lean::equity(&pv, &ms)?;
    let line = floor.saturating_mul(10_000 + extra_bps as u128) / 10_000;
    Ok(equity <= 0 || (equity as u128) < line)
}

pub fn load_lean(ai: &AccountInfo) -> Result<(vstate::VaultState, vstate::LeanExt), ProgramError> {
    let (v, x) = vstate::load_lean_vault(ai, &percolator_vault::id())?;
    if v.mode != MODE_OPERATE || v.status != STATUS_ACTIVE {
        return Err(RouterError::NotActive.into());
    }
    Ok((v, x))
}

/// Either kind of active vault (for what is the same on both engines: the queue and its timing).
pub fn load_any_vault(ai: &AccountInfo) -> Result<vstate::VaultState, ProgramError> {
    if is_lean_vault(ai) {
        return load_lean(ai).map(|(v, _)| v);
    }
    load_vault(ai)
}

fn lean_market(ai: &AccountInfo) -> Result<lean::MarketView, ProgramError> {
    if ai.owner != &lean::LEAN_PROGRAM_ID {
        return Err(RouterError::BadAccount.into());
    }
    lean::market_view(&ai.try_borrow_data()?)
}

/// One step of the vault's lean market toward `price` (the engine takes one oracle step a slot,
/// and refuses one larger than its clamp: `MarketView::next_step`), unless the market was already
/// moved this slot. Returns `Converged` when the market's mark is at `price` afterwards,
/// `Stepped` when it moved toward it, `Waiting` when it could not move this slot.
#[allow(clippy::too_many_arguments)]
pub fn step_toward<'a>(
    authority: &AccountInfo<'a>,
    abump: u8,
    vault_ai: &AccountInfo<'a>,
    market: &AccountInfo<'a>,
    oracle: &AccountInfo<'a>,
    engine: &AccountInfo<'a>,
    vault_program: &AccountInfo<'a>,
    price: u64,
) -> Result<Step, ProgramError> {
    let m = lean_market(market)?;
    let now = Clock::get()?.slot;
    // (The right price but a minute old is pushed again, so an unchanged price never counts as old.)
    if m.mark == price && m.fresh_at(now, lv::HEARTBEAT_AGE_SLOTS) {
        return Ok(Step::Converged);
    }
    if m.last_oracle_slot >= now {
        return Ok(Step::Waiting);
    }
    let next = m.next_step(now, price);
    let mut data = vec![lv::TAG_LEAN_PUSH_MARK];
    data.extend_from_slice(&next.to_le_bytes());
    invoke_signed(
        &Instruction {
            program_id: percolator_vault::id(),
            accounts: vec![
                AccountMeta::new_readonly(*authority.key, true),
                AccountMeta::new_readonly(*vault_ai.key, false),
                AccountMeta::new(*market.key, false),
                AccountMeta::new_readonly(*oracle.key, false),
                AccountMeta::new_readonly(*engine.key, false),
            ],
            data,
        },
        &[authority.clone(), vault_ai.clone(), market.clone(), oracle.clone(), engine.clone(), vault_program.clone()],
        &[&[SEED_AUTHORITY, &[abump]]],
    )?;
    Ok(if lean_market(market)?.mark == price { Step::Converged } else { Step::Stepped })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    Converged,
    Stepped,
    Waiting,
}

/// For a fill or settlement whose price the lean market has not reached: a step taken is kept
/// (the instruction succeeds having done only that, and is sent again next slot); with no step
/// possible this slot it fails.
pub fn not_yet(step: Step) -> ProgramResult {
    if step == Step::Stepped {
        msg!("lean market stepping toward the mark");
        return Ok(());
    }
    Err(RouterError::NotConverged.into())
}

/// The lean markets among `accounts` (by owner and size), with their views.
fn markets_in(accounts: &[AccountInfo]) -> Result<Vec<(Pubkey, lean::MarketView)>, ProgramError> {
    let mut out = Vec::new();
    for a in accounts {
        if a.owner == &lean::LEAN_PROGRAM_ID && a.data_len() == lean::mkt_off::SIZE {
            out.push((*a.key, lean::market_view(&a.try_borrow_data()?)?));
        }
    }
    Ok(out)
}

/// Whether an account (`pv`) can take a trade of `delta` on `market` and stay above its initial
/// margin, with the risk dial on the traded market's margin and the engine's fee paid: equity
/// (collateral plus every leg's open PnL at its market's mark) less the fee, against the initial
/// margin of every leg after the trade (at least the market's dust floor). Every leg's market
/// must be in `markets` (a missing one is an error: a partial sum could overstate the account).
pub fn margin_covers(pv: &lean::PortfolioView, markets: &[(Pubkey, lean::MarketView)], market: &Pubkey, delta: i128, dial: u8) -> Result<bool, ProgramError> {
    let view = |k: &Pubkey| markets.iter().find(|(mk, _)| mk == k).map(|(_, m)| m).ok_or(ProgramError::NotEnoughAccountKeys);
    let mut equity = lean::equity(pv, markets)?;
    let mut im: i128 = 0;
    let im_of = |size: i128, m: &lean::MarketView, bps: u64| -> i128 {
        if size == 0 {
            return 0;
        }
        let need = size.unsigned_abs() * m.mark as u128 / lean::POS_SCALE as u128 * bps as u128 / 10_000;
        need.max(m.min_mm as u128) as i128
    };
    let mut traded = false;
    for (_, l) in &pv.legs {
        let m = view(&l.market)?;
        let mut size = lean::leg_size(l, m);
        let mut bps = m.im_bps;
        if l.market == *market {
            size += delta;
            bps = bps.saturating_mul(dial.max(1) as u64);
            traded = true;
        }
        im += im_of(size, m, bps);
    }
    let m = view(market)?;
    if !traded {
        im += im_of(delta, m, m.im_bps.saturating_mul(dial.max(1) as u64));
    }
    equity -= (delta.unsigned_abs() * m.mark as u128 / lean::POS_SCALE as u128 * m.trade_fee_bps as u128 / 10_000) as i128;
    Ok(equity >= im)
}

/// Whether an account (`pv`) can take a trade of `delta` on `market` as the engine will check it,
/// with the risk dial on the traded market's margin: for an account just settled (`settle_account`,
/// the vault's too), so every number is the engine's own. Its money, plus what the engine counts of
/// gains the markets still owe it (`MarketView::credit`), less the fee and the spread, against the
/// initial margins after the trade.
///
/// Unlike `margin_covers` (a first look, when the trade is queued) this must never say yes where
/// the engine says no: the fill would fail until the request expires instead of trading nothing.
fn engine_takes(pv: &lean::PortfolioView, markets: &[(Pubkey, lean::MarketView)], market: &Pubkey, delta: i128, dial: u8, spread_bps: u16) -> Result<bool, ProgramError> {
    let view = |k: &Pubkey| markets.iter().find(|(mk, _)| mk == k).map(|(_, m)| m).ok_or(ProgramError::NotEnoughAccountKeys);
    let m = view(market)?;
    let mut money = pv.collateral() as i128;
    let mut im: i128 = 0;
    let mut mm: i128 = 0;
    let mut held_here = 0i128;
    let mut lock_here = 0u64;
    for (_, l) in &pv.legs {
        let lm = view(&l.market)?;
        money += lm.credit(l.pos_pnl) as i128;
        if l.market == *market {
            held_here = lean::leg_size(l, lm);
            lock_here = l.locked_mm;
        } else {
            im += l.cached_im as i128;
            mm += l.cached_mm as i128;
        }
    }
    // Rounded up at every step as the engine does, and a little more for a side that was cut.
    let units = (held_here + delta).unsigned_abs() + 2;
    let value = (units * m.mark as u128).div_ceil(lean::POS_SCALE as u128);
    let bps = m.im_bps as u128 * dial.max(1) as u128;
    let margin = |bps: u128| ((value * bps).div_ceil(10_000) + units / 2_000_000 + 2).max(m.min_mm as u128) as i128;
    im += margin(bps);
    mm += margin(m.mm_bps as u128);
    let traded = (delta.unsigned_abs() * m.mark as u128).div_ceil(lean::POS_SCALE as u128);
    let cost = (traded * (m.trade_fee_bps as u128 + spread_bps as u128)).div_ceil(10_000) as i128 + 4;
    // The cost and every maintenance lock come out of real money; gains owed count for the initial
    // margin only.
    let free = pv.capital as i128 + if (held_here > 0) != (delta > 0) { lock_here as i128 } else { 0 };
    Ok(free >= cost && pv.collateral() as i128 - cost >= mm && money - cost >= im)
}

/// The account's position on `market` (0 without a leg there).
fn held(portfolio: &AccountInfo, market_key: &Pubkey, m: &lean::MarketView) -> Result<i128, ProgramError> {
    Ok(lean::portfolio_view(&portfolio.try_borrow_data()?)?.leg(market_key).map_or(0, |l| lean::leg_size(l, m)))
}

/// Settles a whole account at its markets' prices (its legs' markets among `accounts`). Every trade
/// and withdrawal starts with it: the engine checks margin only on an account that is up to date.
fn settle_account<'a>(dex: &AccountInfo<'a>, portfolio: &AccountInfo<'a>, engine: &AccountInfo<'a>, accounts: &[AccountInfo<'a>]) -> ProgramResult {
    lv::refresh(dex, portfolio, engine, accounts)
}

/// Every market where the account holds something must have a price at most `PRICE_MAX_AGE_SLOTS`
/// old (one that winds down keeps its last). The engine itself would take one as old as the
/// market's `max_staleness`; whoever saw the real price move could then leave, or open more, at the
/// old one. Anyone brings a price up to date first (the vault's `LeanHeartbeat`).
fn prices_current(portfolio: &AccountInfo, accounts: &[AccountInfo], except: Option<&Pubkey>) -> ProgramResult {
    let now = Clock::get()?.slot;
    let markets = markets_in(accounts)?;
    for (_, l) in &lean::portfolio_view(&portfolio.try_borrow_data()?)?.legs {
        if l.raw_basis == 0 || Some(&l.market) == except {
            continue;
        }
        let m = markets.iter().find(|(k, _)| *k == l.market).map(|(_, m)| m).ok_or(ProgramError::NotEnoughAccountKeys)?;
        if !m.fresh_at(now, lv::PRICE_MAX_AGE_SLOTS) {
            msg!("price of market {} is {} slots old", m.market_id, now.saturating_sub(m.last_oracle_slot));
            return Err(RouterError::BadOracle.into());
        }
    }
    Ok(())
}

/// LeanOpenAccount: the wallet's router account on a lean dex and its lean portfolio, owned by
/// the account's program address. With a number `sub` (1..=255): one of its isolated accounts
/// (its own margin, one market at a time), as on v16.
///
/// Accounts: 0 wallet [s, w], 1 trader [w], 2 portfolio [w], 3 dex, 4 lean engine,
/// 5 system program. Data: optionally `sub` (u8).
pub fn open_account(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let wallet = acc(accounts, 0)?;
    let trader_ai = acc(accounts, 1)?;
    let portfolio = acc(accounts, 2)?;
    let dex = acc(accounts, 3)?;
    let engine = acc(accounts, 4)?;
    let system = acc(accounts, 5)?;
    signer(wallet)?;
    for w in [wallet, trader_ai, portfolio] {
        writable(w)?;
    }
    key_is(engine, &lean::LEAN_PROGRAM_ID)?;
    key_is(system, &system_program::ID)?;
    lean::expect(dex, lean::MAGIC_DEX, lean::dex_off::SIZE)?;
    let sub = match data {
        [] => 0,
        [n] if *n != 0 => *n,
        _ => return Err(RouterError::InvalidInstruction.into()),
    };
    let (tk, bump) = if sub == 0 { trader_address(program_id, dex.key, wallet.key) } else { isolated_address(program_id, dex.key, wallet.key, sub) };
    let (pk, pbump) = if sub == 0 { portfolio_address(program_id, dex.key, wallet.key) } else { isolated_portfolio_address(program_id, &tk) };
    key_is(trader_ai, &tk)?;
    key_is(portfolio, &pk)?;
    let t = TraderState {
        magic: TRADER_MAGIC,
        market: *dex.key,
        wallet: *wallet.key,
        portfolio: pk,
        collateral: Pubkey::default(),
        bump,
        has_pending: 0,
        has_stats: 0,
        has_ledger: 0,
        sub,
        has_equities: 0,
        _pad: [0; 2],
        pending_vault: Pubkey::default(),
        pending_id: 0,
    };
    create_pda(wallet, trader_ai, system, program_id, TRADER_LEN, 0, trader_seeds!(t))?;
    if sub == 0 {
        create_pda(wallet, portfolio, system, &lean::LEAN_PROGRAM_ID, lean::pfl_off::SIZE, 0, &[SEED_PORTFOLIO, dex.key.as_ref(), wallet.key.as_ref(), &[pbump]])?;
    } else {
        create_pda(wallet, portfolio, system, &lean::LEAN_PROGRAM_ID, lean::pfl_off::SIZE, 0, &[SEED_PORTFOLIO, tk.as_ref(), &[pbump]])?;
    }
    store(trader_ai, &t)?;
    let main: &[&[u8]] = &[SEED_PORTFOLIO, dex.key.as_ref(), wallet.key.as_ref(), &[pbump]];
    let isolated: &[&[u8]] = &[SEED_PORTFOLIO, tk.as_ref(), &[pbump]];
    invoke_signed(
        &lean::init_portfolio(dex.key, portfolio.key, trader_ai.key),
        &[dex.clone(), portfolio.clone(), trader_ai.clone(), engine.clone()],
        &[trader_seeds!(t), if sub == 0 { main } else { isolated }],
    )
}

/// LeanWithdraw: collateral back to the wallet's own token account, as far as the engine allows
/// (the account stays above its initial margin). Not while a request is queued (it was checked
/// against the margin the account had).
///
/// Accounts: 0 wallet [s], 1 trader, 2 portfolio [w], 3 dex, 4 wallet token account [w],
/// 5 collateral mint, 6 dex token vault [w], 7 token program, 8 lean engine, then the market of
/// every leg the account holds [w] (the account is settled first, and no market it holds a position in
/// may have an old price). Data: amount (u64).
pub fn withdraw(program_id: &Pubkey, accounts: &[AccountInfo], amount: u64) -> ProgramResult {
    let wallet = acc(accounts, 0)?;
    let trader_ai = acc(accounts, 1)?;
    let portfolio = acc(accounts, 2)?;
    let dex = acc(accounts, 3)?;
    let to = acc(accounts, 4)?;
    let mint = acc(accounts, 5)?;
    let dex_vault = acc(accounts, 6)?;
    let token = acc(accounts, 7)?;
    let engine = acc(accounts, 8)?;
    signer(wallet)?;
    for w in [portfolio, to, dex_vault] {
        writable(w)?;
    }
    key_is(token, &spl_token::ID)?;
    key_is(engine, &lean::LEAN_PROGRAM_ID)?;
    let t = load_trader(program_id, trader_ai, wallet.key)?;
    key_is(dex, &t.market)?;
    key_is(portfolio, &t.portfolio)?;
    if t.has_pending != 0 {
        return Err(RouterError::RequestPending.into());
    }
    // Only to the wallet's own token account.
    let dest = spl_token::state::Account::unpack(&to.try_borrow_data()?).map_err(|_| RouterError::BadAccount)?;
    if dest.owner != *wallet.key || dest.mint != *mint.key || to.owner != &spl_token::ID {
        return Err(RouterError::BadAccount.into());
    }
    let trailing = &accounts[9..];
    settle_account(dex, portfolio, engine, trailing)?;
    prices_current(portfolio, trailing, None)?;
    // The track record (named after the legs' markets): booked as a withdrawal, not a loss.
    crate::lean_record::before(program_id, accounts, &t, portfolio)?;
    let pv = lean::portfolio_view(&portfolio.try_borrow_data()?)?;
    let legs = pv.leg_markets();
    let mut infos = vec![dex.clone(), portfolio.clone(), trader_ai.clone(), to.clone(), mint.clone(), dex_vault.clone(), token.clone(), engine.clone()];
    lv::push_markets(&mut infos, &legs, trailing)?;
    invoke_signed(&lean::withdraw(dex.key, mint.key, portfolio.key, trader_ai.key, to.key, amount, &legs), &infos, &[trader_seeds!(t)])?;
    // What an account opened before 2026-12-29 still holds of the keeper deposit (nothing on lean is
    // paid from it) goes back to the wallet, when both are passed writable.
    if trader_ai.is_writable && wallet.is_writable {
        let extra = trader_ai.lamports().saturating_sub(Rent::get()?.minimum_balance(trader_ai.data_len()));
        if extra > 0 {
            pay(trader_ai, wallet, extra)?;
        }
    }
    crate::lean_record::after(program_id, accounts, &t, portfolio, 0, 0, 0, amount)
}

/// LeanRequest: queues a trade of `size` (+ buys) on a lean vault's market, to fill at the first
/// price after the delay (`enqueue`). Checked now against the account's margin at the mark, with
/// the risk dial; `reduce_only` cuts it to what closes the position.
///
/// Accounts: 0 wallet or its trading key [s, w], 1 trader [w], 2 vault, 3 book [w], 4 request [w],
/// 5 the vault's lean market, 6 portfolio, 7 system program, then the markets of the account's
/// other legs (and its session account, for a trading key). Data: size (i128), reduce_only (u8).
pub fn request(program_id: &Pubkey, accounts: &[AccountInfo], mut size: i128, reduce_only: bool) -> ProgramResult {
    let wallet = acc(accounts, 0)?;
    let trader_ai = acc(accounts, 1)?;
    let vault_ai = acc(accounts, 2)?;
    let book_ai = acc(accounts, 3)?;
    let request_ai = acc(accounts, 4)?;
    let market = acc(accounts, 5)?;
    let portfolio = acc(accounts, 6)?;
    let system = acc(accounts, 7)?;
    for w in [wallet, trader_ai, book_ai, request_ai] {
        writable(w)?;
    }
    key_is(system, &system_program::ID)?;
    let owner = load::<TraderState>(trader_ai, program_id, TRADER_MAGIC)?.wallet;
    let mut t = load_trader(program_id, trader_ai, &owner)?;
    let (v, x) = load_lean(vault_ai)?;
    let mut b: Book = load_book(book_ai, program_id)?;
    key_is(market, &x.market)?;
    key_is(portfolio, &t.portfolio)?;
    if t.market != v.market || b.vault != *vault_ai.key {
        return Err(RouterError::BadAccount.into());
    }
    if t.has_pending != 0 {
        return Err(RouterError::RequestPending.into());
    }
    if size == 0 || size == i128::MIN {
        return Err(RouterError::InvalidInstruction.into());
    }
    if b.len as usize >= MAX_PENDING - RESERVED_PENDING {
        return Err(RouterError::BookFull.into());
    }
    let m = lean_market(market)?;
    if m.status != 0 {
        return Err(RouterError::CloseOnly.into());
    }
    if m.mark == 0 {
        // A new market, before its first price (`LeanHeartbeat`).
        return Err(RouterError::BadOracle.into());
    }
    let held_now = held(portfolio, market.key, &m)?;
    if reduce_only {
        if held_now == 0 || (held_now > 0) == (size > 0) {
            return Err(RouterError::NotReducing.into());
        }
        if size.unsigned_abs() > held_now.unsigned_abs() {
            size = held_now.checked_neg().ok_or(RouterError::Overflow)?;
        }
    }
    let reducing = held_now != 0 && (held_now > 0) != (size > 0) && size.unsigned_abs() <= held_now.unsigned_abs();
    // A vault that must get flat for its leavers takes only what shrinks its position: a close, or
    // someone new taking it over (the other side may be a maker's, which nobody can close for it).
    if v.needs_flat == 1 && !reducing && !shrinks({ v.inventory }, size) {
        return Err(RouterError::CloseOnly.into());
    }
    let pv = lean::portfolio_view(&portfolio.try_borrow_data()?)?;
    if !reducing && t.sub != 0 && pv.legs.iter().any(|(_, l)| l.market != *market.key && l.raw_basis != 0) {
        return Err(RouterError::Isolated.into());
    }
    let markets = markets_in(&accounts[5..])?;
    let dial = risk::dial(b.price_dial, tier_of_feed(&v.oracle_feeds[0]), Clock::get()?.unix_timestamp);
    if !reducing && !margin_covers(&pv, &markets, market.key, size, dial)? {
        return Err(RouterError::InsufficientMargin.into());
    }
    let price = if b.mark_price != 0 { b.mark_price } else { m.mark };
    session::authorize(program_id, accounts, wallet, &owner, &t.market, session::notional(size, price), reducing)?;
    enqueue(program_id, wallet, &owner, Some((trader_ai, &mut t)), vault_ai, book_ai, &mut b, request_ai, system, size, None, expiry_deposit(size, price))?;
    // (A close that costs a trading key no allowance stays a close: the position may change before
    // it fills.)
    if reduce_only || reducing {
        let mut r: Request = load(request_ai, program_id, REQUEST_MAGIC)?;
        r.reduce_only = 1;
        store(request_ai, &r)?;
    }
    Ok(())
}

/// Whether a trader's trade of `size` only takes from what the vault holds.
fn shrinks(vault_holds: i128, size: i128) -> bool {
    size != 0 && (vault_holds > 0) == (size > 0) && size.unsigned_abs() <= vault_holds.unsigned_abs()
}

/// For a standing order on a lean vault: checks the accounts an order handler names (`market` the
/// vault's lean market, the trader an account on the vault's dex, `portfolio` its portfolio) and
/// returns the position held on that market. `None` for a v16 vault (its own checks apply).
pub fn order_accounts(vault_ai: &AccountInfo, market: &AccountInfo, t: &TraderState, portfolio: &AccountInfo) -> Result<Option<i128>, ProgramError> {
    if !is_lean_vault(vault_ai) {
        return Ok(None);
    }
    let (v, x) = load_lean(vault_ai)?;
    key_is(market, &x.market)?;
    key_is(portfolio, &t.portfolio)?;
    if t.market != v.market {
        return Err(RouterError::BadAccount.into());
    }
    Ok(Some(held(portfolio, market.key, &lean_market(market)?)?))
}

/// Whether a standing order on a lean vault may queue a trade of `size` now (`TriggerOrder`,
/// `TriggerCopy`): as `LeanRequest` checks a trader's own request. A trade that only reduces the
/// position always may; anything else not while the vault must get flat or the market is not
/// active, not from an isolated account holding another market, and only with the margin for it
/// (every other leg's market among `others`).
pub fn may_queue(vault_ai: &AccountInfo, b: &Book, t: &TraderState, market: &AccountInfo, portfolio: &AccountInfo, others: &[AccountInfo], size: i128) -> ProgramResult {
    let (v, _) = load_lean(vault_ai)?;
    let m = lean_market(market)?;
    let before = held(portfolio, market.key, &m)?;
    if before != 0 && (before > 0) != (size > 0) && size.unsigned_abs() <= before.unsigned_abs() {
        return Ok(());
    }
    if (v.needs_flat == 1 && !shrinks({ v.inventory }, size)) || m.status != 0 || m.mark == 0 {
        return Err(RouterError::CloseOnly.into());
    }
    let pv = lean::portfolio_view(&portfolio.try_borrow_data()?)?;
    if t.sub != 0 && pv.legs.iter().any(|(_, l)| l.market != *market.key && l.raw_basis != 0) {
        return Err(RouterError::Isolated.into());
    }
    let mut markets = markets_in(others)?;
    markets.retain(|(k, _)| k != market.key);
    markets.push((*market.key, m));
    let dial = risk::dial(b.price_dial, tier_of_feed(&v.oracle_feeds[0]), Clock::get()?.unix_timestamp);
    if !margin_covers(&pv, &markets, market.key, size, dial)? {
        return Err(RouterError::InsufficientMargin.into());
    }
    Ok(())
}

/// LeanFill: fills a request at the mark once the mark holds its price, after one step of the
/// lean market toward it if needed (when the market has not reached it yet, the fill fails and
/// is retried next slot). The trade goes through the vault (`LeanTrade`, tolerant: it is cut to
/// the vault's limits); a trade the account can no longer afford at this price, or that would
/// grow a vault that must get flat, trades nothing. Anyone may call it; the caller earns the
/// request's bond.
///
/// Accounts: 0 executor [s, w], 1 request [w], 2 trader [w], 3 wallet [w], 4 book [w],
/// 5 vault [w], 6 dex, 7 lean market [w], 8 portfolio [w], 9 LP portfolio [w], 10 LP owner,
/// 11 the vault's oracle authority, 12 router authority, 13 vault program, 14 lean engine, then
/// the markets of the account's other legs [w] (the account is settled first; one that opens or
/// grows a position needs a current price in every market it holds).
pub fn fill(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let executor = acc(accounts, 0)?;
    let request_ai = acc(accounts, 1)?;
    let trader_ai = acc(accounts, 2)?;
    let wallet = acc(accounts, 3)?;
    let book_ai = acc(accounts, 4)?;
    let vault_ai = acc(accounts, 5)?;
    let dex = acc(accounts, 6)?;
    let market = acc(accounts, 7)?;
    let portfolio = acc(accounts, 8)?;
    let lp = acc(accounts, 9)?;
    let lp_owner = acc(accounts, 10)?;
    let oracle = acc(accounts, 11)?;
    let authority = acc(accounts, 12)?;
    let vault_program = acc(accounts, 13)?;
    let engine = acc(accounts, 14)?;
    signer(executor)?;
    for w in [executor, request_ai, trader_ai, wallet, book_ai, vault_ai, market, portfolio, lp] {
        writable(w)?;
    }
    key_is(vault_program, &percolator_vault::id())?;
    key_is(engine, &lean::LEAN_PROGRAM_ID)?;
    let (ak, abump) = authority_address(program_id);
    key_is(authority, &ak)?;
    let r: Request = load(request_ai, program_id, REQUEST_MAGIC)?;
    if !matches!(r.kind, KIND_TRADE | KIND_ORDER | KIND_COPY) || r.size == 0 {
        return Err(RouterError::BadAccount.into());
    }
    let mut t = load_trader(program_id, trader_ai, &r.wallet)?;
    key_is(wallet, &r.wallet)?;
    // A request queued by a standing order comes with that order (account 15); the other legs'
    // markets follow it.
    let order = order_terms(program_id, accounts, &r, &t, trader_ai)?;
    let first_leg = if order.is_some() { 16 } else { 15 };
    let mut b: Book = load_book(book_ai, program_id)?;
    let (v, x) = load_lean(vault_ai)?;
    if t.has_pending == 0 || r.vault != *vault_ai.key || b.vault != *vault_ai.key || t.pending_vault != *vault_ai.key || t.pending_id != r.id {
        return Err(RouterError::BadAccount.into());
    }
    key_is(dex, &v.market)?;
    key_is(market, &x.market)?;
    key_is(portfolio, &t.portfolio)?;
    key_is(lp, &v.lp_portfolio)?;
    key_is(lp_owner, &lv::lp_owner_address(&percolator_vault::id(), vault_ai.key).0)?;
    key_is(oracle, &lv::oracle_address(&percolator_vault::id(), vault_ai.key).0)?;
    if !mark_at_target(&b, r.target_time) {
        return Err(RouterError::NotAtTarget.into());
    }
    let step = step_toward(authority, abump, vault_ai, market, oracle, engine, vault_program, b.mark_price)?;
    if step != Step::Converged {
        return not_yet(step);
    }
    let trailing = accounts.get(first_leg..).unwrap_or(&[]);
    // The vault first: what it lost in this market can then pay the trader's gain.
    settle_account(dex, lp, engine, accounts)?;
    settle_account(dex, portfolio, engine, accounts)?;
    let m = lean_market(market)?;
    // The track record, when named after the legs' markets (lean_record): what came in outside
    // trading since the account's last action is booked as deposited, before the trade.
    crate::lean_record::before(program_id, accounts, &t, portfolio)?;
    let before = held(portfolio, market.key, &m)?;
    let mut size = r.size;
    let mut wait = crate::RETRY_NO_ROOM_SECS;
    if let Some(o) = &order {
        // As in v16: the position may have changed since the order was carried out (a
        // reduce-only order never opens or enlarges one), and a limit order does not trade at a
        // price worse than its limit (the fill is at the mark).
        if o.reduce_only != 0 {
            if before == 0 || (before > 0) == (size > 0) {
                size = 0;
            } else if size.unsigned_abs() > before.unsigned_abs() {
                size = before.checked_neg().ok_or(RouterError::Overflow)?;
            }
        }
        if matches!(o.kind, ORDER_LIMIT | ORDER_GRID) && ((size > 0 && b.mark_price > o.trigger) || (size < 0 && b.mark_price < o.trigger)) {
            size = 0;
            wait = crate::RETRY_SECS;
        }
        if o.reduce_only != 0 {
            wait = crate::RETRY_SECS;
        }
    }
    if r.reduce_only != 0 && size != 0 {
        if before == 0 || (before > 0) == (size > 0) {
            size = 0;
        } else if size.unsigned_abs() > before.unsigned_abs() {
            size = before.checked_neg().ok_or(RouterError::Overflow)?;
        }
    }
    if v.needs_flat == 1 && size != 0 {
        // Only what does not grow the vault's position (`LeanTrade` refuses the rest, and the
        // request would stay in the queue).
        let lp_held = held(lp, market.key, &m)?;
        // (A close may turn the vault over to the same size; a new position takes what it holds.)
        let closes = before != 0 && (before > 0) != (size > 0) && size.unsigned_abs() <= before.unsigned_abs();
        let room = if (lp_held > 0) == (size > 0) { lp_held.unsigned_abs().saturating_mul(if closes { 2 } else { 1 }) } else { 0 };
        if room == 0 {
            wait = crate::RETRY_NO_ROOM_SECS;
        }
        let q = size.unsigned_abs().min(room) as i128;
        size = if size > 0 { q } else { -q };
    }
    let reduces = before != 0 && (before > 0) != (size > 0) && size.unsigned_abs() <= before.unsigned_abs();
    let dial = risk::dial(b.price_dial, tier_of_feed(&v.oracle_feeds[0]), Clock::get()?.unix_timestamp);
    if size != 0 && !reduces {
        let pv = lean::portfolio_view(&portfolio.try_borrow_data()?)?;
        let mut markets = markets_in(trailing)?;
        markets.push((*market.key, m));
        let other = t.sub != 0 && pv.legs.iter().any(|(_, l)| l.market != *market.key && l.raw_basis != 0);
        let spread = v.spread_bps.saturating_add(percolator_vault::math::SIDE_FEE_BPS);
        if other || m.status != 0 || !engine_takes(&pv, &markets, market.key, size, dial, spread)? {
            size = 0;
        } else {
            prices_current(portfolio, trailing, Some(market.key))?;
        }
    }
    if size != 0 {
        trade_through_vault(accounts, trailing, abump, &t, size, dial, reduces, false)?;
    }
    let traded = held(portfolio, market.key, &lean_market(market)?)? - before;
    crate::lean_record::after(program_id, accounts, &t, portfolio, m.market_id.min(u16::MAX as u64) as u16, traded, b.mark_price, 0)?;
    msg!("fill {} {} {}", { r.id }, traded, { b.mark_price });
    book_remove(book_ai, &mut b, r.id)?;
    store_book(book_ai, &b)?;
    t.has_pending = 0;
    store(trader_ai, &t)?;
    let order_ai = if order.is_some() { Some(acc(accounts, 15)?) } else { None };
    if let Some(oa) = order_ai {
        finish_order(program_id, oa, traded, before + traded, wait, wallet)?;
    }
    // The bond is the executor's. The rent goes back to who paid it (as v16 `fill`): the
    // wallet for its own request; for one paid out of an order's budget, the order (or the
    // wallet once the order is done) or the account's keeper deposit; for an unfunded order's
    // or a copy's request, whoever queued it, who is paid back only by filling it.
    let rent_to = if r.funded != 0 {
        match order_ai {
            Some(oa) if oa.data_len() > 0 => oa,
            Some(_) => wallet,
            None => trader_ai,
        }
    } else if order_ai.is_some() || r.kind == KIND_COPY {
        executor
    } else {
        wallet
    };
    close(request_ai, BOND_LAMPORTS, executor, rent_to)
}

/// What `LeanFill` needs of the standing order that queued a request (account 15), checked to
/// be that order: kind, reduce-only, trigger. `None` for any other request. (Kept out of `fill`:
/// a whole `Order` there overflows the 4 KB stack frame.)
struct OrderTerms {
    kind: u8,
    reduce_only: u8,
    trigger: u64,
}
#[inline(never)]
fn order_terms(program_id: &Pubkey, accounts: &[AccountInfo], r: &Request, t: &TraderState, trader_ai: &AccountInfo) -> Result<Option<OrderTerms>, ProgramError> {
    if r.kind != KIND_ORDER {
        return Ok(None);
    }
    let order_ai = acc(accounts, 15)?;
    writable(order_ai)?;
    key_is(order_ai, &order_address(program_id, &r.vault, &t.owner(trader_ai.key), r.order_index).0)?;
    let o: Order = load(order_ai, program_id, ORDER_MAGIC)?;
    if o.queued_id != r.id.wrapping_add(1) {
        return Err(RouterError::BadAccount.into());
    }
    Ok(Some(OrderTerms { kind: o.kind, reduce_only: o.reduce_only, trigger: o.trigger }))
}
/// Books what the order's request traded (`settle_order`, as v16).
#[inline(never)]
fn finish_order(program_id: &Pubkey, order_ai: &AccountInfo, traded: i128, position: i128, wait: i64, wallet: &AccountInfo) -> ProgramResult {
    let o: Order = load(order_ai, program_id, ORDER_MAGIC)?;
    settle_order(order_ai, o, traded, position, wait, wallet)
}
/// The fill's trade: the vault's tolerant `LeanTrade`, signed by the router authority and the
/// trader, with the markets of the account's other legs. Accounts as `fill`.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn trade_through_vault<'a>(accounts: &[AccountInfo<'a>], trailing: &[AccountInfo<'a>], abump: u8, t: &TraderState, size: i128, dial: u8, reduces: bool, at_the_mark: bool) -> ProgramResult {
    let (trader_ai, vault_ai, dex, market, portfolio) = (acc(accounts, 2)?, acc(accounts, 5)?, acc(accounts, 6)?, acc(accounts, 7)?, acc(accounts, 8)?);
    let (lp, lp_owner, authority, vault_program, engine) = (acc(accounts, 9)?, acc(accounts, 10)?, acc(accounts, 12)?, acc(accounts, 13)?, acc(accounts, 14)?);
    let mut data = vec![lv::TAG_LEAN_TRADE];
    data.extend_from_slice(&size.to_le_bytes());
    data.extend_from_slice(&[dial, reduces as u8, 1, at_the_mark as u8]);
    let mut metas = vec![
        AccountMeta::new_readonly(*authority.key, true),
        AccountMeta::new(*vault_ai.key, false),
        AccountMeta::new_readonly(*dex.key, false),
        AccountMeta::new(*market.key, false),
        AccountMeta::new(*portfolio.key, false),
        AccountMeta::new_readonly(*trader_ai.key, true),
        AccountMeta::new(*lp.key, false),
        AccountMeta::new_readonly(*lp_owner.key, false),
        AccountMeta::new_readonly(*engine.key, false),
    ];
    let mut infos = vec![authority.clone(), vault_ai.clone(), dex.clone(), market.clone(), portfolio.clone(), trader_ai.clone(), lp.clone(), lp_owner.clone(), engine.clone(), vault_program.clone()];
    let mut legs = lean::portfolio_view(&portfolio.try_borrow_data()?)?.leg_markets();
    legs.retain(|k| k != market.key);
    metas.extend(legs.iter().map(|k| AccountMeta::new(*k, false)));
    lv::push_markets(&mut infos, &legs, trailing)?;
    invoke_signed(&Instruction { program_id: percolator_vault::id(), accounts: metas, data }, &infos, &[&[SEED_AUTHORITY, &[abump]], trader_seeds!(t)])
}

/// `TriggerCopy` on a lean vault: brings a follower's position on the vault's lean market in line
/// with its leader's (both main accounts on the vault's dex), as v16 `trigger_copy` does: the
/// same target (the leader's leverage times the copy's ratio, within its limit), the same band
/// and smallest part, the trade queued as a copy request. Equity counts every leg of each account
/// at its market's mark.
///
/// Accounts: 0 payer [s, w], 1 copy [w], 2 follower's trader account [w], 3 follower wallet,
/// 4 vault, 5 book [w], 6 request [w], 7 lean market, 8 follower portfolio, 9 leader's trader
/// account, 10 leader portfolio, 11 system program, then the markets of either account's other
/// legs. Data: size (i128, 0 = the whole difference).
#[inline(never)]
pub fn trigger_copy(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let payer = acc(accounts, 0)?;
    let copy_ai = acc(accounts, 1)?;
    let trader_ai = acc(accounts, 2)?;
    let wallet = acc(accounts, 3)?;
    let vault_ai = acc(accounts, 4)?;
    let book_ai = acc(accounts, 5)?;
    let request_ai = acc(accounts, 6)?;
    let market = acc(accounts, 7)?;
    let portfolio = acc(accounts, 8)?;
    let leader_trader = acc(accounts, 9)?;
    let leader_portfolio = acc(accounts, 10)?;
    let system = acc(accounts, 11)?;
    signer(payer)?;
    for w in [payer, copy_ai, trader_ai, book_ai, request_ai] {
        writable(w)?;
    }
    key_is(system, &system_program::ID)?;
    let asked = i128::from_le_bytes(data.get(..16).ok_or(RouterError::InvalidInstruction)?.try_into().unwrap());
    let mut c: Copy = load(copy_ai, program_id, COPY_MAGIC)?;
    key_is(wallet, &c.follower)?;
    let mut t = load_trader(program_id, trader_ai, wallet.key)?;
    let lt = load_trader(program_id, leader_trader, &c.leader)?;
    if t.sub != 0 || lt.sub != 0 {
        return Err(RouterError::Isolated.into());
    }
    let (v, x) = load_lean(vault_ai)?;
    let mut b: Book = load_book(book_ai, program_id)?;
    key_is(market, &x.market)?;
    key_is(portfolio, &t.portfolio)?;
    key_is(leader_portfolio, &lt.portfolio)?;
    if t.market != v.market || c.market != v.market || lt.market != v.market || b.vault != *vault_ai.key {
        return Err(RouterError::BadAccount.into());
    }
    if t.has_pending != 0 {
        return Err(RouterError::RequestPending.into());
    }
    if b.len as usize >= MAX_PENDING - RESERVED_PENDING {
        return Err(RouterError::BookFull.into());
    }
    let others = accounts.get(12..).unwrap_or(&[]);
    let size = copy_size(market, portfolio, leader_portfolio, others, &c, asked)?;
    may_queue(vault_ai, &b, &t, market, portfolio, others, size)?;
    c.triggers = c.triggers.saturating_add(1);
    store(copy_ai, &c)?;
    msg!("copy {} {}", c.leader, size);
    enqueue(program_id, payer, wallet.key, Some((trader_ai, &mut t)), vault_ai, book_ai, &mut b, request_ai, system, size, None, 0)?;
    let mut r: Request = load(request_ai, program_id, REQUEST_MAGIC)?;
    r.kind = KIND_COPY;
    store(request_ai, &r)
}

/// The copy trade due (the size to queue); `InLine` when none is.
#[inline(never)]
fn copy_size(market: &AccountInfo, portfolio: &AccountInfo, leader_portfolio: &AccountInfo, others: &[AccountInfo], c: &Copy, asked: i128) -> Result<i128, ProgramError> {
    let m = lean_market(market)?;
    let mut markets = markets_in(others)?;
    markets.retain(|(k, _)| k != market.key);
    markets.push((*market.key, m));
    let price = m.mark;
    let held_now = held(portfolio, market.key, &m)?;
    let leader_pos = held(leader_portfolio, market.key, &m)?;
    let fe = lean::equity(&lean::portfolio_view(&portfolio.try_borrow_data()?)?, &markets)?;
    let le = lean::equity(&lean::portfolio_view(&leader_portfolio.try_borrow_data()?)?, &markets)?;
    let target = social::copy_target(leader_pos, le, fe, c.ratio_bps, c.max_notional, price)?;
    if !social::copy_due(held_now, target, price) {
        return Err(RouterError::InLine.into());
    }
    let delta = target - held_now;
    let size = if asked == 0 {
        delta
    } else if (asked > 0) == (delta > 0) && asked.unsigned_abs() <= delta.unsigned_abs() && asked.unsigned_abs() >= social::min_copy_part(delta, fe, price) {
        asked
    } else {
        return Err(RouterError::InvalidInstruction.into());
    };
    Ok(size)
}

pub const TAG_LEAN_TAKE_QUOTE: u8 = 65;
pub const TAG_LEAN_UNWIND: u8 = 66;
/// How far (bps) the lean mark may be from the reporters' median for `LeanUnwind`.
const UNWIND_NEAR_BPS: u128 = 5;

/// LeanUnwind: a vault that has had to get flat for its leavers for `UNWIND_GRACE_EPOCHS`
/// (`unwind_allowed_slot`) closes a trader on the other side of it: as much as the two hold against
/// each other, at the mark, no spread, while the mark is at the reporters' current median. Without it
/// one trader that stays put would keep every leaver waiting. Anyone may call it, for any trader.
///
/// Accounts as `LeanFill`, with 1 = the feed's report (read), 3 = the trader's wallet (read), 11 unused:
/// 0 caller [s], 1 report, 2 trader, 3 wallet, 4 book, 5 vault [w], 6 dex, 7 lean market [w],
/// 8 portfolio [w], 9 LP portfolio [w], 10 LP owner, 11 (any), 12 router authority, 13 vault program,
/// 14 lean engine, then the markets of the account's other legs [w] and its track record.
#[inline(never)]
pub fn unwind(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let (caller, report, trader_ai, wallet) = (acc(accounts, 0)?, acc(accounts, 1)?, acc(accounts, 2)?, acc(accounts, 3)?);
    let (vault_ai, dex, market, portfolio, lp) = (acc(accounts, 5)?, acc(accounts, 6)?, acc(accounts, 7)?, acc(accounts, 8)?, acc(accounts, 9)?);
    let (lp_owner, authority, vault_program, engine) = (acc(accounts, 10)?, acc(accounts, 12)?, acc(accounts, 13)?, acc(accounts, 14)?);
    signer(caller)?;
    for w in [vault_ai, market, portfolio, lp] {
        writable(w)?;
    }
    key_is(vault_program, &percolator_vault::id())?;
    key_is(engine, &lean::LEAN_PROGRAM_ID)?;
    let (ak, abump) = authority_address(program_id);
    key_is(authority, &ak)?;
    let t = load_trader(program_id, trader_ai, wallet.key)?;
    let (v, x) = load_lean(vault_ai)?;
    if t.market != v.market {
        return Err(RouterError::BadAccount.into());
    }
    key_is(dex, &v.market)?;
    key_is(market, &x.market)?;
    key_is(portfolio, &t.portfolio)?;
    key_is(lp, &v.lp_portfolio)?;
    key_is(lp_owner, &lv::lp_owner_address(&percolator_vault::id(), vault_ai.key).0)?;
    let now = Clock::get()?.slot;
    if v.needs_flat != 1 || now < percolator_vault::processor::unwind_allowed_slot(&v) {
        return Err(RouterError::TooEarly.into());
    }
    at_the_median(report, &v.oracle_feeds[0], lean_market(market)?.mark, now)?;
    settle_account(dex, lp, engine, accounts)?;
    settle_account(dex, portfolio, engine, accounts)?;
    let m = lean_market(market)?;
    crate::lean_record::before(program_id, accounts, &t, portfolio)?;
    let (theirs, ours) = (held(portfolio, market.key, &m)?, held(lp, market.key, &m)?);
    if theirs == 0 || ours == 0 || (theirs > 0) == (ours > 0) {
        return Err(RouterError::NotReducing.into());
    }
    let q = theirs.unsigned_abs().min(ours.unsigned_abs()) as i128;
    trade_through_vault(accounts, accounts.get(15..).unwrap_or(&[]), abump, &t, if theirs > 0 { -q } else { q }, 1, true, true)?;
    let traded = held(portfolio, market.key, &lean_market(market)?)? - theirs;
    crate::lean_record::after(program_id, accounts, &t, portfolio, m.market_id.min(u16::MAX as u64) as u16, traded, m.mark, 0)?;
    msg!("unwind {} {} {}", t.wallet, traded, m.mark);
    Ok(())
}
/// Fails unless `mark` is within `UNWIND_NEAR_BPS` of the feed's median, set in the last few slots.
#[inline(never)]
fn at_the_median(report: &AccountInfo, feed: &[u8; 32], mark: u64, now: u64) -> ProgramResult {
    let u = percolator_vault::reporter::read(report, feed).map_err(|_| RouterError::BadOracle)?;
    let (slot, _) = percolator_vault::reporter::posted_slots(&report.try_borrow_data()?);
    if u.price <= 0 || now > slot.saturating_add(lv::REPORT_MAX_AGE_SLOTS) {
        return Err(RouterError::BadOracle.into());
    }
    if (mark as u128).abs_diff(u.price as u128) * 10_000 > u.price as u128 * UNWIND_NEAR_BPS {
        return Err(RouterError::NotConverged.into());
    }
    Ok(())
}

/// LeanTakeQuote: the instant lane on a lean dex (`quote` for v16). The taker's transaction
/// carries a maker's signed quote (an Ed25519 verification just before this instruction) and the
/// trade goes through at once, at the quoted price, against the maker's lean portfolio
/// (`percolator_vault::processor::lean_maker`). The taker is held to what a lean fill holds it to:
/// its margin, close-only markets, isolated accounts, a trading key's limits and band; the quoted
/// price must be within `QUOTE_BAND_BPS` of the market's mark. Its track record books the trade.
///
/// Accounts: 0 wallet or its trading key [s], 1 trader [w], 2 portfolio [w], 3 dex, 4 lean
/// market [w], 5 maker account [w], 6 maker portfolio [w], 7 maker portfolio owner, 8 router
/// authority, 9 vault program, 10 lean engine, 11 instructions sysvar, then the markets of the
/// taker's other legs, its record and snapshot, and its session (for a trading key).
/// Data: size (i128, + = the taker buys), price (e6), last slot, quote id.
#[inline(never)]
pub fn take_quote(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    use crate::quote::{quote_message, signed_before, MAX_QUOTE_SLOTS, QUOTE_BAND_BPS};
    if data.len() != 40 {
        return Err(RouterError::InvalidInstruction.into());
    }
    let size = i128::from_le_bytes(data[..16].try_into().unwrap());
    let price = u64::from_le_bytes(data[16..24].try_into().unwrap());
    let expiry = u64::from_le_bytes(data[24..32].try_into().unwrap());
    let id = u64::from_le_bytes(data[32..40].try_into().unwrap());
    let (wallet, trader_ai, portfolio, dex, market) = (acc(accounts, 0)?, acc(accounts, 1)?, acc(accounts, 2)?, acc(accounts, 3)?, acc(accounts, 4)?);
    let (maker_ai, maker_pf, maker_owner, authority, vault_program, engine, sysvar) =
        (acc(accounts, 5)?, acc(accounts, 6)?, acc(accounts, 7)?, acc(accounts, 8)?, acc(accounts, 9)?, acc(accounts, 10)?, acc(accounts, 11)?);
    for w in [trader_ai, portfolio, market, maker_ai, maker_pf] {
        writable(w)?;
    }
    key_is(vault_program, &percolator_vault::id())?;
    key_is(engine, &lean::LEAN_PROGRAM_ID)?;
    let (ak, abump) = authority_address(program_id);
    key_is(authority, &ak)?;
    if size == 0 || size == i128::MIN || size.unsigned_abs() > u64::MAX as u128 || price == 0 {
        return Err(RouterError::BadQuote.into());
    }
    let owner = load::<TraderState>(trader_ai, program_id, TRADER_MAGIC)?.wallet;
    let t = load_trader(program_id, trader_ai, &owner)?;
    key_is(dex, &t.market)?;
    key_is(portfolio, &t.portfolio)?;
    let m = lean_market(market)?;
    // Only one of our vaults' markets: anyone may open a market of their own on the dex, and its
    // price is then what they say it is.
    if m.dex != *dex.key || !lv::is_a_vaults_market(&percolator_vault::id(), &m) {
        return Err(RouterError::BadAccount.into());
    }
    // Not beside a queued trade: that one was checked against the account as it is now.
    if t.has_pending != 0 {
        return Err(RouterError::RequestPending.into());
    }
    let [m_market, m_wallet, m_portfolio, m_owner] = percolator_vault::maker::keys(maker_ai, &percolator_vault::id())?;
    if m_market != *market.key || m_portfolio != *maker_pf.key || m_owner != *maker_owner.key || m_wallet == owner || m_wallet == *wallet.key {
        return Err(RouterError::BadAccount.into());
    }
    // The maker signed exactly this, for this trading account, on this market.
    let (pk, signed) = signed_before(sysvar)?;
    if pk != m_wallet || signed != quote_message(maker_ai.key, trader_ai.key, m.market_id.min(u16::MAX as u64) as u16, size, price, expiry, id) {
        return Err(RouterError::BadQuote.into());
    }
    let slot = Clock::get()?.slot;
    if slot > expiry || expiry > slot.saturating_add(MAX_QUOTE_SLOTS) {
        return Err(RouterError::QuoteExpired.into());
    }
    if (price as u128).abs_diff(m.mark as u128).saturating_mul(10_000) > (m.mark as u128).saturating_mul(QUOTE_BAND_BPS) {
        return Err(RouterError::PriceBand.into());
    }
    // (An old price is no anchor for the band.)
    if !m.fresh_at(slot, lv::PRICE_MAX_AGE_SLOTS) {
        return Err(RouterError::BadOracle.into());
    }
    settle_account(dex, maker_pf, engine, accounts)?;
    settle_account(dex, portfolio, engine, accounts)?;
    let before = held(portfolio, market.key, &m)?;
    let reduces = before != 0 && (before > 0) != (size > 0) && size.unsigned_abs() <= before.unsigned_abs();
    // A trading key is held to its own band (a quote is the price paid).
    if let Some(bps) = session::authorize(program_id, accounts, wallet, &owner, &t.market, session::notional(size, price), reduces)? {
        if (price as u128).abs_diff(m.mark as u128).saturating_mul(10_000) > (m.mark as u128).saturating_mul(bps as u128) {
            return Err(RouterError::PriceBand.into());
        }
    }
    let trailing = &accounts[12..];
    if !reduces {
        if m.status != 0 {
            return Err(RouterError::CloseOnly.into());
        }
        let pv = lean::portfolio_view(&portfolio.try_borrow_data()?)?;
        if t.sub != 0 && pv.legs.iter().any(|(_, l)| l.market != *market.key && l.raw_basis != 0) {
            return Err(RouterError::Isolated.into());
        }
        let mut markets = markets_in(trailing)?;
        markets.retain(|(k, _)| k != market.key);
        markets.push((*market.key, m));
        if !margin_covers(&pv, &markets, market.key, size, 1)? {
            return Err(RouterError::InsufficientMargin.into());
        }
        prices_current(portfolio, trailing, Some(market.key))?;
    }
    crate::lean_record::before(program_id, accounts, &t, portfolio)?;
    // Through the vault program, which uses the quote id up and signs for the maker's portfolio;
    // the router signs for the taker's.
    let mut d = vec![percolator_vault::processor::lean_maker::TAG_LEAN_QUOTE_TRADE];
    d.extend_from_slice(&size.to_le_bytes());
    d.extend_from_slice(&price.to_le_bytes());
    d.extend_from_slice(&id.to_le_bytes());
    let mut metas = vec![
        AccountMeta::new_readonly(ak, true),
        AccountMeta::new(*maker_ai.key, false),
        AccountMeta::new_readonly(*dex.key, false),
        AccountMeta::new(*market.key, false),
        AccountMeta::new(*portfolio.key, false),
        AccountMeta::new_readonly(*trader_ai.key, true),
        AccountMeta::new(*maker_pf.key, false),
        AccountMeta::new_readonly(*maker_owner.key, false),
        AccountMeta::new_readonly(*engine.key, false),
    ];
    let mut infos = vec![authority.clone(), maker_ai.clone(), dex.clone(), market.clone(), portfolio.clone(), trader_ai.clone(), maker_pf.clone(), maker_owner.clone(), engine.clone(), vault_program.clone()];
    let mut legs = lean::markets_of(&[&lean::portfolio_view(&portfolio.try_borrow_data()?)?, &lean::portfolio_view(&maker_pf.try_borrow_data()?)?], None);
    legs.retain(|k| k != market.key);
    metas.extend(legs.iter().map(|k| AccountMeta::new(*k, false)));
    lv::push_markets(&mut infos, &legs, trailing)?;
    invoke_signed(&Instruction { program_id: percolator_vault::id(), accounts: metas, data: d }, &infos, &[&[SEED_AUTHORITY, &[abump]], trader_seeds!(t)])?;
    let traded = held(portfolio, market.key, &lean_market(market)?)? - before;
    crate::lean_record::after(program_id, accounts, &t, portfolio, m.market_id.min(u16::MAX as u64) as u16, traded, price, 0)?;
    msg!("quote {} {} {}", id, traded, price);
    Ok(())
}
