//! The reporter set (2026-12-05): who may post prices, and how many must agree, kept in an
//! account the reporters govern themselves. Nobody else, the team included, can change it
//! (short of a program upgrade, which the decentralization runbook puts behind a timelock and,
//! last, burns).
//!
//! - `InitReporterSet` (anyone, once) copies the build's starting list (`reporter::REPORTERS`,
//!   `reporter::QUORUM`) into the set account. From then on the compiled list is not read.
//! - A reporter proposes a change (`ProposeReporterChange`): seat a new key in an empty seat,
//!   remove a reporter, or set the quorum. Its own vote counts.
//! - Reporters vote (`VoteReporterChange`). Once more than half of the seated reporters (and at
//!   least the price quorum) are for it, it is approved, and after `TIMELOCK_SECS` (7 days) anyone
//!   may apply it (`ExecuteReporterChange`). Everyone sees a change coming a week before it applies.
//! - Each change bumps the set's version; a proposal made for an earlier version can no longer be
//!   applied (votes were counted against a different set) and anyone may close it
//!   (`CloseReporterProposal`), as anyone may one that was not approved within `PROPOSAL_LIFE_SECS`.
//! - In an X1 build, a reporter that has posted no BTC price for `SILENT_SLOTS` (about a day) can be
//!   removed by anyone (`RemoveSilentReporter`), without a vote: a reporter that stopped cannot hold
//!   seats. (On Solana reporters post only when Pyth fails, so silence is normal there.)
//!
//! Limits that keep the median honest whatever the votes: the quorum must stay above half of the
//! seated reporters and at most their number; seating a reporter raises the quorum to keep it above
//! half; a removal that would leave fewer reporters than the quorum is refused (seat someone first).
use bytemuck::{Pod, Zeroable};
use percolator_vault::{feeds::MAJOR_FEEDS, reporter};
use solana_program::{account_info::AccountInfo, clock::Clock, entrypoint::ProgramResult, msg, pubkey::Pubkey, system_program, sysvar::Sysvar};

use crate::state::*;
use crate::*;

pub const MAX_SEATS: usize = 8;
pub const SET_MAGIC: u64 = u64::from_le_bytes(*b"PRRPTSET");
pub const PROPOSAL_MAGIC: u64 = u64::from_le_bytes(*b"PRRPTPRP");
pub const SEED_SET: &[u8] = b"reporter_set";
pub const SEED_PROPOSAL: &[u8] = b"reporter_proposal";
/// How long an approved change waits before it can be applied.
pub const TIMELOCK_SECS: i64 = 7 * 86_400;
/// How long a proposal may wait for approval.
pub const PROPOSAL_LIFE_SECS: i64 = 30 * 86_400;
/// Slots without a BTC price after which a reporter can be removed by anyone (about a day of X1's
/// 0.4 s slots).
pub const SILENT_SLOTS: u64 = 216_000;

pub const KIND_ADD: u8 = 1;
pub const KIND_REMOVE: u8 = 2;
pub const KIND_QUORUM: u8 = 3;

#[derive(Clone, Copy, Pod, Zeroable, Debug)]
#[repr(C, packed)]
pub struct ReporterSet {
    pub magic: u64,
    /// The seats; the default key is an empty seat.
    pub keys: [Pubkey; MAX_SEATS],
    /// The slot each seat was taken in (a new reporter is not silent before it could post).
    pub seated: [u64; MAX_SEATS],
    /// Bumped by every change.
    pub version: u64,
    pub quorum: u8,
    pub bump: u8,
    pub _pad: [u8; 6],
}
pub const SET_LEN: usize = core::mem::size_of::<ReporterSet>();

impl ReporterSet {
    pub fn seat_of(&self, key: &Pubkey) -> Option<u8> {
        if *key == Pubkey::default() {
            return None;
        }
        self.keys.iter().position(|k| k == key).map(|i| i as u8)
    }
    pub fn filled(&self) -> usize {
        self.keys.iter().filter(|k| **k != Pubkey::default()).count()
    }
    /// The seated reporters, in seat order.
    pub fn seats(&self) -> Vec<u8> {
        (0..MAX_SEATS as u8).filter(|&i| self.keys[i as usize] != Pubkey::default()).collect()
    }
    /// Votes a change needs: more than half of the seated reporters, and at least the quorum.
    pub fn votes_needed(&self) -> usize {
        (self.filled() / 2 + 1).max(self.quorum as usize)
    }
}

#[derive(Clone, Copy, Pod, Zeroable, Debug)]
#[repr(C, packed)]
pub struct Proposal {
    pub magic: u64,
    /// The new key (`KIND_ADD`).
    pub key: Pubkey,
    /// Who paid its rent (and gets it back when it closes).
    pub proposer: Pubkey,
    /// The set's version it was made for.
    pub version: u64,
    pub nonce: u64,
    pub created: i64,
    /// When it reached enough votes (0: not yet).
    pub approved: i64,
    pub kind: u8,
    pub seat: u8,
    pub quorum: u8,
    /// One bit per seat that voted for it.
    pub votes: u8,
    pub bump: u8,
    pub _pad: [u8; 3],
}
pub const PROPOSAL_LEN: usize = core::mem::size_of::<Proposal>();

pub fn set_address(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_SET], program_id)
}
pub fn proposal_address(program_id: &Pubkey, nonce: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_PROPOSAL, &nonce.to_le_bytes()], program_id)
}

/// Loads the reporter set (the one at its address).
pub fn load_set(ai: &AccountInfo, program_id: &Pubkey) -> Result<ReporterSet, ProgramError> {
    key_is(ai, &set_address(program_id).0)?;
    load(ai, program_id, SET_MAGIC)
}

/// InitReporterSet: accounts [payer (s, w), set (w), system]. Copies the build's starting list.
pub fn init_set(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let (payer, set_ai, system) = (acc(accounts, 0)?, acc(accounts, 1)?, acc(accounts, 2)?);
    signer(payer)?;
    writable(set_ai)?;
    key_is(system, &system_program::ID)?;
    let (key, bump) = set_address(program_id);
    key_is(set_ai, &key)?;
    create_pda(payer, set_ai, system, program_id, SET_LEN, 0, &[SEED_SET, &[bump]])?;
    let slot = Clock::get()?.slot;
    let mut s = ReporterSet::zeroed();
    s.magic = SET_MAGIC;
    s.bump = bump;
    s.quorum = reporter::QUORUM as u8;
    for (i, k) in reporter::REPORTERS.iter().enumerate().take(MAX_SEATS) {
        s.keys[i] = *k;
        if *k != Pubkey::default() {
            s.seated[i] = slot;
        }
    }
    store(set_ai, &s)
}

/// Checks a change against the set as it is now (also when it is applied).
fn check_change(s: &ReporterSet, kind: u8, seat: u8, quorum: u8, key: &Pubkey) -> Result<(), RouterError> {
    let filled = s.filled();
    match kind {
        KIND_ADD => {
            let empty = (seat as usize) < MAX_SEATS && s.keys[seat as usize] == Pubkey::default();
            if !empty || *key == Pubkey::default() || s.seat_of(key).is_some() {
                return Err(RouterError::InvalidInstruction);
            }
        }
        KIND_REMOVE => {
            let seated = (seat as usize) < MAX_SEATS && s.keys[seat as usize] != Pubkey::default();
            if !seated || filled - 1 < s.quorum as usize {
                return Err(RouterError::InvalidInstruction);
            }
        }
        KIND_QUORUM => {
            if (quorum as usize) <= filled / 2 || quorum as usize > filled {
                return Err(RouterError::InvalidInstruction);
            }
        }
        _ => return Err(RouterError::InvalidInstruction),
    }
    Ok(())
}

/// ProposeReporterChange: accounts [reporter (s, w, pays rent), set, proposal (w), system];
/// data: nonce u64, kind u8, seat u8, quorum u8, key [32].
pub fn propose(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() != 43 {
        return Err(RouterError::InvalidInstruction.into());
    }
    let (rep, set_ai, prop_ai, system) = (acc(accounts, 0)?, acc(accounts, 1)?, acc(accounts, 2)?, acc(accounts, 3)?);
    signer(rep)?;
    writable(prop_ai)?;
    key_is(system, &system_program::ID)?;
    let s = load_set(set_ai, program_id)?;
    let me = s.seat_of(rep.key).ok_or(RouterError::NotReporter)?;
    let nonce = u64::from_le_bytes(data[..8].try_into().unwrap());
    let (kind, seat, quorum) = (data[8], data[9], data[10]);
    let key = Pubkey::new_from_array(data[11..43].try_into().unwrap());
    check_change(&s, kind, seat, quorum, &key)?;
    let (pk, bump) = proposal_address(program_id, nonce);
    key_is(prop_ai, &pk)?;
    create_pda(rep, prop_ai, system, program_id, PROPOSAL_LEN, 0, &[SEED_PROPOSAL, &nonce.to_le_bytes(), &[bump]])?;
    let now = Clock::get()?.unix_timestamp;
    let mut p = Proposal::zeroed();
    p.magic = PROPOSAL_MAGIC;
    p.key = key;
    p.proposer = *rep.key;
    p.version = s.version;
    p.nonce = nonce;
    p.created = now;
    p.kind = kind;
    p.seat = seat;
    p.quorum = quorum;
    p.bump = bump;
    p.votes = 1 << me;
    if (p.votes.count_ones() as usize) >= s.votes_needed() {
        p.approved = now;
    }
    msg!("reporter proposal {} kind {} seat {} by seat {}", nonce, kind, seat, me);
    store(prop_ai, &p)
}

/// VoteReporterChange: accounts [reporter (s), set, proposal (w)]. A vote for it.
pub fn vote(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let (rep, set_ai, prop_ai) = (acc(accounts, 0)?, acc(accounts, 1)?, acc(accounts, 2)?);
    signer(rep)?;
    writable(prop_ai)?;
    let s = load_set(set_ai, program_id)?;
    let me = s.seat_of(rep.key).ok_or(RouterError::NotReporter)?;
    let mut p: Proposal = load(prop_ai, program_id, PROPOSAL_MAGIC)?;
    let now = Clock::get()?.unix_timestamp;
    if p.version != s.version || (p.approved == 0 && now > p.created.saturating_add(PROPOSAL_LIFE_SECS)) {
        return Err(RouterError::ProposalStale.into());
    }
    p.votes |= 1 << me;
    if p.approved == 0 && (p.votes.count_ones() as usize) >= s.votes_needed() {
        p.approved = now;
        msg!("reporter proposal {} approved; applies after {}", { p.nonce }, now + TIMELOCK_SECS);
    }
    store(prop_ai, &p)
}

/// ExecuteReporterChange: accounts [anyone, set (w), proposal (w), proposer (w, gets the rent)].
pub fn execute(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let (set_ai, prop_ai, proposer) = (acc(accounts, 1)?, acc(accounts, 2)?, acc(accounts, 3)?);
    writable(set_ai)?;
    writable(prop_ai)?;
    writable(proposer)?;
    let mut s = load_set(set_ai, program_id)?;
    let p: Proposal = load(prop_ai, program_id, PROPOSAL_MAGIC)?;
    key_is(proposer, &{ p.proposer })?;
    let clock = Clock::get()?;
    if p.version != s.version {
        return Err(RouterError::ProposalStale.into());
    }
    if p.approved == 0 || clock.unix_timestamp < p.approved.saturating_add(TIMELOCK_SECS) {
        return Err(RouterError::Timelocked.into());
    }
    check_change(&s, p.kind, p.seat, p.quorum, &{ p.key })?;
    let seat = p.seat as usize;
    match p.kind {
        KIND_ADD => {
            s.keys[seat] = p.key;
            s.seated[seat] = clock.slot;
            // The quorum stays above half of the seated reporters.
            s.quorum = s.quorum.max((s.filled() / 2 + 1) as u8);
        }
        KIND_REMOVE => {
            s.keys[seat] = Pubkey::default();
            s.seated[seat] = 0;
        }
        _ => s.quorum = p.quorum,
    }
    s.version += 1;
    msg!("reporter change {} applied: version {}, {} seated, quorum {}", { p.nonce }, { s.version }, s.filled(), s.quorum);
    store(set_ai, &s)?;
    close(prop_ai, 0, proposer, proposer)
}

/// CloseReporterProposal: accounts [anyone, set, proposal (w), proposer (w)]. Only a proposal that
/// can no longer be applied: made for an earlier version of the set, or not approved in time.
pub fn close_proposal(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let (set_ai, prop_ai, proposer) = (acc(accounts, 1)?, acc(accounts, 2)?, acc(accounts, 3)?);
    writable(prop_ai)?;
    writable(proposer)?;
    let s = load_set(set_ai, program_id)?;
    let p: Proposal = load(prop_ai, program_id, PROPOSAL_MAGIC)?;
    key_is(proposer, &{ p.proposer })?;
    let now = Clock::get()?.unix_timestamp;
    let dead = p.version != s.version || (p.approved == 0 && now > p.created.saturating_add(PROPOSAL_LIFE_SECS));
    if !dead {
        return Err(RouterError::InvalidInstruction.into());
    }
    close(prop_ai, 0, proposer, proposer)
}

/// RemoveSilentReporter: accounts [anyone, set (w), the seat's BTC submission account]; data: seat.
pub fn remove_silent(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let (set_ai, sub_ai) = (acc(accounts, 1)?, acc(accounts, 2)?);
    writable(set_ai)?;
    let seat = *data.first().ok_or(RouterError::InvalidInstruction)?;
    // Only where reporters post all the time (X1). On Solana they post only when Pyth fails, so a
    // quiet day is normal there.
    if !cfg!(feature = "x1") {
        return Err(RouterError::InvalidInstruction.into());
    }
    let mut s = load_set(set_ai, program_id)?;
    if seat as usize >= MAX_SEATS || s.keys[seat as usize] == Pubkey::default() {
        return Err(RouterError::InvalidInstruction.into());
    }
    key_is(sub_ai, &reporter::submission_address(&MAJOR_FEEDS[0], seat).0)?;
    let posted = if sub_ai.owner == program_id { reporter::posted_slots(&sub_ai.try_borrow_data()?).0 } else { 0 };
    let last = posted.max(s.seated[seat as usize]);
    if Clock::get()?.slot <= last.saturating_add(SILENT_SLOTS) {
        return Err(RouterError::NotSilent.into());
    }
    if s.filled() - 1 < s.quorum as usize {
        return Err(RouterError::InvalidInstruction.into());
    }
    s.keys[seat as usize] = Pubkey::default();
    s.seated[seat as usize] = 0;
    s.version += 1;
    msg!("silent reporter in seat {} removed: version {}", seat, { s.version });
    store(set_ai, &s)
}
