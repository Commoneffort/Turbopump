//! The reporter set (`percolator_router::reporters`): the reporters govern who reports, with a
//! week's notice for every change; anyone removes a reporter that went silent.

mod common;
use common::*;
use percolator_router::{client as rclient, reporters, RouterError};
use solana_sdk::{pubkey::Pubkey, signature::Keypair, signer::Signer};

fn code(e: RouterError) -> String {
    format!("Custom({})", e as u32)
}
fn expect(r: Result<u64, String>, c: String) {
    let e = r.expect_err("must fail");
    assert!(e.contains(&c), "expected {c}, got: {}", e.lines().next().unwrap_or(""));
}

fn funded(w: &mut World) -> Keypair {
    let k = Keypair::new();
    w.env.svm.airdrop(&k.pubkey(), 1_000_000_000).unwrap();
    k
}
fn world() -> World {
    let mut w = World::with_config(devnet_like_config());
    w.env.set_clock(5, 1_000);
    w
}
/// Moves the clock `secs` on (and the slots with it).
fn later(w: &mut World, secs: i64) {
    let slot = w.env.current_slot() + (secs as u64 * 5 / 2).max(1);
    let ts = w.clock_ts() + secs;
    w.env.set_clock(slot, ts);
}
fn propose(w: &mut World, by: u8, nonce: u64, kind: u8, seat: u8, quorum: u8, key: &Pubkey) -> Result<u64, String> {
    let kp = w.reporter_kp(by);
    w.send(vec![rclient::propose_reporter_change(&kp.pubkey(), nonce, kind, seat, quorum, key)], &[&kp])
}
fn vote(w: &mut World, by: u8, nonce: u64) -> Result<u64, String> {
    let kp = w.reporter_kp(by);
    w.send(vec![rclient::vote_reporter_change(&kp.pubkey(), nonce)], &[&kp])
}
fn execute(w: &mut World, nonce: u64, proposer: u8) -> Result<u64, String> {
    let anyone = funded(w);
    let p = w.reporter_kp(proposer).pubkey();
    w.send(vec![rclient::execute_reporter_change(&anyone.pubkey(), nonce, &p)], &[&anyone])
}

#[test]
fn the_set_starts_from_the_build_list_once() {
    let mut w = world();
    let s = w.reporter_set();
    assert_eq!(s.filled(), 5);
    assert_eq!(s.quorum, 3);
    assert_eq!(s.seats(), vec![0, 1, 2, 3, 4]);
    // A second init fails: the set is created once.
    let payer = funded(&mut w);
    assert!(w.send(vec![rclient::init_reporter_set(&payer.pubkey())], &[&payer]).is_err());
}

#[test]
fn a_new_reporter_needs_a_majority_and_a_week() {
    let mut w = world();
    w.reporter_set();
    let newcomer = Keypair::new();
    // Only reporters propose and vote.
    let mallory = funded(&mut w);
    expect(
        w.send(vec![rclient::propose_reporter_change(&mallory.pubkey(), 1, reporters::KIND_ADD, 5, 0, &newcomer.pubkey())], &[&mallory]),
        code(RouterError::NotReporter),
    );
    // A seat that is taken, or a key already seated: refused.
    expect(propose(&mut w, 0, 1, reporters::KIND_ADD, 4, 0, &newcomer.pubkey()), code(RouterError::InvalidInstruction));
    let seated = w.reporter_kp(1).pubkey();
    expect(propose(&mut w, 0, 1, reporters::KIND_ADD, 5, 0, &seated), code(RouterError::InvalidInstruction));
    propose(&mut w, 0, 1, reporters::KIND_ADD, 5, 0, &newcomer.pubkey()).unwrap();
    // Two votes of five: not approved, cannot apply.
    vote(&mut w, 1, 1).unwrap();
    expect(execute(&mut w, 1, 0), code(RouterError::Timelocked));
    // Three: approved, but only applies a week later.
    vote(&mut w, 2, 1).unwrap();
    later(&mut w, reporters::TIMELOCK_SECS - 10);
    expect(execute(&mut w, 1, 0), code(RouterError::Timelocked));
    // Before it applies the newcomer cannot post.
    let t = w.clock_ts();
    expect(w.submit(&newcomer, 1_000_000, t, t - 1).map(|_| 0), code(RouterError::NotReporter));
    later(&mut w, 20);
    let proposer = w.reporter_kp(0).pubkey();
    let rent_before = w.env.svm.get_balance(&proposer).unwrap();
    execute(&mut w, 1, 0).unwrap();
    assert!(w.env.svm.get_balance(&proposer).unwrap() > rent_before, "the proposal's rent goes back");
    let s = w.reporter_set();
    assert_eq!(s.seat_of(&newcomer.pubkey()), Some(5));
    // Six seated: the quorum rises to stay above half.
    assert_eq!(s.quorum, 4);
    // The newcomer posts now, into its own seat's account.
    w.env.svm.airdrop(&newcomer.pubkey(), 1_000_000_000).unwrap();
    let t = w.clock_ts();
    let sub = w.submit(&newcomer, 1_000_000, t, t - 1).unwrap();
    assert_eq!(sub, percolator_vault::reporter::submission_address(&FEED, 5).0);
    // Applied once only.
    expect(execute(&mut w, 1, 0), "".into());
}

#[test]
fn a_removed_reporter_stops_and_old_proposals_go_stale() {
    let mut w = world();
    w.reporter_set();
    let gone = w.reporter_kp(4).pubkey();
    propose(&mut w, 0, 7, reporters::KIND_REMOVE, 4, 0, &Pubkey::default()).unwrap();
    // A second proposal, made for the same version of the set.
    propose(&mut w, 1, 8, reporters::KIND_QUORUM, 0, 4, &Pubkey::default()).unwrap();
    for by in [1, 2] {
        vote(&mut w, by, 7).unwrap();
    }
    for by in [0, 2] {
        vote(&mut w, by, 8).unwrap();
    }
    later(&mut w, reporters::TIMELOCK_SECS + 1);
    execute(&mut w, 7, 0).unwrap();
    let s = w.reporter_set();
    assert_eq!(s.seat_of(&gone), None);
    assert_eq!(s.seats(), vec![0, 1, 2, 3]);
    let kp = w.reporter_kp(4);
    let t = w.clock_ts();
    expect(w.submit(&kp, 1_000_000, t, t - 1).map(|_| 0), code(RouterError::NotReporter));
    // The other proposal was counted against the old set: it cannot apply, anyone closes it.
    expect(execute(&mut w, 8, 1), code(RouterError::ProposalStale));
    expect(vote(&mut w, 3, 8), code(RouterError::ProposalStale));
    let anyone = funded(&mut w);
    let p = w.reporter_kp(1).pubkey();
    w.send(vec![rclient::close_reporter_proposal(&anyone.pubkey(), 8, &p)], &[&anyone]).unwrap();
}

#[test]
fn the_quorum_stays_above_half_and_within_the_seated() {
    let mut w = world();
    w.reporter_set();
    // 2 of 5 would let two reporters set prices: refused. 6 of 5 could never be met: refused.
    expect(propose(&mut w, 0, 1, reporters::KIND_QUORUM, 0, 2, &Pubkey::default()), code(RouterError::InvalidInstruction));
    expect(propose(&mut w, 0, 1, reporters::KIND_QUORUM, 0, 6, &Pubkey::default()), code(RouterError::InvalidInstruction));
    propose(&mut w, 0, 1, reporters::KIND_QUORUM, 0, 5, &Pubkey::default()).unwrap();
    vote(&mut w, 1, 1).unwrap();
    vote(&mut w, 2, 1).unwrap();
    later(&mut w, reporters::TIMELOCK_SECS + 1);
    execute(&mut w, 1, 0).unwrap();
    assert_eq!(w.reporter_set().quorum, 5);
    // With the quorum at 5 of 5, a removal would leave too few to price: refused (seat someone first).
    expect(propose(&mut w, 0, 2, reporters::KIND_REMOVE, 4, 0, &Pubkey::default()), code(RouterError::InvalidInstruction));
}

#[test]
fn anyone_removes_a_silent_reporter_and_only_a_silent_one() {
    let mut w = world();
    w.reporter_set();
    let anyone = funded(&mut w);
    if !cfg!(feature = "x1") {
        // Solana builds: reporters post only when Pyth fails, so silence removes nobody.
        expect(w.send(vec![rclient::remove_silent_reporter(&anyone.pubkey(), 4)], &[&anyone]), code(RouterError::InvalidInstruction));
        return;
    }
    let btc = percolator_vault::feeds::MAJOR_FEEDS[0];
    // Reporter 3 posts BTC; reporter 4 never does.
    let kp = w.reporter_kp(3);
    let t = w.clock_ts();
    w.send(vec![rclient::post_price(&kp.pubkey(), 3, &btc, 90_000_000_000, t, t - 1)], &[&kp]).unwrap();
    // Within a day of being seated, nobody is silent.
    expect(w.send(vec![rclient::remove_silent_reporter(&anyone.pubkey(), 4)], &[&anyone]), code(RouterError::NotSilent));
    let slot = w.env.current_slot() + reporters::SILENT_SLOTS + 1;
    w.env.set_clock(slot, w.clock_ts() + 86_401);
    // Reporter 3 posts again in time; 4 stays silent.
    let t = w.clock_ts();
    w.send(vec![rclient::post_price(&kp.pubkey(), 3, &btc, 90_000_000_000, t, t - 1)], &[&kp]).unwrap();
    expect(w.send(vec![rclient::remove_silent_reporter(&anyone.pubkey(), 3)], &[&anyone]), code(RouterError::NotSilent));
    w.send(vec![rclient::remove_silent_reporter(&anyone.pubkey(), 4)], &[&anyone]).unwrap();
    let s = w.reporter_set();
    assert_eq!(s.seats(), vec![0, 1, 2, 3]);
    assert!(s.version > 0);
}

#[test]
fn account_layouts_match_the_app() {
    // app/src/chain.ts decodeReporterSet / decodeReporterProposal read these offsets.
    assert_eq!(reporters::SET_LEN, 344);
    assert_eq!(reporters::PROPOSAL_LEN, 112);
    assert_eq!(std::mem::offset_of!(reporters::ReporterSet, quorum), 336);
    assert_eq!(std::mem::offset_of!(reporters::ReporterSet, version), 328);
    assert_eq!(std::mem::offset_of!(reporters::Proposal, kind), 104);
    assert_eq!(std::mem::offset_of!(reporters::Proposal, votes), 107);
}

#[test]
fn a_post_fits_the_reporter_node_budget() {
    // app/scripts/reporter-node.ts asks for 20,000 compute units per post (X1 charges for what a
    // transaction asks for); the first post creates the account, later ones only write it.
    let mut w = world();
    w.reporter_set();
    let kp = w.reporter_kp(1);
    let t = w.clock_ts();
    let first = w.send(vec![rclient::post_price(&kp.pubkey(), 1, &FEED, 1_000_000, t, t - 1)], &[&kp]).unwrap();
    w.env.set_clock(w.env.current_slot() + 1, t + 1);
    let later = w.send(vec![rclient::post_price(&kp.pubkey(), 1, &FEED, 1_000_000, t + 1, t)], &[&kp]).unwrap();
    println!("post: first {first} CU, later {later} CU");
    assert!(first < 20_000 && later < 20_000);
}
