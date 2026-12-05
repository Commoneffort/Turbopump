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

/// The reporter slots. A slot holding the default key (the system program's id, which nobody can
/// sign for) is empty. Deployments (the `devnet` feature; an X1 deployment is `devnet,x1`): slot 0
/// is the team's original reporter key, slot 1 the team's original witness key, slots 2 to 4 are
/// for outside operators. Test builds use the ed25519 keys of seeds `[42; 32]` to `[46; 32]`.
#[cfg(feature = "devnet")]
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
/// How many reporters must agree. X1 deployments: 2 while only the team's two keys exist (the same
/// trust as the reporter plus witness before); raise to 3 when outside operators hold slots 2 to 4.
/// Test builds use 3 of 5, the intended setting.
#[cfg(all(feature = "devnet", feature = "x1"))]
pub const QUORUM: usize = 2;
/// (A Solana deployment, where reported prices only rescue requests Pyth has not served, keeps the
/// single reporter it had.)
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

/// One reporter's latest price: price (e6), publish time, the slot it was posted in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Submission {
    pub price: u64,
    pub publish_time: i64,
    pub slot: u64,
}

/// The aggregate of fresh submissions: the median price, the oldest publish time among the
/// agreeing ones, their spread (the farthest from the median, in bps of it) and their count.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Aggregate {
    pub price: u64,
    pub publish_time: i64,
    pub spread_bps: u64,
    pub count: usize,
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
    })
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
    if (data.len() != REPORT_LEN && data.len() != REPORT_LEN_V1) || data[..8] != REPORT_MAGIC.to_le_bytes() {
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
    if data.len() != REPORT_LEN {
        return (0, 0);
    }
    let rd8 = |o: usize| u64::from_le_bytes(<[u8; 8]>::try_from(&data[o..o + 8]).unwrap());
    (rd8(REPORT_SLOT_OFF), rd8(REPORT_PREV_SLOT_OFF))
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
        Submission { price, publish_time: slot as i64, slot }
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
        let s = [Submission { price: 100_000_000, publish_time: 7, slot: 99 }, sub(100_100_000, 100), sub(99_900_000, 100 - FRESH_SLOTS)];
        let a = aggregate(&s, 100, 3).unwrap();
        assert_eq!((a.price, a.publish_time, a.spread_bps, a.count), (100_000_000, 7, 10, 3));
        // A submission from a later slot than now (cannot happen on chain) does not count.
        let s = [sub(100_000_000, 100), sub(100_000_000, 100), sub(100_000_000, 101)];
        assert_eq!(aggregate(&s, 100, 3), None);
    }

    #[test]
    fn empty_slots_never_match() {
        assert_eq!(reporter_index(&Pubkey::default()), None);
        assert_eq!(reporter_index(&REPORTERS[0]), Some(0));
    }
}
