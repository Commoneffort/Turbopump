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
/// The request bond (router `BOND_LAMPORTS`): 0.02 XNT on the X1 build, 0.002 SOL on Solana.
fn bond() -> u64 {
    if std::env::var("LEAN_ROUTER_BUILD").as_deref() == Ok("solana") { 2_000_000 } else { 20_000_000 }
}

struct T {
    wallet: Keypair,
    trader: Address,
    portfolio: Address,
}
impl T {
    /// Whose address the account's requests live at: the wallet's for its main account, the
    /// isolated account's own (router `TraderState::owner`).
    fn req(&self) -> Address {
        let main = pda(&[b"trader", self.trader_dex().as_ref(), self.wallet.pubkey().as_ref()], &ROUTER_ID);
        if main == self.trader { self.wallet.pubkey() } else { self.trader }
    }
    fn trader_dex(&self) -> Address {
        DEX_OF.with(|d| d.get())
    }
}
thread_local! {
    /// The dex of the test's environment (set by `setup`), for `T::req`.
    static DEX_OF: std::cell::Cell<Address> = std::cell::Cell::new(Address::default());
}

fn book(v: &V) -> Address {
    pda(&[b"book", v.vault.as_ref()], &ROUTER_ID)
}
fn request_addr(v: &V, owner: &Address, settlement: bool) -> Address {
    pda(&[b"request", v.vault.as_ref(), owner.as_ref(), &[settlement as u8]], &ROUTER_ID)
}

fn setup() -> (V, Keypair, Address, Address) {
    let (router_so, vault_so) = router_builds();
    let mut v = open_with(router_so, vault_so);
    let payer = v.e.payer.pubkey();
    let ix = Instruction { program_id: ROUTER_ID, accounts: vec![s(&payer), r(&v.vault), w(&book(&v)), r(&SYSTEM)], data: vec![R_OPEN_BOOK] };
    v.e.send(&[ix], &[]).expect("OpenBook on a lean vault");
    DEX_OF.with(|d| d.set(v.e.dex));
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
        accounts: vec![s(&wallet.pubkey()), w(&trader), w(&portfolio), r(&dex), r(&lean::LEAN_PROGRAM_ID), r(&SYSTEM)],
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
            w(&request_addr(v, &t.req(), false)),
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
            w(&request_addr(v, &t.req(), false)),
            w(&t.trader),
            w(&t.wallet.pubkey()),
            w(&book(v)),
            w(&v.vault),
            r(&v.e.dex),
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
    let mut last = String::new();
    for _ in 0..50 {
        v.e.next_slot();
        match fill_x(v, t, executor, others) {
            Ok(cu) if gone(v, &request_addr(v, &t.req(), false)) => {
                println!("LeanFill: {cu} CU");
                return;
            }
            Ok(cu) => println!("  (step toward the mark: {cu} CU)"),
            Err(e) if e.contains("Custom(") => {
                // NotConverged: the market steps toward the price one clamped step a slot.
                last = e;
                continue;
            }
            Err(e) => panic!("fill: {e}"),
        }
    }
    panic!("fill never converged: {last}");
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
    assert!(v.e.svm.get_balance(&exec.pubkey()).unwrap() >= 1_000_000_000 + bond() - 10_000, "executor earned the bond");
    assert!(v.e.svm.get_account(&request_addr(&v, &t.req(), false)).is_none_or(|a| a.lamports == 0), "request closed");

    // Withdrawing is refused while a request waits.
    request(&mut v, &t, -(4 * S as i128), true).expect("close part");
    let to = v.e.token_account(&t.wallet.pubkey(), 0);
    let wd = |v: &V, amount: u64| Instruction {
        program_id: ROUTER_ID,
        accounts: vec![
            s(&t.wallet.pubkey()),
            r(&t.trader),
            w(&t.portfolio),
            r(&v.e.dex),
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
            Ok(_) if gone(&v, &request_addr(&v, &t.req(), false)) => {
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
            r(&v.e.dex),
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

const R_PLACE_ORDER: u8 = 12;
const R_TRIGGER_ORDER: u8 = 14;
const ORDER_STOP: u8 = 0;
const ORDER_TAKE: u8 = 1;
const ORDER_LIMIT: u8 = 3;
const ORDER_CROSS: u8 = 6;

fn order_addr(v: &V, t: &T, index: u8) -> Address {
    pda(&[b"order", v.vault.as_ref(), t.wallet.pubkey().as_ref(), &[index]], &ROUTER_ID)
}
fn place_order(v: &mut V, t: &T, index: u8, kind: u8, reduce_only: bool, size: i128, trigger: u64, interval: i64, slices: u32) -> Result<u64, String> {
    let mut d = vec![R_PLACE_ORDER, index, kind, reduce_only as u8];
    d.extend_from_slice(&size.to_le_bytes());
    d.extend_from_slice(&trigger.to_le_bytes());
    d.extend_from_slice(&interval.to_le_bytes());
    d.extend_from_slice(&slices.to_le_bytes());
    d.extend_from_slice(&0i64.to_le_bytes());
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![
            s(&t.wallet.pubkey()),
            w(&t.trader),
            r(&v.vault),
            r(&book(v)),
            w(&order_addr(v, t, index)),
            r(&v.market),
            r(&t.portfolio),
            r(&SYSTEM),
        ],
        data: d,
    };
    v.e.send(&[ix], &[&t.wallet])
}
fn trigger_order(v: &mut V, t: &T, index: u8, keeper: &Keypair) -> Result<u64, String> {
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![
            s(&keeper.pubkey()),
            w(&order_addr(v, t, index)),
            w(&t.trader),
            w(&t.wallet.pubkey()),
            r(&v.vault),
            w(&book(v)),
            w(&request_addr(v, &t.req(), false)),
            r(&v.market),
            r(&t.portfolio),
            r(&SYSTEM),
        ],
        data: vec![R_TRIGGER_ORDER],
    };
    v.e.send(&[ix], &[keeper])
}
/// Fills the order's queued request at `price` (the order account at 15).
fn fill_order(v: &mut V, t: &T, index: u8, price: u64, executor: &Keypair) {
    // (Up to 24 slots' delay after a large jump: the risk dial.)
    let s0 = v.e.slot() + 30;
    v.e.set_slot(s0);
    advance(v, price).expect("Advance");
    for _ in 0..50 {
        v.e.next_slot();
        let mut ix = Instruction {
            program_id: ROUTER_ID,
            accounts: vec![
                s(&executor.pubkey()),
                w(&request_addr(v, &t.req(), false)),
                w(&t.trader),
                w(&t.wallet.pubkey()),
                w(&book(v)),
                w(&v.vault),
                r(&v.e.dex),
                w(&v.market),
                w(&t.portfolio),
                w(&v.lp),
                r(&v.lp_owner),
                r(&v.oracle),
                r(&v.router_auth),
                r(&VAULT_ID),
                r(&lean::LEAN_PROGRAM_ID),
            ],
            data: vec![R_LEAN_FILL],
        };
        ix.accounts.push(w(&order_addr(v, t, index)));
        match v.e.send(&[ix], &[executor]) {
            Ok(cu) if gone(v, &request_addr(v, &t.req(), false)) => {
                println!("LeanFill (order): {cu} CU");
                return;
            }
            Ok(_) => {}
            Err(e) if e.contains("Custom(") => continue,
            Err(e) => panic!("fill: {e}"),
        }
    }
    panic!("order fill never converged");
}
/// The mark taken to `price` with nothing queued (the book takes any newer median).
fn move_mark(v: &mut V, price: u64) {
    let s0 = v.e.slot() + 200;
    v.e.set_slot(s0);
    advance(v, price).expect("Advance with an empty book");
}

#[test]
fn standing_orders_on_a_lean_vault() {
    let (mut v, _, _, _) = setup();
    let t = open_trader(&mut v, 1_000 * S);
    let exec = Keypair::new();
    v.e.svm.airdrop(&exec.pubkey(), 1_000_000_000).unwrap();
    trade(&mut v, &t, 10 * S as i128, 101 * S, &exec);
    assert_eq!(position(&v, &t.portfolio), 10 * S as i128);

    // Orders on another asset or on liquidations read v16 data: refused on a lean market.
    assert!(place_order(&mut v, &t, 5, ORDER_CROSS, false, S as i128, 50 * S, 1, 1).is_err(), "cross order on lean");
    // Take-profit at 105 and stop at 95 on the long.
    place_order(&mut v, &t, 0, ORDER_TAKE, true, 0, 105 * S, 0, 0).expect("take-profit");
    place_order(&mut v, &t, 1, ORDER_STOP, true, 0, 95 * S, 0, 0).expect("stop");
    assert!(trigger_order(&mut v, &t, 0, &exec).is_err(), "take-profit not reached at 101");

    move_mark(&mut v, 106 * S);
    assert!(trigger_order(&mut v, &t, 1, &exec).is_err(), "stop not reached at 106");
    trigger_order(&mut v, &t, 0, &exec).expect("take-profit triggers at 106");
    fill_order(&mut v, &t, 0, 106 * S, &exec);
    assert_eq!(position(&v, &t.portfolio), 0, "take-profit closed the long");
    assert!(gone(&v, &order_addr(&v, &t, 0)), "a filled take-profit is removed");
    // The stop has nothing left to protect: triggering it removes it.
    trigger_order(&mut v, &t, 1, &exec).expect("stop cleanup");
    assert!(gone(&v, &order_addr(&v, &t, 1)), "stop removed");

    // A limit buy of 5 at 100: not at 106, filled at 99.
    place_order(&mut v, &t, 2, ORDER_LIMIT, false, 5 * S as i128, 100 * S, 0, 0).expect("limit");
    assert!(trigger_order(&mut v, &t, 2, &exec).is_err(), "limit not reached at 106");
    move_mark(&mut v, 99 * S);
    trigger_order(&mut v, &t, 2, &exec).expect("limit triggers at 99");
    fill_order(&mut v, &t, 2, 99 * S, &exec);
    assert_eq!(position(&v, &t.portfolio), 5 * S as i128, "limit bought 5");
    assert!(gone(&v, &order_addr(&v, &t, 2)), "a fully filled limit is removed");
    assert_eq!(v.e.market(&v.market).mark, 99 * S);
}

const R_SET_COPY: u8 = 19;
const R_TRIGGER_COPY: u8 = 21;

fn copy_addr(v: &V, follower: &T) -> Address {
    pda(&[b"copy", v.e.dex.as_ref(), follower.wallet.pubkey().as_ref()], &ROUTER_ID)
}
fn trigger_copy(v: &mut V, follower: &T, leader: &T, keeper: &Keypair) -> Result<u64, String> {
    let mut d = vec![R_TRIGGER_COPY];
    d.extend_from_slice(&0i128.to_le_bytes());
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![
            s(&keeper.pubkey()),
            w(&copy_addr(v, follower)),
            w(&follower.trader),
            r(&follower.wallet.pubkey()),
            r(&v.vault),
            w(&book(v)),
            w(&request_addr(v, &follower.wallet.pubkey(), false)),
            r(&v.market),
            r(&follower.portfolio),
            r(&leader.trader),
            r(&leader.portfolio),
            r(&SYSTEM),
        ],
        data: d,
    };
    v.e.send(&[ix], &[keeper])
}

#[test]
fn copy_trading_on_a_lean_vault() {
    let (mut v, _, _, _) = setup();
    let leader = open_trader(&mut v, 1_000 * S);
    let follower = open_trader(&mut v, 1_000 * S);
    let exec = Keypair::new();
    v.e.svm.airdrop(&exec.pubkey(), 1_000_000_000).unwrap();
    v.e.svm.airdrop(&follower.wallet.pubkey(), 30_000_000_000).unwrap();

    // Copy at 100% of the leader's leverage (fees: one burned, one to the leader).
    let mut d = vec![R_SET_COPY];
    d.extend_from_slice(&10_000u32.to_le_bytes());
    d.extend_from_slice(&0u64.to_le_bytes());
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![
            s(&follower.wallet.pubkey()),
            w(&copy_addr(&v, &follower)),
            w(&follower.trader),
            w(&leader.wallet.pubkey()),
            r(&leader.trader),
            r(&SYSTEM),
            w(&BURN),
        ],
        data: d,
    };
    v.e.send(&[ix], &[&follower.wallet]).expect("SetCopy");
    assert!(trigger_copy(&mut v, &follower, &leader, &exec).is_err(), "leader flat: nothing to copy");

    trade(&mut v, &leader, 10 * S as i128, 101 * S, &exec);
    trigger_copy(&mut v, &follower, &leader, &exec).expect("TriggerCopy");
    trade_queued(&mut v, &follower, 101 * S, &exec);
    let got = position(&v, &follower.portfolio);
    println!("follower holds {got} after the leader's {}", position(&v, &leader.portfolio));
    // The leader's leverage on the follower's equity: a little over 10, as the leader paid the
    // trade's spread and fee out of its equity and the follower had not yet.
    assert!((10 * S as i128..=10 * S as i128 + S as i128 / 20).contains(&got), "copied size {got}");
    assert!(trigger_copy(&mut v, &follower, &leader, &exec).is_err(), "in line: nothing more");

    // The leader closes: the follower follows out.
    trade(&mut v, &leader, -(10 * S as i128), 102 * S, &exec);
    trigger_copy(&mut v, &follower, &leader, &exec).expect("TriggerCopy out");
    trade_queued(&mut v, &follower, 102 * S, &exec);
    assert_eq!(position(&v, &follower.portfolio), 0, "follower out with the leader");
}

/// Fills an already-queued request of `t` (a copy's) at `price`.
fn trade_queued(v: &mut V, t: &T, price: u64, executor: &Keypair) {
    let s0 = v.e.slot() + 8;
    v.e.set_slot(s0);
    advance(v, price).expect("Advance");
    for _ in 0..50 {
        v.e.next_slot();
        match fill(v, t, executor) {
            Ok(_) if gone(v, &request_addr(v, &t.req(), false)) => return,
            Ok(_) => {}
            Err(e) if e.contains("Custom(") => continue,
            Err(e) => panic!("fill: {e}"),
        }
    }
    panic!("queued fill never converged");
}

const R_SET_SHIELD: u8 = 41;
const R_TRIGGER_SHIELD: u8 = 42;

/// Walks the lean market's mark to `price` (one router advance a slot, each one engine step),
/// after time for such a move (the router's price band refuses a jump in a fraction of a second).
fn walk_mark(v: &mut V, price: u64) {
    let s0 = v.e.slot() + 600;
    v.e.set_slot(s0);
    for _ in 0..60 {
        if v.e.market(&v.market).mark == price {
            return;
        }
        v.e.next_slot();
        advance(v, price).expect("Advance");
    }
    panic!("mark never reached {price}");
}

#[test]
fn liquidation_shield_on_a_lean_account() {
    let (mut v, _, _, _) = setup();
    let t = open_trader(&mut v, 100 * S);
    let exec = Keypair::new();
    v.e.svm.airdrop(&exec.pubkey(), 1_000_000_000).unwrap();
    trade(&mut v, &t, 9 * S as i128, 100 * S, &exec);
    assert_eq!(position(&v, &t.portfolio), 9 * S as i128);

    // The wallet's own USDC, approved to the shield (its delegate) for at most 30.
    let dex = v.e.dex;
    let shield = pda(&[b"shield", dex.as_ref(), t.wallet.pubkey().as_ref()], &ROUTER_ID);
    let src = v.e.token_account(&t.wallet.pubkey(), 50 * S);
    let mut approve = vec![4u8];
    approve.extend_from_slice(&(30 * S).to_le_bytes());
    let ix = Instruction { program_id: TOKEN_PROGRAM, accounts: vec![w(&src), r(&shield), s(&t.wallet.pubkey())], data: approve };
    v.e.send(&[ix], &[&t.wallet]).expect("Approve");
    // Steps of 10, at most 30, acting within 20% of the maintenance floor.
    let mut d = vec![R_SET_SHIELD];
    d.extend_from_slice(&(10 * S).to_le_bytes());
    d.extend_from_slice(&(30 * S).to_le_bytes());
    d.extend_from_slice(&2_000u16.to_le_bytes());
    let ix = Instruction { program_id: ROUTER_ID, accounts: vec![s(&t.wallet.pubkey()), w(&shield), r(&dex), r(&SYSTEM)], data: d };
    v.e.send(&[ix], &[&t.wallet]).expect("SetShield on a lean dex");

    let trigger = |v: &mut V| {
        let ix = Instruction {
            program_id: ROUTER_ID,
            accounts: vec![
                s(&exec.pubkey()),
                w(&shield),
                r(&t.trader),
                w(&src),
                r(&dex),
                w(&t.portfolio),
                r(&v.e.mint),
                w(&lean::dex_vault(&dex).0),
                r(&TOKEN_PROGRAM),
                r(&lean::LEAN_PROGRAM_ID),
                r(&v.market),
            ],
            data: vec![R_TRIGGER_SHIELD],
        };
        v.e.send(&[ix], &[&exec])
    };
    let cap = |v: &V| v.e.portfolio(&t.portfolio).capital;
    assert!(trigger(&mut v).is_err(), "healthy account: shield not needed");

    walk_mark(&mut v, 95 * S);
    let before = cap(&v);
    trigger(&mut v).expect("near the floor: the shield adds a step");
    assert_eq!(cap(&v), before + 10 * S, "one step of 10 into the account");
    assert_eq!(v.e.token_balance(&src), 40 * S, "from the wallet's own USDC");
    // Thieves: the shield moves only into the wallet's own account.
    let other = open_trader(&mut v, 10 * S);
    let mut ix_bad = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![s(&exec.pubkey()), w(&shield), r(&other.trader), w(&src), r(&dex), w(&other.portfolio), r(&v.e.mint), w(&lean::dex_vault(&dex).0), r(&TOKEN_PROGRAM), r(&lean::LEAN_PROGRAM_ID)],
        data: vec![R_TRIGGER_SHIELD],
    };
    assert!(v.e.send(&[ix_bad.clone()], &[&exec]).is_err(), "another account");
    ix_bad.accounts[2] = r(&t.trader);
    assert!(v.e.send(&[ix_bad], &[&exec]).is_err(), "another portfolio");
}

const R_OPEN_STATS: u8 = 15;
const R_REFRESH_RECORD: u8 = 35;

fn stats_addr(v: &V, t: &T) -> Address {
    pda(&[b"stats", v.e.dex.as_ref(), t.wallet.pubkey().as_ref()], &ROUTER_ID)
}
fn snap_addr(v: &V, t: &T) -> Address {
    pda(&[b"lean_snap", v.e.dex.as_ref(), t.wallet.pubkey().as_ref()], &ROUTER_ID)
}
/// (start_equity, deposited, withdrawn, trades, last_pnl) of a track record.
fn record(v: &V, t: &T) -> (i64, u64, u64, u32, i64) {
    let d = v.e.svm.get_account(&stats_addr(v, t)).expect("record").data;
    let i = |o: usize| i64::from_le_bytes(d[o..o + 8].try_into().unwrap());
    let u = |o: usize| u64::from_le_bytes(d[o..o + 8].try_into().unwrap());
    (i(88), u(96), u(104), u32::from_le_bytes(d[128..132].try_into().unwrap()), i(144))
}
/// Request → advance → fill naming `extra` (the record) after the fill's own accounts.
fn trade_rec(v: &mut V, t: &T, size: i128, price: u64, executor: &Keypair, extra: &[Address]) {
    request(v, t, size, false).expect("LeanRequest");
    let s = v.e.slot() + 8;
    v.e.set_slot(s);
    advance(v, price).expect("Advance");
    for _ in 0..50 {
        v.e.next_slot();
        match fill_x(v, t, executor, extra) {
            Ok(_) if gone(v, &request_addr(v, &t.req(), false)) => return,
            Ok(_) => {}
            Err(e) if e.contains("Custom(") => continue,
            Err(e) => panic!("fill: {e}"),
        }
    }
    panic!("fill never converged");
}

#[test]
fn track_record_on_a_lean_account() {
    let (mut v, _, _, _) = setup();
    let t = open_trader(&mut v, 100 * S);
    let exec = Keypair::new();
    v.e.svm.airdrop(&exec.pubkey(), 1_000_000_000).unwrap();
    let payer = v.e.payer.pubkey();
    let (stats, snap) = (stats_addr(&v, &t), snap_addr(&v, &t));
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![s(&payer), w(&t.trader), r(&t.wallet.pubkey()), w(&stats), r(&v.e.dex), r(&t.portfolio), r(&SYSTEM), w(&snap)],
        data: vec![R_OPEN_STATS],
    };
    v.e.send(&[ix], &[]).expect("OpenStats on a lean account");
    assert_eq!(record(&v, &t).0, 100 * S as i64, "starts from its equity");

    // Long 9 at 100, booked.
    trade_rec(&mut v, &t, 9 * S as i128, 100 * S, &exec, &[stats, snap]);
    let (_, dep, _, trades, pnl0) = record(&v, &t);
    assert_eq!((dep, trades), (0, 1));
    assert!(pnl0 <= 0 && pnl0 > -2 * S as i64, "only the trading fee (15 bps of 900): {pnl0}");

    // 50 put in straight through the engine (past the router), then the price rises to 105.
    v.e.fund(&t.portfolio, &t.wallet, 50 * S);
    walk_mark(&mut v, 105 * S);
    // A fill that leaves the record out is refused (it would leave the snapshot behind).
    request(&mut v, &t, -(9 * S as i128), false).expect("LeanRequest");
    let s0 = v.e.slot() + 8;
    v.e.set_slot(s0);
    advance(&mut v, 105 * S).expect("Advance");
    v.e.next_slot();
    let e = fill(&mut v, &t, &exec).expect_err("fill without the record");
    assert!(e.contains("Custom("), "{e}");
    // Named: the deposit is booked as deposited, the 45 of the move as profit.
    for _ in 0..50 {
        v.e.next_slot();
        match fill_x(&mut v, &t, &exec, &[stats, snap]) {
            Ok(_) if gone(&v, &request_addr(&v, &t.req(), false)) => break,
            Ok(_) => {}
            Err(e) if e.contains("Custom(") => continue,
            Err(e) => panic!("fill: {e}"),
        }
    }
    assert_eq!(position(&v, &t.portfolio), 0);
    let (_, dep, _, trades, pnl) = record(&v, &t);
    assert!((50 * S..=50 * S + 16).contains(&dep), "the engine deposit is a deposit: {dep}");
    assert!(pnl - pnl0 > 43 * S as i64 && pnl - pnl0 <= 45 * S as i64, "the move made 45, less the closing fee: {pnl} from {pnl0}");
    assert_eq!(trades, 2);
    // Each fill is recorded under the lean market's engine id (so a history tells markets apart).
    let d = v.e.svm.get_account(&stats).unwrap().data;
    let id = v.e.market(&v.market).market_id as u16;
    let assets: Vec<u16> = (0..16).map(|n| 672 + n * 32).filter(|&o| d[o + 16..o + 24] != [0; 8]).map(|o| u16::from_le_bytes([d[o + 24], d[o + 25]])).collect();
    assert_eq!(assets, vec![id; 2]);

    // Another 30 in through the engine; anyone's refresh books it, profit unchanged.
    v.e.fund(&t.portfolio, &t.wallet, 30 * S);
    let refresh = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![r(&t.trader), r(&t.portfolio), r(&v.e.dex), r(&v.market), w(&stats), w(&snap), r(&v.market)],
        data: vec![R_REFRESH_RECORD],
    };
    v.e.send(&[refresh], &[]).expect("RefreshRecord");
    let (_, dep2, _, _, pnl2) = record(&v, &t);
    assert!((dep + 30 * S..=dep + 30 * S + 16).contains(&dep2), "{dep2}");
    assert_eq!(pnl2, pnl, "a deposit is not profit");

    // Withdrawing 60: booked as withdrawn, profit unchanged.
    let to = v.e.token_account(&t.wallet.pubkey(), 0);
    let wd = |v: &V, amount: u64, extra: &[Address]| Instruction {
        program_id: ROUTER_ID,
        accounts: [
            vec![s(&t.wallet.pubkey()), r(&t.trader), w(&t.portfolio), r(&v.e.dex), w(&to), r(&v.e.mint), w(&lean::dex_vault(&v.e.dex).0), r(&TOKEN_PROGRAM), r(&lean::LEAN_PROGRAM_ID), w(&v.market)],
            extra.iter().map(w).collect(),
        ]
        .concat(),
        data: [vec![R_LEAN_WITHDRAW], amount.to_le_bytes().to_vec()].concat(),
    };
    let ix = wd(&v, 60 * S, &[]);
    assert!(v.e.send(&[ix], &[&t.wallet]).is_err(), "withdrawal without the record");
    let ix = wd(&v, 60 * S, &[stats, snap]);
    v.e.send(&[ix], &[&t.wallet]).expect("LeanWithdraw with the record");
    let (_, _, out, _, pnl3) = record(&v, &t);
    assert_eq!(out, 60 * S);
    assert_eq!(pnl3, pnl, "a withdrawal is not a loss");
    assert_eq!(v.e.token_balance(&to), 60 * S);
}

/// Equity of a lean portfolio holding (at most) the vault's market.
fn equity_of(v: &V, pfl: &Address) -> i128 {
    let m = v.e.market(&v.market);
    lean::equity(&v.e.portfolio(pfl), &[(v.market, m)]).unwrap()
}

/// The engine charges the funding itself, from how far trades were from the mark: the vault's spread
/// on one-way buying makes the longs pay (the vault, short, receives), fading once trading stops.
#[test]
fn the_engine_charges_funding_from_the_premium() {
    let (mut v, _, _, _) = setup();
    let t = open_trader(&mut v, 1_000 * S);
    let exec = Keypair::new();
    v.e.svm.airdrop(&exec.pubkey(), 1_000_000_000).unwrap();
    trade(&mut v, &t, 40 * S as i128, 100 * S, &exec);
    let held = position(&v, &t.portfolio);
    assert!(held > 0);
    let m0 = v.e.market(&v.market);
    let (e0, l0) = (equity_of(&v, &t.portfolio), equity_of(&v, &v.lp));
    println!("premium {} bps", (m0.premium as i128 - lean::PREM_ZERO as i128) as f64 / lean::PREM_BP as f64);
    assert!(m0.premium > lean::PREM_ZERO, "bought above the mark");
    let s0 = v.e.slot() + 9_000;
    v.e.set_slot(s0);
    heartbeat(&mut v, 100 * S).expect("heartbeat (price unchanged)");
    let m = v.e.market(&v.market);
    assert!(m.k_long < m0.k_long && m.k_short > m0.k_short, "longs paid shorts");
    let (paid, got) = (e0 - equity_of(&v, &t.portfolio), equity_of(&v, &v.lp) - l0);
    let cap = held * 100 * 10 / 10_000 * 9_000 / lean::SLOTS_PER_8H as i128;
    println!("an hour of {held} long: paid {paid}, vault got {got}, at most {cap}");
    assert!(paid > 0 && paid <= cap + 1, "within 10 bps per 8 hours: {paid}");
    assert!(got <= paid && paid - got <= 2, "no more received than paid");
}

/// Money leaves, and positions grow, only at current prices: with the price 6 minutes old a
/// withdrawal is refused until anyone brings the reporters' price in.
#[test]
fn an_old_price_holds_a_withdrawal_until_anyone_refreshes_it() {
    let (mut v, _, _, _) = setup();
    let t = open_trader(&mut v, 1_000 * S);
    let exec = Keypair::new();
    v.e.svm.airdrop(&exec.pubkey(), 1_000_000_000).unwrap();
    trade(&mut v, &t, 10 * S as i128, 100 * S, &exec);
    let to = v.e.token_account(&t.wallet.pubkey(), 0);
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![s(&t.wallet.pubkey()), r(&t.trader), w(&t.portfolio), r(&v.e.dex), w(&to), r(&v.e.mint), w(&lean::dex_vault(&v.e.dex).0), r(&TOKEN_PROGRAM), r(&lean::LEAN_PROGRAM_ID), w(&v.market)],
        data: [vec![R_LEAN_WITHDRAW], S.to_le_bytes().to_vec()].concat(),
    };
    let late = v.e.slot() + 1_000;
    v.e.set_slot(late);
    assert!(v.e.send(&[ix.clone()], &[&t.wallet]).is_err(), "the price is too old");
    heartbeat(&mut v, 99 * S).expect("anyone refreshes it");
    v.e.send(&[ix], &[&t.wallet]).expect("then it goes");
}

const V_HEARTBEAT: u8 = 52;
/// The vault's heartbeat: the reporters' median at `price`, pushed (with funding due).
fn heartbeat(v: &mut V, price: u64) -> Result<u64, String> {
    v.report(price);
    let ix = Instruction {
        program_id: VAULT_ID,
        accounts: vec![r(&v.vault), w(&v.market), r(&v.oracle), r(&v.report), r(&lean::LEAN_PROGRAM_ID)],
        data: vec![V_HEARTBEAT],
    };
    v.e.send(&[ix], &[])
}

const R_OPEN_SESSION: u8 = 39;

#[test]
fn a_trading_key_trades_for_a_lean_account_within_its_limits() {
    let (mut v, _, _, _) = setup();
    let t = open_trader(&mut v, 1_000 * S);
    let exec = Keypair::new();
    v.e.svm.airdrop(&exec.pubkey(), 1_000_000_000).unwrap();
    let key = Keypair::new();
    v.e.svm.airdrop(&key.pubkey(), 10_000_000_000).unwrap();
    let dex = v.e.dex;
    let session = pda(&[b"session", dex.as_ref(), t.wallet.pubkey().as_ref()], &ROUTER_ID);
    // The wallet approves the key on its lean dex: trades up to $1,000, 100 a day, a day long.
    let mut d = vec![R_OPEN_SESSION];
    d.extend_from_slice(key.pubkey().as_ref());
    d.extend_from_slice(&(v.e.svm.get_sysvar::<solana_clock::Clock>().unix_timestamp + 86_400).to_le_bytes());
    d.extend_from_slice(&(1_000 * S).to_le_bytes());
    d.extend_from_slice(&100u32.to_le_bytes());
    let ix = Instruction { program_id: ROUTER_ID, accounts: vec![s(&t.wallet.pubkey()), w(&session), r(&dex), r(&SYSTEM)], data: d };
    v.e.send(&[ix], &[&t.wallet]).expect("OpenSession on a lean dex");

    let by_key = |v: &mut V, size: i128, reduce: bool| {
        let mut d = vec![R_LEAN_REQUEST];
        d.extend_from_slice(&size.to_le_bytes());
        d.push(reduce as u8);
        let ix = Instruction {
            program_id: ROUTER_ID,
            accounts: vec![
                s(&key.pubkey()),
                w(&t.trader),
                r(&v.vault),
                w(&book(v)),
                w(&request_addr(v, &t.req(), false)),
                r(&v.market),
                r(&t.portfolio),
                r(&SYSTEM),
                w(&session),
            ],
            data: d,
        };
        v.e.send(&[ix], &[&key])
    };
    assert!(by_key(&mut v, 20 * S as i128, false).is_err(), "$2,000: over the key's limit");
    by_key(&mut v, 5 * S as i128, false).expect("$500 by the key");
    let s0 = v.e.slot() + 8;
    v.e.set_slot(s0);
    advance(&mut v, 100 * S).expect("Advance");
    for _ in 0..50 {
        v.e.next_slot();
        if fill(&mut v, &t, &exec).is_ok() && gone(&v, &request_addr(&v, &t.req(), false)) {
            break;
        }
    }
    assert_eq!(position(&v, &t.portfolio), 5 * S as i128, "the key's trade is the wallet's");
    // A stranger's key is refused.
    let stranger = Keypair::new();
    v.e.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();
    let mut d = vec![R_LEAN_REQUEST];
    d.extend_from_slice(&(-(5 * S as i128)).to_le_bytes());
    d.push(1);
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![s(&stranger.pubkey()), w(&t.trader), r(&v.vault), w(&book(&v)), w(&request_addr(&v, &t.req(), false)), r(&v.market), r(&t.portfolio), r(&SYSTEM), w(&session)],
        data: d,
    };
    assert!(v.e.send(&[ix], &[&stranger]).is_err(), "not the approved key");
    // Closing is never limited.
    by_key(&mut v, -(5 * S as i128), true).expect("the key closes");
}

/// An isolated sub-account `sub` (1..255) of `main`'s wallet on the dex, funded with `amount`.
fn open_isolated(v: &mut V, main: &T, sub: u8, amount: u64) -> T {
    let dex = v.e.dex;
    let wallet = Keypair::try_from(&main.wallet.to_bytes()[..]).unwrap();
    let trader = pda(&[b"isolated", dex.as_ref(), wallet.pubkey().as_ref(), &[sub]], &ROUTER_ID);
    let portfolio = pda(&[b"portfolio", trader.as_ref()], &ROUTER_ID);
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![s(&wallet.pubkey()), w(&trader), w(&portfolio), r(&dex), r(&lean::LEAN_PROGRAM_ID), r(&SYSTEM)],
        data: vec![R_LEAN_OPEN_ACCOUNT, sub],
    };
    v.e.send(&[ix], &[&wallet]).expect("LeanOpenAccount (isolated)");
    v.e.fund(&portfolio, &wallet, amount);
    T { wallet, trader, portfolio }
}

#[test]
fn an_isolated_lean_account_keeps_its_own_position_and_money() {
    let (mut v, _, _, _) = setup();
    let main = open_trader(&mut v, 200 * S);
    let iso = open_isolated(&mut v, &main, 1, 50 * S);
    let exec = Keypair::new();
    v.e.svm.airdrop(&exec.pubkey(), 1_000_000_000).unwrap();

    trade(&mut v, &iso, 4 * S as i128, 100 * S, &exec);
    assert_eq!(position(&v, &iso.portfolio), 4 * S as i128, "the isolated account's long");
    assert_eq!(position(&v, &main.portfolio), 0, "the main account untouched");
    trade(&mut v, &main, -(2 * S as i128), 100 * S, &exec);
    assert_eq!(position(&v, &main.portfolio), -(2 * S as i128), "the main account's own short");
    assert_eq!(position(&v, &iso.portfolio), 4 * S as i128);

    // The isolated account's loss is its own: the price falls 5% (the long loses 20 of its 50).
    let (m0, i0) = (equity_of(&v, &main.portfolio), equity_of(&v, &iso.portfolio));
    walk_mark(&mut v, 95 * S);
    let (m1, i1) = (equity_of(&v, &main.portfolio), equity_of(&v, &iso.portfolio));
    // (Within a few hundred atoms of funding.)
    assert!((i1 - i0 + 20 * S as i128).abs() < 1_000 && (m1 - m0 - 10 * S as i128).abs() < 1_000, "iso {i0}->{i1}, main {m0}->{m1}");

    // Its money goes back to the wallet's own token account only, after closing.
    trade(&mut v, &iso, -(4 * S as i128), 95 * S, &exec);
    let to = v.e.token_account(&iso.wallet.pubkey(), 0);
    let free = v.e.portfolio(&iso.portfolio).capital;
    let legs: Vec<Address> = v.e.portfolio(&iso.portfolio).legs.iter().map(|(_, l)| l.market).collect();
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: [
            vec![s(&iso.wallet.pubkey()), r(&iso.trader), w(&iso.portfolio), r(&v.e.dex), w(&to), r(&v.e.mint), w(&lean::dex_vault(&v.e.dex).0), r(&TOKEN_PROGRAM), r(&lean::LEAN_PROGRAM_ID)],
            legs.iter().map(w).collect(),
        ]
        .concat(),
        data: [vec![R_LEAN_WITHDRAW], free.to_le_bytes().to_vec()].concat(),
    };
    v.e.send(&[ix], &[&iso.wallet]).expect("withdraw the isolated account");
    assert_eq!(v.e.token_balance(&to), free);
    assert_eq!(position(&v, &main.portfolio), -(2 * S as i128), "the main account still short");
}

#[test]
fn a_losing_account_can_always_close_even_when_the_vault_flips() {
    // The wallet's main account short 2 and its isolated account long 4: the vault is short only
    // 2, so the isolated account's close flips it (a reduce of 2, then a hand-off of 2).
    for price in [95u64, 92, 91, 90] {
        let (mut v, _, _, _) = setup();
        let main = open_trader(&mut v, 200 * S);
        let iso = open_isolated(&mut v, &main, 1, 50 * S);
        let exec = Keypair::new();
        v.e.svm.airdrop(&exec.pubkey(), 1_000_000_000).unwrap();
        trade(&mut v, &iso, 4 * S as i128, 100 * S, &exec);
        trade(&mut v, &main, -(2 * S as i128), 100 * S, &exec);
        walk_mark(&mut v, price * S);
        // At $90 the account is below maintenance (9.2 vs 12.6): it can still close itself.
        trade(&mut v, &iso, -(4 * S as i128), price * S, &exec);
        assert_eq!(position(&v, &iso.portfolio), 0, "closed at {price}");
        assert_eq!(position(&v, &main.portfolio), -(2 * S as i128));
    }
}

// ---- maker quotes on lean (router LeanTakeQuote, vault LeanOpenMaker / LeanQuoteTrade) ----
const R_LEAN_TAKE_QUOTE: u8 = 65;
const V_LEAN_OPEN_MAKER: u8 = 59;
const V_LEAN_MAKER_WITHDRAW: u8 = 60;
const SIGNATURE_STANDIN: u8 = 250;
const INSTRUCTIONS_SYSVAR: Address = Address::from_str_const("Sysvar1nstructions1111111111111111111111111");

struct Mk {
    kp: Keypair,
    account: Address,
    portfolio: Address,
    owner: Address,
}

fn open_lean_maker(v: &mut V, amount: u64) -> Mk {
    let kp = Keypair::new();
    v.e.svm.airdrop(&kp.pubkey(), 10_000_000_000).unwrap();
    let account = pda(&[b"maker", v.market.as_ref(), kp.pubkey().as_ref()], &VAULT_ID);
    let owner = pda(&[b"lean_mkr", account.as_ref()], &VAULT_ID);
    let portfolio = pda(&[b"lean_mkr_pfl", account.as_ref()], &VAULT_ID);
    let ix = Instruction {
        program_id: VAULT_ID,
        accounts: vec![s(&kp.pubkey()), w(&account), r(&v.e.dex), r(&v.market), w(&portfolio), r(&owner), r(&lean::LEAN_PROGRAM_ID), r(&SYSTEM)],
        data: vec![V_LEAN_OPEN_MAKER],
    };
    v.e.send(&[ix], &[&kp]).expect("LeanOpenMaker");
    v.e.fund(&portfolio, &kp, amount);
    Mk { kp, account, portfolio, owner }
}

fn quote_msg(maker: &Address, taker: &Address, asset: u16, size: i128, price: u64, expiry: u64, id: u64) -> Vec<u8> {
    let mut m = b"TPQUOTE1".to_vec();
    m.extend_from_slice(maker.as_ref());
    m.extend_from_slice(taker.as_ref());
    m.extend_from_slice(&asset.to_le_bytes());
    m.extend_from_slice(&size.to_le_bytes());
    m.extend_from_slice(&price.to_le_bytes());
    m.extend_from_slice(&expiry.to_le_bytes());
    m.extend_from_slice(&id.to_le_bytes());
    m
}

/// The Ed25519 verification data (one signature, all inside), in the router's test stand-in.
fn signed(kp: &Keypair, msg: &[u8]) -> Instruction {
    let sig = kp.sign_message(msg);
    let mut d = vec![SIGNATURE_STANDIN, 1u8, 0];
    for x in [48u16, u16::MAX, 16, u16::MAX, 112, msg.len() as u16, u16::MAX] {
        d.extend_from_slice(&x.to_le_bytes());
    }
    d.extend_from_slice(kp.pubkey().as_ref());
    d.extend_from_slice(sig.as_ref());
    d.extend_from_slice(msg);
    Instruction { program_id: ROUTER_ID, accounts: vec![], data: d }
}

/// The taker `t` takes a quote of `size` at `price`, signed by `signer` for maker `m`.
fn take_quote(v: &mut V, t: &T, m: &Mk, signer: &Keypair, size: i128, price: u64, expiry: u64, id: u64) -> Result<u64, String> {
    let asset = v.e.market(&v.market).market_id as u16;
    let msg = quote_msg(&m.account, &t.trader, asset, size, price, expiry, id);
    let mut d = vec![R_LEAN_TAKE_QUOTE];
    d.extend_from_slice(&size.to_le_bytes());
    d.extend_from_slice(&price.to_le_bytes());
    d.extend_from_slice(&expiry.to_le_bytes());
    d.extend_from_slice(&id.to_le_bytes());
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![
            s(&t.wallet.pubkey()), w(&t.trader), w(&t.portfolio), r(&v.e.dex), w(&v.market),
            w(&m.account), w(&m.portfolio), r(&m.owner), r(&v.router_auth), r(&VAULT_ID), r(&lean::LEAN_PROGRAM_ID), r(&INSTRUCTIONS_SYSVAR),
        ],
        data: d,
    };
    v.e.send(&[signed(signer, &msg), ix], &[&t.wallet])
}

#[test]
fn a_lean_maker_quote_fills_at_once_at_its_price_and_only_once() {
    let (mut v, _, _, _) = setup();
    let t = open_trader(&mut v, 1_000 * S);
    let m = open_lean_maker(&mut v, 5_000 * S);
    let mark = v.e.market(&v.market).mark;
    let slot = v.e.slot();
    let price = mark + mark / 400; // the maker sells at the mark + 0.25%
    let size = 2 * S as i128;
    let eq0 = equity_of(&v, &t.portfolio);
    take_quote(&mut v, &t, &m, &m.kp, size, price, slot + 10, 1).expect("the quote fills at once");
    assert_eq!(position(&v, &t.portfolio), size, "taker long 2");
    assert_eq!(position(&v, &m.portfolio), -size, "maker short 2");
    // Paid at the quoted price: the taker's equity fell by the price's distance from the mark
    // on 2 units, plus the engine's fee (no more).
    let paid = (price - mark) * 2;
    let fee = 2 * mark * v.e.market(&v.market).trade_fee_bps / 10_000;
    let eq = equity_of(&v, &t.portfolio) - eq0;
    assert!(eq <= -(paid as i128) + 2 && eq >= -((paid + fee) as i128) - 2, "taker paid {eq}, quote {paid}, fee {fee}");
    // Each quote once.
    v.e.next_slot();
    assert!(take_quote(&mut v, &t, &m, &m.kp, size, price, slot + 10, 1).is_err(), "a quote is used once");
    // Signed by anyone but the maker: refused.
    let stranger = Keypair::new();
    assert!(take_quote(&mut v, &t, &m, &stranger, size, price, slot + 10, 2).is_err(), "only the maker's signature");
    // Too far from the mark, or out of date: refused.
    assert!(take_quote(&mut v, &t, &m, &m.kp, size, mark + mark / 50, slot + 10, 3).is_err(), "2% from the mark");
    let now = v.e.slot();
    assert!(take_quote(&mut v, &t, &m, &m.kp, size, price, now - 1, 4).is_err(), "expired");
    // The taker closes on a new quote (the maker buys back at the mark).
    take_quote(&mut v, &t, &m, &m.kp, -size, mark, now + 5, 5).expect("close on a quote");
    assert_eq!(position(&v, &t.portfolio), 0);
    assert_eq!(position(&v, &m.portfolio), 0);
    // The maker takes its money out, only to its own token account.
    let mine = v.e.token_account(&m.kp.pubkey(), 0);
    let theirs = v.e.token_account(&t.wallet.pubkey(), 0);
    let dvlt = pda(&[b"dvlt", v.e.dex.as_ref()], &lean::LEAN_PROGRAM_ID);
    let wd = |to: &Address, amount: u64| {
        let mut d = vec![V_LEAN_MAKER_WITHDRAW];
        d.extend_from_slice(&amount.to_le_bytes());
        Instruction {
            program_id: VAULT_ID,
            accounts: vec![s(&m.kp.pubkey()), r(&m.account), r(&v.e.dex), r(&v.e.mint), w(&m.portfolio), r(&m.owner), w(to), w(&dvlt), r(&TOKEN_PROGRAM), r(&lean::LEAN_PROGRAM_ID), w(&v.market)],
            data: d,
        }
    };
    let (to_theirs, to_mine) = (wd(&theirs, 100 * S), wd(&mine, 100 * S));
    assert!(v.e.send(&[to_theirs], &[&m.kp]).is_err(), "only to the maker's own account");
    v.e.send(&[to_mine], &[&m.kp]).expect("LeanMakerWithdraw");
    assert_eq!(v.e.token_balance(&mine), 100 * S);
}

// ---- found by the 2026-12-29 audit ----

fn exec_kp(v: &mut V) -> Keypair {
    let k = Keypair::new();
    v.e.svm.airdrop(&k.pubkey(), 5_000_000_000).unwrap();
    k
}
fn dex_session(v: &V, t: &T) -> Address {
    pda(&[b"session", v.e.dex.as_ref(), t.wallet.pubkey().as_ref()], &ROUTER_ID)
}
/// The wallet approves a key: `max` a trade, `day` a day, a day long.
fn open_session(v: &mut V, t: &T, max: u64, day: u64) -> Keypair {
    let key = Keypair::new();
    v.e.svm.airdrop(&key.pubkey(), 10_000_000_000).unwrap();
    let mut d = vec![R_OPEN_SESSION];
    d.extend_from_slice(key.pubkey().as_ref());
    d.extend_from_slice(&(v.e.svm.get_sysvar::<solana_clock::Clock>().unix_timestamp + 86_400).to_le_bytes());
    d.extend_from_slice(&max.to_le_bytes());
    d.extend_from_slice(&100u32.to_le_bytes());
    d.extend_from_slice(&day.to_le_bytes());
    d.extend_from_slice(&50u16.to_le_bytes());
    let ix = Instruction { program_id: ROUTER_ID, accounts: vec![s(&t.wallet.pubkey()), w(&dex_session(v, t)), r(&v.e.dex), r(&SYSTEM)], data: d };
    v.e.send(&[ix], &[&t.wallet]).expect("OpenSession");
    key
}
/// `LeanTakeQuote` signed by `actor` (the wallet or its key).
fn quote_as(v: &mut V, t: &T, actor: &Keypair, m: &Mk, size: i128, id: u64) -> Result<u64, String> {
    let price = v.e.market(&v.market).mark;
    let expiry = v.e.slot() + 10;
    let asset = v.e.market(&v.market).market_id as u16;
    let msg = quote_msg(&m.account, &t.trader, asset, size, price, expiry, id);
    let mut d = vec![R_LEAN_TAKE_QUOTE];
    d.extend_from_slice(&size.to_le_bytes());
    d.extend_from_slice(&price.to_le_bytes());
    d.extend_from_slice(&expiry.to_le_bytes());
    d.extend_from_slice(&id.to_le_bytes());
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![
            s(&actor.pubkey()), w(&t.trader), w(&t.portfolio), r(&v.e.dex), w(&v.market),
            w(&m.account), w(&m.portfolio), r(&m.owner), r(&v.router_auth), r(&VAULT_ID), r(&lean::LEAN_PROGRAM_ID), r(&INSTRUCTIONS_SYSVAR),
            w(&dex_session(v, t)),
        ],
        data: d,
    };
    v.e.send(&[signed(&m.kp, &msg), ix], &[actor])
}
fn request_as(v: &mut V, t: &T, actor: &Keypair, size: i128) -> Result<u64, String> {
    let mut d = vec![R_LEAN_REQUEST];
    d.extend_from_slice(&size.to_le_bytes());
    d.push(0);
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![s(&actor.pubkey()), w(&t.trader), r(&v.vault), w(&book(v)), w(&request_addr(v, &t.req(), false)), r(&v.market), r(&t.portfolio), r(&SYSTEM), w(&dex_session(v, t))],
        data: d,
    };
    v.e.send(&[ix], &[actor])
}

/// Rule 3: a trading key opens at most its largest trade ($1,000 here), whatever it combines.
#[test]
fn rule3_a_key_cannot_open_more_than_its_limit() {
    let (mut v, _, _, _) = setup();
    let t = open_trader(&mut v, 1_000 * S);
    let m = open_lean_maker(&mut v, 5_000 * S);
    let exec = exec_kp(&mut v);
    let wallet = Keypair::try_from(&t.wallet.to_bytes()[..]).unwrap();
    quote_as(&mut v, &t, &wallet, &m, 20 * S as i128, 1).expect("the wallet itself opens a 20 long ($2,000)");
    let key = open_session(&mut v, &t, 1_000 * S, 1_000 * S);
    v.e.next_slot();
    assert!(request_as(&mut v, &t, &key, 20 * S as i128).is_err(), "$2,000 is over the key's limit");
    request_as(&mut v, &t, &key, -(20 * S as i128)).expect("the key queues a close (never limited)");
    let q = quote_as(&mut v, &t, &key, &m, -(20 * S as i128), 2);
    println!("quote while the close is queued: {q:?}");
    trade_queued(&mut v, &t, 100 * S, &exec);
    let p = position(&v, &t.portfolio);
    println!("position after the key's two closes: {p}");
    assert!(p.unsigned_abs() * 100 <= 1_000 * S as u128, "the key opened {p} units at $100: over its $1,000 limit");
}

/// SECURITY.md: "Traders cannot cancel a queued trade". What a trader does meanwhile must not void it.
#[test]
fn rule2_a_queued_trade_cannot_be_voided_by_a_quote() {
    let (mut v, _, _, _) = setup();
    let t = open_trader(&mut v, 300 * S);
    let m = open_lean_maker(&mut v, 5_000 * S);
    let exec = exec_kp(&mut v);
    let wallet = Keypair::try_from(&t.wallet.to_bytes()[..]).unwrap();
    request(&mut v, &t, 10 * S as i128, false).expect("queues a buy of 10");
    let q = quote_as(&mut v, &t, &wallet, &m, 21 * S as i128, 1);
    println!("quote while a buy is queued: {q:?}");
    let before = position(&v, &t.portfolio);
    trade_queued(&mut v, &t, 100 * S, &exec);
    let got = position(&v, &t.portfolio) - before;
    assert_eq!(got, 10 * S as i128, "the queued buy traded {got}");
}

/// Rule 7: a queued close that would grow a vault that must get flat ends when it is filled.
#[test]
fn rule7_a_close_against_a_vault_getting_flat_ends_at_its_fill() {
    let (mut v, lp_user, _, shares) = setup();
    let exec = exec_kp(&mut v);
    let m = open_lean_maker(&mut v, 5_000 * S);
    let a = open_trader(&mut v, 1_000 * S);
    let wa = Keypair::try_from(&a.wallet.to_bytes()[..]).unwrap();
    quote_as(&mut v, &a, &wa, &m, -(5 * S as i128), 1).expect("A short 5 against the maker");
    let b = open_trader(&mut v, 1_000 * S);
    trade(&mut v, &b, 20 * S as i128, 100 * S, &exec);
    trade(&mut v, &b, 15 * S as i128, 100 * S, &exec);
    println!("vault holds {}", position(&v, &v.lp));
    let all = v.e.token_balance(&shares);
    let ix = Instruction {
        program_id: VAULT_ID,
        accounts: vec![s(&lp_user.pubkey()), w(&v.vault), w(&v.ticket(&lp_user.pubkey())), w(&shares), w(&v.escrow), r(&TOKEN_PROGRAM), r(&SYSTEM)],
        data: [vec![TAG_REQUEST_WITHDRAW], all.to_le_bytes().to_vec()].concat(),
    };
    v.e.send(&[ix], &[&lp_user]).expect("RequestWithdraw");
    let s0 = v.e.slot() + 30;
    v.e.set_slot(s0);
    let ix = Instruction { program_id: VAULT_ID, accounts: vec![w(&v.vault), w(&v.market), w(&v.lp), r(&v.buffer), r(&v.share_mint), r(&v.e.dex), r(&lean::LEAN_PROGRAM_ID)], data: vec![TAG_REQUIRE_FLAT] };
    v.e.send(&[ix], &[]).expect("LeanRequireFlat");
    // A closes its short (a reduce-only request, which the router accepts now).
    request(&mut v, &a, 5 * S as i128, true).expect("close queued");
    let s0 = v.e.slot() + 8;
    v.e.set_slot(s0);
    advance(&mut v, 100 * S).expect("Advance");
    let mut last = String::new();
    for _ in 0..20 {
        v.e.next_slot();
        match fill(&mut v, &a, &exec) {
            Ok(_) if gone(&v, &request_addr(&v, &a.req(), false)) => { last.clear(); break; }
            Ok(_) => last = "stepping".into(),
            Err(e) => last = e,
        }
    }
    assert!(last.is_empty(), "the request is still queued after 20 fills: {last}");
}

fn expire(v: &mut V, t: &T, caller: &Keypair) -> Result<u64, String> {
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![s(&caller.pubkey()), w(&request_addr(v, &t.req(), false)), w(&t.trader), w(&t.wallet.pubkey()), w(&book(v))],
        data: vec![7],
    };
    v.e.send(&[ix], &[caller])
}

/// Rule 7: a request ends (here: expires) whatever its wallet's account has become.
#[test]
fn rule7_a_request_ends_whatever_its_wallet_account_is() {
    let (mut v, _, _, _) = setup();
    // The runtime as X1 runs it (the check of the executable flag still on; see the report).
    let t = open_trader(&mut v, 1_000 * S);
    let exec = exec_kp(&mut v);
    request(&mut v, &t, S as i128, false).expect("queued");
    let mut a = v.e.svm.get_account(&t.wallet.pubkey()).unwrap();
    a.executable = true;
    a.owner = Address::from_str_const("BPFLoader2111111111111111111111111111111111");
    let r0 = v.e.svm.set_account(t.wallet.pubkey(), a);
    println!("set executable: {r0:?}");
    let s0 = v.e.slot() + 1_000;
    v.e.set_slot(s0);
    let r = expire(&mut v, &t, &exec);
    assert!(r.is_ok(), "expiry refused: {r:?}");
}

/// Rule 7: medians nobody used do not cost a request its price: `Advance` takes the first one at or
/// after the target out of the report's history, never a later one.
#[test]
fn rule7_a_median_nobody_used_does_not_hold_the_queue_up() {
    let (mut v, _, _, _) = setup();
    let t = open_trader(&mut v, 1_000 * S);
    let exec = exec_kp(&mut v);
    move_mark(&mut v, 100 * S);
    request(&mut v, &t, S as i128, false).expect("queued");
    let x1 = router_builds().0.contains("x1");
    let asked = v.e.slot();
    let time = |v: &V| if x1 { v.e.slot() as i64 } else { v.e.svm.get_sysvar::<solana_clock::Clock>().unix_timestamp };
    // One median every 4 slots, each at its own price, and nobody advances meanwhile.
    let mut set: Vec<(i64, u64)> = vec![(time(&v), 100 * S)];
    for i in 1..=8u64 {
        v.e.set_slot(asked + 4 * i);
        set.push((time(&v), 100 * S + i * S / 100));
    }
    let ctx = v.report;
    let price = set.last().unwrap().1;
    v.report(price);
    let mut acc = v.e.svm.get_account(&ctx).unwrap();
    let prev = set[set.len() - 2].0;
    acc.data[if x1 { 80 } else { 56 }..][..8].copy_from_slice(&prev.to_le_bytes());
    acc.data.resize(88 + 250 * 24, 0);
    for (at, p) in &set {
        // (As `reporter::remember`: newest first.)
        acc.data.copy_within(88..88 + 249 * 24, 88 + 24);
        acc.data[88..96].copy_from_slice(&at.to_le_bytes());
        acc.data[96..104].copy_from_slice(&p.to_le_bytes());
        acc.data[104..112].copy_from_slice(&1u64.to_le_bytes());
    }
    v.e.svm.set_account(ctx, acc).unwrap();
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![r(&v.router_auth), r(&v.vault), w(&book(&v)), w(&v.market), r(&v.report), r(&VAULT_ID), r(&lean::LEAN_PROGRAM_ID), r(&v.oracle)],
        data: [vec![R_ADVANCE], vec![0; 16]].concat(),
    };
    v.e.send(&[ix], &[]).expect("Advance out of the history");
    for _ in 0..20 {
        v.e.next_slot();
        let _ = fill(&mut v, &t, &exec);
        if gone(&v, &request_addr(&v, &t.req(), false)) { break; }
    }
    assert_eq!(position(&v, &t.portfolio), S as i128, "filled");
    let mark = v.e.market(&v.market).mark;
    assert!(mark > 100 * S && mark < price, "at an earlier median than the last one: {mark}");
}

fn place_funded(v: &mut V, t: &T, signer: &Keypair, index: u8, kind: u8, size: i128, trigger: u64, interval: i64, slices: u32, budget: u64) -> Result<u64, String> {
    let mut d = vec![R_PLACE_ORDER, index, kind, 0];
    d.extend_from_slice(&size.to_le_bytes());
    d.extend_from_slice(&trigger.to_le_bytes());
    d.extend_from_slice(&interval.to_le_bytes());
    d.extend_from_slice(&slices.to_le_bytes());
    d.extend_from_slice(&0i64.to_le_bytes());
    d.extend_from_slice(&budget.to_le_bytes());
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![s(&signer.pubkey()), w(&t.trader), r(&v.vault), r(&book(v)), w(&order_addr(v, t, index)), r(&v.market), r(&t.portfolio), r(&SYSTEM), w(&dex_session(v, t))],
        data: d,
    };
    v.e.send(&[ix], &[signer])
}
fn lam(v: &V, k: &Address) -> u64 {
    v.e.svm.get_balance(k).unwrap_or(0)
}

/// Rule 8 / 6: what an order's budget does not spend goes back to the wallet.
#[test]
fn rule8_an_orders_unspent_budget_goes_back_to_the_wallet() {
    let (mut v, _, _, _) = setup();
    let t = open_trader(&mut v, 1_000 * S);
    let exec = exec_kp(&mut v);
    let wallet = Keypair::try_from(&t.wallet.to_bytes()[..]).unwrap();
    move_mark(&mut v, 100 * S);
    let trader0 = lam(&v, &t.trader);
    place_funded(&mut v, &t, &wallet, 0, ORDER_LIMIT, S as i128, 101 * S, 0, 0, 200_000_000).expect("limit with a budget");
    trigger_order(&mut v, &t, 0, &exec).expect("trigger");
    fill_order(&mut v, &t, 0, 100 * S, &exec);
    assert!(gone(&v, &order_addr(&v, &t, 0)), "order done");
    trade(&mut v, &t, -(S as i128), 100 * S, &exec);
    let to = v.e.token_account(&t.wallet.pubkey(), 0);
    let free = v.e.portfolio(&t.portfolio).capital;
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![s(&t.wallet.pubkey()), w(&t.trader), w(&t.portfolio), r(&v.e.dex), w(&to), r(&v.e.mint), w(&lean::dex_vault(&v.e.dex).0), r(&TOKEN_PROGRAM), r(&lean::LEAN_PROGRAM_ID), w(&v.market)],
        data: [vec![R_LEAN_WITHDRAW], free.to_le_bytes().to_vec()].concat(),
    };
    v.e.send(&[ix], &[&t.wallet]).expect("everything withdrawn");
    let kept = lam(&v, &t.trader) - trader0;
    assert_eq!(kept, 0, "{kept} lamports of the budget stay in the flat, emptied trading account");
}

/// Rule 6: an order that trades nothing does not spend its budget over and over.
#[test]
fn rule6_an_order_that_trades_nothing_keeps_its_budget() {
    let (mut v, _, _, _) = setup();
    let exec = exec_kp(&mut v);
    // The vault filled to its limit for ordinary trades (others long, the vault short).
    for i in 0..12 {
        let o = open_trader(&mut v, 1_000 * S);
        trade(&mut v, &o, 20 * S as i128, 100 * S, &exec);
        if i == 11 { println!("vault holds {}", position(&v, &v.lp)); }
    }
    let t = open_trader(&mut v, 1_000 * S);
    let wallet = Keypair::try_from(&t.wallet.to_bytes()[..]).unwrap();
    move_mark(&mut v, 100 * S);
    place_funded(&mut v, &t, &wallet, 0, ORDER_LIMIT, S as i128, 101 * S, 0, 0, 300_000_000).expect("limit with a budget");
    let (b0, e0) = (lam(&v, &order_addr(&v, &t, 0)), lam(&v, &exec.pubkey()));
    let mut n = 0;
    for _ in 0..5 {
        if trigger_order(&mut v, &t, 0, &exec).is_err() { break; }
        fill_order(&mut v, &t, 0, 100 * S, &exec);
        n += 1;
        if gone(&v, &order_addr(&v, &t, 0)) { break; }
    }
    let (b1, e1) = (lam(&v, &order_addr(&v, &t, 0)), lam(&v, &exec.pubkey()));
    println!("{n} rounds, traded {}, budget {b0} -> {b1}, the keeper {e0} -> {e1}", position(&v, &t.portfolio));
    assert!(n <= 1 || position(&v, &t.portfolio) != 0 || b1 >= b0 - 45_000_000, "{n} empty rounds in a row took {} lamports from the budget", b0 - b1);
}

/// Rule 6: a stop that closed only part of the position still protects the rest.
#[test]
fn rule6_a_partly_filled_stop_stays_for_the_rest() {
    let (mut v, _, _, _) = setup();
    let t = open_trader(&mut v, 2_000 * S);
    let m = open_lean_maker(&mut v, 5_000 * S);
    let exec = exec_kp(&mut v);
    let wallet = Keypair::try_from(&t.wallet.to_bytes()[..]).unwrap();
    quote_as(&mut v, &t, &wallet, &m, 100 * S as i128, 1).expect("long 100 against the maker");
    place_order(&mut v, &t, 0, ORDER_STOP, true, 0, 99 * S, 0, 0).expect("stop for all of it");
    move_mark(&mut v, 98 * S);
    trigger_order(&mut v, &t, 0, &exec).expect("stop fires");
    fill_order(&mut v, &t, 0, 98 * S, &exec);
    let left = position(&v, &t.portfolio);
    println!("left open {left}, stop removed: {}", gone(&v, &order_addr(&v, &t, 0)));
    assert!(left == 0 || !gone(&v, &order_addr(&v, &t, 0)), "{left} units left open with no stop");
}

/// Rule 3: orders a key places are held to its size limit, also before the book's first mark.
#[test]
fn rule3_a_keys_order_before_the_first_mark_is_limited() {
    let (mut v, _, _, _) = setup();
    let t = open_trader(&mut v, 1_000 * S);
    let key = open_session(&mut v, &t, 1_000 * S, 1_000 * S);
    let r = place_funded(&mut v, &t, &key, 0, ORDER_LIMIT, 20 * S as i128, 101 * S, 0, 0, 0);
    assert!(r.is_err(), "a $2,000 order by a key limited to $1,000 was taken");
}

/// Orders on lean need the wallet: a key's grid would trade past its day limit turn after turn.
#[test]
fn rule3_a_key_places_no_orders() {
    let (mut v, _, _, _) = setup();
    let t = open_trader(&mut v, 1_000 * S);
    let key = open_session(&mut v, &t, 1_000 * S, 1_000 * S);
    move_mark(&mut v, 100 * S);
    let e = place_funded(&mut v, &t, &key, 0, 5, S as i128, 100 * S, S as i64, 0, 0).unwrap_err();
    assert!(e.contains("Custom(22306)"), "SessionInvalid: {e}");
}

/// Rule 8: starting to copy on lean leaves no lamports in an account they cannot leave.
#[test]
fn rule8_set_copy_locks_nothing_in_the_trading_account() {
    let (mut v, _, _, _) = setup();
    let leader = open_trader(&mut v, 1_000 * S);
    let f = open_trader(&mut v, 1_000 * S);
    v.e.svm.airdrop(&f.wallet.pubkey(), 30_000_000_000).unwrap();
    let b0 = lam(&v, &f.trader);
    let mut d = vec![R_SET_COPY];
    d.extend_from_slice(&10_000u32.to_le_bytes());
    d.extend_from_slice(&0u64.to_le_bytes());
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![s(&f.wallet.pubkey()), w(&copy_addr(&v, &f)), w(&f.trader), w(&leader.wallet.pubkey()), r(&leader.trader), r(&SYSTEM), w(&BURN)],
        data: d,
    };
    v.e.send(&[ix], &[&f.wallet]).expect("SetCopy");
    let ix = Instruction { program_id: ROUTER_ID, accounts: vec![s(&f.wallet.pubkey()), w(&copy_addr(&v, &f))], data: vec![20] };
    v.e.send(&[ix], &[&f.wallet]).expect("StopCopy");
    let to = v.e.token_account(&f.wallet.pubkey(), 0);
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![s(&f.wallet.pubkey()), w(&f.trader), w(&f.portfolio), r(&v.e.dex), w(&to), r(&v.e.mint), w(&lean::dex_vault(&v.e.dex).0), r(&TOKEN_PROGRAM), r(&lean::LEAN_PROGRAM_ID)],
        data: [vec![R_LEAN_WITHDRAW], (1_000 * S).to_le_bytes().to_vec()].concat(),
    };
    v.e.send(&[ix], &[&f.wallet]).expect("all withdrawn");
    assert_eq!(lam(&v, &f.trader) - b0, 0, "lamports left behind in the trading account");
}

/// Only markets of our vaults: anyone can open one on the dex with a price key of their own.
#[test]
fn a_quote_on_a_market_without_a_vault_is_refused() {
    let (mut v, _, _, _) = setup();
    let t = open_trader(&mut v, 1_000 * S);
    let m = open_lean_maker(&mut v, 5_000 * S);
    let ours = v.market;
    let oracle = Keypair::new();
    let other = v.e.create_market(&oracle, &params(), 100 * S);
    let slot = v.e.slot();
    v.ks[0].market = other;
    let opened = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| open_lean_maker(&mut v, 5_000 * S)));
    assert!(opened.is_err(), "nor a maker account on it (the helper expects LeanOpenMaker to succeed)");
    assert!(take_quote(&mut v, &t, &m, &m.kp, 2 * S as i128, 100 * S, slot + 10, 1).is_err(), "a foreign market");
    v.ks[0].market = ours;
    assert_eq!(position(&v, &t.portfolio), 0);
}

fn unwind(v: &mut V, t: &T, caller: &Keypair) -> Result<u64, String> {
    let ix = Instruction {
        program_id: ROUTER_ID,
        accounts: vec![
            s(&caller.pubkey()), r(&v.report), r(&t.trader), r(&t.wallet.pubkey()), r(&book(v)), w(&v.vault), r(&v.e.dex), w(&v.market),
            w(&t.portfolio), w(&v.lp), r(&v.lp_owner), r(&v.oracle), r(&v.router_auth), r(&VAULT_ID), r(&lean::LEAN_PROGRAM_ID),
        ],
        data: vec![66],
    };
    v.e.send(&[ix], &[caller])
}

/// A trader that stays put cannot keep the vault's leavers waiting for ever.
#[test]
fn a_trader_that_stays_is_closed_after_the_grace() {
    let (mut v, lp_user, coll, shares) = setup();
    let exec = exec_kp(&mut v);
    let t = open_trader(&mut v, 1_000 * S);
    trade(&mut v, &t, 10 * S as i128, 100 * S, &exec);
    assert!(unwind(&mut v, &t, &exec).is_err(), "nobody is waiting");
    let all = v.e.token_balance(&shares);
    let ix = Instruction {
        program_id: VAULT_ID,
        accounts: vec![s(&lp_user.pubkey()), w(&v.vault), w(&v.ticket(&lp_user.pubkey())), w(&shares), w(&v.escrow), r(&TOKEN_PROGRAM), r(&SYSTEM)],
        data: [vec![TAG_REQUEST_WITHDRAW], all.to_le_bytes().to_vec()].concat(),
    };
    v.e.send(&[ix], &[&lp_user]).expect("RequestWithdraw");
    let at = v.e.slot() + 30;
    v.e.set_slot(at);
    let ix = Instruction { program_id: VAULT_ID, accounts: vec![w(&v.vault), w(&v.market), w(&v.lp), r(&v.buffer), r(&v.share_mint), r(&v.e.dex), r(&lean::LEAN_PROGRAM_ID)], data: vec![TAG_REQUIRE_FLAT] };
    v.e.send(&[ix], &[]).expect("LeanRequireFlat");
    v.report(100 * S);
    let e = unwind(&mut v, &t, &exec).unwrap_err();
    assert!(e.contains("Custom(22283)"), "TooEarly inside the grace: {e}");
    let at = v.e.slot() + 400;
    v.e.set_slot(at);
    let e = unwind(&mut v, &t, &exec).unwrap_err();
    assert!(e.contains("Custom(22286)"), "an old median: {e}");
    v.report(103 * S);
    let e = unwind(&mut v, &t, &exec).unwrap_err();
    assert!(e.contains("Custom(22282)"), "the mark is not at the median: {e}");
    advance(&mut v, 100 * S).expect("Advance");
    let e0 = equity_of(&v, &t.portfolio);
    unwind(&mut v, &t, &exec).expect("LeanUnwind");
    assert_eq!(position(&v, &t.portfolio), 0);
    assert_eq!(position(&v, &v.lp), 0);
    println!("trader's equity {e0} -> {}", equity_of(&v, &t.portfolio));
    assert!(e0 - equity_of(&v, &t.portfolio) <= 10 * 100 * S as i128 / 1_000, "at most the engine's 0.1% fee");
    v.e.next_slot();
    assert!(unwind(&mut v, &t, &exec).is_err(), "nothing left to close");
    let _ = coll;
}

/// A position the vault holds against a maker, which nobody can close for the maker: under
/// `needs_flat` a new trader may take it over, and nothing else.
#[test]
fn a_new_trader_can_take_over_what_a_closing_vault_holds() {
    let (mut v, lp_user, _, shares) = setup();
    let exec = exec_kp(&mut v);
    let m = open_lean_maker(&mut v, 5_000 * S);
    let a = open_trader(&mut v, 1_000 * S);
    let wa = Keypair::try_from(&a.wallet.to_bytes()[..]).unwrap();
    quote_as(&mut v, &a, &wa, &m, 5 * S as i128, 1).expect("A long 5 against the maker");
    trade(&mut v, &a, -(5 * S as i128), 100 * S, &exec);
    assert_eq!((position(&v, &a.portfolio), position(&v, &v.lp)), (0, 5 * S as i128));
    let all = v.e.token_balance(&shares);
    let ix = Instruction {
        program_id: VAULT_ID,
        accounts: vec![s(&lp_user.pubkey()), w(&v.vault), w(&v.ticket(&lp_user.pubkey())), w(&shares), w(&v.escrow), r(&TOKEN_PROGRAM), r(&SYSTEM)],
        data: [vec![TAG_REQUEST_WITHDRAW], all.to_le_bytes().to_vec()].concat(),
    };
    v.e.send(&[ix], &[&lp_user]).unwrap();
    let at = v.e.slot() + 30;
    v.e.set_slot(at);
    let ix = Instruction { program_id: VAULT_ID, accounts: vec![w(&v.vault), w(&v.market), w(&v.lp), r(&v.buffer), r(&v.share_mint), r(&v.e.dex), r(&lean::LEAN_PROGRAM_ID)], data: vec![TAG_REQUIRE_FLAT] };
    v.e.send(&[ix], &[]).expect("LeanRequireFlat");
    let b = open_trader(&mut v, 1_000 * S);
    assert!(request(&mut v, &b, -(5 * S as i128), false).is_err(), "would grow the vault");
    assert!(request(&mut v, &b, 6 * S as i128, false).is_err(), "more than it holds");
    trade(&mut v, &b, 5 * S as i128, 100 * S, &exec);
    assert_eq!((position(&v, &b.portfolio), position(&v, &v.lp)), (5 * S as i128, 0), "the vault is flat");
}

/// An old median is no new price: whoever saw the price move on could withdraw at the old one.
#[test]
fn an_old_median_is_not_a_new_price() {
    let (mut v, _, _, _) = setup();
    let t = open_trader(&mut v, 1_000 * S);
    let exec = exec_kp(&mut v);
    trade(&mut v, &t, S as i128, 100 * S, &exec);
    let at = v.e.slot() + 5;
    v.e.set_slot(at);
    v.report(100 * S);
    let at = v.e.slot() + 5_000;
    v.e.set_slot(at);
    let advance_ix = |v: &V| Instruction {
        program_id: ROUTER_ID,
        accounts: vec![r(&v.router_auth), r(&v.vault), w(&book(v)), w(&v.market), r(&v.report), r(&VAULT_ID), r(&lean::LEAN_PROGRAM_ID), r(&v.oracle)],
        data: [vec![R_ADVANCE], vec![0; 16]].concat(),
    };
    let ix = advance_ix(&v);
    let e = v.e.send(&[ix], &[]).unwrap_err();
    assert!(e.contains("Custom(22280)"), "WrongUpdate: {e}");
    v.report(100 * S);
    let ix = advance_ix(&v);
    v.e.send_new(&[ix], &[]).expect("a current one is taken");
}
