//! The real router (X1 build: slot time, reporter prices) trading against our vault on the real
//! lean v2 engine: account, request, advance, fill at the delayed price, close, withdraw, and an
//! epoch settlement of a vault holding a position (`RequestSettle` + `Settle`).
mod common;
use common::vaultenv::*;
use common::*;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_signer::Signer;

const R_OPEN_BOOK: u8 = 3;
const R_ADVANCE: u8 = 5;
const R_REQUEST_SETTLE: u8 = 9;
const R_SETTLE: u8 = 10;
const R_LEAN_OPEN_ACCOUNT: u8 = 60;
const R_LEAN_WITHDRAW: u8 = 61;
const R_LEAN_REQUEST: u8 = 62;
const R_LEAN_FILL: u8 = 64;
/// Router X1 build: the bond of a request (lamports).
const BOND: u64 = 20_000_000;

struct T {
    wallet: Keypair,
    trader: Address,
    portfolio: Address,
}

fn book(v: &V) -> Address {
    pda(&[b"book", v.vault.as_ref()], &ROUTER_ID)
}
fn request_addr(v: &V, owner: &Address, settlement: bool) -> Address {
    pda(&[b"request", v.vault.as_ref(), owner.as_ref(), &[settlement as u8]], &ROUTER_ID)
}

fn setup() -> (V, Keypair, Address, Address) {
    let mut v = open_with(ROUTER_X1_SO, VAULT_X1_SO);
    let payer = v.e.payer.pubkey();
    let ix = Instruction { program_id: ROUTER_ID, accounts: vec![s(&payer), r(&v.vault), w(&book(&v)), r(&SYSTEM)], data: vec![R_OPEN_BOOK] };
    v.e.send(&[ix], &[]).expect("OpenBook on a lean vault");
    funded_with(v)
}

fn open_trader(v: &mut V, amount: u64) -> T {
    let wallet = Keypair::new();
    v.e.svm.airdrop(&wallet.pubkey(), 10_000_000_000).unwrap();
    let dex = v.e.dex;
    let trader = pda(&[b"trader", dex.as_ref(), wallet.pubkey().as_ref()], &ROUTER_ID);
    let portfolio = pda(&[b"portfolio", dex.as_ref(), wallet.pubkey().as_ref()], &ROUTER_ID);
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![s(&wallet.pubkey()), w(&trader), w(&portfolio), w(&dex), r(&lean::LEAN_PROGRAM_ID), r(&SYSTEM)],
        data: vec![R_LEAN_OPEN_ACCOUNT],
    };
    v.e.send(&[ix], &[&wallet]).expect("LeanOpenAccount");
    // Money in with the engine's own deposit (anyone may fund any portfolio).
    v.e.fund(&portfolio, &wallet, amount);
    T { wallet, trader, portfolio }
}

fn request(v: &mut V, t: &T, size: i128, reduce_only: bool) -> Result<u64, String> {
    request_x(v, t, size, reduce_only, &[])
}
/// With the markets of the account's other legs (`others`).
fn request_x(v: &mut V, t: &T, size: i128, reduce_only: bool, others: &[Address]) -> Result<u64, String> {
    let mut d = vec![R_LEAN_REQUEST];
    d.extend_from_slice(&size.to_le_bytes());
    d.push(reduce_only as u8);
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![
            s(&t.wallet.pubkey()),
            w(&t.trader),
            r(&v.vault),
            w(&book(v)),
            w(&request_addr(v, &t.wallet.pubkey(), false)),
            r(&v.market),
            r(&t.portfolio),
            r(&SYSTEM),
        ]
        .into_iter()
        .chain(others.iter().map(r))
        .collect(),
        data: d,
    };
    v.e.send(&[ix], &[&t.wallet])
}

/// The reporters' median at `price`, posted in the current slot; then `Advance` takes it.
fn advance(v: &mut V, price: u64) -> Result<u64, String> {
    v.report(price);
    let mut d = vec![R_ADVANCE];
    d.extend_from_slice(&[0u8; 16]);
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![
            r(&v.router_auth),
            r(&v.vault),
            w(&book(v)),
            w(&v.market),
            r(&v.report),
            r(&VAULT_ID),
            r(&lean::LEAN_PROGRAM_ID),
            r(&v.oracle),
        ],
        data: d,
    };
    v.e.send(&[ix], &[])
}

fn fill(v: &mut V, t: &T, executor: &Keypair) -> Result<u64, String> {
    fill_x(v, t, executor, &[])
}
fn fill_x(v: &mut V, t: &T, executor: &Keypair, others: &[Address]) -> Result<u64, String> {
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![
            s(&executor.pubkey()),
            w(&request_addr(v, &t.wallet.pubkey(), false)),
            w(&t.trader),
            w(&t.wallet.pubkey()),
            w(&book(v)),
            w(&v.vault),
            w(&v.e.dex),
            w(&v.market),
            w(&t.portfolio),
            w(&v.lp),
            r(&v.lp_owner),
            r(&v.oracle),
            r(&v.router_auth),
            r(&VAULT_ID),
            r(&lean::LEAN_PROGRAM_ID),
        ]
        .into_iter()
        .chain(others.iter().map(w))
        .collect(),
        data: vec![R_LEAN_FILL],
    };
    v.e.send(&[ix], &[executor])
}

/// Request → wait out the delay → advance to `price` → fill (stepping the market if needed).
fn trade(v: &mut V, t: &T, size: i128, price: u64, executor: &Keypair) {
    trade_x(v, t, size, price, executor, &[])
}
fn trade_x(v: &mut V, t: &T, size: i128, price: u64, executor: &Keypair, others: &[Address]) {
    request_x(v, t, size, false, others).expect("LeanRequest");
    let s = v.e.slot() + 8;
    v.e.set_slot(s);
    advance(v, price).expect("Advance");
    for _ in 0..50 {
        v.e.next_slot();
        match fill_x(v, t, executor, others) {
            Ok(cu) if gone(v, &request_addr(v, &t.wallet.pubkey(), false)) => {
                println!("LeanFill: {cu} CU");
                return;
            }
            Ok(cu) => println!("  (step toward the mark: {cu} CU)"),
            Err(e) if e.contains("Custom(") => {
                // NotConverged: the market steps toward the price one clamped step a slot.
                continue;
            }
            Err(e) => panic!("fill: {e}"),
        }
    }
    panic!("fill never converged");
}

fn gone(v: &V, k: &Address) -> bool {
    v.e.svm.get_account(k).is_none_or(|a| a.lamports == 0)
}

fn position(v: &V, pfl: &Address) -> i128 {
    let m = v.e.market(&v.market);
    v.e.portfolio(pfl).leg(&v.market).map_or(0, |l| lean::leg_size(l, &m))
}

#[test]
fn request_fill_close_withdraw() {
    let (mut v, _, _, _) = setup();
    let t = open_trader(&mut v, 1_000 * S);
    let exec = Keypair::new();
    v.e.svm.airdrop(&exec.pubkey(), 1_000_000_000).unwrap();

    // Too large for the account: refused at request time.
    assert!(request(&mut v, &t, 200 * S as i128, false).is_err(), "200 units on 1,000 USDC at 10%");
    trade(&mut v, &t, 10 * S as i128, 101 * S, &exec);
    assert_eq!(position(&v, &t.portfolio), 10 * S as i128);
    assert_eq!(position(&v, &v.lp), -(10 * S as i128));
    assert_eq!(v.e.market(&v.market).mark, 101 * S, "filled at the delayed price");
    assert!(v.e.svm.get_balance(&exec.pubkey()).unwrap() >= 1_000_000_000 + BOND - 10_000, "executor earned the bond");
    assert!(v.e.svm.get_account(&request_addr(&v, &t.wallet.pubkey(), false)).is_none_or(|a| a.lamports == 0), "request closed");

    // Withdrawing is refused while a request waits.
    request(&mut v, &t, -(4 * S as i128), true).expect("close part");
    let to = v.e.token_account(&t.wallet.pubkey(), 0);
    let wd = |v: &V, amount: u64| Instruction {
        program_id: ROUTER_ID,
        accounts: vec![
            s(&t.wallet.pubkey()),
            r(&t.trader),
            w(&t.portfolio),
            w(&v.e.dex),
            w(&to),
            r(&v.e.mint),
            w(&lean::dex_vault(&v.e.dex).0),
            r(&TOKEN_PROGRAM),
            r(&lean::LEAN_PROGRAM_ID),
            w(&v.market),
        ],
        data: [vec![R_LEAN_WITHDRAW], amount.to_le_bytes().to_vec()].concat(),
    };
    let ix = wd(&v, 10 * S);
    assert!(v.e.send(&[ix], &[&t.wallet]).is_err(), "pending request: no withdrawal");
    let s0 = v.e.slot() + 8;
    v.e.set_slot(s0);
    advance(&mut v, 103 * S).expect("advance");
    let mut last = String::new();
    for _ in 0..50 {
        v.e.next_slot();
        match fill(&mut v, &t, &exec) {
            Ok(_) if gone(&v, &request_addr(&v, &t.wallet.pubkey(), false)) => {
                last.clear();
                break;
            }
            Ok(_) => last = "stepping".into(),
            Err(e) => last = e,
        }
    }
    assert!(last.is_empty(), "close filled: {last}");
    assert_eq!(position(&v, &t.portfolio), 6 * S as i128, "reduce-only: closed 4");

    // Withdraw what the engine allows: 6 units at $103 need 61.8 USDC of initial margin.
    let ix = wd(&v, 2_000 * S);
    assert!(v.e.send(&[ix], &[&t.wallet]).is_err(), "more than the account has");
    let ix = wd(&v, 500 * S);
    v.e.send(&[ix], &[&t.wallet]).expect("LeanWithdraw");
    assert_eq!(v.e.token_balance(&to), 500 * S);
    // Only to the wallet's own token account.
    let thief = Keypair::new();
    let theirs = v.e.token_account(&thief.pubkey(), 0);
    let mut ix = wd(&v, S);
    ix.accounts[4] = w(&theirs);
    assert!(v.e.send(&[ix], &[&t.wallet]).is_err(), "someone else's token account");
}

#[test]
fn an_open_vault_settles_at_the_delayed_price() {
    let (mut v, _, _, _) = setup();
    let t = open_trader(&mut v, 1_000 * S);
    let exec = Keypair::new();
    v.e.svm.airdrop(&exec.pubkey(), 1_000_000_000).unwrap();
    trade(&mut v, &t, 20 * S as i128, 100 * S, &exec);
    // A new depositor, with the vault holding a position: only a settlement rolls it.
    let u2 = Keypair::new();
    v.e.svm.airdrop(&u2.pubkey(), 1_000_000_000).unwrap();
    let c2 = v.request_deposit(&u2, 1_000 * S);
    let s0 = v.e.slot() + 25;
    v.e.set_slot(s0);
    assert!(v.roll(1).is_err(), "nobody rolls it at the mark as it stands");
    let payer = v.e.payer.pubkey();
    let req = request_addr(&v, &payer, true);
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![s(&payer), w(&v.vault), w(&book(&v)), w(&req), r(&SYSTEM), r(&v.router_auth), r(&VAULT_ID)],
        data: vec![R_REQUEST_SETTLE],
    };
    v.e.send(&[ix], &[]).expect("RequestSettle");
    // Requests are frozen until it settles.
    let u3 = Keypair::new();
    v.e.svm.airdrop(&u3.pubkey(), 1_000_000_000).unwrap();
    let src = v.e.token_account(&u3.pubkey(), S);
    let ix = Instruction {
        program_id: VAULT_ID,
        accounts: vec![s(&u3.pubkey()), w(&v.vault), w(&v.ticket(&u3.pubkey())), w(&src), w(&v.buffer), r(&TOKEN_PROGRAM), r(&SYSTEM)],
        data: [vec![TAG_REQUEST_DEPOSIT], S.to_le_bytes().to_vec()].concat(),
    };
    assert!(v.e.send(&[ix], &[&u3]).is_err(), "frozen while the settlement waits");
    let s1 = v.e.slot() + 8;
    v.e.set_slot(s1);
    advance(&mut v, 110 * S).expect("advance to the settlement's price");
    let mut roll = v.roll_ix(1).accounts;
    roll.remove(0); // the executor is the cranker (account 0 of Settle)
    let mut accounts = vec![s(&exec.pubkey()), w(&req), w(&payer), w(&book(&v)), r(&v.router_auth)];
    accounts.extend(roll);
    accounts.push(r(&VAULT_ID));
    accounts.push(r(&v.oracle));
    let ix = |a: Vec<AccountMeta>| Instruction { program_id: ROUTER_ID, accounts: a, data: [vec![R_SETTLE], 0u64.to_le_bytes().to_vec()].concat() };
    let mut last = String::new();
    for _ in 0..50 {
        v.e.next_slot();
        match v.e.send(&[ix(accounts.clone())], &[&exec]) {
            Ok(_) if gone(&v, &req) => {
                last.clear();
                break;
            }
            Ok(_) => last = "stepping".into(),
            Err(e) => last = e,
        }
    }
    assert!(last.is_empty(), "Settle: {last}");
    assert_eq!(v.e.market(&v.market).mark, 110 * S);
    let sh2 = v.share_account(&u2.pubkey());
    v.claim(&u2, 1, &c2, &sh2).expect("claim");
    // The vault (short 20) lost ~200 by 110: the newcomer's 1,000 bought ~2% more shares.
    let got = v.e.token_balance(&sh2);
    println!("1,000 USDC bought {} shares at the settlement price", got as f64 / S as f64);
    assert!(got > 1_015 * 1_000 * S && got < 1_030 * 1_000 * S, "{got}");
}

const BTC: [u8; 32] = [
    0xe6, 0x2d, 0xf6, 0xc8, 0xb4, 0xa8, 0x5f, 0xe1, 0xa6, 0x7d, 0xb4, 0x4d, 0xc1, 0x2d, 0xe5, 0xdb, 0x33, 0x0f, 0x7a, 0xc6, 0x6b, 0x72, 0xdc,
    0x65, 0x8a, 0xfe, 0xdf, 0x0f, 0x4a, 0x41, 0x5b, 0x43,
];

#[test]
fn one_account_cross_margined_across_two_markets() {
    let (mut v, _, _, _) = setup();
    let a_market = v.market;
    // A second vault on the same dex: BTC at $50,000 (major tier: 5% to open).
    let b = v.add_vault(BTC, 50_000 * S);
    let payer = v.e.payer.pubkey();
    let ix = Instruction { program_id: ROUTER_ID, accounts: vec![s(&payer), r(&v.vault), w(&book(&v)), r(&SYSTEM)], data: vec![R_OPEN_BOOK] };
    v.e.send(&[ix], &[]).expect("OpenBook B");
    v.fund_vault(100_000 * S);
    let m = v.e.market(&v.market);
    assert_eq!((m.im_bps, m.mm_bps), (500, 350), "major tier");
    let b_market = v.market;

    let exec = Keypair::new();
    v.e.svm.airdrop(&exec.pubkey(), 1_000_000_000).unwrap();
    v.cur = 0;
    let t = open_trader(&mut v, 1_000 * S);
    trade(&mut v, &t, 5 * S as i128, 100 * S, &exec); // $500 on A: 10% = $50
    v.cur = b;
    // The account's leg on A must come along (its margin counts).
    assert!(request(&mut v, &t, S as i128 / 10, false).is_err(), "A's market missing");
    // 0.4 BTC ($20,000, 5% = $1,000) plus A's $50 is more than 1,000 USDC covers.
    assert!(request_x(&mut v, &t, 4 * S as i128 / 10, false, &[a_market]).unwrap_err().contains("Custom(22278)"), "InsufficientMargin across legs");
    // 0.1 BTC ($5,000, $250) fits.
    trade_x(&mut v, &t, S as i128 / 10, 50_000 * S, &exec, &[a_market]);
    assert_eq!(position(&v, &t.portfolio), S as i128 / 10);
    v.cur = 0;
    assert_eq!(position(&v, &t.portfolio), 5 * S as i128);
    let pv = v.e.portfolio(&t.portfolio);
    assert_eq!(pv.legs.len(), 2, "one portfolio, two legs");

    // Withdraw with both legs: both markets settled first; the engine keeps $300 of margin.
    let to = v.e.token_account(&t.wallet.pubkey(), 0);
    let wd = |v: &V, amount: u64, markets: &[Address]| Instruction {
        program_id: ROUTER_ID,
        accounts: [
            s(&t.wallet.pubkey()),
            r(&t.trader),
            w(&t.portfolio),
            w(&v.e.dex),
            w(&to),
            r(&v.e.mint),
            w(&lean::dex_vault(&v.e.dex).0),
            r(&TOKEN_PROGRAM),
            r(&lean::LEAN_PROGRAM_ID),
        ]
        .into_iter()
        .chain(markets.iter().map(w))
        .collect(),
        data: [vec![R_LEAN_WITHDRAW], amount.to_le_bytes().to_vec()].concat(),
    };
    let ix = wd(&v, 100 * S, &[a_market]);
    assert!(v.e.send(&[ix], &[&t.wallet]).is_err(), "B's market missing");
    let ix = wd(&v, 800 * S, &[a_market, b_market]);
    assert!(v.e.send(&[ix], &[&t.wallet]).is_err(), "would leave less than the $300 the legs need");
    let ix = wd(&v, 600 * S, &[a_market, b_market]);
    v.e.send(&[ix], &[&t.wallet]).expect("LeanWithdraw with two legs");
    assert_eq!(v.e.token_balance(&to), 600 * S);
}
