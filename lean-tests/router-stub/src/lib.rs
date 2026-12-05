//! Forwards one instruction to `accounts[0]` (the target program) with the remaining accounts,
//! signing as this program's `["authority"]` PDA wherever that address appears.
use solana_program::{
    account_info::AccountInfo, entrypoint, entrypoint::ProgramResult, instruction::{AccountMeta, Instruction},
    program::invoke_signed, pubkey::Pubkey,
};

entrypoint!(process);

fn process(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let (authority, bump) = Pubkey::find_program_address(&[b"authority"], program_id);
    let target = &accounts[0];
    let metas = accounts[1..]
        .iter()
        .map(|a| AccountMeta { pubkey: *a.key, is_signer: a.is_signer || *a.key == authority, is_writable: a.is_writable })
        .collect();
    invoke_signed(&Instruction { program_id: *target.key, accounts: metas, data: data.to_vec() }, &accounts[1..], &[&[b"authority", &[bump]]])
}
