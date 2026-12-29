//! The work pool (2026-12-05): a vault pays the people who keep its market running (price
//! reporters and keepers) from its own fees, with no key in between.
//!
//! Self-adjusting, nobody sets a rate:
//! - At each `HarvestFees` the pool takes up to `POOL_MAX_BPS` (10%) of the harvested fees, but only
//!   until it holds `POOL_CAP`. Beyond that the fees stay with the depositors. A busy market fills
//!   its pool with a small share of its fees and keeps the rest; a quiet one gives up to 10%.
//! - Work is paid at fixed amounts: `REPORTER_RATE` per credit in the feed's tally (a reporter whose
//!   price was in an accepted median, at most once a minute: router `credit_tally`), and
//!   `KEEPER_RATE` per roll of a flat vault, margin top-up or cover payment (at most
//!   `KEEPER_PAYS_PER_EPOCH` an epoch). If the pool is short, reporters are paid pro rata and the
//!   rest of that work goes unpaid: the pool can never pay out more than it holds.
//! - The pool's money stays in the vault's buffer, set aside like the opener's cut (counted in
//!   `reserved_assets`, so outside the vault's value); it only leaves as pay.
//!
//! Instructions: `OpenWorkPool` (anyone, once per vault), `PayReporters` (anyone), and
//! `ClaimKeeperPay` (whoever did the work, in the same transaction right after it).
use bytemuck::{Pod, Zeroable};
use solana_program::{msg, program_error::ProgramError, sysvar::instructions as ixs};

use super::*;
use crate::reporter;

pub const POOL_MAGIC: u64 = u64::from_le_bytes(*b"PVWKPOOL");
pub const SEED_WORK_POOL: &[u8] = b"work_pool";
/// The most of each harvest the pool takes (bps).
pub const POOL_MAX_BPS: u64 = 1_000;
/// The most the pool holds (collateral atoms: 200 USDC).
pub const POOL_CAP: u64 = 200_000_000;
/// Pay per tally credit (0.002 USDC): at most ~1,440 credits a day per feed, ~2.9 USDC a day.
pub const REPORTER_RATE: u64 = 2_000;
/// Pay per piece of keeper work (0.02 USDC).
pub const KEEPER_RATE: u64 = 20_000;
pub const KEEPER_PAYS_PER_EPOCH: u8 = 8;

#[derive(Clone, Copy, Pod, Zeroable, Debug)]
#[repr(C, packed)]
pub struct WorkPool {
    pub magic: u64,
    pub vault: Pubkey,
    /// What the pool holds now (inside the buffer, in `reserved_assets`).
    pub balance: u64,
    pub total_in: u64,
    pub total_paid: u64,
    /// The epoch the keeper count is for, and how many keeper pays it has had.
    pub keeper_epoch: u64,
    /// The last epoch whose roll was paid (one roll pay per epoch).
    pub last_roll_epoch: u64,
    /// The tally as last paid: who held each seat and its count then.
    pub snap_keys: [Pubkey; reporter::TALLY_SEATS],
    pub snap_counts: [u64; reporter::TALLY_SEATS],
    pub keeper_paid: u8,
    pub bump: u8,
    pub _pad: [u8; 6],
}
pub const POOL_LEN: usize = core::mem::size_of::<WorkPool>();

pub fn pool_address(program_id: &Pubkey, vault: &Pubkey) -> (Pubkey, u8) {
    child_address(program_id, SEED_WORK_POOL, vault)
}

fn load_pool(ai: &AccountInfo, program_id: &Pubkey, vault: &Pubkey) -> Result<WorkPool, VaultError> {
    if ai.owner != program_id || ai.data_len() != POOL_LEN || *ai.key != pool_address(program_id, vault).0 {
        return Err(VaultError::BadAccount);
    }
    let p: WorkPool = bytemuck::pod_read_unaligned(&ai.try_borrow_data().map_err(|_| VaultError::BadAccount)?);
    if p.magic != POOL_MAGIC || p.vault != *vault {
        return Err(VaultError::BadAccount);
    }
    Ok(p)
}
fn store_pool(ai: &AccountInfo, p: &WorkPool) -> ProgramResult {
    ai.try_borrow_mut_data()?.copy_from_slice(bytemuck::bytes_of(p));
    Ok(())
}

/// What the pool owes each seat since it last paid, in tally credits.
fn owed(p: &WorkPool, t: &reporter::Tally) -> [u64; reporter::TALLY_SEATS] {
    let mut o = [0u64; reporter::TALLY_SEATS];
    for (i, owed) in o.iter_mut().enumerate() {
        if t.keys[i] == Pubkey::default() {
            continue;
        }
        // A new holder of the seat: its count started from 0 (router `credit_tally`).
        *owed = if t.keys[i] == p.snap_keys[i] { t.counts[i].saturating_sub(p.snap_counts[i]) } else { t.counts[i] };
    }
    o
}

/// OpenWorkPool: accounts 0 payer [s, w], 1 vault, 2 pool [w], 3 system, 4 the feed's tally
/// (router; need not exist yet). Starts counting from the tally as it is now.
pub fn open_pool(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let (payer, vault_ai, pool_ai, system, tally_ai) = (acc(accounts, 0)?, acc(accounts, 1)?, acc(accounts, 2)?, acc(accounts, 3)?, acc(accounts, 4)?);
    signer(payer)?;
    writable(pool_ai)?;
    key_is(system, &system_program::ID)?;
    let v = state::load_vault_any(vault_ai, program_id)?;
    let vault_key = *vault_ai.key;
    let (key, bump) = pool_address(program_id, &vault_key);
    key_is(pool_ai, &key)?;
    create_pda_account(payer, pool_ai, system, program_id, POOL_LEN, &[SEED_WORK_POOL, vault_key.as_ref(), &[bump]])?;
    let mut p = WorkPool::zeroed();
    p.magic = POOL_MAGIC;
    p.vault = vault_key;
    p.bump = bump;
    p.keeper_epoch = v.epoch;
    p.last_roll_epoch = v.epoch;
    key_is(tally_ai, &reporter::tally_address(&v.oracle_feeds[0]).0)?;
    if let Ok(t) = reporter::read_tally(tally_ai, &v.oracle_feeds[0]) {
        p.snap_keys = t.keys;
        p.snap_counts = t.counts;
    }
    store_pool(pool_ai, &p)
}

/// How much of a harvest of `received` a pool holding `balance` takes: `POOL_MAX_BPS` of it, as
/// far as `POOL_CAP`.
pub fn pool_take(received: u64, balance: u64) -> u64 {
    let share = ((received as u128 * POOL_MAX_BPS as u128) / 10_000) as u64;
    share.min(POOL_CAP.saturating_sub(balance))
}

/// The pool's part of a harvest of `received`: up to `POOL_MAX_BPS` of it, as far as `POOL_CAP`.
/// Sets it aside in the vault (`reserved_assets`) and returns it.
pub fn credit_harvest(program_id: &Pubkey, pool_ai: &AccountInfo, vault: &Pubkey, v: &mut VaultState, received: u64) -> Result<u64, ProgramError> {
    writable(pool_ai)?;
    let mut p = load_pool(pool_ai, program_id, vault)?;
    let take = pool_take(received, p.balance);
    p.balance = add(p.balance, take)?;
    p.total_in = p.total_in.saturating_add(take);
    v.reserved_assets = add(v.reserved_assets, take)?;
    store_pool(pool_ai, &p)?;
    Ok(take)
}

/// Pays `amount` from the buffer to `dest` (a collateral token account), out of the pool.
fn pay<'a>(v: &mut VaultState, p: &mut WorkPool, vault_ai: &AccountInfo<'a>, buffer: &AccountInfo<'a>, dest: &AccountInfo<'a>, token: &AccountInfo<'a>, amount: u64) -> ProgramResult {
    if amount == 0 {
        return Ok(());
    }
    p.balance = sub(p.balance, amount)?;
    p.total_paid = p.total_paid.saturating_add(amount);
    v.reserved_assets = sub(v.reserved_assets, amount)?;
    let bump = v.vault_bump;
    invoke_signed(
        &spl_token::instruction::transfer(&spl_token::ID, buffer.key, dest.key, vault_ai.key, &[], amount)?,
        &[buffer.clone(), dest.clone(), vault_ai.clone(), token.clone()],
        &[vault_seeds!(v, bump)],
    )
}

/// A collateral token account owned by `owner`.
fn check_dest(ai: &AccountInfo, mint: &Pubkey, owner: &Pubkey) -> Result<(), VaultError> {
    writable(ai)?;
    let t = token_account(ai)?;
    if t.mint != *mint || t.owner != *owner {
        return Err(VaultError::BadAccount);
    }
    Ok(())
}

/// PayReporters (anyone): accounts 0 vault [w], 1 pool [w], 2 buffer [w], 3 token program, 4 the
/// feed's tally, then a collateral token account of each seat's holder in the tally (seats with a
/// holder, in seat order). Pays each `REPORTER_RATE` per credit since the last payment, pro rata
/// if the pool is short.
pub fn pay_reporters(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let (vault_ai, pool_ai, buffer, token, tally_ai) = (acc(accounts, 0)?, acc(accounts, 1)?, acc(accounts, 2)?, acc(accounts, 3)?, acc(accounts, 4)?);
    writable(vault_ai)?;
    writable(pool_ai)?;
    writable(buffer)?;
    key_is(token, &spl_token::ID)?;
    let mut v = state::load_vault_any(vault_ai, program_id)?;
    let vault_key = *vault_ai.key;
    check_vault_token_account(buffer, &v.buffer, &v.collateral_mint, &vault_key)?;
    let mut p = load_pool(pool_ai, program_id, &vault_key)?;
    let t = reporter::read_tally(tally_ai, &v.oracle_feeds[0])?;
    let owed = owed(&p, &t);
    let total: u128 = owed.iter().map(|&c| c as u128 * REPORTER_RATE as u128).sum();
    if total == 0 {
        return Err(VaultError::NothingToHarvest.into());
    }
    let budget = total.min(p.balance as u128);
    let mut next = 5;
    for i in 0..reporter::TALLY_SEATS {
        if t.keys[i] == Pubkey::default() {
            continue;
        }
        let dest = acc(accounts, next)?;
        next += 1;
        check_dest(dest, &v.collateral_mint, &t.keys[i])?;
        let amount = (owed[i] as u128 * REPORTER_RATE as u128 * budget / total) as u64;
        pay(&mut v, &mut p, vault_ai, buffer, dest, token, amount)?;
    }
    msg!("paid reporters {} of {} owed", budget, total);
    // What the pool could not pay is not owed later: the pool pays as it can.
    p.snap_keys = t.keys;
    p.snap_counts = t.counts;
    store_pool(pool_ai, &p)?;
    state::store_vault(vault_ai, &v)
}

/// ClaimKeeperPay: accounts 0 vault [w], 1 pool [w], 2 buffer [w], 3 the keeper's collateral token
/// account [w], 4 token program, 5 instructions sysvar. Must come right after the paid work in the
/// same transaction: this program's `RollEpoch` (a flat vault's roll, once per epoch: a roll with a
/// position comes from the router's `Settle`, paid by the request's bond), `TopUpMargin` or
/// `CoverLoss`, for this vault. At most `KEEPER_PAYS_PER_EPOCH` an epoch.
pub fn claim_keeper_pay(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let (vault_ai, pool_ai, buffer, dest, token, sysvar) = (acc(accounts, 0)?, acc(accounts, 1)?, acc(accounts, 2)?, acc(accounts, 3)?, acc(accounts, 4)?, acc(accounts, 5)?);
    writable(vault_ai)?;
    writable(pool_ai)?;
    writable(buffer)?;
    key_is(token, &spl_token::ID)?;
    key_is(sysvar, &ixs::ID)?;
    let mut v = state::load_vault_any(vault_ai, program_id)?;
    let vault_key = *vault_ai.key;
    check_vault_token_account(buffer, &v.buffer, &v.collateral_mint, &vault_key)?;
    let dest_owner = token_account(dest)?.owner;
    check_dest(dest, &v.collateral_mint, &dest_owner)?;
    let mut p = load_pool(pool_ai, program_id, &vault_key)?;
    // The work: the instruction right before this one.
    let here = ixs::load_current_index_checked(sysvar)?;
    if here == 0 {
        return Err(VaultError::NotKeeperWork.into());
    }
    // (Only as an instruction of the transaction itself: called by another program, `here` is that
    // program's instruction, and it could claim many times for one piece of work.)
    if solana_program::instruction::get_stack_height() != solana_program::instruction::TRANSACTION_LEVEL_STACK_HEIGHT {
        return Err(VaultError::NotKeeperWork.into());
    }
    let work = ixs::load_instruction_at_checked(here as usize - 1, sysvar)?;
    let tag = *work.data.first().ok_or(VaultError::NotKeeperWork)?;
    let vault_index = match tag {
        TAG_ROLL_EPOCH | lean_vault::TAG_LEAN_ROLL_EPOCH => 1,
        TAG_TOP_UP_MARGIN | TAG_COVER_LOSS | lean_vault::TAG_LEAN_TOP_UP => 0,
        _ => return Err(VaultError::NotKeeperWork.into()),
    };
    if work.program_id != *program_id || work.accounts.get(vault_index).map(|a| a.pubkey) != Some(vault_key) {
        return Err(VaultError::NotKeeperWork.into());
    }
    if tag == TAG_ROLL_EPOCH || tag == lean_vault::TAG_LEAN_ROLL_EPOCH {
        if p.last_roll_epoch >= v.epoch {
            return Err(VaultError::NotKeeperWork.into());
        }
        p.last_roll_epoch = v.epoch;
    }
    if p.keeper_epoch != v.epoch {
        p.keeper_epoch = v.epoch;
        p.keeper_paid = 0;
    }
    if p.keeper_paid >= KEEPER_PAYS_PER_EPOCH {
        return Err(VaultError::KeeperCapReached.into());
    }
    p.keeper_paid += 1;
    let amount = KEEPER_RATE.min(p.balance);
    if amount == 0 {
        return Err(VaultError::NothingToHarvest.into());
    }
    pay(&mut v, &mut p, vault_ai, buffer, dest, token, amount)?;
    msg!("keeper paid {} for tag {}", amount, tag);
    store_pool(pool_ai, &p)?;
    state::store_vault(vault_ai, &v)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_pool_share_falls_as_fees_grow() {
        // Quiet market: 10% of 50 USDC of fees.
        assert_eq!(pool_take(50_000_000, 0), 5_000_000);
        // Full pool: nothing more; the fees stay with the depositors.
        assert_eq!(pool_take(50_000_000, POOL_CAP), 0);
        // Busy market: 100,000 USDC of fees, the pool only tops up to its cap (0.2%).
        assert_eq!(pool_take(100_000_000_000, 0), POOL_CAP);
        assert_eq!(pool_take(100_000_000_000, 150_000_000), 50_000_000);
    }
}
