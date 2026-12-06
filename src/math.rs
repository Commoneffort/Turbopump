//! Share pricing and matcher pricing. Pure functions, no Solana types, fully unit-tested.
//!
//! Every rounding step goes against the party acting (the depositor, the withdrawer or the
//! taker), so the remaining holders can never be diluted by rounding.

use crate::error::VaultError;

/// Virtual shares and assets (the OpenZeppelin ERC-4626 offset). They make the first-depositor
/// "donation inflation" attack cost more than it can steal, and keep prices defined at zero.
pub const VIRTUAL_SHARES: u128 = 1_000;
pub const VIRTUAL_ASSETS: u128 = 1;
pub const BPS: u128 = 10_000;

/// Assets paid for burning `shares`, priced at `nav` over `supply`. Rounded down and never more
/// than `nav`.
pub fn assets_for_shares(shares: u64, nav: u64, supply: u64) -> Result<u64, VaultError> {
    if shares > supply {
        return Err(VaultError::Overflow);
    }
    let num = (shares as u128)
        .checked_mul(nav as u128 + VIRTUAL_ASSETS)
        .ok_or(VaultError::Overflow)?;
    let out = num / (supply as u128 + VIRTUAL_SHARES);
    Ok(core::cmp::min(out, nav as u128) as u64)
}

/// Shares minted for depositing `assets`, priced at `nav` over `supply`. Rounded down.
/// Returns `None` when the result would not fit in a u64 supply: the caller refunds instead.
pub fn shares_for_assets(assets: u64, nav: u64, supply: u64) -> Option<u64> {
    let num = (assets as u128).checked_mul(supply as u128 + VIRTUAL_SHARES)?;
    let out = num / (nav as u128 + VIRTUAL_ASSETS);
    let out = u64::try_from(out).ok()?;
    out.checked_add(supply)?;
    Some(out)
}

/// Pro-rata share of `total` for `part` out of `whole`, rounded down.
pub fn pro_rata(part: u64, total: u64, whole: u64) -> Result<u64, VaultError> {
    if whole == 0 {
        return Ok(0);
    }
    if part > whole {
        return Err(VaultError::Overflow);
    }
    Ok(((part as u128 * total as u128) / whole as u128) as u64)
}

/// Execution price quoted to a taker: above the oracle when the taker buys, below when it sells,
/// always rounded against the taker. `spread_bps` must be below 10,000.
pub fn quote_price(oracle_e6: u64, taker_buys: bool, spread_bps: u16) -> Result<u64, VaultError> {
    let s = spread_bps as u128;
    if s >= BPS || oracle_e6 == 0 {
        return Err(VaultError::InvalidParams);
    }
    let o = oracle_e6 as u128;
    let p = if taker_buys {
        (o * (BPS + s)).div_ceil(BPS)
    } else {
        (o * (BPS - s)) / BPS
    };
    if p == 0 {
        return Err(VaultError::InvalidParams);
    }
    u64::try_from(p).map_err(|_| VaultError::Overflow)
}

/// How much of a taker request the vault fills, as a non-negative size.
///
/// `inventory` is the vault's position (positive = long). `lp_delta_sign` is the direction the
/// fill moves the vault: +1 when the taker sells (the vault buys), -1 when the taker buys.
/// In reduce-only mode only fills that move the inventory toward zero, without crossing it, are
/// allowed. Otherwise the resulting inventory is kept within `max_inventory_abs`.
///
/// The per-fill cap limits how much new exposure one fill can add. The part of a fill that
/// brings the inventory back toward zero takes risk off the vault and is not capped, so a
/// trader can always close a whole position against the vault in one fill.
pub fn allowed_fill(
    requested_abs: u128,
    max_fill_abs: u128,
    inventory: i128,
    lp_delta_sign: i8,
    max_inventory_abs: u128,
    reduce_only: bool,
) -> u128 {
    let inv_abs = inventory.unsigned_abs();
    let reducing = inventory != 0 && (inventory > 0) != (lp_delta_sign > 0);
    let closes = if reducing { core::cmp::min(requested_abs, inv_abs) } else { 0 };
    if reduce_only {
        return closes;
    }
    // What is left after the closing part opens exposure: up to the per-fill cap, and to the
    // room before the position cap on the side the fill moves toward.
    let room = if reducing { max_inventory_abs } else { max_inventory_abs.saturating_sub(inv_abs) };
    closes + core::cmp::min(core::cmp::min(requested_abs - closes, max_fill_abs), room)
}

/// The two limits a fill is held to (`allowed_fill`'s `max_fill_abs` and `max_inventory_abs`),
/// in position units, for a vault worth `nav` at `price_e6`, on a feed whose tier allows a
/// position of `position_bps` and a fill of `fill_bps` of `nav` in notional:
/// - an ordinary trade may only use `feeds::TRADE_ROOM_BPS` of the position limit; a trade that
///   closes the trader's own position (liquidations too) may use all of it;
/// - a fill that adds to the vault's position gets less the fuller the vault already is.
pub fn fill_caps(nav: u64, position_bps: u16, fill_bps: u16, price_e6: u64, inventory: i128, lp_delta_sign: i8, closing: bool) -> (u128, u128) {
    let full = nav_cap(nav, position_bps, price_e6);
    let limit = if closing { full } else { full * crate::feeds::TRADE_ROOM_BPS / BPS };
    let mut max_fill = nav_cap(nav, fill_bps, price_e6);
    let grows = inventory == 0 || (inventory > 0) == (lp_delta_sign > 0);
    if grows && full > 0 {
        let left = full.saturating_sub(inventory.unsigned_abs()) * BPS / full;
        max_fill = max_fill * core::cmp::max(left, crate::feeds::MIN_FILL_BPS) / BPS;
    }
    (max_fill, limit)
}

/// A size cap (in position units) worth `bps` of `nav` in notional at `price_e6`:
/// `nav * bps / 10_000` collateral atoms, divided by atoms per unit. Rounded down.
/// The lean holding fee (2026-12-06): the router's v16 `carry` rate, paid as the engine's funding
/// (a K shift: the crowded side pays the other, chiefly the vault). The rate at the vault's whole
/// position limit: 0.01% of the position's value an hour (e12 per second).
pub const HOLD_MAX_E12: u128 = 27_778;
/// Below this share (bps) of the vault's limit, nobody pays.
pub const HOLD_FREE_BPS: u128 = 1_000;
/// Extra spread (bps) on the part of a trade that makes the vault's position bigger.
pub const SIDE_FEE_BPS: u16 = 5;
/// Slot length assumed for funding time (ms): X1 and Solana target 400.
pub const FUNDING_SLOT_MS: u128 = 400;
/// Longest stretch funded in one push (s): a market quiet longer pays only this much.
pub const FUNDING_MAX_SECS: u128 = 3_600;

/// Funding for one push of a lean market: `(sign, amount)` in the engine's terms (sign 0: longs
/// pay; amount: e6 of price per unit of position). `inventory`: the vault's position (+ long);
/// `limit`: its position limit (units); `slots`: since the market's last push; `room`: what the
/// engine's step clamp leaves after this push's price move (funding beyond it is dropped).
pub fn lean_funding(inventory: i128, limit: u128, price_e6: u64, slots: u64, room: u64) -> (u8, u64) {
    if inventory == 0 || limit == 0 || room == 0 {
        return (0, 0);
    }
    let used = (inventory.unsigned_abs().saturating_mul(BPS) / limit).min(BPS);
    if used <= HOLD_FREE_BPS {
        return (0, 0);
    }
    let rate = HOLD_MAX_E12 * (used - HOLD_FREE_BPS) / (BPS - HOLD_FREE_BPS);
    let ms = (slots as u128 * FUNDING_SLOT_MS).min(FUNDING_MAX_SECS * 1_000);
    // e6 price x e12-per-second rate x ms: / 1e12 (rate) / 1e3 (ms).
    let amount = (price_e6 as u128).saturating_mul(rate).saturating_mul(ms) / 1_000_000_000_000_000;
    // The vault short: traders are net long, and longs pay (sign 0).
    (if inventory < 0 { 0 } else { 1 }, amount.min(room as u128) as u64)
}

pub fn nav_cap(nav: u64, bps: u16, price_e6: u64) -> u128 {
    if price_e6 == 0 {
        return 0;
    }
    let notional = (nav as u128) * (bps as u128) / BPS;
    notional.saturating_mul(POS_SCALE) / price_e6 as u128
}

/// The highest risk dial the router may arm a fill with. The dial (1 = normal) divides the
/// vault's room for new exposure and multiplies the margin a trader needs to open; the router
/// raises it while its price sources disagree and in the last hours before a stock market closes.
pub const MAX_DIAL: u8 = 4;

/// `bps` with the risk dial applied (0 and 1 leave it as is).
pub fn dialed(bps: u16, dial: u8) -> u16 {
    if dial <= 1 { bps } else { bps / dial.min(MAX_DIAL) as u16 }
}

/// Percolator's position scale: one whole unit of the asset.
pub const POS_SCALE: u128 = 1_000_000;

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn dial_divides_room() {
        assert_eq!(dialed(30_000, 0), 30_000);
        assert_eq!(dialed(30_000, 1), 30_000);
        assert_eq!(dialed(30_000, 2), 15_000);
        assert_eq!(dialed(30_000, 4), 7_500);
        assert_eq!(dialed(30_000, 9), 7_500);
    }

    #[test]
    fn first_deposit_and_exit_round_trip() {
        let minted = shares_for_assets(1_000_000, 0, 0).unwrap();
        assert_eq!(minted, 1_000_000_000);
        let back = assets_for_shares(minted, 1_000_000, minted).unwrap();
        assert!(back <= 1_000_000 && back >= 999_999);
    }

    #[test]
    fn donation_attack_is_unprofitable() {
        // Attacker deposits 1 atom, then donates D to inflate the price; a victim deposits V.
        let attacker_shares = shares_for_assets(1, 0, 0).unwrap();
        let donation = 1_000_000u64;
        let nav = 1 + donation;
        let victim = 500_000u64;
        let victim_shares = shares_for_assets(victim, nav, attacker_shares).unwrap();
        assert!(victim_shares > 0);
        let supply = attacker_shares + victim_shares;
        let nav2 = nav + victim;
        let attacker_out = assets_for_shares(attacker_shares, nav2, supply).unwrap();
        assert!(attacker_out < 1 + donation, "attacker must lose on the donation");
    }

    #[test]
    fn quotes_round_against_taker() {
        assert_eq!(quote_price(1_000_000, true, 50).unwrap(), 1_005_000);
        assert_eq!(quote_price(1_000_000, false, 50).unwrap(), 995_000);
        assert_eq!(quote_price(3, true, 1).unwrap(), 4);
        assert_eq!(quote_price(3, false, 1).unwrap(), 2);
        assert!(quote_price(1, false, 5_000).is_err());
        assert!(quote_price(1_000_000, true, 10_000).is_err());
    }

    #[test]
    fn nav_caps_scale_with_the_vault() {
        // $1,000 of NAV (6 decimals) at $100 per unit: 3x NAV = $3,000 = 30 units.
        assert_eq!(nav_cap(1_000_000_000, 30_000, 100_000_000), 30 * POS_SCALE);
        assert_eq!(nav_cap(0, 30_000, 100_000_000), 0, "an empty vault quotes nothing");
        assert_eq!(nav_cap(1_000_000_000, 0, 100_000_000), 0);
    }

    #[test]
    fn fills_respect_caps_and_reduce_only() {
        // Flat vault, cap 100, taker buys 150 (vault sells): clamp to cap.
        assert_eq!(allowed_fill(150, 1_000, 0, -1, 100, false), 100);
        // Vault long 80, taker buys 500 (vault sells, reducing): room is 80 + 100.
        assert_eq!(allowed_fill(500, 1_000, 80, -1, 100, false), 180);
        // Reduce-only never crosses zero and never grows.
        assert_eq!(allowed_fill(500, 1_000, 80, -1, 100, true), 80);
        assert_eq!(allowed_fill(500, 1_000, 80, 1, 100, true), 0);
        assert_eq!(allowed_fill(500, 1_000, 0, 1, 100, true), 0);
        // Per-fill cap.
        assert_eq!(allowed_fill(500, 30, 0, 1, 100, false), 30);
        // The cap is on new exposure only: closing the vault's whole position is one fill, and
        // only what crosses zero is capped.
        assert_eq!(allowed_fill(80, 30, 80, -1, 100, false), 80);
        assert_eq!(allowed_fill(500, 30, 80, -1, 100, false), 110);
        assert_eq!(allowed_fill(500, 30, 80, -1, 100, true), 80);
        assert_eq!(allowed_fill(500, 30, -80, 1, 100, true), 80);
    }

    #[test]
    fn fill_caps_by_tier_room_and_crowding() {
        use crate::feeds::{fill_nav_bps, position_nav_bps, TIER_DEFAULT, TIER_MAJOR, TIER_STOCK};
        let (nav, price) = (10_000_000u64, 1_000_000u64); // 10 USDC at 1.00
        let d = |inv: i128, sign: i8, closing: bool| fill_caps(nav, position_nav_bps(TIER_DEFAULT), fill_nav_bps(TIER_DEFAULT), price, inv, sign, closing);
        // Default tier, flat: 2.5 units a fill, ordinary trades up to 8 of the 10-unit limit.
        assert_eq!(d(0, 1, false), (2_500_000, 8_000_000));
        // A trade that closes a trader's position (a liquidation) may use the whole limit.
        assert_eq!(d(0, 1, true).1, 10_000_000);
        // Half full on the side the fill grows: half the per-fill cap.
        assert_eq!(d(5_000_000, 1, false).0, 1_250_000);
        // Never under a tenth of it, however full.
        assert_eq!(d(9_900_000, 1, false).0, 250_000);
        // A fill that shrinks the vault's position is not scaled.
        assert_eq!(d(5_000_000, -1, false).0, 2_500_000);
        // Majors keep 2x and 0.5x; stocks get the default's.
        assert_eq!(fill_caps(nav, position_nav_bps(TIER_MAJOR), fill_nav_bps(TIER_MAJOR), price, 0, 1, true), (5_000_000, 20_000_000));
        assert_eq!(position_nav_bps(TIER_STOCK), position_nav_bps(TIER_DEFAULT));
    }

    proptest! {
        #[test]
        fn withdraw_never_exceeds_nav(shares in 0u64.., nav in 0u64.., supply in 0u64..) {
            prop_assume!(shares <= supply);
            let out = assets_for_shares(shares, nav, supply).unwrap();
            prop_assert!(out <= nav);
        }

        #[test]
        fn deposit_then_withdraw_never_profits(
            d in 1u64..1_000_000_000_000, nav in 0u64..1_000_000_000_000, supply in 0u64..1_000_000_000_000
        ) {
            if let Some(m) = shares_for_assets(d, nav, supply) {
                let out = assets_for_shares(m, nav + d, supply + m).unwrap();
                prop_assert!(out <= d);
            }
        }

        #[test]
        fn incumbents_never_diluted_by_deposit(
            d in 1u64..1_000_000_000_000, nav in 1u64..1_000_000_000_000, supply in 1u64..1_000_000_000_000
        ) {
            // Value per share (with offsets) must not fall when a deposit is minted.
            if let Some(m) = shares_for_assets(d, nav, supply) {
                let before = (nav as u128 + VIRTUAL_ASSETS) * (supply as u128 + m as u128 + VIRTUAL_SHARES);
                let after = (nav as u128 + d as u128 + VIRTUAL_ASSETS) * (supply as u128 + VIRTUAL_SHARES);
                prop_assert!(after >= before);
            }
        }

        #[test]
        fn fill_never_breaks_inventory_cap(
            req in 0u128..1u128 << 80, maxf in 0u128..1u128 << 80, inv in -(1i128 << 70)..(1i128 << 70),
            buy in any::<bool>(), cap in 0u128..1u128 << 70, ro in any::<bool>()
        ) {
            let sign: i8 = if buy { 1 } else { -1 };
            let f = allowed_fill(req, maxf, inv, sign, cap, ro);
            // The per-fill cap applies to what a fill opens, not to what it closes.
            let reducing = inv != 0 && (inv > 0) != (sign > 0);
            let closes = if reducing { req.min(inv.unsigned_abs()) } else { 0 };
            prop_assert!(f <= req && f <= closes + maxf);
            let new = inv + sign as i128 * f as i128;
            if ro {
                prop_assert!(new.unsigned_abs() <= inv.unsigned_abs());
                prop_assert!(new == 0 || new.signum() == inv.signum());
            } else if inv.unsigned_abs() <= cap {
                prop_assert!(new.unsigned_abs() <= cap);
            } else {
                prop_assert!(new.unsigned_abs() <= inv.unsigned_abs() || new.unsigned_abs() <= cap);
            }
        }
    }
}
