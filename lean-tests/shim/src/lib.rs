pub mod pubkey {
    pub type Pubkey = solana_address::Address;
}
pub mod instruction {
    pub use solana_instruction::{AccountMeta, Instruction};
}
pub mod program_error {
    pub use solana_program_error::ProgramError;
}
pub mod account_info {
    pub use solana_account_info::AccountInfo;
}
pub mod system_program {
    pub use solana_sdk_ids::system_program::ID;
}
#[macro_export]
macro_rules! pubkey {
    ($s:literal) => {
        $crate::pubkey::Pubkey::from_str_const($s)
    };
}
