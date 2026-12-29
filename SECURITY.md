# Security model

For Turbopump on Percolator's Lean v2 engine, which is all that runs on X1 testnet and Solana devnet since 2026-12-28. The v16 model and its reviews are kept in [docs/history/SECURITY-v16.md](docs/history/SECURITY-v16.md).

**No outside audit.** An AI review of the programs, the bots and the site was done on 2026-12-29 and what it found was fixed the same day (regression tests in `lean-tests/`). No independent auditor has looked at these programs or the engine. Test funds only.

## Trust

| Party | Can | Cannot |
|---|---|---|
| Traders | Queue trades, take a maker's quote, approve a trading key, move margin in, and out to their own wallet | Trade with a vault at a price they know; cancel a queued trade; withdraw while one is queued |
| Trading key (`router/src/session.rs`) | Trade for the wallet that approved it, on one dex, within its expiry (the page asks for 1 day; the program allows at most 30), size, daily and quote-band limits; close without limit; end itself | Place standing orders, withdraw, deposit, copy, set a profile, or act for another wallet |
| Makers (`src/processor/lean_maker.rs`) | Sign prices for one account, size and last slot, against their own portfolio | Quote more than 1% from the mark, or further ahead than 150 slots; have a quote used twice; open an account on a market that is not one of our vaults' |
| Keepers (anyone) | Take the median, fill, expire, trigger orders, copies and shields, roll epochs, harvest, top up, liquidate, close traders against a vault that has waited out the grace to pay its leavers | Choose a price, a size or a destination |
| Liquidation shield (`router/src/shield.rs`) | Move steps of the wallet's approved USDC into that wallet's own main account while it is near its maintenance margin | Move it anywhere else, past the approved total, or while the account is healthy |
| Fee sponsor (X1, `app/api/relay.ts`) | Send 0.1 XNT to an approved trading key holding under 0.02 XNT, 3 times a day per wallet | Sign anything but the transfer it builds itself |
| Depositors | Queue deposits and withdrawals, claim | Affect other depositors' prices |
| Market opener | Pick the feed; claim 5% of the harvested fees left after the buffer's part | Change a parameter, move funds, pause |
| Price reporters | Post their own price; vote on the reporter set | Set the median alone where the quorum is above one |
| Upgrade keys (ours) | Replace the vault, router and engine programs | |

A Lean market has no admin. Its price authority and its fee recipient are addresses of the vault program, fixed at creation. Its insurance and bad-debt buffer have no withdraw authority, and `max_front_bps` is 0: money in them can only pay losses.

## Front-running

- **Queued trades.** The target is set when the request lands: `max(now, the mark's time) + delay`, rounded up to the grid (X1: 3 slots, doubled at each step of the risk dial, 2-slot grid; Solana: 4 s, 2 s grid). The trade fills at the first median published at or after it, whoever sets others meanwhile: the report keeps the last 250, as many as the slots a request may wait. Nobody could know that price when they sent the trade.
- **No choice after the fact.** A request cannot be cancelled, the account cannot withdraw while it waits, or take a maker's quote, and the deposit is kept if it expires after its price became the mark.
- **No censorship.** Anyone can fill, the trader included, and who fills does not change the price.
- **No other way in.** The vault trades only through `LeanTrade`, which needs the router's signature.
- **Vault settlement.** An epoch of a vault with a position open is priced the same way, after new deposits and withdrawals are frozen.
- **Maker quotes** fill at once, never against the vault. The price was fixed by the maker for one account, so nobody else can use it. The risk that the market moves during the quote's life is the maker's.
- **Liquidation, growing a position and withdrawing** refuse a price more than 900 slots old, so nobody can act on a stale one. Anyone can refresh a price older than 150 slots (`LeanHeartbeat`) in the same transaction.
- **Liquidation** hands the vault a new position only while the mark is within 0.05% of the reporters' current median (or better for the vault). While the mark is still stepping toward a new price it only shrinks what the vault holds.

## What the tests check

`lean-tests/` runs both programs against the pinned engine binary:

- every engine account offset and instruction encoding we use;
- the flows of a vault (deposit, trade, roll, harvest, top-up, leaving, liquidation) and of the router (requests, fills, quotes, orders, copies, records, shield, isolated accounts);
- random sequences of actions, with the money counted after every call (`fuzz.rs`).

On X1, hourly live drills and a watchdog cover the deployed programs. The watchdog also checks that the Lean dex holds the tokens its accounts are worth.

## Leaving a vault

- A vault that cannot pay its leavers only takes trades that shrink its position. After 6 more epochs anyone can close the traders on the other side of it, at the current price and without a spread (`LeanUnwind`). A position whose other side is a maker's cannot be closed for the maker, but any trader, new ones included, may take it over from the vault meanwhile.
- A market that ended (wound down, resolved, even closed) does not hold its depositors' money: the vault pays out without it. Its feed cannot be reopened on the same dex.

## Known limits

- **Upgrade keys.** We can still replace the programs on both networks. Before mainnet they must go behind several signers and a public delay, or be given up.
- **Reporters.** All of them are run by us today. X1 has 5 seats and needs 3 within 1.5% of the median; Solana devnet has 2 seats and needs 1, so there one key can set the price.
- **Liveness.** Without a keeper nothing fills, triggers or is liquidated. Without reporters there is no price; after 216,000 slots anyone can wind the market down at its last price.
- **Partial fills.** The router cuts a queued trade to the room the vault has. The page shows that room and warns when an order is over it.
- **Bad debt.** A loss an account cannot pay comes out of the market's buffer. A loss that empties the buffer winds the market down.
- **Directional risk.** The vault is the other side of every queued trade. If traders win overall, depositors lose. At its full 2× limit a 30% move costs a BTC or ETH vault 60% of its value.
- **One maker** on X1, run by us; none on devnet.
- **Browser keys.** Code running in the page could use the trading key within its limits, or the test wallet without a popup. Neither is for real funds. A test wallet locked with a short PIN can be guessed by someone who copies the browser's storage.
- **Test-network limits.** The fee sponsor counts per wallet and also checks the chain; faucet limits are kept per server instance. The mainnet rule (sponsored gas as a debt repaid at withdrawal) is not built on Lean.

## Reporting a problem

Open an issue at https://github.com/Commoneffort/Turbopump/issues. For something that could cost users money, please leave out the exploit details and ask for a private contact.
