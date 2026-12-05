//! Stage 0b spike: the seam between the Turbopump router and the percolator-lean v2 engine.
//! Throwaway, X1 testnet only. It shows the router can:
//!   - own traders' engine portfolios through its own addresses (PDAs), as it does on v16,
//!   - be the market's price authority and write the reporters' median into it (op 4),
//!   - fill by signing BOTH sides of an op 11 trade at the engine's mark (= that median),
//!   - withdraw for a trader (op 7),
//!   - act as an op 23 matcher, and whether it can also be the op 23 caller at the same time.
//!
//! Tags: 0 InitPortfolio, 1 PushPrice, 2 MatcherQuote (called BY the engine), 3 Fill,
//!       4 Withdraw, 5 ProbeOp23 (router calls op 23 with itself as matcher), 6 InitMatcherCtx,
//!       7 BindLpMatcher.
use solana_program::{
    account_info::AccountInfo, clock::Clock, entrypoint, entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction}, msg, program::invoke_signed, program_error::ProgramError,
    pubkey, pubkey::Pubkey, rent::Rent, system_instruction, sysvar::Sysvar,
};

entrypoint!(process);

/// The engine (lean v2 core on X1 testnet) and our router (the median's home).
pub const ENGINE: Pubkey = pubkey!("E3ZM3KmZuW2s6fn4cp9mnv3vKdKxsK9RDYwV2Kmqvwze");
pub const ROUTER: Pubkey = pubkey!("DkK9TSMpVXLq26HeqxTXLysXyRKDYHTKU94SLFDWgjw3");
const PFL_SIZE: u64 = 976;
const CTX_SIZE: u64 = 144;
const MAGIC_MRET: u32 = 0x5445_524D;
const REPORT_MAGIC: u64 = 0x5052_4943_4552_5054;
/// A report older than this many slots is not pushed (the median itself is 2 slots fresh).
const MAX_REPORT_AGE: u64 = 10;

fn err(code: u32) -> ProgramError { ProgramError::Custom(code) }
fn u64_at(d: &[u8], o: usize) -> u64 { u64::from_le_bytes(d[o..o + 8].try_into().unwrap()) }

pub fn owner_pda(who: &Pubkey) -> (Pubkey, u8) { Pubkey::find_program_address(&[b"owner", who.as_ref()], &crate::ID) }
pub fn pfl_pda(who: &Pubkey) -> (Pubkey, u8) { Pubkey::find_program_address(&[b"pfl", who.as_ref()], &crate::ID) }
pub fn oracle_pda() -> (Pubkey, u8) { Pubkey::find_program_address(&[b"oracle"], &crate::ID) }
pub fn ctx_pda() -> (Pubkey, u8) { Pubkey::find_program_address(&[b"mctx"], &crate::ID) }
/// The LP (the vault's side) is "who" = this fixed label, so its owner PDA is the router's alone.
pub const LP_LABEL: Pubkey = pubkey!("LPv1111111111111111111111111111111111111111");

solana_program::declare_id!("4hNu3wjnMRp8LBLReFyEzsHq7hKNocyUE3G6RmmkRS6t");

fn w(k: &Pubkey) -> AccountMeta { AccountMeta::new(*k, false) }
fn r(k: &Pubkey) -> AccountMeta { AccountMeta::new_readonly(*k, false) }
fn s(k: &Pubkey) -> AccountMeta { AccountMeta::new_readonly(*k, true) }

fn key_is(a: &AccountInfo, k: &Pubkey) -> ProgramResult { if a.key == k { Ok(()) } else { Err(err(1)) } }

pub fn process(_pid: &Pubkey, accs: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let tag = *data.first().ok_or(err(0))?;
    match tag {
        0 => init_portfolio(accs, data),
        1 => push_price(accs),
        2 => matcher_quote(accs, data),
        3 => fill(accs, data),
        4 => withdraw(accs, data),
        5 => probe_op23(accs, data),
        6 => init_ctx(accs),
        7 => bind_lp(accs),
        _ => Err(err(0)),
    }
}

/// [payer S W, who (S unless LP), pfl W, owner PDA, dex W, engine, system]; data [0, is_lp]
fn init_portfolio(a: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let [payer, who, pfl, owner, dex, engine, system, ..] = a else { return Err(ProgramError::NotEnoughAccountKeys) };
    key_is(engine, &ENGINE)?;
    let is_lp = d.get(1).copied().unwrap_or(0) == 1;
    if is_lp { key_is(who, &LP_LABEL)?; } else if !who.is_signer { return Err(ProgramError::MissingRequiredSignature); }
    let (pk, pb) = pfl_pda(who.key);
    let (ok, ob) = owner_pda(who.key);
    key_is(pfl, &pk)?; key_is(owner, &ok)?;
    let lamports = Rent::get()?.minimum_balance(PFL_SIZE as usize);
    invoke_signed(&system_instruction::create_account(payer.key, pfl.key, lamports, PFL_SIZE, &ENGINE),
        &[payer.clone(), pfl.clone(), system.clone()], &[&[b"pfl", who.key.as_ref(), &[pb]]])?;
    invoke_signed(&Instruction { program_id: ENGINE, accounts: vec![w(dex.key), w(pfl.key), s(owner.key)], data: vec![5] },
        &[dex.clone(), pfl.clone(), owner.clone(), engine.clone()], &[&[b"owner", who.key.as_ref(), &[ob]]])
}

/// [mkt W, oracle PDA, report, engine]: the router's median price for the feed -> the engine's mark.
/// (Spike: any report of our router. The real router keeps the lean market <-> feed binding.)
fn push_price(a: &[AccountInfo]) -> ProgramResult {
    let [mkt, oracle, report, engine, ..] = a else { return Err(ProgramError::NotEnoughAccountKeys) };
    key_is(engine, &ENGINE)?;
    let (ok, ob) = oracle_pda();
    key_is(oracle, &ok)?;
    if report.owner != &ROUTER { return Err(err(2)); }
    let rd = report.try_borrow_data()?;
    if rd.len() < 88 || u64_at(&rd, 0) != REPORT_MAGIC { return Err(err(3)); }
    let (price, slot) = (u64_at(&rd, 40), u64_at(&rd, 72));
    let now = Clock::get()?.slot;
    if now > slot + MAX_REPORT_AGE { msg!("report from slot {} is old (now {})", slot, now); return Err(err(4)); }
    drop(rd);
    let mut ix = vec![4u8];
    ix.extend_from_slice(&price.to_le_bytes());
    ix.push(0);
    ix.extend_from_slice(&0u64.to_le_bytes());
    invoke_signed(&Instruction { program_id: ENGINE, accounts: vec![w(mkt.key), s(oracle.key)], data: ix },
        &[mkt.clone(), oracle.clone(), engine.clone()], &[&[b"oracle", &[ob]]])
}

/// Called by the engine during op 23 with [ctx W, ...]: quote every leg at the engine's own mark
/// (the median the router pushed), full size. Request: [2, k, .., seq@24, legs@32 (48 B each:
/// mode, takerIsLong, isRamping, .., mid@8, maxQty@16, limit@24, mark@32, maxMove@40)].
fn matcher_quote(a: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let ctx = a.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
    key_is(ctx, &ctx_pda().0)?;
    if d.len() < 32 { return Err(err(5)); }
    let k = d[1] as usize;
    if k == 0 || k > 8 || d.len() < 32 + 48 * k { return Err(err(5)); }
    let mut c = ctx.try_borrow_mut_data()?;
    for i in 0..k {
        let o = 32 + 48 * i;
        if d[o + 2] != 0 { return Err(err(6)); } // ramping: no quote
        c[16 + 16 * i..24 + 16 * i].copy_from_slice(&d[o + 32..o + 40]); // exec price = mark
        c[24 + 16 * i..32 + 16 * i].copy_from_slice(&d[o + 16..o + 24]); // fill = asked
    }
    c[0..4].copy_from_slice(&MAGIC_MRET.to_le_bytes());
    c[4..8].copy_from_slice(&0u32.to_le_bytes());
    c[8..16].copy_from_slice(&d[24..32]);
    Ok(())
}

/// [taker S, dex W, mkt W, taker pfl W, taker owner PDA, lp pfl W, lp owner PDA, engine];
/// data [3, taker_long, mode, qty u64]. The router signs both owners; price 0 = the engine's mark.
fn fill(a: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let [taker, dex, mkt, tpfl, towner, lpfl, lowner, engine, ..] = a else { return Err(ProgramError::NotEnoughAccountKeys) };
    key_is(engine, &ENGINE)?;
    if !taker.is_signer || d.len() < 11 { return Err(ProgramError::MissingRequiredSignature); }
    let (tk, tb) = owner_pda(taker.key);
    let (lk, lb) = owner_pda(&LP_LABEL);
    key_is(towner, &tk)?; key_is(lowner, &lk)?;
    key_is(tpfl, &pfl_pda(taker.key).0)?; key_is(lpfl, &pfl_pda(&LP_LABEL).0)?;
    let (long_pfl, long_own, short_pfl, short_own) =
        if d[1] == 1 { (tpfl, towner, lpfl, lowner) } else { (lpfl, lowner, tpfl, towner) };
    let mut ix = vec![11u8, d[2]];
    ix.extend_from_slice(&d[3..11]);
    ix.extend_from_slice(&0u64.to_le_bytes());
    invoke_signed(&Instruction { program_id: ENGINE,
        accounts: vec![w(dex.key), w(mkt.key), w(long_pfl.key), s(long_own.key), w(short_pfl.key), s(short_own.key)], data: ix },
        &[dex.clone(), mkt.clone(), long_pfl.clone(), long_own.clone(), short_pfl.clone(), short_own.clone(), engine.clone()],
        &[&[b"owner", taker.key.as_ref(), &[tb]], &[b"owner", LP_LABEL.as_ref(), &[lb]]])
}

/// [who S, dex W, pfl W, owner PDA, dest tok W, mint, vault W, token program, engine, markets...];
/// data [4, amount u64].
fn withdraw(a: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let [who, dex, pfl, owner, dest, mint, vault, tokp, engine, rest @ ..] = a else { return Err(ProgramError::NotEnoughAccountKeys) };
    key_is(engine, &ENGINE)?;
    if !who.is_signer || d.len() < 9 { return Err(ProgramError::MissingRequiredSignature); }
    let (ok, ob) = owner_pda(who.key);
    key_is(owner, &ok)?; key_is(pfl, &pfl_pda(who.key).0)?;
    let mut ix = vec![7u8];
    ix.extend_from_slice(&d[1..9]);
    let mut metas = vec![w(dex.key), w(pfl.key), s(owner.key), w(dest.key), r(mint.key), w(vault.key), r(tokp.key)];
    let mut infos = vec![dex.clone(), pfl.clone(), owner.clone(), dest.clone(), mint.clone(), vault.clone(), tokp.clone(), engine.clone()];
    for m in rest { metas.push(if m.is_writable { w(m.key) } else { r(m.key) }); infos.push(m.clone()); }
    invoke_signed(&Instruction { program_id: ENGINE, accounts: metas, data: ix }, &infos, &[&[b"owner", who.key.as_ref(), &[ob]]])
}

/// [taker S, dex W, taker pfl W, taker owner PDA, lp pfl W, this program, ctx W, mkt W, engine];
/// data [5, taker_long, qty u64]: the router calls op 23 with ITSELF as the matcher.
fn probe_op23(a: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let [taker, dex, tpfl, towner, lpfl, me, ctx, mkt, engine, ..] = a else { return Err(ProgramError::NotEnoughAccountKeys) };
    key_is(engine, &ENGINE)?;
    if !taker.is_signer || d.len() < 10 { return Err(ProgramError::MissingRequiredSignature); }
    let (tk, tb) = owner_pda(taker.key);
    key_is(towner, &tk)?;
    let mut ix = vec![23u8, 1, 0, d[1]];
    ix.extend_from_slice(&d[2..10]);
    ix.extend_from_slice(&0u64.to_le_bytes());
    invoke_signed(&Instruction { program_id: ENGINE,
        accounts: vec![w(dex.key), w(tpfl.key), s(towner.key), w(lpfl.key), r(me.key), w(ctx.key), w(mkt.key)], data: ix },
        &[dex.clone(), tpfl.clone(), towner.clone(), lpfl.clone(), me.clone(), ctx.clone(), mkt.clone(), engine.clone()],
        &[&[b"owner", taker.key.as_ref(), &[tb]]])
}

/// [payer S W, ctx W, system]: the router's matcher context (MRET header + 8 quote slots).
fn init_ctx(a: &[AccountInfo]) -> ProgramResult {
    let [payer, ctx, system, ..] = a else { return Err(ProgramError::NotEnoughAccountKeys) };
    let (ck, cb) = ctx_pda();
    key_is(ctx, &ck)?;
    let lamports = Rent::get()?.minimum_balance(CTX_SIZE as usize);
    invoke_signed(&system_instruction::create_account(payer.key, ctx.key, lamports, CTX_SIZE, &crate::ID),
        &[payer.clone(), ctx.clone(), system.clone()], &[&[b"mctx", &[cb]]])?;
    ctx.try_borrow_mut_data()?[0..4].copy_from_slice(&MAGIC_MRET.to_le_bytes());
    Ok(())
}

/// [lp pfl W, lp owner PDA, ctx, engine]: bind the LP portfolio to the router's matcher (op 22).
fn bind_lp(a: &[AccountInfo]) -> ProgramResult {
    let [lpfl, lowner, ctx, engine, ..] = a else { return Err(ProgramError::NotEnoughAccountKeys) };
    key_is(engine, &ENGINE)?;
    let (lk, lb) = owner_pda(&LP_LABEL);
    key_is(lowner, &lk)?; key_is(ctx, &ctx_pda().0)?;
    invoke_signed(&Instruction { program_id: ENGINE, accounts: vec![w(lpfl.key), s(lowner.key), r(ctx.key)], data: vec![22] },
        &[lpfl.clone(), lowner.clone(), ctx.clone(), engine.clone()], &[&[b"owner", LP_LABEL.as_ref(), &[lb]]])
}
