//! Prices posted on chain by reporter keys, for when verified Pyth prices are not available.
//!
//! No single key sets a price (since 2026-12-05). Each of up to `REPORTERS.len()` reporter keys
//! posts its own price for a feed into its own account (`PostPrice`, the "submission"). Anyone may
//! then call `AggregatePrice`: it takes the submissions posted in the last `FRESH_SLOTS` slots,
//! their median, and writes it into the feed's report account (the account every reader uses)
//! only if at least `QUORUM` of them are within `AGREE_BPS` of that median. So a price needs
//! `QUORUM` reporters to agree, and one wrong or stolen key cannot move it. How far the agreeing
//! reporters are apart is kept with the price (`REPORT_SPREAD_OFF`) and read as its confidence,
//! which raises the risk dial as the old witness gap did.
//!
//! Decentralized only as far as the keys belong to different, independent operators: until outside
//! operators hold enough of the slots, the team holds the price (see the decentralization runbook).
//! On Solana it is a fallback: the router accepts it only for a queued request that Pyth has failed
//! to serve for `FALLBACK_SECS`. In an X1 build (`x1` feature), where there is no Pyth, it is the
//! price source.

use solana_program::{account_info::AccountInfo, pubkey::Pubkey};

use crate::{error::VaultError, pyth::PriceUpdate, ROUTER_PROGRAM_ID};

/// The starting reporter seats (copied once into the router's reporter set, `InitReporterSet`; after
/// that the reporters govern the set themselves). A seat holding the default key is empty.
/// X1 deployments (`devnet,x1`), the 2026-12-05 test setup on one server: seat 0 the team's
/// reporter (the executor), seat 1 the team's second key (the old witness), seats 2 to 4 three
/// more team keys (keys/reporter-seat{2,3,4}.json), each reading its own price source. A mainnet
/// deployment starts from its own list, with outside operators. Solana deployments (`devnet`
/// only): the two team keys. Test builds use the keys of seeds `[42; 32]` to `[46; 32]`.
#[cfg(all(feature = "devnet", feature = "x1"))]
pub const REPORTERS: [Pubkey; 5] = [
    solana_program::pubkey!("9KhhASTNPmDGy1M2TeLRhEEbFUzy8wgTz9g4cijViXuk"),
    solana_program::pubkey!("DQA2FE6ZSPHCRxLVgi4G4fb5X61D9s2phbF589TDdvvZ"),
    solana_program::pubkey!("ARa4WwYdVf5QZwqji4A3NV1jruYL8aaLYsrNWt2T6YfY"),
    solana_program::pubkey!("5TCbhBPcANKJ87UXMJ3Em5MGG3t3xHxQeRr4F9tLVqpx"),
    solana_program::pubkey!("QuuQtnf7qjZawq8voLgX2UQArxaTU2pLF9qNQ7iyKsa"),
];
#[cfg(all(feature = "devnet", not(feature = "x1")))]
pub const REPORTERS: [Pubkey; 5] = [
    solana_program::pubkey!("9KhhASTNPmDGy1M2TeLRhEEbFUzy8wgTz9g4cijViXuk"),
    solana_program::pubkey!("DQA2FE6ZSPHCRxLVgi4G4fb5X61D9s2phbF589TDdvvZ"),
    Pubkey::new_from_array([0; 32]),
    Pubkey::new_from_array([0; 32]),
    Pubkey::new_from_array([0; 32]),
];
#[cfg(not(feature = "devnet"))]
pub const REPORTERS: [Pubkey; 5] = [
    solana_program::pubkey!("2iXtA8oeZqUU5pofxK971TCEvFGfems2AcDRaZHKD2pQ"),
    solana_program::pubkey!("5eUm8K9YiCqAxtyZgmmN1NGhmD3D2C9Azp2Za7nxwhiN"),
    solana_program::pubkey!("AzXW61LgzhJTXN1so7rBR5auU2oCSzRyNEqFxPkZct3G"),
    solana_program::pubkey!("CLgkj2ReAC27sKejYBrF63qVv1664RotByq5nnedp7bk"),
    solana_program::pubkey!("7AGsCnKtecC7daLzc949oViBw2Ypvb3LFeBRfZurXkLq"),
];
/// How many reporters must agree at the start (the reporter set's quorum, which the reporters may
/// change within its limits). X1 deployments: 3 of the 5 seats. Test builds: 3 of 5.
#[cfg(all(feature = "devnet", feature = "x1"))]
pub const QUORUM: usize = 3;
#[cfg(all(feature = "devnet", not(feature = "x1")))]
pub const QUORUM: usize = 1;
#[cfg(not(feature = "devnet"))]
pub const QUORUM: usize = 3;
/// A submission counts only if posted in the last this many slots. It must stay below the
/// router's shortest request delay (`DELAY_SLOTS`, 3; the router checks this at compile time): then
/// every price in the median a request fills at was posted after the request landed, and nobody
/// can see any part of it before asking. Reporters therefore post about every slot (one
/// transaction for all their feeds).
pub const FRESH_SLOTS: u64 = 2;
/// How far from the median a submission may be and still count as agreeing, in bps of it.
pub const AGREE_BPS: u64 = 150;
pub const SEED_SUBMISSION: &[u8] = b"submission";

/// The slot of `key` among `REPORTERS`, if it holds one (empty slots never match: nobody can sign
/// for the default key).
pub fn reporter_index(key: &Pubkey) -> Option<u8> {
    if *key == Pubkey::default() {
        return None;
    }
    REPORTERS.iter().position(|k| k == key).map(|i| i as u8)
}

/// Reporter `index`'s submission account for a feed (same layout as the report account).
pub fn submission_address(feed: &[u8; 32], index: u8) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_SUBMISSION, feed, &[index]], &ROUTER_PROGRAM_ID)
}

/// One reporter's latest price: price (e6), publish time, the slot it was posted in, its seat.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Submission {
    pub price: u64,
    pub publish_time: i64,
    pub slot: u64,
    pub seat: u8,
}

/// The aggregate of fresh submissions: the median price, the oldest publish time among the
/// agreeing ones, their spread (the farthest from the median, in bps of it) and their count.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Aggregate {
    pub price: u64,
    pub publish_time: i64,
    pub spread_bps: u64,
    pub count: usize,
    /// One bit per seat whose price agreed (what the tally credits).
    pub agreeing: u8,
}

/// The median of `prices` (sorted in place); for an even count, the mean of the middle two.
pub fn median(prices: &mut [u64]) -> u64 {
    prices.sort_unstable();
    let n = prices.len();
    if n == 0 {
        0
    } else if n % 2 == 1 {
        prices[n / 2]
    } else {
        ((prices[n / 2 - 1] as u128 + prices[n / 2] as u128) / 2) as u64
    }
}

/// Aggregates `subs` at slot `now`: only submissions posted in the last `FRESH_SLOTS` slots count;
/// at least `quorum` of them must lie within `AGREE_BPS` of their median. `None` otherwise.
pub fn aggregate(subs: &[Submission], now: u64, quorum: usize) -> Option<Aggregate> {
    let fresh: Vec<Submission> = subs.iter().copied().filter(|s| s.price > 0 && s.slot.saturating_add(FRESH_SLOTS) >= now && s.slot <= now).collect();
    if fresh.len() < quorum.max(1) {
        return None;
    }
    let mut prices: Vec<u64> = fresh.iter().map(|s| s.price).collect();
    let m = median(&mut prices);
    if m == 0 {
        return None;
    }
    let gap = |p: u64| ((p as u128).abs_diff(m as u128) * 10_000 / m as u128) as u64;
    let agreeing: Vec<&Submission> = fresh.iter().filter(|s| gap(s.price) <= AGREE_BPS).collect();
    if agreeing.len() < quorum.max(1) {
        return None;
    }
    Some(Aggregate {
        price: m,
        publish_time: agreeing.iter().map(|s| s.publish_time).min().unwrap(),
        spread_bps: agreeing.iter().map(|s| gap(s.price)).max().unwrap(),
        count: agreeing.len(),
        agreeing: agreeing.iter().fold(0u8, |m, s| m | (1u8 << (s.seat & 7))),
    })
}

/// The tally of a feed (router-owned, `["tally", feed]`): how many times each seat's price was in
/// an accepted median, counted at most once per `CREDIT_EVERY_SLOTS` (so calling `AggregatePrice`
/// more often earns nothing), and who held the seat then. Vaults pay reporters from it (`workpool`).
pub const TALLY_MAGIC: u64 = u64::from_le_bytes(*b"PRTALLY1");
pub const SEED_TALLY: &[u8] = b"tally";
/// About once a minute at X1's 0.4 s slots.
pub const CREDIT_EVERY_SLOTS: u64 = 150;
pub const TALLY_SEATS: usize = 8;
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable, Debug)]
#[repr(C, packed)]
pub struct Tally {
    pub magic: u64,
    pub feed: [u8; 32],
    pub last_credit_slot: u64,
    /// Who held each seat when it was last credited; a new holder starts from 0.
    pub keys: [Pubkey; TALLY_SEATS],
    pub counts: [u64; TALLY_SEATS],
    pub bump: u8,
    pub _pad: [u8; 7],
}
pub const TALLY_LEN: usize = core::mem::size_of::<Tally>();
pub fn tally_address(feed: &[u8; 32]) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_TALLY, feed], &ROUTER_PROGRAM_ID)
}
/// Reads a feed's tally (router-owned, at its address).
pub fn read_tally(ai: &AccountInfo, feed: &[u8; 32]) -> Result<Tally, VaultError> {
    if *ai.owner != ROUTER_PROGRAM_ID || *ai.key != tally_address(feed).0 || ai.data_len() != TALLY_LEN {
        return Err(VaultError::BadOracle);
    }
    let d = ai.try_borrow_data().map_err(|_| VaultError::BadOracle)?;
    let t: Tally = bytemuck::pod_read_unaligned(&d);
    if t.magic != TALLY_MAGIC {
        return Err(VaultError::BadOracle);
    }
    Ok(t)
}

/// How long a queued request's target must have passed without a Pyth price before a reported
/// price may serve it (Solana builds).
pub const FALLBACK_SECS: i64 = 20;

pub const REPORT_MAGIC: u64 = 0x5052_4943_4552_5054; // "PRICERPT"
pub const SEED_REPORT: &[u8] = b"report";
/// magic u64, feed [32], price_e6 u64, publish_time i64, prev_publish_time i64, bump u8, index u8,
/// spread u16, count u8, pad 3,
/// then (since 2026-11-05) the slot it was posted in u64 and the slot of the post before u64.
/// An account written before then is `REPORT_LEN_V1` long; the next post extends it.
pub const REPORT_LEN: usize = 8 + 32 + 8 + 8 + 8 + 8 + 8 + 8;
pub const REPORT_LEN_V1: usize = 8 + 32 + 8 + 8 + 8 + 8;
/// A feed's report (not a submission) also keeps its last `HISTORY` medians, newest first
/// (since 2026-12-29): router time i64, price u64, spread in bps u64. A queued trade fills at the
/// first median at or after its target; with only the last one kept, anybody who set another
/// before that one was used made the trade's price unprovable, and the queue stood still.
/// As many as the slots a request may wait after its target (the router's `GRACE_SLOTS`), so even one
/// median a slot pushes none out in time.
pub const HISTORY: usize = 250;
pub const HISTORY_ENTRY: usize = 24;
pub const REPORT_LEN_HISTORY: usize = REPORT_LEN + HISTORY * HISTORY_ENTRY;
pub const REPORT_FEED_OFF: usize = 8;
pub const REPORT_PRICE_OFF: usize = 40;
pub const REPORT_PUBLISH_OFF: usize = 48;
pub const REPORT_PREV_OFF: usize = 56;
pub const REPORT_BUMP_OFF: usize = 64;
/// In a submission: the reporter's slot in `REPORTERS`. In a report: unused (0).
pub const REPORT_INDEX_OFF: usize = 65;
/// In a report: how far apart the agreeing reporters were (u16, bps of the price). 0 in an account
/// written before aggregation.
pub const REPORT_SPREAD_OFF: usize = 66;
/// In a report: how many reporters agreed.
pub const REPORT_COUNT_OFF: usize = 68;
pub const REPORT_SLOT_OFF: usize = 72;
pub const REPORT_PREV_SLOT_OFF: usize = 80;

/// The router's price account for a feed.
pub fn report_address(feed: &[u8; 32]) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_REPORT, feed], &ROUTER_PROGRAM_ID)
}

pub fn decode(data: &[u8]) -> Result<PriceUpdate, VaultError> {
    if !matches!(data.len(), REPORT_LEN | REPORT_LEN_V1 | REPORT_LEN_HISTORY) || data[..8] != REPORT_MAGIC.to_le_bytes() {
        return Err(VaultError::BadOracle);
    }
    let rd8 = |o: usize| <[u8; 8]>::try_from(&data[o..o + 8]).unwrap();
    let mut feed_id = [0u8; 32];
    feed_id.copy_from_slice(&data[REPORT_FEED_OFF..REPORT_FEED_OFF + 32]);
    let price = i64::try_from(u64::from_le_bytes(rd8(REPORT_PRICE_OFF))).map_err(|_| VaultError::BadOracle)?;
    // The reporters' spread is the price's confidence (read back by `conf_bps`).
    let spread = u16::from_le_bytes([data[REPORT_SPREAD_OFF], data[REPORT_SPREAD_OFF + 1]]) as u128;
    Ok(PriceUpdate {
        feed_id,
        price,
        conf: ((price.max(0) as u128 * spread) / 10_000) as u64,
        exponent: -6,
        publish_time: i64::from_le_bytes(rd8(REPORT_PUBLISH_OFF)),
        prev_publish_time: i64::from_le_bytes(rd8(REPORT_PREV_OFF)),
    })
}

/// The slot a report was posted in and the slot of the post before it (both 0 in an account
/// last written before posts recorded them).
pub fn posted_slots(data: &[u8]) -> (u64, u64) {
    if data.len() < REPORT_LEN {
        return (0, 0);
    }
    let rd8 = |o: usize| u64::from_le_bytes(<[u8; 8]>::try_from(&data[o..o + 8]).unwrap());
    (rd8(REPORT_SLOT_OFF), rd8(REPORT_PREV_SLOT_OFF))
}

/// Puts a median set at router time `at` at the head of a report's history.
pub fn remember(data: &mut [u8], at: i64, price: u64, spread_bps: u64) {
    if data.len() != REPORT_LEN_HISTORY {
        return;
    }
    data.copy_within(REPORT_LEN..REPORT_LEN_HISTORY - HISTORY_ENTRY, REPORT_LEN + HISTORY_ENTRY);
    data[REPORT_LEN..REPORT_LEN + 8].copy_from_slice(&at.to_le_bytes());
    data[REPORT_LEN + 8..REPORT_LEN + 16].copy_from_slice(&price.to_le_bytes());
    data[REPORT_LEN + 16..REPORT_LEN + 24].copy_from_slice(&spread_bps.to_le_bytes());
}
/// The first median set at or after `target`: its time, price and spread. `None` when the history
/// does not prove it is the first (it has to hold an earlier one too).
pub fn first_at_or_after(data: &[u8], target: i64) -> Option<(i64, u64, u64)> {
    if data.len() != REPORT_LEN_HISTORY {
        return None;
    }
    let rd8 = |o: usize| u64::from_le_bytes(<[u8; 8]>::try_from(&data[o..o + 8]).unwrap());
    let mut found = None;
    for i in 0..HISTORY {
        let o = REPORT_LEN + i * HISTORY_ENTRY;
        let at = rd8(o) as i64;
        if at == 0 {
            return None;
        }
        if at < target {
            return found;
        }
        found = Some((at, rd8(o + 8), rd8(o + 16)));
    }
    None
}

/// Reads the reported price for `feed` from the router's account for it.
pub fn read(ai: &AccountInfo, feed: &[u8; 32]) -> Result<PriceUpdate, VaultError> {
    if *ai.owner != ROUTER_PROGRAM_ID || *ai.key != report_address(feed).0 {
        return Err(VaultError::BadOracle);
    }
    let u = decode(&ai.try_borrow_data().map_err(|_| VaultError::BadOracle)?)?;
    if u.feed_id != *feed {
        return Err(VaultError::BadOracle);
    }
    Ok(u)
}

/// True when `ai` is a reported-price account rather than a Pyth update.
pub fn is_report(ai: &AccountInfo) -> bool {
    *ai.owner == ROUTER_PROGRAM_ID
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sub(price: u64, slot: u64) -> Submission {
        Submission { price, publish_time: slot as i64, slot, seat: (price % 7) as u8 }
    }

    #[test]
    fn median_odd_and_even() {
        assert_eq!(median(&mut [3, 1, 2]), 2);
        assert_eq!(median(&mut [4, 1, 3, 2]), 2);
        assert_eq!(median(&mut [10, 20]), 15);
        assert_eq!(median(&mut []), 0);
    }

    #[test]
    fn one_wrong_reporter_cannot_move_the_price() {
        // Five reporters, one far off: the median is the honest price and the outlier is left out.
        let s = [sub(100_000_000, 100), sub(100_050_000, 100), sub(99_950_000, 100), sub(100_020_000, 100), sub(150_000_000, 100)];
        let a = aggregate(&s, 100, 3).unwrap();
        assert_eq!(a.price, 100_020_000);
        assert_eq!(a.count, 4);
        assert!(a.spread_bps <= 10);
        // Two colluding of five still cannot: the median stays with the honest three.
        let s = [sub(100_000_000, 100), sub(100_010_000, 100), sub(99_990_000, 100), sub(130_000_000, 100), sub(130_000_000, 100)];
        assert_eq!(aggregate(&s, 100, 3).unwrap().price, 100_010_000);
    }

    #[test]
    fn needs_a_quorum_of_fresh_agreeing_reporters() {
        // Only two fresh: no price.
        let s = [sub(100_000_000, 100), sub(100_000_000, 100), sub(100_000_000, 100 - FRESH_SLOTS - 1)];
        assert_eq!(aggregate(&s, 100, 3), None);
        // Three fresh but scattered beyond AGREE_BPS: no price.
        let s = [sub(100_000_000, 100), sub(103_000_000, 100), sub(97_000_000, 100)];
        assert_eq!(aggregate(&s, 100, 3), None);
        // Three fresh and close: a price, from the oldest agreeing publish time.
        let s = [
            Submission { price: 100_000_000, publish_time: 7, slot: 99, seat: 0 },
            Submission { price: 100_100_000, publish_time: 100, slot: 100, seat: 2 },
            Submission { price: 99_900_000, publish_time: 98, slot: 100 - FRESH_SLOTS, seat: 4 },
            Submission { price: 120_000_000, publish_time: 100, slot: 100, seat: 5 },
        ];
        let a = aggregate(&s, 100, 3).unwrap();
        assert_eq!((a.price, a.publish_time, a.spread_bps, a.count), (100_050_000, 7, 14, 3));
        // The tally credits the agreeing seats only (not seat 5, 20% off).
        assert_eq!(a.agreeing, 0b1_0101);
        // A submission from a later slot than now (cannot happen on chain) does not count.
        let s = [sub(100_000_000, 100), sub(100_000_000, 100), sub(100_000_000, 101)];
        assert_eq!(aggregate(&s, 100, 3), None);
    }

    #[test]
    fn empty_slots_never_match() {
        assert_eq!(reporter_index(&Pubkey::default()), None);
        assert_eq!(reporter_index(&REPORTERS[0]), Some(0));
    }

    #[test]
    fn the_first_median_after_a_target_is_found_in_the_history() {
        let mut d = vec![0u8; REPORT_LEN_HISTORY];
        for at in [10i64, 12, 13, 17] {
            remember(&mut d, at, at as u64 * 100, 1);
        }
        assert_eq!(first_at_or_after(&d, 12), Some((12, 1_200, 1)));
        assert_eq!(first_at_or_after(&d, 14), Some((17, 1_700, 1)));
        assert_eq!(first_at_or_after(&d, 18), None, "not set yet");
        assert_eq!(first_at_or_after(&d, 9), None, "no proof that 10 was the first");
        for at in 18..18 + HISTORY as i64 {
            remember(&mut d, at, 1, 1);
        }
        assert_eq!(first_at_or_after(&d, 17), None, "gone from the history");
        assert_eq!(first_at_or_after(&d, 20), Some((20, 1, 1)));
    }
}
