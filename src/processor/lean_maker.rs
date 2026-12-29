//! Makers on the lean v2 engine (2026-12-06): the instant lane of `crate::maker`, ported. A maker
//! signs prices off chain for one taker at a time; the taker's transaction carries the signature
//! and the router's `LeanTakeQuote` checks it and trades it at once, at the quoted price, against
//! the maker's lean portfolio. Nobody can trade ahead of it: the price was fixed by the maker
//! before the taker sent anything, and the quote names the taker's trading account. The vault and
//! its depositors take no part: only the maker's own money is on the other side.
//!
//! The lean engine trades only when both portfolios' owners sign, so the maker's portfolio is
//! owned by an address of this program (`["lean_mkr", maker account]`): the maker funds it with
//! the engine's `DepositCollateral` (anyone may deposit), takes money out with `LeanMakerWithdraw`
//! (its wallet signs, only to its own token account), and its portfolio trades only as the router
//! asks in `LeanQuoteTrade`, at one quote's size and price, each quote id once.
//!
//! The maker account is `crate::maker`'s (`["maker", lean market, wallet]`, the same layout):
//! `market` the lean market, `portfolio` the lean portfolio, `delegate` its owner address.

use super::*;
use solana_program::{msg, program_error::ProgramError};
use crate::lean;
use crate::maker::{self, MakerState, MAKER_ACCOUNT_LEN, MAKER_MAGIC};

pub const TAG_LEAN_OPEN_MAKER: u8 = 59;
pub const TAG_LEAN_MAKER_WITHDRAW: u8 = 60;
pub const TAG_LEAN_QUOTE_TRADE: u8 = 61;

pub const SEED_LEAN_MAKER_OWNER: &[u8] = b"lean_mkr";
pub const SEED_LEAN_MAKER_PORTFOLIO: &[u8] = b"lean_mkr_pfl";

pub fn owner_address(program_id: &Pubkey, maker_key: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_LEAN_MAKER_OWNER, maker_key.as_ref()], program_id)
}
pub fn portfolio_address(program_id: &Pubkey, maker_key: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_LEAN_MAKER_PORTFOLIO, maker_key.as_ref()], program_id)
}

fn load_boxed(ai: &AccountInfo, program_id: &Pubkey) -> Result<Box<MakerState>, ProgramError> {
    Ok(Box::new(maker::load(ai, program_id)?))
}

/// `LeanOpenMaker` (the maker's wallet signs and pays): the maker account for `wallet` on a lean
/// market and its lean portfolio, owned by this program's address for it.
///
/// Accounts: 0 wallet [s, w], 1 maker account [w], 2 dex, 3 lean market, 4 portfolio [w],
/// 5 portfolio owner, 6 lean engine, 7 system program.
pub fn lean_open_maker(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let wallet = acc(accounts, 0)?;
    let maker_ai = acc(accounts, 1)?;
    let dex = acc(accounts, 2)?;
    let market = acc(accounts, 3)?;
    let portfolio = acc(accounts, 4)?;
    let owner = acc(accounts, 5)?;
    let engine = acc(accounts, 6)?;
    let system = acc(accounts, 7)?;
    signer(wallet)?;
    for w in [wallet, maker_ai, portfolio] {
        writable(w)?;
    }
    key_is(engine, &lean::LEAN_PROGRAM_ID)?;
    key_is(system, &system_program::ID)?;
    if market.owner != &lean::LEAN_PROGRAM_ID {
        return Err(VaultError::BadAccount.into());
    }
    let mv = lean::market_view(&market.try_borrow_data()?)?;
    if mv.dex != *dex.key || !lean_vault::is_a_vaults_market(program_id, &mv) {
        return Err(VaultError::BadAccount.into());
    }
    let (mk, mbump) = maker::maker_address(program_id, market.key, wallet.key);
    key_is(maker_ai, &mk)?;
    let (ok, obump) = owner_address(program_id, &mk);
    key_is(owner, &ok)?;
    let (pk, pbump) = portfolio_address(program_id, &mk);
    key_is(portfolio, &pk)?;
    create_pda_account(wallet, maker_ai, system, program_id, MAKER_ACCOUNT_LEN, &[maker::SEED_MAKER, market.key.as_ref(), wallet.key.as_ref(), &[mbump]])?;
    create_pda_account(wallet, portfolio, system, &lean::LEAN_PROGRAM_ID, lean::pfl_off::SIZE, &[SEED_LEAN_MAKER_PORTFOLIO, mk.as_ref(), &[pbump]])?;
    invoke_signed(
        &lean::init_portfolio(dex.key, portfolio.key, &ok),
        &[dex.clone(), portfolio.clone(), owner.clone(), engine.clone()],
        &[&[SEED_LEAN_MAKER_OWNER, mk.as_ref(), &[obump]], &[SEED_LEAN_MAKER_PORTFOLIO, mk.as_ref(), &[pbump]]],
    )?;
    let mut m: Box<MakerState> = Box::new(bytemuck::Zeroable::zeroed());
    m.magic = MAKER_MAGIC;
    m.market = *market.key;
    m.wallet = *wallet.key;
    m.portfolio = pk;
    m.delegate = ok;
    m.bump = mbump;
    maker::store(maker_ai, &m)?;
    msg!("lean maker {} for {}", mk, wallet.key);
    Ok(())
}

/// `LeanMakerWithdraw` (the maker's wallet signs): `amount` from the maker's lean portfolio to a
/// token account of the wallet's own, as far as the engine allows (its margin).
///
/// Accounts: 0 wallet [s], 1 maker account, 2 dex, 3 mint, 4 portfolio [w], 5 portfolio
/// owner, 6 destination token account [w], 7 dex token vault [w], 8 token program, 9 lean engine,
/// then the markets of the portfolio's legs [w]. Data: amount (u64).
pub fn lean_maker_withdraw(program_id: &Pubkey, accounts: &[AccountInfo], amount: u64) -> ProgramResult {
    let wallet = acc(accounts, 0)?;
    let maker_ai = acc(accounts, 1)?;
    let dex = acc(accounts, 2)?;
    let mint = acc(accounts, 3)?;
    let portfolio = acc(accounts, 4)?;
    let owner = acc(accounts, 5)?;
    let to = acc(accounts, 6)?;
    let dex_vault = acc(accounts, 7)?;
    let token = acc(accounts, 8)?;
    let engine = acc(accounts, 9)?;
    signer(wallet)?;
    for w in [portfolio, to, dex_vault] {
        writable(w)?;
    }
    key_is(token, &spl_token::ID)?;
    key_is(engine, &lean::LEAN_PROGRAM_ID)?;
    let m = load_boxed(maker_ai, program_id)?;
    if m.wallet != *wallet.key || m.portfolio != *portfolio.key || m.delegate != *owner.key {
        return Err(VaultError::BadAccount.into());
    }
    let dest = TokenAccount::unpack(&to.try_borrow_data()?).map_err(|_| VaultError::BadAccount)?;
    if dest.owner != *wallet.key || dest.mint != *mint.key || to.owner != &spl_token::ID {
        return Err(VaultError::BadAccount.into());
    }
    let trailing = &accounts[10..];
    // Money leaves only at a current price: settled at each market's price, none of them old.
    lean_vault::refresh(dex, portfolio, engine, trailing)?;
    let legs = lean::portfolio_view(&portfolio.try_borrow_data()?)?.leg_markets();
    let mut infos = vec![dex.clone(), portfolio.clone(), owner.clone(), to.clone(), mint.clone(), dex_vault.clone(), token.clone(), engine.clone()];
    lean_vault::push_markets(&mut infos, &legs, trailing)?;
    let now = Clock::get()?.slot;
    for a in &infos[8..] {
        if !lean::market_view(&a.try_borrow_data()?)?.fresh_at(now, lean_vault::PRICE_MAX_AGE_SLOTS) {
            return Err(VaultError::BadOracle.into());
        }
    }
    let (_, obump) = owner_address(program_id, maker_ai.key);
    invoke_signed(
        &lean::withdraw(dex.key, mint.key, portfolio.key, owner.key, to.key, amount, &legs),
        &infos,
        &[&[SEED_LEAN_MAKER_OWNER, maker_ai.key.as_ref(), &[obump]]],
    )
}

/// `LeanQuoteTrade` (router-signed, from `LeanTakeQuote` once it checked the maker's signature):
/// trades one quote between the taker's portfolio (its owner signs through the router) and the
/// maker's, `size` (+ = the taker buys) at `price`. The quote id is used up here.
///
/// Accounts: 0 router authority [s], 1 maker account [w], 2 dex, 3 lean market [w], 4 taker
/// portfolio [w], 5 taker portfolio owner [s], 6 maker portfolio [w], 7 maker portfolio owner,
/// 8 lean engine, then the markets of either portfolio's other legs [w]
/// (both up to date in them). Data: size (i128), price
/// (u64), quote id (u64).
pub fn lean_quote_trade(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() != 32 {
        return Err(VaultError::InvalidInstruction.into());
    }
    let size = i128::from_le_bytes(data[..16].try_into().unwrap());
    let price = u64::from_le_bytes(data[16..24].try_into().unwrap());
    let id = u64::from_le_bytes(data[24..32].try_into().unwrap());
    let router = acc(accounts, 0)?;
    let maker_ai = acc(accounts, 1)?;
    let dex = acc(accounts, 2)?;
    let market = acc(accounts, 3)?;
    let taker = acc(accounts, 4)?;
    let taker_owner = acc(accounts, 5)?;
    let maker_pf = acc(accounts, 6)?;
    let maker_owner = acc(accounts, 7)?;
    let engine = acc(accounts, 8)?;
    router_signed(router)?;
    signer(taker_owner)?;
    for w in [maker_ai, market, taker, maker_pf] {
        writable(w)?;
    }
    key_is(engine, &lean::LEAN_PROGRAM_ID)?;
    if size == 0 || size.unsigned_abs() > u64::MAX as u128 || price == 0 || taker.key == maker_pf.key {
        return Err(VaultError::InvalidParams.into());
    }
    lean::expect(taker, lean::MAGIC_PORTFOLIO, lean::pfl_off::SIZE)?;
    let mut m = load_boxed(maker_ai, program_id)?;
    if m.market != *market.key || m.portfolio != *maker_pf.key || m.delegate != *maker_owner.key {
        return Err(VaultError::BadAccount.into());
    }
    maker::use_quote(&mut m, id)?;
    m.fills = m.fills.saturating_add(1);
    maker::store(maker_ai, &m)?;
    let (buyer, buyer_owner, seller, seller_owner) =
        if size > 0 { (taker.key, taker_owner.key, maker_pf.key, maker_owner.key) } else { (maker_pf.key, maker_owner.key, taker.key, taker_owner.key) };
    let markets = lean::markets_of(
        &[&lean::portfolio_view(&taker.try_borrow_data()?)?, &lean::portfolio_view(&maker_pf.try_borrow_data()?)?],
        Some((lean::market_view(&market.try_borrow_data()?)?.market_id, *market.key)),
    );
    let mut infos = vec![dex.clone(), taker.clone(), taker_owner.clone(), maker_pf.clone(), maker_owner.clone(), engine.clone()];
    lean_vault::push_markets(&mut infos, &markets, accounts)?;
    let (_, obump) = owner_address(program_id, maker_ai.key);
    invoke_signed(
        &lean::trade(dex.key, market.key, buyer, buyer_owner, seller, seller_owner, size.unsigned_abs() as u64, price, (false, false), &markets),
        &infos,
        &[&[SEED_LEAN_MAKER_OWNER, maker_ai.key.as_ref(), &[obump]]],
    )
}
