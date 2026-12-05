//! The work pool (vault `workpool`): a vault pays its reporters and keepers from its own fees, up
//! to 10% of them and only until the pool is full.

#![cfg(not(feature = "x1"))] // funded by trading on Pyth prices (the X1 build has none)

mod common;
use common::*;
use percolator_vault::{client, processor::workpool, reporter};
use solana_sdk::{pubkey::Pubkey, signature::Keypair, signer::Signer};

/// A live vault whose fees have been harvested once: the pool holds 10% of them.
fn funded() -> (World, Pubkey, i64) {
    let mut w = World::new();
    w.env.set_clock(5, 1_000);
    w.env.update_market_init_fee_policy(LISTING_FEE as u128).unwrap();
    w.env.update_trade_fee_policy(10).unwrap();
    w.create_vault(operate_params(2)).unwrap();
    let lister = w.new_user(10_000_000);
    let pyth = w.env.set_pyth_price(&FEED, 100_000_000, -8, 0, 1_000);
    w.list_asset(&lister, pyth).unwrap();
    let asset = w.vault_state().asset_index;
    let alice = w.new_user(100_000_000);
    w.deposit(&alice, 50_000_000).unwrap();
    let mut ts = 1_000i64;
    w.advance_oracle(pyth, EPOCH_LEN, &mut ts, 100_000_000);
    w.roll().unwrap();
    w.claim(&alice, 0).unwrap();
    let unit = UNIT as i128;
    for i in 0..6 {
        w.advance_oracle(pyth, 2, &mut ts, 100_000_000);
        w.taker_trade_asset(0, asset, if i % 2 == 0 { 10 * unit } else { -10 * unit }).unwrap();
    }
    w.advance_oracle(pyth, 1, &mut ts, 100_000_000);
    let before = w.tokens(w.buffer);
    w.harvest(u64::MAX).unwrap();
    let harvested = w.tokens(w.buffer) - before;
    assert_eq!({ w.pool_state().balance }, harvested / 10);
    (w, pyth, ts)
}

/// Reporters `who` post their prices for `FEED` and the median is taken (with the tally).
fn median_round(w: &mut World, who: &[(u8, u64)]) {
    let slot = w.env.current_slot() + 1;
    let ts = w.clock_ts() + 1;
    w.env.set_clock(slot, ts);
    for &(i, p) in who {
        let kp = w.reporter_kp(i);
        w.submit(&kp, p, ts, ts - 1).unwrap();
    }
    w.aggregate().unwrap();
}

fn tally(w: &World) -> reporter::Tally {
    bytemuck::pod_read_unaligned(&w.env.svm.get_account(&reporter::tally_address(&FEED).0).unwrap().data)
}

#[test]
fn reporters_are_paid_for_agreeing_medians_at_most_once_a_minute() {
    let (mut w, _, _) = funded();
    let pool = { w.pool_state().balance };
    let p = 1_000_000;
    // Round 1: seat 3 is far off and earns nothing.
    median_round(&mut w, &[(0, p), (1, p), (2, p), (3, p * 2)]);
    // Right after: no credit (once per CREDIT_EVERY_SLOTS, however often the median is taken).
    median_round(&mut w, &[(0, p), (1, p), (2, p), (3, p)]);
    // A minute later: all four agree.
    let slot = w.env.current_slot() + reporter::CREDIT_EVERY_SLOTS;
    let ts = w.clock_ts() + 60;
    w.env.set_clock(slot, ts);
    median_round(&mut w, &[(0, p), (1, p), (2, p), (3, p)]);
    let t = tally(&w);
    assert_eq!({ t.counts }[..5], [2, 2, 2, 1, 0]);

    // Pay: a collateral account of each credited seat's holder.
    let mint = w.env.mint;
    let mut dests = vec![];
    for i in 0..4u8 {
        let d = Pubkey::new_unique();
        let owner = w.reporter_kp(i).pubkey();
        set_token(&mut w.env.svm, d, mint, owner, 0);
        dests.push(d);
    }
    let k = w.keys.unwrap();
    // Someone else's account in a seat's place: refused.
    let mut wrong = dests.clone();
    wrong[1] = dests[0];
    assert!(w.send(vec![client::pay_reporters(&k, &FEED, &wrong)], &[]).is_err());
    w.send(vec![client::pay_reporters(&k, &FEED, &dests)], &[]).unwrap();
    let owed = 7 * workpool::REPORTER_RATE;
    let paid: Vec<u64> = dests.iter().map(|d| w.tokens(*d)).collect();
    println!("pool {pool}, owed {owed}, paid {paid:?}");
    if pool >= owed {
        assert_eq!(paid, vec![2 * workpool::REPORTER_RATE, 2 * workpool::REPORTER_RATE, 2 * workpool::REPORTER_RATE, workpool::REPORTER_RATE]);
    } else {
        // A short pool pays pro rata and never more than it holds.
        assert!(paid.iter().sum::<u64>() <= pool);
        assert_eq!(paid[0], paid[1]);
        assert!(paid[3] <= paid[0] / 2 + 1);
    }
    assert_eq!({ w.pool_state().balance }, pool - paid.iter().sum::<u64>());
    let v = w.vault_state();
    assert_eq!({ v.reserved_assets }, { v.opener_fees_owed } + { w.pool_state().balance }, "the rest of the pool stays set aside");
    // Paid once: nothing more is owed until new credits.
    assert!(w.send(vec![client::pay_reporters(&k, &FEED, &dests)], &[]).is_err());
}

#[test]
fn a_keeper_is_paid_for_a_roll_only_in_the_same_transaction_and_once() {
    let (mut w, pyth, mut ts) = funded();
    let k = w.keys.unwrap();
    let keeper = Keypair::new();
    w.env.svm.airdrop(&keeper.pubkey(), 1_000_000_000).unwrap();
    let dest = Pubkey::new_unique();
    let mint = w.env.mint;
    set_token(&mut w.env.svm, dest, mint, keeper.pubkey(), 0);
    // Claiming with no work before it: refused.
    assert!(w.send(vec![client::claim_keeper_pay(&k, &dest)], &[]).is_err());
    // The roll and the claim together: paid.
    w.advance_oracle(pyth, EPOCH_LEN, &mut ts, 100_000_000);
    let roll = w.roll_ix(&keeper.pubkey());
    w.send(vec![roll, client::claim_keeper_pay(&k, &dest)], &[&keeper]).unwrap();
    let pool = { w.pool_state().balance };
    assert_eq!(w.tokens(dest), workpool::KEEPER_RATE.min(pool + w.tokens(dest)));
    // A second claim after the same roll: refused (the claim before it is not work).
    assert!(w.send(vec![client::claim_keeper_pay(&k, &dest), client::claim_keeper_pay(&k, &dest)], &[]).is_err());
}

#[test]
fn layouts_match_the_app() {
    // app/src/chain.ts: decodeTally (last credit slot 40, keys 48, counts 304), decodePoolBalance (40).
    use std::mem::offset_of;
    assert_eq!(offset_of!(reporter::Tally, last_credit_slot), 40);
    assert_eq!(offset_of!(reporter::Tally, keys), 48);
    assert_eq!(offset_of!(reporter::Tally, counts), 304);
    assert_eq!(offset_of!(workpool::WorkPool, balance), 40);
}
