//! The X1 build (`--features x1`): there is no Pyth there, so the reporters' median price is the
//! price source for listing, marks, fills, settlements and liquidations. These tests run the
//! production Percolator binary with the vault and router built for X1.
//!
//!   ./test.sh            builds both sets of programs and runs both sets of tests

#![cfg(feature = "x1")]

mod common;
use common::*;
use percolator_router::{client as rclient, RouterError, GRACE_SLOTS};
use percolator_vault::{error::VaultError, percolator as perc, reporter};
use solana_sdk::{pubkey::Pubkey, signature::Keypair, signer::Signer};

fn router_code(e: RouterError) -> String {
    format!("Custom({})", e as u32)
}
fn vault_code(e: VaultError) -> String {
    format!("Custom({})", e as u32)
}
fn expect(r: Result<u64, String>, code: String) {
    let e = r.expect_err("must fail");
    assert!(e.contains(&code), "expected {code}, got: {}", e.lines().next().unwrap_or(""));
}
/// Moves the clock to `ts`, and the slots with it (2.5 a second; at least one).
fn at(w: &mut World, ts: i64) {
    let dt = (ts - w.clock_ts()).max(0) as u64;
    let slot = w.env.current_slot() + (dt * 5 / 2).max(1);
    w.env.set_clock(slot, ts.max(w.clock_ts()));
}
fn now(w: &World) -> i64 {
    w.clock_ts().max(w.pyth_time)
}
fn position(w: &World, taker: usize) -> i128 {
    let m = w.env.svm.get_account(&w.env.market).unwrap().data;
    let d = w.env.svm.get_account(&w.taker_portfolio(taker)).unwrap().data;
    perc::positions(&m, &d).unwrap().iter().map(|p| p.size).sum()
}
fn equity(w: &World, taker: usize) -> i128 {
    let d = w.env.svm.get_account(&w.taker_portfolio(taker)).unwrap().data;
    let (capital, pnl, _) = perc::portfolio_exposure(&d).unwrap();
    capital as i128 + pnl
}

/// A listed market with 50 USDC of deposits, live.
fn live() -> World {
    let mut w = World::with_config(devnet_like_config());
    w.env.set_clock(5, 1_000);
    w.operate();
    let alice = w.new_user(100_000_000);
    w.deposit(&alice, 50_000_000).unwrap();
    w.advance(EPOCH_LEN, INITIAL_PRICE);
    w.roll().unwrap();
    w.claim(&alice, 0).unwrap();
    w
}

#[test]
fn a_market_lists_at_the_reported_price_and_not_at_a_pyth_account() {
    let mut w = World::with_config(devnet_like_config());
    w.env.set_clock(5, 1_000);
    w.env.update_market_init_fee_policy(LISTING_FEE as u128).unwrap();
    w.create_vault(operate_params(2)).unwrap();
    let lister = w.new_user(10_000_000);
    let now = w.clock_ts();
    // A Pyth update account means nothing to an X1 build.
    let pyth = w.pyth_account(INITIAL_PRICE, now, now - 1);
    expect(w.list_asset(&lister, pyth), vault_code(VaultError::BadOracle));
    // Nothing reported yet: the report account does not exist.
    expect(w.list_asset(&lister, reporter::report_address(&FEED).0), vault_code(VaultError::BadOracle));
    // The reporter's price lists it.
    let reporter_kp = w.reporter();
    let report = w.post_report(&reporter_kp, 1_234_000, now, now - 1).unwrap();
    assert_eq!(report, reporter::report_address(&FEED).0);
    w.list_asset(&lister, report).unwrap();
    let asset = w.asset() as usize;
    assert_eq!(w.env.primary_market_state().1.assets[asset].effective_price, 1_234_000);
}

#[test]
fn a_stale_report_cannot_list_a_market() {
    let mut w = World::with_config(devnet_like_config());
    w.env.set_clock(5, 1_000);
    w.env.update_market_init_fee_policy(LISTING_FEE as u128).unwrap();
    w.create_vault(operate_params(2)).unwrap();
    let lister = w.new_user(10_000_000);
    let reporter_kp = w.reporter();
    let now = w.clock_ts();
    let report = w.post_report(&reporter_kp, INITIAL_PRICE, now, now - 1).unwrap();
    let stale = { w.vault_state().oracle_max_staleness_secs } as i64;
    at(&mut w, now + stale + 1);
    expect(w.list_asset(&lister, report), vault_code(VaultError::BadOracle));
}

#[test]
fn only_the_reporters_post_prices() {
    let mut w = live();
    let reporter_kp = w.reporter();
    let mallory = Keypair::new();
    w.env.svm.airdrop(&mallory.pubkey(), 1_000_000_000).unwrap();
    let now = w.clock_ts().max(w.pyth_time) + 1;
    at(&mut w, now);
    expect(w.post_report(&mallory, 1_100_000, now, now - 1).map(|_| 0), router_code(RouterError::NotReporter));
    // Not from the future, not back in time, not zero.
    expect(w.post_report(&reporter_kp, 1_100_000, now + 60, now).map(|_| 0), router_code(RouterError::BadOracle));
    expect(w.post_report(&reporter_kp, 0, now, now - 1).map(|_| 0), router_code(RouterError::BadOracle));
    w.post_report(&reporter_kp, 1_100_000, now, now - 1).unwrap();
    expect(w.post_report(&reporter_kp, 1_200_000, now, now - 1).map(|_| 0), router_code(RouterError::WrongUpdate));
}

#[test]
fn a_reported_price_moves_the_mark_with_nothing_queued() {
    // On Solana a reported price may only rescue a queued request. On X1 it is the source.
    let mut w = live();
    let reporter_kp = w.reporter();
    let now = w.clock_ts().max(w.pyth_time) + 30;
    at(&mut w, now);
    let report = w.post_report(&reporter_kp, 1_050_000, now, w.pyth_time).unwrap();
    let witness = w.witness();
    w.post_report(&witness, 1_050_000, now, w.pyth_time).unwrap();
    w.advance_to(report).unwrap();
    assert_eq!({ w.book().mark_price }, 1_050_000);
    // The same report cannot be applied twice.
    expect(w.advance_to(report), router_code(RouterError::WrongUpdate));
}

#[test]
fn a_trade_fills_at_the_first_reported_price_after_its_target_and_nothing_else() {
    // Slot time: a request's target is a slot, and it fills at the first price posted in a slot
    // at or after it. The router stamps each post with its slot, so no key picks which one.
    let mut w = live();
    let reporter_kp = w.reporter();
    let witness = w.witness();
    let size = 10 * UNIT as i128;
    w.trader(0);
    let equity0 = equity(&w, 0);
    // (The mark is a minute old: the price band takes the moves below.)
    let t = w.clock_ts();
    at(&mut w, t + 60);
    let landed = w.env.current_slot();
    let id = w.request(0, size).unwrap();
    let target = w.request_target(id);
    // Three slots at dial 1, rounded up to the batch grid.
    let grid = percolator_router::BATCH_SLOTS;
    assert!(target >= landed as i64 + 3 && target < landed as i64 + 3 + grid && target % grid == 0, "target slot {target} for a request in slot {landed}");

    // A price posted before the target can still move the mark, but cannot fill the request.
    w.goto_slot(target as u64 - 1);
    let n = now(&w);
    w.post_report(&witness, 1_100_000, n, n - 1).unwrap();
    let early = w.post_report(&reporter_kp, 1_100_000, n, n - 1).unwrap();
    w.advance_to(early).unwrap();
    w.pyth_time = n;
    expect(w.fill(0, id), router_code(RouterError::NotAtTarget));
    assert_eq!(reporter::posted_slots(&w.env.svm.get_account(&early).unwrap().data).0, target as u64 - 1);

    // The first price posted at or after the target is the fill price, whatever publish time the
    // reporter wrote.
    w.goto_slot(target as u64);
    let n = now(&w);
    w.post_report(&witness, 1_102_000, n, n - 1).unwrap();
    let first = w.post_report(&reporter_kp, 1_102_000, n, n - 1).unwrap();
    w.advance_to(first).unwrap();
    w.price = 1_102_000;
    w.pyth_time = n;
    w.converge();
    w.fill(0, id).unwrap();
    assert_eq!(position(&w, 0), size);
    // Bought at 1.102: no gain from the 1.10 price that was never the trade's price.
    w.move_price(5, 1_102_000);
    assert!(equity(&w, 0) <= equity0, "the trader paid fees and gained nothing: {} -> {}", equity0, equity(&w, 0));
    // The round trip closes at the next reported price.
    w.taker_trade(0, -size).unwrap();
    assert_eq!(position(&w, 0), 0);
    assert_eq!({ w.vault_state().inventory }, 0);
}

#[test]
fn a_later_post_cannot_stand_in_for_the_first_one_after_the_target() {
    let mut w = live();
    let reporter_kp = w.reporter();
    let witness = w.witness();
    w.trader(0);
    let t = w.clock_ts();
    at(&mut w, t + 60);
    let id = w.request(0, UNIT as i128).unwrap();
    let target = w.request_target(id) as u64;
    // Posted at the target, then again a slot later before anyone moved the mark: the second
    // post is not the first one at or after the target, and cannot move the mark past it.
    w.goto_slot(target);
    let n = now(&w);
    w.post_report(&witness, 1_200_000, n, n - 1).unwrap();
    w.post_report(&reporter_kp, 1_200_000, n, n - 1).unwrap();
    w.goto_slot(target + 1);
    let late = w.post_report(&reporter_kp, 1_210_000, n, n - 1).unwrap();
    let (slot, prev) = reporter::posted_slots(&w.env.svm.get_account(&late).unwrap().data);
    assert_eq!((slot, prev), (target + 1, target));
    expect(w.advance_to(late), router_code(RouterError::WrongUpdate));
    // Two posts in one slot: refused.
    expect(w.post_report(&reporter_kp, 1_210_000, n, n - 1).map(|_| 0), router_code(RouterError::WrongUpdate));
}

#[test]
fn the_delay_grows_with_the_risk_dial() {
    // Prices moving fast (here 1% in a few slots) raise the dial, and the delay doubles with each
    // step: a calm market fills in about a second, a fast one waits longer.
    let mut w = live();
    let reporter_kp = w.reporter();
    let witness = w.witness();
    w.trader(0);
    let t = w.clock_ts();
    at(&mut w, t + 60);
    let calm = w.request(0, UNIT as i128).unwrap();
    let landed = w.env.current_slot() as i64;
    assert!(w.request_target(calm) - landed < 3 + percolator_router::BATCH_SLOTS);
    w.execute(0, calm).unwrap();
    // 1% in 3 slots (just inside the price band)...
    let mark_slot = { w.book().mark_publish_time } as u64;
    w.goto_slot(mark_slot + 3);
    let n = now(&w);
    w.post_report(&witness, 1_010_000, n, n - 1).unwrap();
    let r = w.post_report(&reporter_kp, 1_010_000, n, n - 1).unwrap();
    w.advance_to(r).unwrap();
    w.price = 1_010_000;
    w.pyth_time = n;
    w.converge();
    assert_eq!(w.book().price_dial, 4);
    // ...so the next request waits 24 slots (3 doubled three times), rounded up to the grid.
    let landed = w.env.current_slot() as i64;
    let fast = w.request(0, -(UNIT as i128)).unwrap();
    let target = w.request_target(fast);
    assert!(target >= landed + 24 && target < landed + 24 + percolator_router::BATCH_SLOTS, "target {target} from slot {landed}");
}

#[test]
fn a_fill_pays_its_sender_what_a_fill_costs_on_x1() {
    // 0.02 XNT: about what a fill and its cranks cost on X1, so each trade pays for its own.
    // (Checked against the deployed binary's behaviour: this test crate links the router library
    // without the `x1` feature, where the constant is Solana's.)
    const BOND: u64 = 20_000_000;
    let mut w = live();
    let executor = Keypair::new();
    w.env.svm.airdrop(&executor.pubkey(), 1_000_000_000).unwrap();
    w.trader(0);
    let trader = w.trader_kp(0).pubkey();
    let trader_before = w.env.svm.get_balance(&trader).unwrap();
    let id = w.request(0, UNIT as i128).unwrap();
    let posted = trader_before - w.env.svm.get_balance(&trader).unwrap();
    assert!(posted >= BOND, "the trader posts the bond (and the request's rent): {posted}");
    let target = w.request_target(id);
    let u = w.price_at_target(target);
    w.advance_to(u).unwrap();
    w.converge();
    let before = w.env.svm.get_balance(&executor.pubkey()).unwrap();
    let ix = w.fill_ix(0, id, &executor.pubkey());
    w.send(vec![ix], &[&executor]).unwrap();
    assert_eq!(w.env.svm.get_balance(&executor.pubkey()).unwrap() - before, BOND);
    // The rent of the request account goes back to the trader. (Its first request also put the
    // keeper deposit in its trader account, which stays the trader's.)
    let t = w.trader(0);
    let deposit = w.env.svm.get_balance(&t.trader).unwrap() - w.env.svm.minimum_balance_for_rent_exemption(percolator_router::state::TRADER_LEN);
    // (rent of a request + its bond + the liquidation reward, half a bond: the X1 build's values)
    assert_eq!(deposit, w.env.svm.minimum_balance_for_rent_exemption(percolator_router::state::REQUEST_LEN) + BOND + BOND / 2);
    assert!(trader_before - w.env.svm.get_balance(&trader).unwrap() <= BOND + deposit + 20_000);
}

#[test]
fn a_request_nobody_prices_expires() {
    let mut w = live();
    w.trader(0);
    let id = w.request(0, UNIT as i128).unwrap();
    let target = w.request_target(id);
    w.goto_slot((target + GRACE_SLOTS + 1) as u64);
    let (t, kp) = (w.traders[&0].1, w.trader_kp(0));
    let ix = rclient::expire(&kp.pubkey(), &w.vault, &t);
    w.send(vec![ix], &[&kp]).unwrap();
    assert_eq!(position(&w, 0), 0);
}

#[test]
fn gains_and_losses_follow_reported_prices() {
    let mut w = live();
    let size = 10 * UNIT as i128;
    w.trader(0);
    let equity0 = equity(&w, 0);
    w.taker_trade(0, size).unwrap();
    // +5% on 10 units at 1.00 is 0.5 USDC, less fees.
    w.move_price(20, 1_050_000);
    w.taker_trade(0, -size).unwrap();
    let gain = equity(&w, 0) - equity0;
    assert!(gain > 400_000 && gain <= 500_000, "gain {gain}");
}

#[test]
fn liquidation_and_epoch_settlement_work_on_reported_prices() {
    let mut w = live();
    // A trader with 5 USDC of margin, long 20 units at 1.00.
    let u = w.new_user(100_000_000);
    let t = rclient::TraderKeys::new(w.env.market, u.kp.pubkey());
    let mint = w.env.mint;
    w.send(vec![rclient::open_account(&t, &mint), rclient::open_ledger(&t.wallet, &t), rclient::deposit(&t, &u.collateral, &w.env.vault, 5_000_000)], &[&u.kp]).unwrap();
    w.traders.insert(7, (u, t));
    w.taker_trade(7, 20 * UNIT as i128).unwrap();
    // The epoch settles with the vault's position open, at a reported price.
    // (A settlement needs something to settle: a deposit is waiting.)
    let bob = w.new_user(100_000_000);
    w.deposit(&bob, 20_000_000).unwrap();
    let epoch = { w.vault_state().epoch };
    w.advance(EPOCH_LEN, INITIAL_PRICE);
    w.settle_open().unwrap();
    assert_eq!({ w.vault_state().epoch }, epoch + 1);
    // At 0.84 the account is below the router's liquidation level (11% on this 10% market):
    // anyone liquidates it, as far as it takes (a quarter, here).
    w.move_price(20, 840_000);
    w.close_out(7).unwrap();
    assert_eq!(position(&w, 7), 15 * UNIT as i128);
    assert_eq!({ w.vault_state().inventory }, -15 * UNIT as i128);
}

#[test]
fn the_reporter_keys_are_the_test_keys_in_a_test_build() {
    // This build is the test one (x1 without devnet): its reporters are the keys of seeds 42 to
    // 46 and the quorum is 3 of 5. A deployment adds `devnet`, which compiles in the operators'
    // keys and the deployment quorum.
    for (i, k) in reporter::REPORTERS.iter().enumerate() {
        assert_eq!(*k, solana_sdk::signer::keypair::keypair_from_seed(&[42 + i as u8; 32]).unwrap().pubkey());
    }
    assert_eq!(reporter::QUORUM, 3);
    let _ = Pubkey::default();
}

/// One price round: reporters `who` each post their price (in a new slot), then anyone aggregates.
fn round(w: &mut World, who: &[(u8, u64)]) -> Result<u64, String> {
    w.goto_slot(w.env.current_slot() + 1);
    let t = now(w);
    w.pyth_time = t;
    for &(i, p) in who {
        let kp = w.reporter_kp(i);
        w.submit(&kp, p, t, t - 1)?;
    }
    w.aggregate().map(|_| 0)
}

#[test]
fn a_price_needs_a_quorum_of_fresh_agreeing_reporters() {
    let mut w = live();
    let report = reporter::report_address(&FEED).0;
    // Near the current mark, so only the reporters' spread moves the risk dial (not the speed of
    // the price).
    let p = w.book().mark_price + 1_000;
    // Each reporter writes only its own account; a stranger none.
    let mallory = Keypair::new();
    w.env.svm.airdrop(&mallory.pubkey(), 1_000_000_000).unwrap();
    let t = now(&w) + 1;
    at(&mut w, t);
    expect(w.submit(&mallory, p, t, t - 1).map(|_| 0), router_code(RouterError::NotReporter));
    let r0 = w.reporter_kp(0);
    let mut ix = rclient::post_price(&r0.pubkey(), 1, &FEED, p, t, t - 1);
    ix.accounts[0].pubkey = r0.pubkey();
    assert!(w.send(vec![ix], &[&r0]).is_err(), "reporter 0 cannot write reporter 1's submission");

    // The setup's own prices age out first (they came from reporters 0, 1, 3 and 4).
    w.goto_slot(w.env.current_slot() + reporter::FRESH_SLOTS + 1);
    // Two reporters are not enough.
    expect(round(&mut w, &[(0, p), (1, p)]), router_code(RouterError::WitnessDisagrees));
    // Three are; the mark moves to their median.
    round(&mut w, &[(0, p), (1, p), (2, p)]).unwrap();
    w.advance_to(report).unwrap();
    assert_eq!({ w.book().mark_price }, p);
    assert_eq!(w.book().price_dial, 1, "the reporters agree exactly");

    // One reporter far off (stolen key, broken feed): the median is the others', the mark moves on
    // as if it were not there.
    let p2 = p + 1_000;
    round(&mut w, &[(0, p2), (1, p2), (2, p2 * 13 / 10), (3, p2)]).unwrap();
    w.advance_to(report).unwrap();
    assert_eq!({ w.book().mark_price }, p2);
    // Two colluding of five cannot either.
    let p3 = p + 2_000;
    round(&mut w, &[(0, p3), (1, p3), (2, p3), (3, p3 * 13 / 10), (4, p3 * 13 / 10)]).unwrap();
    w.advance_to(report).unwrap();
    assert_eq!({ w.book().mark_price }, p3);

    // (The colluders' prices are still fresh for FRESH_SLOTS and would be counted: let them age out.)
    w.goto_slot(w.env.current_slot() + reporter::FRESH_SLOTS + 1);
    // Three that are 1% apart agree, but the spread raises the risk dial: opening is held at 4x.
    let p4 = p + 3_000;
    round(&mut w, &[(0, p4), (1, p4 * 101 / 100), (2, p4 * 99 / 100)]).unwrap();
    w.advance_to(report).unwrap();
    assert_eq!({ w.book().mark_price }, p4);
    assert_eq!(w.book().price_dial, 4);
    // Three 3% apart do not agree: no price.
    expect(round(&mut w, &[(0, p4), (1, p4 * 103 / 100), (2, p4 * 97 / 100)]), router_code(RouterError::WitnessDisagrees));

    // Old submissions do not count: after FRESH_SLOTS, one new post alone is no quorum.
    w.goto_slot(w.env.current_slot() + reporter::FRESH_SLOTS + 1);
    expect(round(&mut w, &[(0, p4)]), router_code(RouterError::WitnessDisagrees));

    // The caller cannot leave a reporter out to pick the median, nor pass them out of order.
    w.goto_slot(w.env.current_slot() + 1);
    let t = now(&w);
    for i in 0..5u8 {
        let kp = w.reporter_kp(i);
        w.submit(&kp, if i < 2 { p4 * 1012 / 1000 } else { p4 }, t, t - 1).unwrap();
    }
    let payer = w.reporter_kp(0);
    let seats = w.reporter_set().seats();
    let mut ix = rclient::aggregate_price(&payer.pubkey(), &FEED, &seats);
    // (The last account is the optional tally; the one before it, the last reporter's price.)
    ix.accounts.remove(ix.accounts.len() - 2);
    assert!(w.send(vec![ix], &[&payer]).is_err(), "a reporter left out");
    let seats = w.reporter_set().seats();
    let mut ix = rclient::aggregate_price(&payer.pubkey(), &FEED, &seats);
    ix.accounts.swap(4, 5);
    assert!(w.send(vec![ix], &[&payer]).is_err(), "out of order");
    w.aggregate().unwrap();
    w.advance_to(report).unwrap();
    assert_eq!({ w.book().mark_price }, p4, "the median of all five");
}

// ---- Lazy settlement (router `lazy`, engine fork `execute_trade_with_fee_cohort_tolerant_not_atomic`) ----

fn crank_one(w: &mut World, portfolio: Pubkey) -> Result<u64, String> {
    let slot = w.env.current_slot();
    let asset = w.asset();
    let payer = w.payer.pubkey();
    let ix = solana_sdk::instruction::Instruction {
        program_id: perc::PERCOLATOR_PROGRAM_ID,
        accounts: vec![
            solana_sdk::instruction::AccountMeta::new(payer, true),
            solana_sdk::instruction::AccountMeta::new(w.env.market, false),
            solana_sdk::instruction::AccountMeta::new(portfolio, false),
        ],
        data: percolator_prog::ix::Instruction::PermissionlessCrank {
            now_slot: slot,
            observations: vec![percolator_prog::ix::CrankObservationHint { asset_index: asset, oracle_accounts: 0 }],
        }
        .encode(),
    };
    w.send(vec![ix], &[])
}

fn stale_accounts(w: &World) -> u64 {
    let m = w.env.svm.get_account(&w.env.market).unwrap().data;
    perc::asset_cohort(&m, w.asset()).unwrap().0
}

/// Posts `price` (reporter and witness) in the next slot and moves the mark to it with the
/// vault's price range, then accrues the asset until Percolator's price is there, re-valuing
/// nobody.
fn lazy_move(w: &mut World, price: u64) {
    let (reporter_kp, witness) = (w.reporter(), w.witness());
    let slot = w.env.current_slot() + 1;
    w.goto_slot(slot);
    let n = now(w);
    w.post_report(&witness, price, n, n - 1).unwrap();
    let report = w.post_report(&reporter_kp, price, n, n - 1).unwrap();
    let ix = rclient::with_range(w.advance_ix(&report), &w.vault);
    w.send(vec![ix], &[]).expect("advance with the range");
    w.price = price;
    w.pyth_time = n;
    let asset = w.asset();
    for _ in 0..20 {
        let eff = w.env.primary_market_state().1.assets[asset as usize].effective_price;
        if eff == price {
            return;
        }
        let s = w.env.current_slot() + 1;
        w.goto_slot(s);
        w.catch_up(asset, s, &[]);
    }
    panic!("the price did not converge");
}

/// A request of `taker` brought to its price lazily: the price at its target with the range,
/// the asset accrued, and only the taker and the vault re-valued.
fn lazy_target(w: &mut World, taker: usize, id: u64) {
    let target = w.request_target(id) as u64;
    let mark_slot = { w.book().mark_publish_time } as u64;
    // (lazy_move posts in the next slot: the one before the target at the latest.)
    w.goto_slot(target.max(mark_slot + 1) - 1);
    let p = w.price;
    lazy_move(w, p);
    let pf = w.traders[&taker].1.portfolio;
    let _ = crank_one(w, pf);
    let lp = w.portfolio;
    let _ = crank_one(w, lp);
}

#[test]
fn a_fill_skips_revaluing_the_other_holders_while_the_price_range_is_narrow() {
    let mut w = live();
    w.trader(0);
    w.trader(1);
    w.taker_trade(1, 5 * UNIT as i128).unwrap();
    w.taker_trade(0, 5 * UNIT as i128).unwrap();
    let payer = w.payer.pubkey();
    w.send(vec![rclient::open_range(&payer, &w.vault)], &[]).unwrap();
    // Everyone is up to date (the trades above re-valued all): the range restarts at the next
    // mark move, which leaves both traders out of date.
    lazy_move(&mut w, 1_003_000);
    assert!(stale_accounts(&w) >= 2, "the move left accounts to re-value: {}", stale_accounts(&w));
    let id = w.request(0, 2 * UNIT as i128).unwrap();
    lazy_target(&mut w, 0, id);
    assert!(stale_accounts(&w) >= 1, "trader 1 is still out of date");
    // The ordinary fill: Percolator refuses to add risk while anyone is out of date.
    let k = w.keys.clone().unwrap();
    let t0 = w.traders[&0].1;
    assert!(w.send(vec![rclient::fill(&payer, &k, &t0)], &[]).is_err());
    // With the range: it fills.
    w.send(vec![rclient::fill_lazy(&payer, &k, &t0)], &[]).expect("lazy fill");
    assert_eq!(position(&w, 0), 7 * UNIT as i128);
    // Trader 1 is re-valued later, at the same prices: the cohort empties and it can trade.
    let t1 = w.traders[&1].1.portfolio;
    crank_one(&mut w, t1).unwrap();
    assert_eq!(stale_accounts(&w), 0);
    w.taker_trade(1, -(5 * UNIT as i128)).unwrap();
    assert_eq!(position(&w, 1), 0);
}

#[test]
fn a_wide_price_range_or_a_missed_mark_means_everyone_is_revalued_first() {
    let mut w = live();
    w.trader(0);
    w.trader(1);
    w.taker_trade(1, 5 * UNIT as i128).unwrap();
    w.taker_trade(0, 5 * UNIT as i128).unwrap();
    let payer = w.payer.pubkey();
    w.send(vec![rclient::open_range(&payer, &w.vault)], &[]).unwrap();
    let k = w.keys.clone().unwrap();
    let t0 = w.traders[&0].1;
    // A move of a quarter of the maintenance margin or more, while someone is out of date.
    let mm = perc::maintenance_margin_bps(&w.env.svm.get_account(&w.env.market).unwrap().data).unwrap();
    let wide = 1_000_000 + 1_000_000 * (mm / lazy_div() + 10) / 10_000;
    // (In steps the price band takes.)
    let mut p = 1_000_000u64;
    while p < wide {
        p = (p + 15_000).min(wide);
        lazy_move(&mut w, p);
        w.goto_slot(w.env.current_slot() + 8);
    }
    let id = w.request(0, UNIT as i128).unwrap();
    lazy_target(&mut w, 0, id);
    assert!(stale_accounts(&w) >= 1);
    assert!(w.send(vec![rclient::fill_lazy(&payer, &k, &t0)], &[]).is_err(), "the range is too wide");
    // Everyone re-valued: the range restarts and the fill goes through.
    let t1 = w.traders[&1].1.portfolio;
    crank_one(&mut w, t1).unwrap();
    w.send(vec![rclient::fill_lazy(&payer, &k, &t0)], &[]).expect("fill once everyone is current");

    // A mark move made without the range spoils it until everyone is current again.
    let (reporter_kp, witness) = (w.reporter(), w.witness());
    let s = w.env.current_slot() + 1;
    w.goto_slot(s);
    let n = now(&w);
    w.post_report(&witness, p + 1_000, n, n - 1).unwrap();
    let report = w.post_report(&reporter_kp, p + 1_000, n, n - 1).unwrap();
    w.advance_to(report).unwrap();
    w.price = p + 1_000;
    w.pyth_time = n;
    let s = w.env.current_slot() + 1;
    w.goto_slot(s);
    let asset = w.asset();
    w.catch_up(asset, s, &[]);
    let id = w.request(0, UNIT as i128).unwrap();
    lazy_target(&mut w, 0, id);
    if stale_accounts(&w) > 0 {
        assert!(w.send(vec![rclient::fill_lazy(&payer, &k, &t0)], &[]).is_err(), "the range missed a mark move");
    }
}

fn lazy_div() -> u64 {
    percolator_router::lazy::RANGE_SHARE_DIV
}

#[test]
fn a_book_and_a_request_from_before_slot_time_keep_working() {
    // The router upgrade to slot time finds marks and targets in unix seconds. An old mark counts
    // as long ago (the next price moves it, within the narrowest band), and an old request does
    // not hold the mark back and expires by the clock.
    let mut w = live();
    // (A real date: the test chain's clock starts at 1,000 seconds, which looks like a slot.)
    let s = w.env.current_slot() + 1;
    w.env.set_clock(s, 1_800_000_000);
    w.trader(0);
    let id = w.request(0, UNIT as i128).unwrap();
    let rk = percolator_router::state::request_address(&percolator_router::id(), &w.vault, &w.traders[&0].1.owner, false).0;
    let bk = percolator_router::state::book_address(&percolator_router::id(), &w.vault).0;
    let unix_target = w.clock_ts() + 4;
    let mut acct = w.env.svm.get_account(&rk).unwrap();
    let mut r: percolator_router::state::Request = bytemuck::pod_read_unaligned(&acct.data);
    r.target_time = unix_target;
    acct.data.copy_from_slice(bytemuck::bytes_of(&r));
    w.env.svm.set_account(rk, acct).unwrap();
    let mut acct = w.env.svm.get_account(&bk).unwrap();
    let mut b: percolator_router::state::Book = bytemuck::pod_read_unaligned(&acct.data[..percolator_router::state::BOOK_LEN]);
    let t0 = percolator_router::state::BOOK_TARGETS_OFF;
    acct.data[t0..t0 + 8].copy_from_slice(&unix_target.to_le_bytes());
    b.mark_publish_time = unix_target - 10;
    b.mark_prev_publish_time = unix_target - 11;
    acct.data[..percolator_router::state::BOOK_LEN].copy_from_slice(bytemuck::bytes_of(&b));
    w.env.svm.set_account(bk, acct).unwrap();
    assert_eq!(w.request_target(id), unix_target);

    // The next price moves the old mark, at a small move...
    let (reporter_kp, witness) = (w.reporter(), w.witness());
    w.goto_slot(w.env.current_slot() + 1);
    let n = now(&w);
    w.post_report(&witness, 1_010_000, n, n - 1).unwrap();
    let report = w.post_report(&reporter_kp, 1_010_000, n, n - 1).unwrap();
    w.advance_to(report).expect("an old mark is moved by the next price");
    assert!({ w.book().mark_publish_time } < percolator_router::LEGACY_TIME, "the mark is in slots now");
    // ...but not a big one (the band counts no time since an old mark).
    w.goto_slot(w.env.current_slot() + 1);
    let n = now(&w);
    let big = 1_010_000 * 103 / 100;
    w.post_report(&witness, big, n, n - 1).unwrap();
    let report = w.post_report(&reporter_kp, big, n, n - 1).unwrap();
    expect(w.advance_to(report), router_code(RouterError::PriceBand));

    // The old request cannot fill at a slot-time mark, and expires by the clock.
    expect(w.fill(0, id), router_code(RouterError::NotAtTarget));
    let (t, kp) = (w.traders[&0].1, w.trader_kp(0));
    expect(w.send(vec![rclient::expire(&kp.pubkey(), &w.vault, &t)], &[&kp]), router_code(RouterError::TooEarly));
    let ts = unix_target + percolator_router::GRACE_SECS + 1;
    at(&mut w, ts);
    w.send(vec![rclient::expire(&kp.pubkey(), &w.vault, &t)], &[&kp]).expect("expires by the clock");
    assert_eq!({ w.book().len }, 0);
}

#[test]
fn a_book_made_for_32_requests_grows_in_place_and_keeps_its_queue() {
    use percolator_router::state::{BOOK_ACCOUNT_LEN, BOOK_HEADER_LEN, BOOK_KEYS_OFF, MAX_PENDING, OLD_BOOK_LEN, OLD_MAX_PENDING};
    let mut w = live();
    w.trader(0);
    let id = w.request(0, UNIT as i128).unwrap();
    let target = w.request_target(id);
    // The same book as a pre-2026-11-05 router wrote it: 32 places.
    let bk = percolator_router::state::book_address(&percolator_router::id(), &w.vault).0;
    let mut acct = w.env.svm.get_account(&bk).unwrap();
    let new = acct.data.clone();
    let (h, n) = (BOOK_HEADER_LEN, OLD_MAX_PENDING);
    let mut old = new[..h].to_vec();
    old.extend_from_slice(&new[h..h + 8 * n]);
    old.extend_from_slice(&new[h + 8 * MAX_PENDING..h + 8 * MAX_PENDING + 8 * n]);
    assert_eq!(old.len(), OLD_BOOK_LEN);
    acct.data = old;
    w.env.svm.set_account(bk, acct).unwrap();
    // Unusable until grown (every instruction checks the book's size).
    let k = w.keys.clone().unwrap();
    let t0 = w.traders[&0].1;
    assert!(w.send(vec![rclient::fill(&w.payer.pubkey(), &k, &t0)], &[]).is_err());
    let payer = w.payer.pubkey();
    w.send(vec![rclient::grow_book(&payer, &w.vault)], &[]).unwrap();
    assert_eq!(w.env.svm.get_account(&bk).unwrap().data.len(), BOOK_ACCOUNT_LEN);
    // The same book, except that the queued request's address is not known (zeros).
    let grown = w.env.svm.get_account(&bk).unwrap().data;
    let diff: Vec<usize> = (0..BOOK_KEYS_OFF).filter(|i| grown[*i] != new[*i]).collect();
    assert!(diff.is_empty(), "grown back to exactly the same book; differs at {:?}", &diff[..diff.len().min(8)]);
    assert!(grown[BOOK_KEYS_OFF..].iter().all(|x| *x == 0));
    let rk = percolator_router::state::request_address(&percolator_router::id(), &w.vault, &w.traders[&0].1.owner, false).0;
    assert_eq!(&new[BOOK_KEYS_OFF..BOOK_KEYS_OFF + 32], rk.as_ref(), "a new book names its requests");
    // Again: nothing to do.
    w.send(vec![rclient::grow_book(&payer, &w.vault)], &[]).unwrap();
    assert_eq!(w.request_target(id), target);
    w.execute(0, id).unwrap();
    assert_eq!(position(&w, 0), UNIT as i128);
}

#[test]
fn the_book_names_each_queued_request_in_order() {
    use percolator_router::state::{book_address, request_address, BOOK_KEYS_OFF};
    let mut w = live();
    for i in 0..3 { w.trader(i); }
    let ids: Vec<u64> = (0..3).map(|i| w.request(i, UNIT as i128).unwrap()).collect();
    let key_of = |w: &World, i: usize| request_address(&percolator_router::id(), &w.vault, &w.traders[&i].1.owner, false).0;
    let keys = |w: &World| {
        let d = w.env.svm.get_account(&book_address(&percolator_router::id(), &w.vault).0).unwrap().data;
        let b = w.book();
        (0..b.len as usize).map(|p| (percolator_router::state::book_entry(&d, p).0, Pubkey::new_from_array(d[BOOK_KEYS_OFF + 32 * p..BOOK_KEYS_OFF + 32 * p + 32].try_into().unwrap()))).collect::<Vec<_>>()
    };
    assert_eq!(keys(&w), vec![(ids[0], key_of(&w, 0)), (ids[1], key_of(&w, 1)), (ids[2], key_of(&w, 2))]);
    // The first fills: the last request takes its place, with its address.
    w.execute(0, ids[0]).unwrap();
    let k = keys(&w);
    assert_eq!(k.len(), 2);
    for (id, key) in k {
        let i = ids.iter().position(|x| *x == id).unwrap();
        assert_eq!(key, key_of(&w, i));
    }
}

// ---- Maker quotes (router `quote`, vault `maker`) ----

struct Maker {
    kp: Keypair,
    account: Pubkey,
    portfolio: Pubkey,
    delegate: Pubkey,
}

/// A maker with its own Percolator portfolio on the market, `usdc` deposited, registered and
/// pointed at the vault program as its matcher.
fn new_maker(w: &mut World, usdc: u64) -> Maker {
    use solana_sdk::{instruction::Instruction, system_instruction};
    let u = w.new_user(usdc);
    let kp = u.kp.insecure_clone();
    let market = w.env.market;
    let pf = Keypair::new();
    let rent = w.env.svm.minimum_balance_for_rent_exemption(perc::PORTFOLIO_ACCOUNT_LEN);
    let create = system_instruction::create_account(&kp.pubkey(), &pf.pubkey(), rent, perc::PORTFOLIO_ACCOUNT_LEN as u64, &perc::PERCOLATOR_PROGRAM_ID);
    w.send(vec![create, perc::init_portfolio(&kp.pubkey(), &market, &pf.pubkey())], &[&kp, &pf]).expect("maker portfolio");
    let vault_prog = percolator_vault::id();
    let (account, _) = percolator_vault::maker::maker_address(&vault_prog, &market, &kp.pubkey());
    let open = Instruction {
        program_id: vault_prog,
        accounts: vec![
            solana_sdk::instruction::AccountMeta::new(kp.pubkey(), true),
            solana_sdk::instruction::AccountMeta::new_readonly(kp.pubkey(), true),
            solana_sdk::instruction::AccountMeta::new(account, false),
            solana_sdk::instruction::AccountMeta::new_readonly(market, false),
            solana_sdk::instruction::AccountMeta::new_readonly(pf.pubkey(), false),
            solana_sdk::instruction::AccountMeta::new_readonly(solana_sdk::system_program::ID, false),
        ],
        data: vec![percolator_vault::processor::TAG_OPEN_MAKER],
    };
    w.send(vec![open], &[&kp]).expect("open maker");
    let delegate = perc::matcher_delegate(&market, &pf.pubkey(), &kp.pubkey(), &vault_prog, &account);
    let pv = |w: &World| perc::portfolio_view_of(&w.env.svm.get_account(&pf.pubkey()).unwrap().data).unwrap();
    let v0 = pv(w);
    let vault_token = w.env.vault;
    let dep = perc::deposit(&kp.pubkey(), &market, &pf.pubkey(), &u.collateral, &vault_token, v0.portfolio_id, v0.sequence, usdc as u128);
    w.send(vec![dep], &[&kp]).expect("maker deposit");
    let v1 = pv(w);
    let cap = { w.vault_state().trade_fee_cap_bps };
    let frontier = w.frontier();
    let expiry = w.env.current_slot() + 100_000;
    let cfg = perc::set_matcher_config(&kp.pubkey(), &market, &pf.pubkey(), &vault_prog, &account, &delegate, &v1, frontier, cap, expiry);
    w.send(vec![cfg], &[&kp]).expect("maker matcher config");
    Maker { kp, account, portfolio: pf.pubkey(), delegate }
}

/// The Ed25519 verification of `msg` signed by `kp`, all in its own data.
fn ed25519_ix(kp: &Keypair, msg: &[u8]) -> solana_sdk::instruction::Instruction {
    let sig = kp.sign_message(msg);
    let (pk_off, sig_off, msg_off) = (16u16, 48u16, 112u16);
    let mut d = vec![1u8, 0];
    for x in [sig_off, u16::MAX, pk_off, u16::MAX, msg_off, msg.len() as u16, u16::MAX] {
        d.extend_from_slice(&x.to_le_bytes());
    }
    d.extend_from_slice(kp.pubkey().as_ref());
    d.extend_from_slice(sig.as_ref());
    d.extend_from_slice(msg);
    // (The test chain cannot load the Ed25519 precompile: test builds of the router take the same
    // data in a no-op instruction of its own, `quote::TEST_SIGNATURE_STANDIN`.)
    let mut standin = vec![percolator_router::quote::TEST_SIGNATURE_STANDIN];
    standin.extend_from_slice(&d);
    solana_sdk::instruction::Instruction { program_id: percolator_router::id(), accounts: vec![], data: standin }
}

fn take_quote_ixs(w: &World, signer: &Keypair, m: &Maker, taker: usize, size: i128, price: u64, expiry: u64, id: u64) -> Vec<solana_sdk::instruction::Instruction> {
    let t = w.traders[&taker].1;
    let msg = percolator_router::quote::quote_message(&m.account, &t.trader, w.asset(), size, price, expiry, id);
    let k = w.keys.clone().unwrap();
    vec![ed25519_ix(signer, &msg), rclient::take_quote(&k, &t, &m.account, &m.portfolio, &m.delegate, size, price, expiry, id)]
}

#[test]
fn a_maker_quote_fills_at_once_at_its_price_and_only_once() {
    let mut w = live();
    let m = new_maker(&mut w, 50_000_000);
    let t0 = w.trader(0);
    let tkp = w.trader_kp(0);
    // A track record, so the fill is written there (the tape and the leaderboard read it).
    w.send(vec![rclient::open_stats(&w.payer.pubkey(), &t0)], &[]).expect("open track record");
    let size = 5 * UNIT as i128;
    // The asset 25 slots behind and nobody cranked: TakeQuote brings it and the accounts up itself.
    w.goto_slot(w.env.current_slot() + 25);
    let slot = w.env.current_slot();
    let price = 1_000_500; // the maker sells 5 at 1.0005
    let ixs = take_quote_ixs(&w, &m.kp, &m, 0, size, price, slot + 3, 1);
    w.send(ixs.clone(), &[&tkp]).expect("take the quote");
    assert_eq!(position(&w, 0), size, "filled in this transaction");
    let mpos: i128 = perc::positions(&w.env.svm.get_account(&w.env.market).unwrap().data, &w.env.svm.get_account(&m.portfolio).unwrap().data).unwrap().iter().map(|p| p.size).sum();
    assert_eq!(mpos, -size, "against the maker");
    assert_eq!({ w.vault_state().inventory }, 0, "the vault took no part");
    let stats_key = percolator_router::state::stats_address(&percolator_router::id(), &t0.market, &t0.wallet).0;
    let st: percolator_router::state::Stats = bytemuck::pod_read_unaligned(&w.env.svm.get_account(&stats_key).unwrap().data);
    assert_eq!({ st.trades }, 1, "the quoted fill is in the track record");
    // The same quote again: used.
    w.goto_slot(w.env.current_slot() + 1);
    assert!(w.send(ixs, &[&tkp]).is_err());
    // Expired.
    let s = w.env.current_slot();
    expect(w.send(take_quote_ixs(&w, &m.kp, &m, 0, size, price, s - 1, 2), &[&tkp]), router_code(RouterError::QuoteExpired));
    // Signed by someone else.
    let mallory = Keypair::new();
    expect(w.send(take_quote_ixs(&w, &mallory, &m, 0, size, price, s + 3, 3), &[&tkp]), router_code(RouterError::BadQuote));
    // A price far from Percolator's.
    expect(w.send(take_quote_ixs(&w, &m.kp, &m, 0, size, 1_100_000, s + 3, 4), &[&tkp]), router_code(RouterError::PriceBand));
    // A quote for trader 0 taken by trader 1.
    w.trader(1);
    let t1kp = w.trader_kp(1);
    let mut ixs = take_quote_ixs(&w, &m.kp, &m, 0, size, price, s + 3, 5);
    let t1 = w.traders[&1].1;
    let k = w.keys.clone().unwrap();
    ixs[1] = rclient::take_quote(&k, &t1, &m.account, &m.portfolio, &m.delegate, size, price, s + 3, 5);
    expect(w.send(ixs, &[&t1kp]), router_code(RouterError::BadQuote));
    // The trader closes against the maker's next quote (buying back at 1.0004).
    let s = w.env.current_slot();
    w.send(take_quote_ixs(&w, &m.kp, &m, 0, -size, 1_000_400, s + 3, 6), &[&tkp]).expect("close at the maker's bid");
    assert_eq!(position(&w, 0), 0);
}

/// A trading key (`session`): trades for its wallet within its limits, never withdraws, is
/// retired by the next key, runs out, and can end itself.
#[test]
fn a_trading_key_trades_within_its_limits_and_nothing_else() {
    use percolator_router::client::{by_key, close_session, open_session};
    let mut w = live();
    let m = new_maker(&mut w, 50_000_000);
    let t0 = w.trader(0);
    let tkp = w.trader_kp(0);
    let market = w.env.market;
    let wallet = tkp.pubkey();
    let key = Keypair::new();
    w.env.svm.airdrop(&key.pubkey(), 1_000_000_000).unwrap();
    let now = w.clock_ts();
    // Limits out of range are refused: no expiry in the past or beyond 30 days, the wallet itself not a key.
    expect(w.send(vec![open_session(&wallet, &market, &key.pubkey(), now - 1, 10 * UNIT as u64, 3)], &[&tkp]), router_code(RouterError::SessionLimit));
    expect(w.send(vec![open_session(&wallet, &market, &key.pubkey(), now + 31 * 86_400, 10 * UNIT as u64, 3)], &[&tkp]), router_code(RouterError::SessionLimit));
    expect(w.send(vec![open_session(&wallet, &market, &wallet, now + 3600, 10 * UNIT as u64, 3)], &[&tkp]), router_code(RouterError::SessionInvalid));
    // Approved for an hour, 10 USDC a trade, 3 trades a day.
    w.send(vec![open_session(&wallet, &market, &key.pubkey(), now + 3600, 10 * UNIT as u64, 3)], &[&tkp]).expect("approve the key");
    let quote = |w: &World, size: i128, id: u64, signer: &Keypair| {
        let s = w.env.current_slot();
        let mut ixs = take_quote_ixs(w, &m.kp, &m, 0, size, if size > 0 { 1_000_500 } else { 999_500 }, s + 3, id);
        ixs[1] = by_key(ixs[1].clone(), &signer.pubkey(), &market, &wallet);
        ixs
    };
    // Within the limits: the key alone signs (the wallet does not), and the trade is the wallet's.
    w.send(quote(&w, 5 * UNIT as i128, 1, &key), &[&key]).expect("a quote taken with the key");
    assert_eq!(position(&w, 0), 5 * UNIT as i128);
    // Above the trade size: refused.
    w.goto_slot(w.env.current_slot() + 1);
    expect(w.send(quote(&w, 20 * UNIT as i128, 2, &key), &[&key]), router_code(RouterError::SessionLimit));
    // A queued trade with the key.
    let req = by_key(rclient::request(&t0, &w.vault, 2 * UNIT as i128), &key.pubkey(), &market, &wallet);
    w.send(vec![req], &[&key]).expect("a request queued with the key");
    // The key cannot withdraw (only the wallet signs a withdrawal, and it pays the wallet).
    let k = w.keys.clone().unwrap();
    let mut wd = rclient::withdraw(&t0, &key.pubkey(), &k.percolator_vault, UNIT as u64);
    wd.accounts[0] = solana_sdk::instruction::AccountMeta::new(key.pubkey(), true);
    assert!(w.send(vec![wd], &[&key]).is_err(), "a withdrawal signed by the key");
    // The daily limit: a third trade passes, a fourth does not; closing is never limited.
    w.goto_slot(w.env.current_slot() + 1);
    w.send(quote(&w, UNIT as i128, 3, &key), &[&key]).expect("the third trade");
    w.goto_slot(w.env.current_slot() + 1);
    expect(w.send(quote(&w, UNIT as i128, 4, &key), &[&key]), router_code(RouterError::SessionLimit));
    // A close bigger than the trade size still goes: the wallet grows the position, the key closes it all.
    w.goto_slot(w.env.current_slot() + 1);
    let s = w.env.current_slot();
    w.send(take_quote_ixs(&w, &m.kp, &m, 0, 20 * UNIT as i128, 1_000_500, s + 3, 5), &[&tkp]).expect("the wallet itself, unlimited");
    let held = position(&w, 0);
    w.goto_slot(w.env.current_slot() + 1);
    w.send(quote(&w, -held, 6, &key), &[&key]).expect("the key closes the whole position");
    assert_eq!(position(&w, 0), 0);
    // A new key retires the old one at once.
    let key2 = Keypair::new();
    w.env.svm.airdrop(&key2.pubkey(), 1_000_000_000).unwrap();
    w.send(vec![open_session(&wallet, &market, &key2.pubkey(), now + 3600, 10 * UNIT as u64, 3)], &[&tkp]).expect("a new key");
    w.goto_slot(w.env.current_slot() + 1);
    expect(w.send(quote(&w, UNIT as i128, 7, &key), &[&key]), router_code(RouterError::SessionInvalid));
    w.send(quote(&w, UNIT as i128, 8, &key2), &[&key2]).expect("the new key trades");
    // It runs out.
    let slot = w.env.current_slot() + 1;
    let later = w.clock_ts() + 3700;
    w.env.set_clock(slot, later);
    expect(w.send(quote(&w, UNIT as i128, 9, &key2), &[&key2]), router_code(RouterError::SessionExpired));
    // The key can end itself; the rent goes to the wallet, and nothing it signs passes after.
    w.send(vec![close_session(&key2.pubkey(), &market, &wallet)], &[&key2]).expect("the key ends itself");
    assert!(w.env.svm.get_account(&percolator_router::session::session_address(&percolator_router::id(), &market, &wallet).0).map_or(true, |a| a.lamports == 0));
}

/// A quote is the price paid (engine fork `FLAG_AT_PRICE`, 2026-11-07): a round trip bought above
/// Percolator's price and sold below it costs the taker the difference, which the maker gets.
#[test]
fn a_quote_is_the_price_paid() {
    let mut w = live();
    let m = new_maker(&mut w, 50_000_000);
    w.trader(0);
    let tkp = w.trader_kp(0);
    let size = 5 * UNIT as i128;
    let maker_equity = |w: &World| {
        let d = w.env.svm.get_account(&m.portfolio).unwrap().data;
        let (capital, pnl, _) = perc::portfolio_exposure(&d).unwrap();
        capital as i128 + pnl
    };
    let (e0, m0) = (equity(&w, 0), maker_equity(&w));
    let mark = w.env.primary_market_state().1.assets[w.asset() as usize].effective_price;
    let s = w.env.current_slot();
    w.send(take_quote_ixs(&w, &m.kp, &m, 0, size, mark * 1009 / 1000, s + 3, 1), &[&tkp]).expect("buy 0.9% above");
    let paid = (size as u128 * (mark as u128) * 9 / 1000 / 1_000_000) as i128;
    let e1 = equity(&w, 0);
    assert!((e0 - e1 - paid).abs() <= 2, "the buy cost the difference: {} vs {}", e0 - e1, paid);
    w.goto_slot(w.env.current_slot() + 1);
    let s = w.env.current_slot();
    w.send(take_quote_ixs(&w, &m.kp, &m, 0, -size, mark * 991 / 1000, s + 3, 2), &[&tkp]).expect("sell 0.9% below");
    let (e2, m2) = (equity(&w, 0), maker_equity(&w));
    assert!((e0 - e2 - 2 * paid).abs() <= 4, "the round trip cost 1.8%: {}", e0 - e2);
    assert_eq!(e0 - e2, m2 - m0, "what the taker paid, the maker got");
    // The track record books the quoted price, which is now the fill price.
}

/// A trading key's own limits (2026-11-07): a cap on what it opens in a day, and a band its
/// quotes must be within (a quote is the price paid); a session from before them still works and
/// grows to the new layout when the wallet approves again.
#[test]
fn a_trading_key_has_a_daily_cap_and_a_price_band() {
    use percolator_router::client::{by_key, open_session, open_session_with};
    let mut w = live();
    let m = new_maker(&mut w, 50_000_000);
    w.trader(0);
    let tkp = w.trader_kp(0);
    let market = w.env.market;
    let wallet = tkp.pubkey();
    let key = Keypair::new();
    w.env.svm.airdrop(&key.pubkey(), 1_000_000_000).unwrap();
    let now = w.clock_ts();
    let mark = w.env.primary_market_state().1.assets[w.asset() as usize].effective_price;
    let quote = |w: &World, size: i128, price: u64, id: u64| {
        let s = w.env.current_slot();
        let mut ixs = take_quote_ixs(w, &m.kp, &m, 0, size, price, s + 3, id);
        ixs[1] = by_key(ixs[1].clone(), &key.pubkey(), &market, &wallet);
        ixs
    };
    // A day cap below the trade size, or a band wider than the router's, is refused.
    expect(w.send(vec![open_session_with(&wallet, &market, &key.pubkey(), now + 3600, 10 * UNIT as u64, 100, 5 * UNIT as u64, 0)], &[&tkp]), router_code(RouterError::SessionLimit));
    expect(w.send(vec![open_session_with(&wallet, &market, &key.pubkey(), now + 3600, 10 * UNIT as u64, 100, 0, 200)], &[&tkp]), router_code(RouterError::SessionLimit));
    // 10 a trade, 25 a day, quotes within 0.2%.
    w.send(vec![open_session_with(&wallet, &market, &key.pubkey(), now + 3600, 10 * UNIT as u64, 100, 25 * UNIT as u64, 20)], &[&tkp]).expect("approve");
    expect(w.send(quote(&w, 5 * UNIT as i128, mark * 1003 / 1000, 1), &[&key]), router_code(RouterError::PriceBand));
    w.send(quote(&w, 5 * UNIT as i128, mark * 1001 / 1000, 2), &[&key]).expect("within 0.2%");
    for id in 3..5 {
        w.goto_slot(w.env.current_slot() + 1);
        w.send(quote(&w, 9 * UNIT as i128, mark, id), &[&key]).expect("within the day's cap");
    }
    // 5 + 9 + 9 = 23 opened; 5 more would be 28.
    w.goto_slot(w.env.current_slot() + 1);
    expect(w.send(quote(&w, 5 * UNIT as i128, mark, 5), &[&key]), router_code(RouterError::SessionLimit));
    // Closing is not capped.
    w.goto_slot(w.env.current_slot() + 1);
    let held = position(&w, 0);
    w.send(quote(&w, -held, mark, 6), &[&key]).expect("close");
    // A session from before (152 bytes, as on X1 before the upgrade): the newer fields read as 0.
    let sk = percolator_router::session::session_address(&percolator_router::id(), &market, &wallet).0;
    let mut a = w.env.svm.get_account(&sk).unwrap();
    a.data.truncate(percolator_router::session::LEGACY_SESSION_LEN);
    w.env.svm.set_account(sk, a).unwrap();
    w.goto_slot(w.env.current_slot() + 1);
    w.send(quote(&w, 5 * UNIT as i128, mark * 1004 / 1000, 7), &[&key]).expect("legacy session, default 0.5% band");
    w.goto_slot(w.env.current_slot() + 1);
    expect(w.send(quote(&w, 5 * UNIT as i128, mark * 1006 / 1000, 8), &[&key]), router_code(RouterError::PriceBand));
    // Approving again grows it.
    w.send(vec![open_session(&wallet, &market, &key.pubkey(), now + 3600, 10 * UNIT as u64, 100)], &[&tkp]).expect("re-approve a legacy session");
    assert_eq!(w.env.svm.get_account(&sk).unwrap().data.len(), percolator_router::session::SESSION_LEN);
}

/// A trading key places and cancels standing orders for its wallet (2026-11-07); a stranger
/// cannot, and the order's rent goes back to the wallet.
#[test]
fn a_trading_key_places_and_cancels_orders() {
    use percolator_router::client::{by_key, cancel_order_by_key, open_session, OrderParams};
    let mut w = live();
    let t0 = w.trader(0);
    let tkp = w.trader_kp(0);
    let market = w.env.market;
    let wallet = tkp.pubkey();
    let key = Keypair::new();
    w.env.svm.airdrop(&key.pubkey(), 1_000_000_000).unwrap();
    let now = w.clock_ts();
    w.send(vec![open_session(&wallet, &market, &key.pubkey(), now + 3600, 10 * UNIT as u64, 100)], &[&tkp]).expect("approve");
    let limit = OrderParams { kind: percolator_router::state::ORDER_LIMIT, size: 2 * UNIT as i128, trigger: 990_000, index: 1, ..Default::default() };
    // A stranger signing for the wallet's account: refused.
    let stranger = Keypair::new();
    w.env.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();
    let ix = by_key(rclient::place_order(&t0, &w.vault, &limit), &stranger.pubkey(), &market, &wallet);
    assert!(w.send(vec![ix], &[&stranger]).is_err(), "a stranger places an order for the wallet");
    // Above the key's size: refused.
    let big = OrderParams { size: 20 * UNIT as i128, ..limit };
    expect(w.send(vec![by_key(rclient::place_order(&t0, &w.vault, &big), &key.pubkey(), &market, &wallet)], &[&key]), router_code(RouterError::SessionLimit));
    // The key places it; the order is the wallet's.
    w.send(vec![by_key(rclient::place_order(&t0, &w.vault, &limit), &key.pubkey(), &market, &wallet)], &[&key]).expect("the key places a limit order");
    let ok = percolator_router::state::order_address(&percolator_router::id(), &w.vault, &wallet, 1).0;
    let o: percolator_router::state::Order = bytemuck::pod_read_unaligned(&w.env.svm.get_account(&ok).unwrap().data);
    assert_eq!(o.wallet, wallet);
    assert_eq!({ o.expiry }, now + 3600, "a key's order expires with the key's approval");
    // The key cancels it; the rent goes to the wallet, not the key.
    let before = w.env.svm.get_balance(&wallet).unwrap();
    w.send(vec![cancel_order_by_key(&key.pubkey(), &market, &wallet, &w.vault, 1)], &[&key]).expect("the key cancels");
    assert!(w.env.svm.get_balance(&wallet).unwrap() > before);
    assert!(w.env.svm.get_account(&ok).map_or(true, |a| a.lamports == 0));
}
