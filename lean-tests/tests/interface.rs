//! `percolator_vault::lean` against the real engine: every offset we read and every instruction we
//! encode, exercised on the certified binary.
mod common;
use common::*;
use common::lean;
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;

const CODE: fn(u32) -> String = |c| format!("Custom({c})");

/// Every field of a new market and dex, through our encoders and readers.
#[test]
fn dex_and_market_layout() {
    let mut e = Env::new();
    let (oracle, rec, ins, buf, rent) = (Keypair::new(), Keypair::new(), Keypair::new(), Keypair::new(), Keypair::new());
    let mut p = params();
    p.reward_recipient = rec.pubkey();
    p.insurance_auth = ins.pubkey();
    p.buffer_auth = buf.pubkey();
    p.rent_to = rent.pubkey();
    p.max_front_bps = 1_234;
    p.funding_cfg = lean::MarketView::funding_cfg(10, 36_000);
    let k = e.lean_account(lean::mkt_off::SIZE);
    let m = k.pubkey();
    let ix = lean::create_market(&e.dex, &m, &e.mint, &oracle.pubkey(), &p);
    e.send(&[ix], &[&k]).expect("CreateMarket");
    let v = e.market(&m);
    assert_eq!((v.mark, v.status, v.market_id, v.dex, v.oracle_auth), (0, lean::STATUS_ACTIVE, 1, e.dex, oracle.pubkey()));
    assert_eq!((v.im_bps, v.mm_bps, v.liq_fee_bps, v.trade_fee_bps), (p.im_bps, p.mm_bps, p.liq_fee_bps, p.trade_fee_bps));
    assert_eq!((v.max_move_bps, v.max_oi, v.max_staleness, v.min_mm), (p.max_move_bps, p.max_oi, p.max_staleness, p.min_mm));
    assert_eq!((v.reward_recipient, v.funding_cfg, v.buffer, v.max_front_bps), (rec.pubkey(), p.funding_cfg, 0, 1_234));
    assert_eq!((v.k_long, v.k_short, v.premium), (lean::K_ZERO, lean::K_ZERO, lean::PREM_ZERO));
    let d = e.data(&m);
    assert_eq!(d.len(), lean::mkt_off::SIZE);
    for (at, k) in [(lean::mkt_off::INSURANCE_AUTH, &ins), (lean::mkt_off::BUFFER_AUTH, &buf), (lean::mkt_off::RENT_TO, &rent)] {
        assert_eq!(&d[at..at + 32], k.pubkey().as_ref());
    }
    assert!(lean::is_lean_market_data(&d));
    let dx = e.data(&e.dex);
    assert_eq!((dx.len(), dx[lean::dex_off::DECIMALS]), (lean::dex_off::SIZE, 6));
    assert_eq!(&dx[lean::dex_off::QUOTE_MINT..lean::dex_off::QUOTE_MINT + 32], e.mint.as_ref());
    assert_eq!(&dx[lean::dex_off::VAULT_PDA..lean::dex_off::VAULT_PDA + 32], lean::dex_vault(&e.dex).0.as_ref());
    assert_eq!(dx[lean::dex_off::NEXT_MARKET_ID], 2);
    // No price in the slot of its creation; the first one is taken as it is.
    let ix = lean::update_oracle(&m, &oracle.pubkey(), 100 * S);
    assert!(e.send(&[ix], &[&oracle]).unwrap_err().contains(&CODE(lean::err::ORACLE_SAME_SLOT)));
    e.push(&m, &oracle, 100 * S).unwrap();
    assert_eq!(e.market(&m).mark, 100 * S);
    // A move cap the margins do not cover is refused.
    let mut bad = params();
    bad.max_move_bps = bad.im_bps;
    let k = e.lean_account(lean::mkt_off::SIZE);
    let ix = lean::create_market(&e.dex, &k.pubkey(), &e.mint, &oracle.pubkey(), &bad);
    assert!(e.send(&[ix], &[&k]).unwrap_err().contains(&CODE(lean::err::INVALID_PARAMS)));
}

struct Two {
    e: Env,
    oracle: Keypair,
    m: Address,
    alice: Keypair,
    bob: Keypair,
    pa: Address,
    pb: Address,
}
/// Two accounts with `a` and `b` dollars on a $100 market.
fn two(p: &MarketParams, a: u64, b: u64) -> Two {
    let mut e = Env::new();
    let oracle = Keypair::new();
    let m = e.create_market(&oracle, p, 100 * S);
    let (alice, bob) = (Keypair::new(), Keypair::new());
    let (pa, pb) = (e.open_portfolio(&alice), e.open_portfolio(&bob));
    e.fund(&pa, &alice, a * S);
    e.fund(&pb, &bob, b * S);
    Two { e, oracle, m, alice, bob, pa, pb }
}

/// Positions, open PnL from K, equity, and what a close realizes: our readers against the engine.
#[test]
fn trade_positions_pnl_and_equity() {
    let Two { mut e, oracle, m, alice, bob, pa, pb } = two(&params(), 100, 100);
    let cu = e.trade(&m, (&pa, &alice), (&pb, &bob), 2 * S, 0).unwrap();
    println!("op 11 open: {cu} CU");
    let mv = e.market(&m);
    let (va, vb) = (e.portfolio(&pa), e.portfolio(&pb));
    assert_eq!(lean::leg_size(va.leg(&m).unwrap(), &mv), 2 * S as i128);
    assert_eq!(lean::leg_size(vb.leg(&m).unwrap(), &mv), -(2 * S as i128));
    assert_eq!(lean::position(&e.data(&pa), &m, &e.data(&m)).unwrap(), 2 * S as i128);
    assert_eq!(va.collateral(), 99_800_000, "open fee 10 bps of $200");
    assert_eq!(va.leg_markets(), vec![m]);
    assert_eq!((mv.oi_long, mv.oi_short), (2 * S, 2 * S));

    e.walk(&m, &oracle, 103 * S);
    let mv = e.market(&m);
    let ea = lean::equity(&e.portfolio(&pa), &[(m, mv)]).unwrap();
    let eb = lean::equity(&e.portfolio(&pb), &[(m, mv)]).unwrap();
    assert_eq!((ea, eb), (99_800_000 + 6_000_000, 99_800_000 - 6_000_000), "+-$3 x 2 from K");
    assert!(lean::equity(&e.portfolio(&pa), &[]).is_err(), "a leg without its market is an error, not 0");

    // The loser settles first: its money is what pays the winner.
    e.refresh(&pb).unwrap();
    e.refresh(&pa).unwrap();
    assert_eq!(lean::equity(&e.portfolio(&pa), &[(m, e.market(&m))]).unwrap(), ea, "settling changes no equity");
    e.trade(&m, (&pb, &bob), (&pa, &alice), 2 * S, 0).unwrap();
    let (va, vb) = (e.portfolio(&pa), e.portfolio(&pb));
    assert_eq!((va.legs.len(), vb.legs.len()), (0, 0));
    assert_eq!((va.collateral() as i128, vb.collateral() as i128), (ea, eb), "a close at the mark costs nothing");
}

/// The engine takes our `markets_of` order whatever order the positions were opened in, and an
/// account must be up to date in the markets it does not trade.
#[test]
fn two_markets_in_ascending_order() {
    let Two { mut e, oracle, m, alice, bob, pa, pb } = two(&params(), 1_000, 1_000);
    let m2 = e.create_market(&oracle, &params(), 50 * S);
    e.trade(&m2, (&pa, &alice), (&pb, &bob), 2 * S, 0).unwrap();
    e.trade(&m, (&pa, &alice), (&pb, &bob), 2 * S, 0).unwrap();
    assert_eq!(e.portfolio(&pa).leg_markets(), vec![m, m2]);
    e.walk(&m, &oracle, 101 * S);
    let err = e.trade(&m2, (&pa, &alice), (&pb, &bob), S, 0).unwrap_err();
    assert!(err.contains("InvalidAccountData"), "not up to date in the other market: {err}");
    let cu = e.refresh(&pb).unwrap();
    println!("op 10 refresh, two markets: {cu} CU");
    e.refresh(&pa).unwrap();
    e.trade(&m2, (&pa, &alice), (&pb, &bob), S, 0).unwrap();
}

/// The engine refuses a trade between two accounts of one owner (so every router account, vault
/// and maker has an owner address of its own), or of one account with itself.
#[test]
fn one_owner_cannot_be_both_sides() {
    let mut e = Env::new();
    let oracle = Keypair::new();
    let m = e.create_market(&oracle, &params(), 100 * S);
    let owner = Keypair::new();
    let (p1, p2) = (e.open_portfolio(&owner), e.open_portfolio(&owner));
    e.fund(&p1, &owner, 100 * S);
    e.fund(&p2, &owner, 100 * S);
    assert!(e.trade(&m, (&p1, &owner), (&p2, &owner), S, 0).unwrap_err().contains("InvalidArgument"));
    assert!(e.trade(&m, (&p1, &owner), (&p1, &owner), S, 0).is_err());
}

/// Withdrawing with an open leg needs the leg's market and the initial margin left behind.
#[test]
fn withdraw_with_and_without_legs() {
    let Two { mut e, m, alice, bob, pa, pb, .. } = two(&params(), 100, 100);
    let to = e.token_account(&alice.pubkey(), 0);
    e.trade(&m, (&pa, &alice), (&pb, &bob), S, 0).unwrap();
    let (dex, mint) = (e.dex, e.mint);
    let wd = |amount: u64, legs: &[Address]| lean::withdraw(&dex, &mint, &pa, &alice.pubkey(), &to, amount, legs);
    e.send(&[wd(10 * S, &[])], &[&alice]).unwrap_err();
    e.send(&[wd(10 * S, &[m])], &[&alice]).unwrap();
    assert_eq!(e.token_balance(&to), 10 * S);
    let left = e.portfolio(&pa);
    let most = left.collateral() - left.total_im;
    let err = e.send(&[wd(most + 1, &[m])], &[&alice]).unwrap_err();
    assert!(err.contains(&CODE(lean::err::INSUFFICIENT_MARGIN)), "{err}");
    e.send(&[wd(most, &[m])], &[&alice]).unwrap();
}

/// Trade fees (all to the reward recipient), insurance and the bad-debt buffer.
#[test]
fn rewards_insurance_and_buffer() {
    let (recipient, auth) = (Keypair::new(), Keypair::new());
    let mut p = params();
    p.reward_recipient = recipient.pubkey();
    p.buffer_auth = auth.pubkey();
    p.insurance_auth = auth.pubkey();
    let Two { mut e, m, alice, bob, pa, pb, .. } = two(&p, 100, 100);
    let (dex, mint) = (e.dex, e.mint);
    let lp = Keypair::new();
    let from = e.token_account(&lp.pubkey(), 10 * S);
    e.send(&[lean::deposit_insurance(&dex, &mint, &m, &lp.pubkey(), &from, 5 * S)], &[&lp]).unwrap();
    e.send(&[lean::deposit_buffer(&dex, &mint, &m, &lp.pubkey(), &from, 3 * S)], &[&lp]).unwrap();
    assert_eq!((e.market(&m).insurance, e.market(&m).buffer), (5 * S, 3 * S));

    e.trade(&m, (&pa, &alice), (&pb, &bob), 2 * S, 0).unwrap();
    let mv = e.market(&m);
    assert_eq!(mv.reward_accrued, 400_000, "the whole $0.40 fee (both sides)");
    assert_eq!(mv.insurance, 5 * S, "insurance gets no fee");
    let to = e.token_account(&recipient.pubkey(), 0);
    e.send(&[lean::claim_reward(&dex, &mint, &m, &recipient.pubkey(), &to, 0)], &[&recipient]).unwrap();
    assert_eq!((e.token_balance(&to), e.market(&m).reward_accrued), (400_000, 0));

    // Only its authority withdraws the buffer.
    let back = e.token_account(&auth.pubkey(), 0);
    let stranger = Keypair::new();
    e.send(&[lean::withdraw_buffer(&dex, &mint, &m, &stranger.pubkey(), &back, S)], &[&stranger]).unwrap_err();
    e.send(&[lean::withdraw_buffer(&dex, &mint, &m, &auth.pubkey(), &back, S)], &[&auth]).unwrap();
    assert_eq!((e.token_balance(&back), e.market(&m).buffer), (S, 2 * S));
}

/// Nobody is the authority of our markets' insurance and buffer (the zero key): no signature takes
/// either out, the all-zero key itself included.
#[test]
fn a_market_without_authorities_keeps_its_insurance_and_buffer() {
    let Two { mut e, m, .. } = two(&params(), 100, 100);
    let (dex, mint) = (e.dex, e.mint);
    let lp = Keypair::new();
    let from = e.token_account(&lp.pubkey(), 10 * S);
    e.send(&[lean::deposit_insurance(&dex, &mint, &m, &lp.pubkey(), &from, 5 * S)], &[&lp]).unwrap();
    e.send(&[lean::deposit_buffer(&dex, &mint, &m, &lp.pubkey(), &from, 5 * S)], &[&lp]).unwrap();
    let to = e.token_account(&lp.pubkey(), 0);
    for ix in [lean::withdraw_buffer(&dex, &mint, &m, &lp.pubkey(), &to, S), lean::withdraw_insurance(&dex, &mint, &m, &lp.pubkey(), &to, S)] {
        assert!(e.send(&[ix.clone()], &[&lp]).is_err());
        // The zero key named as the authority, without a signature (nobody can make one).
        let mut z = ix;
        z.accounts[2] = solana_instruction::AccountMeta::new_readonly(Address::default(), false);
        assert!(e.send(&[z], &[]).is_err());
    }
    assert_eq!((e.market(&m).insurance, e.market(&m).buffer), (5 * S, 5 * S));
}

/// Under maintenance: a taker takes over what makes the margin whole, earning the fee into its own
/// free money. A healthy account is refused, and so is op 12 on one that can still pay.
#[test]
fn takeover_of_an_unhealthy_position() {
    let Two { mut e, oracle, m, alice, bob, pa, pb } = two(&params(), 25, 100);
    let vault = Keypair::new();
    let pv = e.open_portfolio(&vault);
    e.fund(&pv, &vault, 1_000 * S);
    e.trade(&m, (&pa, &alice), (&pb, &bob), 2 * S, 0).unwrap();
    let dex = e.dex;
    let take = lean::takeover(&dex, &m, &pa, &pv, &vault.pubkey(), 2 * S, &[m]);
    let err = e.send(&[take.clone()], &[&vault]).unwrap_err();
    assert!(err.contains(&CODE(lean::err::POSITION_HEALTHY)), "{err}");
    // Alice: equity 24.8 - 2(100 - p) vs 5% of 2p: under maintenance below about $92.2.
    e.walk(&m, &oracle, 91 * S);
    let eq = lean::equity(&e.portfolio(&pa), &[(m, e.market(&m))]).unwrap();
    assert!(eq > 0 && eq < (2 * 91 * S / 20) as i128, "solvent but below maintenance: {eq}");
    e.refresh(&pa).unwrap();
    let err = e.send(&[lean::close_broke(&dex, &pa, &[m])], &[]).unwrap_err();
    assert!(err.contains(&CODE(lean::err::POSITION_HEALTHY)), "{err}");
    let cu = e.send(&[take], &[&vault]).unwrap();
    println!("op 15 takeover: {cu} CU");
    let mv = e.market(&m);
    let (left, took) = (lean::position(&e.data(&pa), &m, &e.data(&m)).unwrap(), lean::position(&e.data(&pv), &m, &e.data(&m)).unwrap());
    println!("taken over {took}, left {left}");
    assert_eq!(left + took, 2 * S as i128);
    assert!(took > 0);
    assert!(e.portfolio(&pv).collateral() > 1_000 * S, "the taker earned the fee");
    assert_eq!((mv.oi_long, mv.oi_short), (2 * S, 2 * S), "open interest as it was");
    let a = e.portfolio(&pa);
    assert!(a.legs.is_empty() || a.collateral() >= a.total_mm, "what is left is healthy");
}

/// A broke account's loss is paid from the market's buffer while it lasts; a loss that empties it
/// winds the market down at once (why our vaults keep it funded).
#[test]
fn bad_debt_draws_the_buffer_and_an_empty_one_winds_down() {
    for funded in [true, false] {
        let Two { mut e, oracle, m, alice, bob, pa, pb } = two(&params(), 25, 100);
        let (dex, mint) = (e.dex, e.mint);
        if funded {
            let donor = Keypair::new();
            let from = e.token_account(&donor.pubkey(), 50 * S);
            e.send(&[lean::deposit_buffer(&dex, &mint, &m, &donor.pubkey(), &from, 50 * S)], &[&donor]).unwrap();
        }
        e.trade(&m, (&pa, &alice), (&pb, &bob), 2 * S, 0).unwrap();
        // Alice: equity 24.8 - 2(100 - p): broke below about $87.6.
        e.walk(&m, &oracle, 85 * S);
        assert!(lean::equity(&e.portfolio(&pa), &[(m, e.market(&m))]).unwrap() < 0);
        let err = e.refresh(&pa).unwrap_err();
        assert!(err.contains(&CODE(lean::err::INSUFFICIENT_MARGIN)), "{err}");
        e.send(&[lean::close_broke(&dex, &pa, &[m])], &[]).unwrap();
        let mv = e.market(&m);
        if funded {
            assert_eq!(mv.status, lean::STATUS_ACTIVE, "the buffer covered it");
            assert!(mv.buffer < 50 * S && mv.buffer > 0, "buffer {}", mv.buffer);
        } else {
            assert_eq!(mv.status, lean::STATUS_WINDDOWN, "no buffer: the market winds down");
        }
    }
}

/// The end of a market: wound down once its price is too old, closed out by strangers, resolved,
/// gains claimed, the accounts closed.
#[test]
fn a_market_ends_without_anyones_permission() {
    let mut p = params();
    let rent = Keypair::new();
    p.rent_to = rent.pubkey();
    let Two { mut e, oracle, m, alice, bob, pa, pb } = two(&p, 100, 100);
    e.trade(&m, (&pa, &alice), (&pb, &bob), 2 * S, 0).unwrap();
    e.walk(&m, &oracle, 101 * S);
    let err = e.send(&[lean::start_wind_down(&m)], &[]).unwrap_err();
    assert!(err.contains(&CODE(lean::err::ORACLE_NOT_STALE)), "{err}");
    let late = e.market(&m).last_oracle_slot + p.max_staleness + 1;
    e.set_slot(late);
    e.send(&[lean::start_wind_down(&m)], &[]).unwrap();
    // The winner first, before the loser's money is in: its gain waits, and is claimed at the end.
    for pf in [&pa, &pb] {
        e.refresh(pf).unwrap();
        e.send(&[lean::clear_dead_leg(&m, pf)], &[]).unwrap();
    }
    e.send(&[lean::resolve_market(&m)], &[]).unwrap();
    let places: Vec<(Address, u8)> = [pa, pb].iter().flat_map(|k| e.portfolio(k).legs.iter().map(|(i, _)| (*k, *i as u8)).collect::<Vec<_>>()).collect();
    println!("claims: {}", places.len());
    for (k, i) in places {
        e.send(&[lean::claim_resolved(&m, &k, i)], &[]).unwrap();
    }
    let (a, b) = (e.portfolio(&pa), e.portfolio(&pb));
    assert_eq!((a.capital, b.capital), (101_800_000, 97_800_000), "the last price's gain and loss, less the opening fee");
    for (pf, who) in [(&pa, &alice), (&pb, &bob)] {
        let cap = e.portfolio(pf).capital;
        let to = e.token_account(&who.pubkey(), 0);
        let ix = lean::withdraw(&e.dex, &e.mint, pf, &who.pubkey(), &to, cap, &[]);
        e.send(&[ix, lean::close_portfolio(pf, &who.pubkey())], &[who]).unwrap();
        assert_eq!(e.token_balance(&to), cap);
    }
}
