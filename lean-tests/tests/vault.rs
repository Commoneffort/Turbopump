//! Our vault program (target/deploy/percolator_vault.so, default test build) on the real lean v2
//! engine: OpenLeanVault, LeanPushMark, LeanHeartbeat, LeanTrade, LeanRollEpoch, LeanHarvest, and
//! the engine-free handlers (deposit/withdraw requests, claim, work pool) on a lean vault.
//!
//! The router-gated instructions are sent through `router-stub` (loaded at the router's ID, it
//! signs as the router's authority): the real router's lean path is Milestone 3.
mod common;
use common::vaultenv::*;
use common::*;
use solana_address::Address;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn open() -> V {
    open_with(STUB_SO, VAULT_SO)
}
fn funded() -> (V, Keypair, Address, Address) {
    funded_with(open())
}

#[test]
fn open_wires_the_market_to_the_vault() {
    let mut v = open();
    let d = v.e.data(&v.vault);
    assert_eq!(&d[d.len() - LEAN_EXT_LEN..d.len() - LEAN_EXT_LEN + 8], b"PLLEAN01");
    let m = v.e.data(&v.market);
    let at = |o: usize| u64::from_le_bytes(m[o..o + 8].try_into().unwrap());
    assert_eq!(&m[lean::mkt_off::ORACLE_AUTH..lean::mkt_off::ORACLE_AUTH + 32], v.oracle.as_ref(), "oracle = the vault's oracle PDA");
    assert_eq!(&m[lean::mkt_off::REWARD_RECIPIENT..lean::mkt_off::REWARD_RECIPIENT + 32], v.vault.as_ref(), "rewards to the vault");
    assert_eq!((at(lean::mkt_off::IM_BPS), at(lean::mkt_off::MM_BPS), at(lean::mkt_off::LIQ_FEE_BPS)), (1_000, 600, 100), "default tier = the router's 10% / 6%");
    assert_eq!(at(lean::mkt_off::MARK_PRICE), PRICE);
    assert_eq!(&m[lean::mkt_off::MAX_FRONT_BPS..lean::mkt_off::MAX_FRONT_BPS + 2], &[0, 0], "no insurance fronting");
    assert_eq!(&m[lean::mkt_off::INSURANCE_AUTH..lean::mkt_off::INSURANCE_AUTH + 32], &[0; 32], "insurance owned by no one");
    assert_eq!(&m[lean::mkt_off::BUFFER_AUTH..lean::mkt_off::BUFFER_AUTH + 32], &[0; 32], "bad-debt buffer owned by no one");
    assert_eq!(at(lean::mkt_off::FUNDING_CFG), (36_000 << 48) | (10 << 32), "the engine's own funding: at most 10 bps per 8 hours, fading in 4 hours");
    assert_eq!(at(lean::mkt_off::MAX_STALENESS), 216_000, "24 hours without a price before anyone may end the market");
    assert_eq!(&m[lean::mkt_off::RENT_TO..lean::mkt_off::RENT_TO + 32], v.e.payer.pubkey().as_ref(), "the opener's rent");
    let lp = v.e.portfolio(&v.lp);
    assert_eq!(lp.owner, v.lp_owner);
    // Only one vault per (dex, feed).
    v.e.next_slot();
    v.report(PRICE);
    let again = Instruction { program_id: VAULT_ID, accounts: vec![], data: vec![TAG_OPEN] };
    assert!(v.e.send(&[again], &[]).is_err());
}

#[test]
fn only_the_router_moves_the_price_and_anyone_keeps_it_alive() {
    let mut v = open();
    // A stranger signing as "router" is refused.
    let fake = Keypair::new();
    let ix = Instruction {
        program_id: VAULT_ID,
        accounts: vec![s(&fake.pubkey()), r(&v.vault), w(&v.market), r(&v.oracle), r(&lean::LEAN_PROGRAM_ID)],
        data: [vec![TAG_PUSH], (101 * S).to_le_bytes().to_vec()].concat(),
    };
    v.e.next_slot();
    assert!(v.e.send(&[ix], &[&fake]).unwrap_err().contains("Custom(22040)"), "NotRouter");
    v.push(101 * S).expect("router push");
    assert_eq!(v.e.market(&v.market).mark, 101 * S, "no OI: snaps");
    // Heartbeat: refused while the price is young, accepted once it is a minute old.
    let hb = |v: &V| Instruction {
        program_id: VAULT_ID,
        accounts: vec![r(&v.vault), w(&v.market), r(&v.oracle), r(&v.report), r(&lean::LEAN_PROGRAM_ID)],
        data: vec![TAG_HEARTBEAT],
    };
    v.e.next_slot();
    v.report(102 * S);
    let ix = hb(&v);
    assert!(v.e.send(&[ix], &[]).is_err(), "too early");
    let late = v.e.slot() + 160;
    v.e.set_slot(late);
    v.report(102 * S);
    let ix = hb(&v);
    v.e.send(&[ix], &[]).expect("heartbeat");
    assert_eq!(v.e.market(&v.market).mark, 102 * S);
    // A stale report is refused.
    let later = v.e.slot() + 160;
    v.e.set_slot(later);
    let ix = hb(&v);
    assert!(v.e.send(&[ix], &[]).is_err(), "report too old");
}

#[test]
fn deposit_roll_trade_harvest_withdraw() {
    let (mut v, lp_user, coll, shares) = funded();
    let lp = v.e.portfolio(&v.lp);
    assert_eq!(lp.capital, 9_000 * S, "90% deployed, 10% kept as reserve");
    assert_eq!(v.e.token_balance(&v.buffer), 1_000 * S);
    assert_eq!(v.e.token_balance(&shares), 10_000 * 1_000 * S, "first deposit: 1,000 shares a unit");

    // A trader buys 10 units from the vault, through the router.
    let (owner, tp) = trader(&mut v, 1_000 * S);
    let cu = v.trade(&tp, &owner, 10 * S as i128).expect("LeanTrade");
    println!("LeanTrade: {cu} CU");
    let m = v.e.market(&v.market);
    let t = v.e.portfolio(&tp);
    let l = v.e.portfolio(&v.lp);
    assert_eq!(lean::leg_size(t.leg(&v.market).unwrap(), &m), 10 * S as i128);
    assert_eq!(lean::leg_size(l.leg(&v.market).unwrap(), &m), -(10 * S as i128));
    assert!(m.reward_accrued > 0, "the fee's reward share accrued to the vault");
    // Too large for the vault's limits (2x NAV position, 0.5x NAV a fill): 60 units = $6,000.
    assert!(v.trade(&tp, &owner, 60 * S as i128).unwrap_err().contains("Custom(22051)"), "FillTooLarge");

    // Harvest: rewards into the vault's buffer, 20% of them on into the market's bad-debt buffer
    // (and 10% of the vault's part into the work pool).
    let before = v.e.token_balance(&v.buffer);
    let reward = m.reward_accrued;
    let ix = v.harvest_ix();
    v.e.send(&[ix], &[]).expect("LeanHarvest");
    let backstop = reward * 2_000 / 10_000;
    assert!(backstop > 0);
    assert_eq!(v.e.token_balance(&v.buffer), before + reward - backstop);
    let m = v.e.market(&v.market);
    assert_eq!((m.reward_accrued, m.buffer), (0, backstop));
    let ix = v.harvest_ix();
    assert!(v.e.send(&[ix], &[]).is_err(), "nothing left to harvest");

    // The price falls 5%: the vault (short) gains. The trader closes; the vault is flat again.
    v.walk(95 * S);
    v.trade(&tp, &owner, -(10 * S as i128)).expect("close");
    let l = v.e.portfolio(&v.lp);
    assert!(l.leg(&v.market).is_none_or(|x| x.raw_basis == 0), "vault flat");

    // Withdraw everything: one roll pays it from the buffer and LP capital.
    let all = v.e.token_balance(&shares);
    let ix = Instruction {
        program_id: VAULT_ID,
        accounts: vec![s(&lp_user.pubkey()), w(&v.vault), w(&v.ticket(&lp_user.pubkey())), w(&shares), w(&v.escrow), r(&TOKEN_PROGRAM), r(&SYSTEM)],
        data: [vec![TAG_REQUEST_WITHDRAW], all.to_le_bytes().to_vec()].concat(),
    };
    v.e.send(&[ix], &[&lp_user]).expect("RequestWithdraw");
    v.roll(1).expect("withdraw roll");
    v.claim(&lp_user, 1, &coll, &shares).expect("claim");
    let out = v.e.token_balance(&coll);
    // 10,000 in, plus the trader's ~$50 loss and the depositors' share of the fees.
    println!("depositor got back {} (in 10,000)", out as f64 / S as f64);
    assert!(out > 10_040 * S && out < 10_060 * S, "{out}");
}

#[test]
fn roll_values_an_open_position() {
    let (mut v, _, _, _) = funded();
    let (owner, tp) = trader(&mut v, 1_000 * S);
    v.trade(&tp, &owner, 20 * S as i128).expect("open");
    v.walk(110 * S); // vault short 20 loses ~$200
    // A new depositor buys in at the high value (open gain only counts for deposits; loss counts
    // in both).
    let u2 = Keypair::new();
    v.e.svm.airdrop(&u2.pubkey(), 1_000_000_000).unwrap();
    let c2 = v.request_deposit(&u2, 1_000 * S);
    // Rolling a vault with a position open at the mark as it stands is the router's alone.
    assert!(v.roll(1).is_err(), "a stranger cannot roll a vault holding a position");
    v.roll_by_router(1).expect("roll with an open position");
    let sh2 = v.share_account(&u2.pubkey());
    v.claim(&u2, 1, &c2, &sh2).expect("claim");
    let got = v.e.token_balance(&sh2);
    // NAV ≈ 10,000 + fees − 200 ⇒ more than 1,000 shares per unit.
    println!("1,000 USDC bought {} shares", got as f64 / S as f64);
    assert!(got > 1_000 * 1_000 * S && got < 1_030 * 1_000 * S, "{got}");
    let lp = v.e.portfolio(&v.lp);
    assert!(lp.leg(&v.market).is_some(), "position untouched by the roll");
}

#[test]
fn v16_handlers_refuse_a_lean_vault() {
    let v = &mut open();
    // RollEpoch (19) of v16 on the lean vault: load_vault refuses the longer account.
    let ix = Instruction { program_id: VAULT_ID, accounts: vec![s(&v.e.payer.pubkey()), w(&v.vault)], data: vec![19, 0, 0, 0, 0, 0, 0, 0, 0] };
    assert!(v.e.send(&[ix], &[]).is_err());
    let _ = SYSVAR_IXS;
}

fn request_withdraw(v: &mut V, user: &Keypair, shares: &Address, amount: u64) {
    let ix = Instruction {
        program_id: VAULT_ID,
        accounts: vec![s(&user.pubkey()), w(&v.vault), w(&v.ticket(&user.pubkey())), w(shares), w(&v.escrow), r(&TOKEN_PROGRAM), r(&SYSTEM)],
        data: [vec![TAG_REQUEST_WITHDRAW], amount.to_le_bytes().to_vec()].concat(),
    };
    v.e.send(&[ix], &[user]).expect("RequestWithdraw");
}

#[test]
fn a_large_exit_makes_the_vault_close_only_until_it_can_pay() {
    let (mut v, lp_user, coll, shares) = funded();
    let (owner, tp) = trader(&mut v, 1_000 * S);
    v.trade(&tp, &owner, 40 * S as i128).expect("open 40");
    // Everyone leaves: 10,000 owed, 1,000 cash, the LP can free ~8,600 with 40 short open.
    let all = v.e.token_balance(&shares);
    request_withdraw(&mut v, &lp_user, &shares, all);
    let err = v.roll_by_router(1).unwrap_err();
    assert!(err.contains("Custom(22030)"), "NotFlat: {err}");
    let rf = |v: &V| Instruction {
        program_id: VAULT_ID,
        accounts: vec![w(&v.vault), r(&v.market), r(&v.lp), r(&v.buffer), r(&v.share_mint)],
        data: vec![TAG_REQUIRE_FLAT],
    };
    let ix = rf(&v);
    v.e.send(&[ix], &[]).expect("LeanRequireFlat");
    // Close-only: adding to the vault's short is refused, shrinking it is taken.
    v.e.next_slot();
    assert!(v.trade(&tp, &owner, S as i128).unwrap_err().contains("Custom(22030)"), "grows: refused");
    v.trade(&tp, &owner, -(40 * S as i128)).expect("trader closes");
    let ix = rf(&v);
    assert!(v.e.send(&[ix], &[]).unwrap_err().contains("Custom(22043)"), "flat: CanSettleOpen");
    let at = v.e.slot();
    v.e.set_slot(at + 1);
    let ix = v.roll_ix(1);
    v.e.send(&[ix], &[]).expect("roll once flat");
    v.claim(&lp_user, 1, &coll, &shares).expect("claim");
    let out = v.e.token_balance(&coll);
    println!("leaver got {} after the 0.5% exit fee", out as f64 / S as f64);
    assert!(out < 10_000 * S && out > 9_940 * S, "0.5% exit fee taken: {out}");
    // A fresh epoch is open for growth again.
    let (o2, t2) = trader(&mut v, 1_000 * S);
    assert!(v.trade(&t2, &o2, S as i128).is_err(), "no value left in the vault: no room");
}

#[test]
fn anyone_liquidates_a_trader_into_the_vault() {
    let (mut v, _, _, _) = funded();
    let (owner, tp) = trader(&mut v, 100 * S);
    v.trade(&tp, &owner, 9 * S as i128).expect("open 9 on 100");
    let keeper = Keypair::new();
    let fee_to = v.e.token_account(&keeper.pubkey(), 0);
    let liq = |v: &V| Instruction {
        program_id: VAULT_ID,
        accounts: vec![
            w(&fee_to),
            w(&v.vault),
            r(&v.e.dex),
            w(&v.market),
            w(&tp),
            w(&v.lp),
            r(&v.lp_owner),
            w(&v.liq),
            r(&v.liq_owner),
            w(&v.buffer),
            r(&v.e.mint),
            w(&lean::dex_vault(&v.e.dex).0),
            r(&lean::LEAN_PROGRAM_ID),
            r(&TOKEN_PROGRAM),
        ],
        data: [vec![TAG_LIQUIDATE], 0u64.to_le_bytes().to_vec()].concat(),
    };
    let ix = liq(&v);
    assert!(v.e.send(&[ix], &[]).is_err(), "healthy: refused");
    v.walk(94 * S);
    v.e.refresh(&tp).expect("refresh");
    let lp_cap = v.e.portfolio(&v.lp).capital;
    let buf = v.e.token_balance(&v.buffer);
    // Audit 2026-12-28: at an old price nobody hands the vault a position (whoever saw the price move
    // on would); anyone refreshes the price first, in the same transaction if need be.
    let late = v.e.market(&v.market).last_oracle_slot + 901;
    v.e.set_slot(late);
    let ix = liq(&v);
    assert!(v.e.send(&[ix], &[]).is_err(), "a price over 900 slots old: refused");
    v.report(94 * S);
    let ix = liq(&v);
    let cu = v.e.send(&[v.heartbeat_ix(), ix], &[]).expect("LeanLiquidate");
    assert_eq!(v.e.token_balance(&v.buffer), buf, "the lent margin came back");
    assert_eq!(v.e.portfolio(&v.liq).capital, 0, "liquidation portfolio empty again");
    assert!(v.e.portfolio(&v.liq).legs.is_empty(), "and flat");
    println!("LP capital {} -> {}", lp_cap as f64 / S as f64, v.e.portfolio(&v.lp).capital as f64 / S as f64);
    println!("LeanLiquidate: {cu} CU, keeper fee {}", v.e.token_balance(&fee_to) as f64 / S as f64);
    assert!(v.e.token_balance(&fee_to) > 0, "fee to the caller");
    let m = v.e.market(&v.market);
    let size = |v: &V, p: &Address| v.e.portfolio(p).leg(&v.market).map_or(0, |l| lean::leg_size(l, &m));
    let (left, vault) = (size(&v, &tp), size(&v, &v.lp));
    println!("left with the trader: {left}, vault {vault}");
    assert!(left >= 0 && left < 9 * S as i128, "the trader's position was cut");
    assert_eq!(vault, -left, "and the vault's with it");
    let t = v.e.portfolio(&tp);
    assert!(t.legs.is_empty() || t.collateral() >= t.total_mm, "the rest is healthy again");
    let ix = liq(&v);
    v.e.next_slot();
    assert!(v.e.send(&[ix], &[]).is_err(), "healthy again: refused");
}

#[test]
fn the_reserve_tops_up_a_thin_lp() {
    let (mut v, _, _, _) = funded();
    let (owner, tp) = trader(&mut v, 1_000 * S);
    v.trade(&tp, &owner, 40 * S as i128).expect("open 40");
    let top = |v: &V| Instruction {
        program_id: VAULT_ID,
        accounts: vec![
            r(&v.vault),
            r(&v.e.dex),
            r(&v.market),
            w(&v.lp),
            w(&v.buffer),
            w(&lean::dex_vault(&v.e.dex).0),
            r(&v.e.mint),
            r(&lean::LEAN_PROGRAM_ID),
            r(&TOKEN_PROGRAM),
        ],
        data: vec![TAG_TOP_UP],
    };
    let ix = top(&v);
    assert!(v.e.send(&[ix], &[]).unwrap_err().contains("Custom(22045)"), "not thin: MarginNotThin");
    v.walk(230 * S); // the vault's short loses ~5,200 of its ~9,000
    let cap = v.e.portfolio(&v.lp).capital;
    let cash = v.e.token_balance(&v.buffer);
    let ix = top(&v);
    v.e.send(&[ix], &[]).expect("LeanTopUp");
    assert_eq!(v.e.token_balance(&v.buffer), 0, "the whole reserve went in (want > cash)");
    assert_eq!(v.e.portfolio(&v.lp).capital, cap + cash);
}

/// Audit 2026-12-10: once a stale market is wound down (anyone may, after max_staleness), the vault
/// cannot roll and the market cannot resolve while any leg stays open; ClearDeadLeg (permissionless,
/// the keeper's `clearDeadLegs`) closes them, and the depositors are paid out.
#[test]
fn a_wound_down_market_pays_depositors_after_dead_legs_clear() {
    let (mut v, lp_user, coll, shares) = funded();
    let (owner, tp) = trader(&mut v, 1_000 * S);
    v.trade(&tp, &owner, 10 * S as i128).expect("open");
    let last = v.e.market(&v.market).last_oracle_slot;
    v.e.set_slot(last + 216_001);
    v.e.send(&[lean::start_wind_down(&v.market)], &[]).expect("a stranger winds a stale market down");
    assert_eq!(v.e.market(&v.market).status, lean::STATUS_WINDDOWN);
    let all = v.e.token_balance(&shares);
    request_withdraw(&mut v, &lp_user, &shares, all);
    assert!(v.roll_by_router(1).is_err(), "no roll while the vault's leg is open");
    assert!(v.e.send(&[lean::resolve_market(&v.market)], &[]).is_err(), "no resolve with legs open");
    for p in [tp, v.lp] {
        v.e.refresh(&p).expect("refresh");
        v.e.send(&[lean::clear_dead_leg(&v.market, &p)], &[]).expect("clear dead leg");
    }
    v.e.send(&[lean::resolve_market(&v.market)], &[]).expect("resolve");
    v.roll_by_router(1).expect("roll after resolution");
    v.claim(&lp_user, 1, &coll, &shares).expect("claim");
    assert!(v.e.token_balance(&coll) > 9_990 * S, "depositor paid: {}", v.e.token_balance(&coll));
    assert!(v.e.portfolio(&tp).capital > 990 * S, "trader keeps its collateral");
}

/// A trader whose other side is not the vault (a maker's) is liquidated too: the vault takes the
/// position on, within its limit.
#[test]
fn the_vault_takes_on_a_position_it_was_not_the_other_side_of() {
    let (mut v, _, _, _) = funded();
    let (owner, tp) = trader(&mut v, 100 * S);
    let (maker, mp) = trader(&mut v, 10_000 * S);
    let market = v.market;
    v.e.trade(&market, (&tp, &owner), (&mp, &maker), 9 * S, 0).expect("against a maker");
    v.walk(94 * S);
    let fee_to = v.e.token_account(&Keypair::new().pubkey(), 0);
    let ix = Instruction {
        program_id: VAULT_ID,
        accounts: vec![
            w(&fee_to), w(&v.vault), r(&v.e.dex), w(&v.market), w(&tp), w(&v.lp), r(&v.lp_owner), w(&v.liq), r(&v.liq_owner), w(&v.buffer),
            r(&v.e.mint), w(&lean::dex_vault(&v.e.dex).0), r(&lean::LEAN_PROGRAM_ID), r(&TOKEN_PROGRAM),
        ],
        data: [vec![TAG_LIQUIDATE], 0u64.to_le_bytes().to_vec()].concat(),
    };
    v.e.send(&[ix], &[]).expect("LeanLiquidate");
    let size = |v: &V, p: &Address| v.e.portfolio(p).leg(&v.market).map_or(0, |l| lean::leg_size(l, &v.e.market(&v.market)));
    let (left, vault) = (size(&v, &tp), size(&v, &v.lp));
    println!("left {left}, vault {vault}");
    assert!(vault > 0 && left + vault == 9 * S as i128, "the vault holds what was taken");
    assert!(v.e.token_balance(&fee_to) > 0);
    assert!(v.e.portfolio(&v.liq).legs.is_empty());
}
