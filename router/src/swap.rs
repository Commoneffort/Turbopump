//! Spot swaps through xDEX, X1's exchange.
//!
//! xDEX is a copy of Raydium's constant-product swap program (same accounts, same instruction,
//! same pool layout). `Swap` passes the whole amount to xDEX's own `swap_base_input`: the router
//! takes no fee (the platform fee and its treasury were removed 2026-12-05; only the pool's own
//! fee applies). The wallet signs; the router holds nothing and signs nothing. After the swap the router
//! checks what actually arrived in the wallet's output account (after any Token-2022 transfer
//! fee), so `min_out` is what the wallet receives, not what xDEX sent.

use super::*;

/// xDEX on the network this router is built for.
#[cfg(feature = "x1")]
pub const XDEX_PROGRAM: Pubkey = solana_program::pubkey!("7EEuq61z9VKdkUzj7G36xGd7ncyz8KBtUwAWVjypYQHf");
#[cfg(not(feature = "x1"))]
pub const XDEX_PROGRAM: Pubkey = solana_program::pubkey!("9VBpPJ8GMyttp46TtoiKDaYjY3yPbJbW6c37R66fQgxD");
/// X1 mainnet's xDEX (not used by these test builds; here so the address is written down once).
pub const XDEX_PROGRAM_X1_MAINNET: Pubkey = solana_program::pubkey!("sEsYH97wqmfnkzHedjNcw3zyJdPvUmsa9AixhS4b4fN");

pub const TOKEN_2022: Pubkey = solana_program::pubkey!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
/// Anchor's name for `swap_base_input`: the first 8 bytes of sha256("global:swap_base_input").
pub const SWAP_BASE_INPUT: [u8; 8] = [0x8f, 0xbe, 0x5a, 0xda, 0xc4, 0x1e, 0x33, 0xde];

fn is_token_program(k: &Pubkey) -> bool {
    *k == spl_token::ID || *k == TOKEN_2022
}

/// A token account's (mint, owner, amount), for either token program. Both share the first 165
/// bytes; byte 108 is the state (1 = initialized).
fn token_account(ai: &AccountInfo) -> Result<(Pubkey, Pubkey, u64), RouterError> {
    if !is_token_program(ai.owner) {
        return Err(RouterError::BadAccount);
    }
    let d = ai.try_borrow_data().map_err(|_| RouterError::BadAccount)?;
    if d.len() < 165 || d[108] != 1 {
        return Err(RouterError::BadAccount);
    }
    let k = |o: usize| Pubkey::new_from_array(d[o..o + 32].try_into().unwrap());
    Ok((k(0), k(32), u64::from_le_bytes(d[64..72].try_into().unwrap())))
}

/// Swaps `amount_in` of one token for at least `min_out` of the other on an xDEX pool.
///
/// Accounts: 0 wallet [signer], 1 xDEX program, then xDEX's `swap_base_input` accounts in its
/// order: 2 payer (= the wallet) [signer], 3 pool authority, 4 amm config, 5 pool [w], 6 input
/// token account [w], 7 output token account [w], 8 input vault [w], 9 output vault [w], 10 input
/// token program, 11 output token program, 12 input mint, 13 output mint, 14 observation [w].
/// Data: amount_in u64, min_out u64 (received in account 7).
pub(crate) fn swap(accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let amount_in = data.get(0..8).map(|b| u64::from_le_bytes(b.try_into().unwrap())).ok_or(RouterError::InvalidInstruction)?;
    let min_out = data.get(8..16).map(|b| u64::from_le_bytes(b.try_into().unwrap())).ok_or(RouterError::InvalidInstruction)?;
    let wallet = acc(accounts, 0)?;
    let xdex = acc(accounts, 1)?;
    let payer = acc(accounts, 2)?;
    let output_ai = acc(accounts, 7)?;
    let input_program = acc(accounts, 10)?;
    let input_mint = acc(accounts, 12)?;
    acc(accounts, 14)?;
    signer(wallet)?;
    key_is(xdex, &XDEX_PROGRAM)?;
    key_is(payer, wallet.key)?;
    if amount_in == 0 {
        return Err(RouterError::InvalidInstruction.into());
    }
    if !is_token_program(input_program.key) || input_mint.owner != input_program.key {
        return Err(RouterError::BadAccount.into());
    }

    // The swap, with xDEX's own accounts passed through as the wallet gave them.
    let (_, _, before) = token_account(output_ai)?;
    let pass = &accounts[2..15];
    let mut swap_data = SWAP_BASE_INPUT.to_vec();
    swap_data.extend_from_slice(&amount_in.to_le_bytes());
    swap_data.extend_from_slice(&min_out.to_le_bytes());
    let metas = pass
        .iter()
        .map(|a| AccountMeta { pubkey: *a.key, is_signer: a.is_signer, is_writable: a.is_writable })
        .collect();
    let mut infos = pass.to_vec();
    infos.push(xdex.clone());
    invoke(&Instruction { program_id: XDEX_PROGRAM, accounts: metas, data: swap_data }, &infos)?;
    let (_, _, after) = token_account(output_ai)?;
    if after.saturating_sub(before) < min_out {
        return Err(RouterError::Slippage.into());
    }
    msg!("swap: {} in, {} out", amount_in, after - before);
    Ok(())
}
