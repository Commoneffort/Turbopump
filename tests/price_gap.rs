//! Price safety through the router and the vault (the asset's oracle authority):
//!   - a new price never applies to the idle slots before it: Percolator refuses it while an asset
//!     with positions is more than one accrual window behind (upstream program fix f6d0bc57);
//!   - each slot moves the price by at most the cap of the price it had when the target was set,
//!     not of an older one (upstream engine fix 7107613).

#![cfg(not(feature = "x1"))]

mod common;
use common::*;

const U: i128 = UNIT as i128;
const WINDOW: u64 = 10; // max_accrual_dt_slots
const CAP_BPS: u64 = 49; // max_price_move_bps_per_slot

fn live_with_a_position() -> World {
    let mut w = World::with_config(devnet_like_config());
    w.env.set_clock(5, 1_000);
    w.operate();
    let alice = w.new_user(100_000_000);
    w.deposit(&alice, 50_000_000).unwrap();
    w.advance(EPOCH_LEN, INITIAL_PRICE);
    w.roll().unwrap();
    w.claim(&alice, 0).unwrap();
    w.taker_trade(1, 5 * U).unwrap();
    let a = price_state(&w);
    assert!(a.2 != 0, "the asset must carry open positions");
    w
}

/// Effective price, last accrued slot, open interest, raw target.
fn price_state(w: &World) -> (u64, u64, u128, u64) {
    let a = w.env.primary_market_state().1.assets[w.asset() as usize];
    (a.effective_price, a.slot_last, a.oi_eff_long_q, a.raw_oracle_target_price)
}

#[test]
fn a_price_after_idle_slots_is_refused_until_the_market_is_caught_up() {
    let mut w = live_with_a_position();
    let (p0, _, _, target0) = price_state(&w);
    assert_eq!(p0, target0, "settled at its price");
    let new_price = p0 * 110 / 100;

    w.tick(200);
    let secs = w.band_secs(new_price);
    let update = w.next_pyth(secs, new_price);
    let book = percolator_router::state::book_address(&percolator_router::id(), &w.vault).0;
    let state = |w: &World| [w.env.market, book].map(|k| w.env.svm.get_account(&k).unwrap().data);
    let before = state(&w);
    let refused = w.advance_to_as_is(update).expect_err("a late price must be refused");
    assert!(refused.contains("Custom(19)"), "EngineStale, got: {refused}");
    assert!(state(&w) == before, "a refused price changes neither the market nor the book");

    // Caught up (toward the old price, so it does not move), the same update is accepted.
    w.catch_up_for_push();
    let (caught_up, last, _, _) = price_state(&w);
    assert_eq!(caught_up, p0, "idle slots must not move the price");
    assert!(w.env.current_slot() - last <= WINDOW);
    w.env.svm.expire_blockhash();
    w.advance_to_as_is(update).expect("accepted once caught up");

    // Everything the new price can move in this slot is one window of capped steps.
    let (asset, slot) = (w.asset(), w.env.current_slot());
    w.catch_up(asset, slot, &[]);
    let moved = price_state(&w).0 - p0;
    assert!(moved <= WINDOW * (p0 * CAP_BPS / 10_000 + 1), "moved {moved} from {p0} in one slot");
}

#[test]
fn a_reversal_moves_by_the_cap_of_the_current_price_not_an_older_one() {
    let mut w = live_with_a_position();
    let (asset, p0) = (w.asset(), price_state(&w).0);
    let low = p0 * 90 / 100;

    // A 10% fall, stopped a little before it arrives.
    w.tick(1);
    let secs = w.band_secs(low);
    let update = w.next_pyth(secs, low);
    w.advance_to(update).unwrap();
    while price_state(&w).0 > low + 2 * (p0 * CAP_BPS / 10_000) {
        w.tick(1);
        let slot = w.env.current_slot();
        w.catch_up(asset, slot, &[]);
    }
    // The router takes the reversal only after the time such a move needs; keep the asset
    // current, and stop again before the price arrives.
    let mark = price_state(&w).0;
    assert!(mark > low && mark < p0 * 93 / 100, "far below where the fall began, not arrived: {mark}");

    // A small reversal fits the router's base band at once.
    let back = low * 1019 / 1000;
    let update = w.next_pyth(1, back);
    let ts = w.clock_ts().max(w.pyth_time);
    let slot = w.env.current_slot();
    w.env.set_clock(slot, ts);
    w.advance_to_as_is(update).unwrap();
    let anchored = w.env.primary_market_state().1.assets[asset as usize];
    assert_eq!(anchored.raw_oracle_target_price, back);
    assert_eq!(anchored.fund_px_last, anchored.effective_price, "a new target starts its cap at the current price");

    let before = anchored.effective_price;
    w.tick(1);
    let slot = w.env.current_slot();
    w.catch_up(asset, slot, &[]);
    let after = price_state(&w);
    let slots = after.1 - anchored.slot_last;
    let moved = after.0.abs_diff(before);
    assert!(moved * 10_000 <= slots * (before * CAP_BPS + 9_999), "{slots} slot(s) moved it {before} -> {}", after.0);
}
