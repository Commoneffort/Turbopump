//! `percolator_vault::lean` against the real engine: every offset we read and every instruction we
//! encode, exercised on the certified binary.
mod common;
use common::*;
use common::lean;
use solana_keypair::Keypair;
use solana_signer::Signer;

#[test]
fn dex_and_market_layout() {
    let mut e = Env::new();
    let d = e.data(&e.dex);
    assert_eq!(u32::from_le_bytes(d[0..4].try_into().unwrap()), lean::MAGIC_DEX);
    assert_eq!(&d[lean::dex_off::QUOTE_MINT..lean::dex_off::QUOTE_MINT + 32], e.mint.as_ref());
    assert_eq!(&d[lean::dex_off::VAULT_PDA..lean::dex_off::VAULT_PDA + 32], a(&lean::dex_vault(&o(&e.dex)).0).as_ref());

    let oracle = Keypair::new();
    let recipient = Keypair::new();
    let (ins_auth, buf_auth) = (Keypair::new(), Keypair::new());
    let mut p = params(43_000 * S);
    p.reward_recipient = o(&recipient.pubkey());
    p.max_front_bps = 1_234;
    p.insurance_auth = o(&ins_auth.pubkey());
    p.buffer_auth = o(&buf_auth.pubkey());
    let m = e.create_market(&oracle.pubkey(), &p);
    let v = e.market(&m);
    assert_eq!(v.status, lean::STATUS_ACTIVE);
    assert_eq!(v.market_id, 1);
    assert_eq!(v.dex, o(&e.dex));
    assert_eq!(v.oracle_auth, o(&oracle.pubkey()));
    assert_eq!(v.mark, p.init_price);
    assert_eq!((v.im_bps, v.mm_bps, v.liq_fee_bps, v.trade_fee_bps), (p.im_bps, p.mm_bps, p.liq_fee_bps, p.trade_fee_bps));
    assert_eq!((v.max_move_bps, v.max_oi, v.max_staleness, v.min_mm), (p.max_move_bps, p.max_oi, p.max_staleness, p.min_mm));
    assert_eq!((v.reward_recipient, v.funding_cfg, v.buffer), (p.reward_recipient, 0, 0));
    let d = e.data(&m);
    assert_eq!(d.len(), lean::mkt_off::SIZE);
    assert_eq!(u16::from_le_bytes(d[lean::mkt_off::MAX_FRONT_BPS..lean::mkt_off::MAX_FRONT_BPS + 2].try_into().unwrap()), 1_234);
    assert_eq!(&d[lean::mkt_off::INSURANCE_AUTH..lean::mkt_off::INSURANCE_AUTH + 32], ins_auth.pubkey().as_ref());
    assert_eq!(&d[lean::mkt_off::BUFFER_AUTH..lean::mkt_off::BUFFER_AUTH + 32], buf_auth.pubkey().as_ref());
    assert_eq!(e.data(&e.dex).len(), lean::dex_off::SIZE);
    assert_eq!((v.adl_long, v.adl_short, v.k_long, v.k_short), (lean::ADL_ONE, lean::ADL_ONE, lean::K_ZERO, lean::K_ZERO));
    assert!(lean::is_lean_market_data(&e.data(&m)));

    // A second market gets the next id; a market priced past the notional cap is refused.
    let m2 = e.create_market(&oracle.pubkey(), &params(100 * S));
    assert_eq!(e.market(&m2).market_id, 2);
    let mut big = params(43_000 * S);
    big.max_oi = 10_000_000 * S;
    let m3 = e.lean_account(lean::mkt_off::SIZE);
    let ix = lean::create_market(&o(&e.dex), &o(&m3), &o(&e.mint), &o(&oracle.pubkey()), &o(&e.payer.pubkey()), &big);
    let err = e.send(&[ix], &[]).unwrap_err();
    assert!(err.contains(&format!("Custom({})", lean::err::INVALID_PARAMS)), "{err}");
}

/// Upstream boring test 2 through our encoders, with our readers predicting the result: positions,
/// open PnL from K, equity, and what a close realizes.
#[test]
fn trade_positions_pnl_and_equity() {
    let mut e = Env::new();
    let oracle = Keypair::new();
    let m = e.create_market(&oracle.pubkey(), &params(100 * S));
    let (alice, bob) = (Keypair::new(), Keypair::new());
    let (pa, pb) = (e.open_portfolio(&alice), e.open_portfolio(&bob));
    e.fund(&pa, &alice, 100 * S);
    e.fund(&pb, &bob, 100 * S);
    let pv = e.portfolio(&pa);
    assert_eq!((pv.owner, pv.dex, pv.capital, pv.legs.len()), (o(&alice.pubkey()), o(&e.dex), 100 * S, 0));

    e.push(&m, &oracle, 100 * S).unwrap();
    let open = lean::trade(&o(&e.dex), &o(&m), &o(&pa), &o(&alice.pubkey()), &o(&pb), &o(&bob.pubkey()), lean::mode::OPEN, 2 * S, 0);
    let cu = e.send(&[open], &[&alice, &bob]).unwrap();
    println!("op 11 open: {cu} CU");
    let mv = e.market(&m);
    let (va, vb) = (e.portfolio(&pa), e.portfolio(&pb));
    assert_eq!(va.legs.len(), 1);
    assert_eq!(va.leg(&o(&m)).unwrap().market_id, mv.market_id);
    assert_eq!(lean::leg_size(va.leg(&o(&m)).unwrap(), &mv), 2 * S as i128);
    assert_eq!(lean::leg_size(vb.leg(&o(&m)).unwrap(), &mv), -(2 * S as i128));
    assert_eq!(lean::position(&e.data(&pa), &o(&m), &e.data(&m)).unwrap(), 2 * S as i128);
    assert_eq!(va.collateral(), 99_800_000, "open fee 10 bps of $200");
    assert_eq!(va.leg_markets(), vec![o(&m)]);
    assert_eq!((mv.oi_long, mv.oi_short), (2 * S, 2 * S));

    e.walk(&m, &oracle, 103 * S);
    let mv = e.market(&m);
    let (va, vb) = (e.portfolio(&pa), e.portfolio(&pb));
    let ea = lean::equity(&va, &[(o(&m), mv)]).unwrap();
    let eb = lean::equity(&vb, &[(o(&m), mv)]).unwrap();
    assert_eq!(ea, 99_800_000 + 6_000_000, "alice: +$3 x 2 from K");
    assert_eq!(eb, 99_800_000 - 6_000_000);
    assert!(lean::equity(&va, &[]).is_err(), "a leg without its market is an error, not 0");

    e.next_slot();
    let close = lean::trade(&o(&e.dex), &o(&m), &o(&pa), &o(&alice.pubkey()), &o(&pb), &o(&bob.pubkey()), lean::mode::REDUCE, 2 * S, 0);
    e.send(&[lean::update_oracle(&o(&m), &o(&oracle.pubkey()), 103 * S), close], &[&oracle, &alice, &bob]).unwrap();
    e.send(&[lean::refresh_leg(&o(&e.dex), &o(&m), &o(&pa))], &[]).ok();
    let (va, vb) = (e.portfolio(&pa), e.portfolio(&pb));
    assert_eq!(va.legs.len(), 0);
    assert_eq!(va.collateral() as i128, ea, "the close realized exactly what equity said (no fee on a reduce)");
    assert_eq!(vb.collateral() as i128, eb);
}

/// One key may own both sides (the router owning every trader's portfolio).
#[test]
fn one_owner_both_sides() {
    let mut e = Env::new();
    let oracle = Keypair::new();
    let m = e.create_market(&oracle.pubkey(), &params(100 * S));
    let owner = Keypair::new();
    let (p1, p2) = (e.open_portfolio(&owner), e.open_portfolio(&owner));
    e.fund(&p1, &owner, 100 * S);
    e.fund(&p2, &owner, 100 * S);
    e.next_slot();
    let ix = lean::trade(&o(&e.dex), &o(&m), &o(&p1), &o(&owner.pubkey()), &o(&p2), &o(&owner.pubkey()), lean::mode::OPEN, S, 0);
    e.send(&[lean::update_oracle(&o(&m), &o(&oracle.pubkey()), 100 * S), ix], &[&oracle, &owner]).unwrap();
    assert_eq!(lean::position(&e.data(&p1), &o(&m), &e.data(&m)).unwrap(), S as i128);
}

/// Withdrawing with an open leg needs the leg's market; flat needs none.
#[test]
fn withdraw_with_and_without_legs() {
    let mut e = Env::new();
    let oracle = Keypair::new();
    let m = e.create_market(&oracle.pubkey(), &params(100 * S));
    let (alice, bob) = (Keypair::new(), Keypair::new());
    let (pa, pb) = (e.open_portfolio(&alice), e.open_portfolio(&bob));
    e.fund(&pa, &alice, 100 * S);
    e.fund(&pb, &bob, 100 * S);
    let to = e.token_account(&alice.pubkey(), 0);
    e.next_slot();
    let open = lean::trade(&o(&e.dex), &o(&m), &o(&pa), &o(&alice.pubkey()), &o(&pb), &o(&bob.pubkey()), lean::mode::OPEN, S, 0);
    e.send(&[lean::update_oracle(&o(&m), &o(&oracle.pubkey()), 100 * S), open], &[&oracle, &alice, &bob]).unwrap();
    let w = |legs: &[_]| lean::withdraw(&o(&e.dex), &o(&e.mint), &o(&pa), &o(&alice.pubkey()), &o(&to), 10 * S, legs);
    let without = w(&[]);
    let with = w(&e.portfolio(&pa).leg_markets());
    e.send(&[without], &[&alice]).unwrap_err();
    e.send(&[with], &[&alice]).unwrap();
    assert_eq!(e.token_balance(&to), 10 * S);
    // Bob is flat after nothing? No: he is short. Withdrawing too much breaks IM and is refused.
    let tb = e.token_account(&bob.pubkey(), 0);
    let too_much = lean::withdraw(&o(&e.dex), &o(&e.mint), &o(&pb), &o(&bob.pubkey()), &o(&tb), 95 * S, &[o(&m)]);
    let err = e.send(&[too_much], &[&bob]).unwrap_err();
    assert!(err.contains(&format!("Custom({})", lean::err::INSUFFICIENT_MARGIN)) || err.contains("Custom("), "{err}");
}

/// Trade fees (all to the reward recipient), insurance and the bad-debt buffer: the vault's
/// income and backstop paths.
#[test]
fn rewards_insurance_and_buffer() {
    let mut e = Env::new();
    let oracle = Keypair::new();
    let recipient = Keypair::new();
    let buf_auth = Keypair::new();
    let mut p = params(100 * S);
    p.reward_recipient = o(&recipient.pubkey());
    p.buffer_auth = o(&buf_auth.pubkey());
    let m = e.create_market(&oracle.pubkey(), &p);

    let lp = Keypair::new();
    let from = e.token_account(&lp.pubkey(), 10 * S);
    e.send(&[lean::deposit_insurance(&o(&e.dex), &o(&e.mint), &o(&m), &o(&lp.pubkey()), &o(&from), 5 * S)], &[&lp]).unwrap();
    assert_eq!(e.market(&m).insurance, 5 * S);
    e.send(&[lean::deposit_buffer(&o(&e.dex), &o(&e.mint), &o(&m), &o(&lp.pubkey()), &o(&from), 3 * S)], &[&lp]).unwrap();
    assert_eq!(e.market(&m).buffer, 3 * S);
    let tb = u64::from_le_bytes(e.data(&e.dex)[lean::dex_off::TOTAL_BUFFER..lean::dex_off::TOTAL_BUFFER + 8].try_into().unwrap());
    assert_eq!(tb, 3 * S);

    let (alice, bob) = (Keypair::new(), Keypair::new());
    let (pa, pb) = (e.open_portfolio(&alice), e.open_portfolio(&bob));
    e.fund(&pa, &alice, 100 * S);
    e.fund(&pb, &bob, 100 * S);
    e.next_slot();
    let open = lean::trade(&o(&e.dex), &o(&m), &o(&pa), &o(&alice.pubkey()), &o(&pb), &o(&bob.pubkey()), lean::mode::OPEN, 2 * S, 0);
    e.send(&[lean::update_oracle(&o(&m), &o(&oracle.pubkey()), 100 * S), open], &[&oracle, &alice, &bob]).unwrap();
    let mv = e.market(&m);
    assert_eq!(mv.reward_accrued, 400_000, "the whole $0.40 fee (both sides)");
    assert_eq!(mv.insurance, 5 * S, "insurance gets no fee");

    let to = e.token_account(&recipient.pubkey(), 0);
    e.send(&[lean::claim_reward(&o(&e.dex), &o(&e.mint), &o(&m), &o(&recipient.pubkey()), &o(&to), 0)], &[&recipient]).unwrap();
    assert_eq!(e.token_balance(&to), 400_000);
    assert_eq!(e.market(&m).reward_accrued, 0);

    // Only the buffer authority withdraws the buffer.
    let back = e.token_account(&buf_auth.pubkey(), 0);
    let stranger = Keypair::new();
    let wrong = lean::withdraw_buffer(&o(&e.dex), &o(&e.mint), &o(&m), &o(&stranger.pubkey()), &o(&back), S);
    e.send(&[wrong], &[&stranger]).unwrap_err();
    let wb = lean::withdraw_buffer(&o(&e.dex), &o(&e.mint), &o(&m), &o(&buf_auth.pubkey()), &o(&back), S);
    e.send(&[wb], &[&buf_auth]).unwrap();
    assert_eq!((e.token_balance(&back), e.market(&m).buffer), (S, 2 * S));
}

/// A position below maintenance but solvent: anyone triggers it, a taker (here the vault's
/// portfolio) takes the position over, and the trigger is paid the fee. Without a taker the
/// engine refuses; mode 0 is for bankrupt accounts only.
#[test]
fn liquidation_takeover_pays_the_liquidator() {
    let mut e = Env::new();
    let oracle = Keypair::new();
    let m = e.create_market(&oracle.pubkey(), &params(100 * S));
    let (alice, bob, vault) = (Keypair::new(), Keypair::new(), Keypair::new());
    let (pa, pb, pv) = (e.open_portfolio(&alice), e.open_portfolio(&bob), e.open_portfolio(&vault));
    e.fund(&pa, &alice, 25 * S);
    e.fund(&pb, &bob, 100 * S);
    e.fund(&pv, &vault, 1_000 * S);
    e.next_slot();
    let open = lean::trade(&o(&e.dex), &o(&m), &o(&pa), &o(&alice.pubkey()), &o(&pb), &o(&bob.pubkey()), lean::mode::OPEN, 2 * S, 0);
    e.send(&[lean::update_oracle(&o(&m), &o(&oracle.pubkey()), 100 * S), open], &[&oracle, &alice, &bob]).unwrap();

    let keeper = Keypair::new();
    let kt = e.token_account(&keeper.pubkey(), 0);
    let take = |e: &Env| lean::liquidate_takeover(&o(&e.dex), &o(&e.mint), &o(&m), &o(&pa), &o(&kt), 0, &o(&pv), &o(&vault.pubkey()));
    let healthy = take(&e);
    let err = e.send(&[healthy], &[&vault]).unwrap_err();
    assert!(err.contains(&format!("Custom({})", lean::err::POSITION_HEALTHY)), "{err}");

    // Alice: equity 24.8 − 2(100 − p) vs MM 5% of 2p → below MM under ≈ $92.2.
    e.walk(&m, &oracle, 91 * S);
    let mv = e.market(&m);
    let eq = lean::equity(&e.portfolio(&pa), &[(o(&m), mv)]).unwrap();
    assert!(eq > 0 && eq < (2 * 91 * S / 20) as i128, "our equity says solvent but below MM: {eq}");
    e.next_slot();
    let bankrupt = lean::liquidate_bankrupt(&o(&e.dex), &o(&e.mint), &o(&m), &o(&pa), &o(&kt), 0);
    let err = e.send(&[lean::update_oracle(&o(&m), &o(&oracle.pubkey()), 91 * S), bankrupt], &[&oracle]).unwrap_err();
    assert!(err.contains("Custom("), "mode 0 on a solvent account is refused: {err}");
    let ix = take(&e);
    let cu = e.send(&[lean::update_oracle(&o(&m), &o(&oracle.pubkey()), 91 * S), ix], &[&oracle, &vault]).unwrap();
    println!("oracle + takeover liquidation: {cu} CU");
    let mv = e.market(&m);
    assert!(e.token_balance(&kt) > 0, "the liquidator is paid by the engine");
    assert_eq!(lean::position(&e.data(&pa), &o(&m), &e.data(&m)).unwrap(), 0);
    assert_eq!(lean::position(&e.data(&pv), &o(&m), &e.data(&m)).unwrap(), 2 * S as i128, "the vault holds the long now");
    assert_eq!((mv.oi_long, mv.oi_short), (2 * S, 2 * S), "a takeover keeps open interest as it was");
}

/// A bankrupt account's loss is paid from the market's bad-debt buffer while it lasts; a loss that
/// empties it winds the market down at once (why our vaults keep it funded).
#[test]
fn bad_debt_draws_the_buffer_and_an_empty_one_winds_down() {
    for funded in [true, false] {
        let mut e = Env::new();
        let oracle = Keypair::new();
        let m = e.create_market(&oracle.pubkey(), &params(100 * S));
        if funded {
            let donor = Keypair::new();
            let from = e.token_account(&donor.pubkey(), 50 * S);
            e.send(&[lean::deposit_buffer(&o(&e.dex), &o(&e.mint), &o(&m), &o(&donor.pubkey()), &o(&from), 50 * S)], &[&donor]).unwrap();
        }
        let (alice, bob) = (Keypair::new(), Keypair::new());
        let (pa, pb) = (e.open_portfolio(&alice), e.open_portfolio(&bob));
        e.fund(&pa, &alice, 25 * S);
        e.fund(&pb, &bob, 100 * S);
        e.next_slot();
        let open = lean::trade(&o(&e.dex), &o(&m), &o(&pa), &o(&alice.pubkey()), &o(&pb), &o(&bob.pubkey()), lean::mode::OPEN, 2 * S, 0);
        e.send(&[lean::update_oracle(&o(&m), &o(&oracle.pubkey()), 100 * S), open], &[&oracle, &alice, &bob]).unwrap();
        // Alice: equity 24.8 − 2(100 − p): bankrupt below ≈ $87.6.
        e.walk(&m, &oracle, 85 * S);
        let mv = e.market(&m);
        assert!(lean::equity(&e.portfolio(&pa), &[(o(&m), mv)]).unwrap() < 0);
        let keeper = Keypair::new();
        let kt = e.token_account(&keeper.pubkey(), 0);
        e.next_slot();
        let liq = lean::liquidate_bankrupt(&o(&e.dex), &o(&e.mint), &o(&m), &o(&pa), &o(&kt), 0);
        e.send(&[lean::update_oracle(&o(&m), &o(&oracle.pubkey()), 85 * S), liq], &[&oracle]).unwrap();
        let mv = e.market(&m);
        if funded {
            assert_eq!(mv.status, lean::STATUS_ACTIVE, "the buffer covered it");
            assert!(mv.buffer < 50 * S && mv.buffer > 0, "buffer {}", mv.buffer);
        } else {
            assert_eq!(mv.status, lean::STATUS_WINDDOWN, "no buffer: the market winds down");
        }
    }
}
