# Speed work: where we leave upstream, and how to go back

> **History.** Kept as a record. It describes Percolator v16, retired on both test networks on 2026-12-28; trading now runs on the Lean v2 engine ([README](../README.md)).

**Status: built on 2026-11-05 on branch `speed/2026-11` (all three repositories) and live on X1
testnet since 2026-11-06, with the maker, five markets and one-click trading; see "Where it
stands" at the end.**

> **Flag.** This work moves Turbopump away from upstream Percolator. The router and executor
> changes are ours alone, as before. The engine change (part 3) edits Percolator's own
> settlement rules in our fork, which upstream does not have. After it ships, every upstream
> engine merge has to be redone on top of it. If the new version is not satisfactory, roll back
> to the tagged version below.

## The version to go back to

Everything that was live on X1 testnet and Solana devnet on 2026-11-05, before this work, is
tagged `pre-speed-fork-2026-11-05`:

| Repository | Tag points at | What it is |
|---|---|---|
| `percolator-vault` (Turbopump) | `86d414f7` | vault + router (dc11a1ac code), executor with the 0.4 s held price, docs |
| `percolator-prog` | `5e191084` | the Percolator program build that is live |
| `percolator` (engine) | `84fabf9` | branch `merge/2026-11-03-compat`, pinned by the program |

The deployed binaries are copied in `~/percolator/backups/pre-speed-fork-2026-11-05/`:
`{router,vault,engine}.{x1,devnet}.so` (as dumped from chain on 2026-11-05).

### Rolling back

1. Programs: upload the saved binaries over the new ones, for example:
   `PERCOLATOR_SO=~/percolator/backups/pre-speed-fork-2026-11-05/engine.x1.so deploy/upgrade-program.sh engine x1`.
   For the router and vault, check out the tag, run `deploy/release-check.sh`, then
   `deploy/upgrade-program.sh router x1` (and `devnet`). The release gate rebuilds the same bytes.
2. Services: check out the tag in `percolator-vault` and restart the executors, witness and
   price services.
3. Let the request queue empty before switching versions. A request queued under one
   version's time rules should not be filled under the other's. The router refuses to mix them
   (see "Slot time" below), so a leftover request only waits and then expires.

## What changes

| Part | Where | Leaves upstream? | Expected effect |
|---|---|---|---|
| 1. Slot time on X1 | router + executor | no (ours only) | delay counted in slots (~0.35 s each), not the lagging chain clock |
| 2. Price posted at the target slot | executor | no | no waiting for a quiet price service, no 0.4 s hold |
| 3. One-transaction fills | **engine fork** | **yes** | a fill settles only the trader and the vault, not every position on the market |
| 4. Delay that follows the market | router (risk dial) | no | short delay in calm markets, longer when prices move fast |
| 5. Instant lane (signed maker quotes) | router + maker program | no | ~0.4 s fills for quoted sizes, once there are makers |

Measured before starting (2026-11-05): fills took ~5 s on X1. Someone who sees the price first
can gain about 1 bps per trade at any horizon up to 4 s (worst 1 in 100: 2.7 bps at 0.8 s), while a
round trip pays 10 bps in fees. The delay therefore only needs to cover the time it takes our
price to reach the chain, not 4 seconds.

## Scale

Today every price move marks every open position on the market as out of date, and nobody
can open a position until all of them are updated: the work per round grows with the number of
open positions (~150 updates per second per market account at most). Part 3 removes that: a
fill touches two accounts whatever the number of holders. The other limit is the market
account itself: every fill writes it, and a chain caps the compute one account can use per
block, so one market account tops out at a few hundred fills per second. Beyond that, an asset
needs several markets (several vaults), which the executor already serves in parallel.

## Where it stands

| Part | State |
|---|---|
| 1. Slot time on X1 | built and tested (router X1 build: `SLOT_TIME`, `DELAY_SLOTS` 3, `BATCH_SLOTS` 2, `GRACE_SLOTS` 250; posted prices carry their post slot) |
| 2. Price at the target slot | built (executor posts the latest price one slot before the target, `POST_LEAD_SLOTS`) |
| 3. Lazy settlement | built and tested: engine `execute_trade_with_fee_cohort_tolerant_not_atomic`, program matcher flag `FLAG_COHORT_TOLERANT`, vault `ARMED_COHORT_TOLERANT`, router `lazy.rs` (`PriceRange`, tag 36), executor `LAZY_FILLS` |
| 4. Delay follows the market | built: the delay doubles per risk-dial step, and price speed (`risk::speed_bps`) raises the dial |
| 5. Instant lane | built: maker quotes (see below) |

Built too: price, mark move and the first fill in one transaction (~580k compute units) when few
trades wait. Not built: a ring of recent prices so that any executor can fill on X1.

Rollout: `deploy/speed-rollout.sh` (X1, in the order below). Rollback: `deploy/speed-rollback.sh`
(router first, then the services' code back to the tag, then vault and engine, from the saved
binaries; `PROGRAM_SO` in `deploy/upgrade-program.sh` uploads a saved release).

Upgrading: services detect slot time from the router's own values, so they run unchanged
before and after the router upgrade. Upgrade order: engine, vault, router; restart the
executors on the new code first. Old marks and requests (unix seconds) are recognised: an old
mark counts as long ago, an old request expires by the clock (`tests/x1.rs`).

Measured (load drill on a local chain, 60 accounts holding positions, the same trades each run;
median seconds from sending a trade to its result, 90th percentile in brackets):

| Trades a second | Before | Slot time only | Everything (adaptive) |
|---|---|---|---|
| 1 | 5.5 | 3.2 | 1.9 (2.3) |
| 6 | 5.1 | 3.2 | 2.8 (4.0) |
| 12 | 5.5 (5.6 fills/s) | 3.8 (7.8 fills/s) | 3.5 (4.3) (7.4 fills/s) |

Accounts re-valued over the whole drill: 1,270 before, 247 with lazy settlement. Lazy fills on
their own were slower than the old way for a burst of trades on a market few accounts hold, so the
executor picks per round: lazily while at most `LAZY_BUSY` (3) trades wait or more than
`LAZY_HOLDERS` (200) accounts hold positions, the old way otherwise.

Limits with 400 accounts holding positions (load drill, three markets, trades sent for 8 s;
median wait, fills a second, trades turned away):

| Trades a second | Before the queue and executor work | After |
|---|---|---|
| 6 | 3.8 s | 3.5 s |
| 12 | 5.2 s, 8.1/s | 4.6 s, 7.3/s |
| 25 | 5.1 s, 10.6/s, 63 of 200 turned away | 5.2 s, 15.7/s, none turned away |
| 50 | 5.5 s, 12.6/s, 232 of 400 turned away | 7.1 s, 13.6/s, 25 of 400 turned away |

What changed for it: a queue of 128 requests per market instead of 28 (`GrowBook`, router tag 37,
grows a live book in place); the book names each queued request, so the executor reads exactly
those instead of searching all the router's accounts (that search took 2.2 s with 400 traders);
an address lookup table, so a transaction holds more fills; a transaction too large to encode is
split instead of stopping the pass. Tried and first left off: lazy fills side by side on one market
(`LAZY_PARALLEL`), slower because each one's catch-up crank failed once another had caught the
asset up. Fixed since (commit b1ca74d9): the router's fill brings the trader's and the vault's
accounts and the asset to the current slot itself, cranking only what has work, so the executor
sends lazy fills without cranks, `LAZY_PARALLEL` (6) at a time per market. What limits it now: on one market the lazy fills of stale traders go one after the
other (about 2 a second a market when every trader is out of date), so above about 15 fills a
second the queues fill. Both next steps named here were then built: the self-catching-up fill (above) and more markets
per asset (five on X1, below).

Checks: Percolator program suite on the fork: 272 failures, the same 272 as on the deployed build
(upstream's stale tests), after registering the new engine call in the INV-088 roster;
Turbopump suite (both builds) passes; engine suite passes plus three new tests; the
forked program replays a copy of live X1 (`issues/replay-2026-11-05`) identically to the
deployed one.

## Instant lane: maker quotes (2026-11-06)

A maker signs a quote for one trading account (size, price, last slot); the taker's transaction
carries the signature (an Ed25519 verification) and the router's `TakeQuote` (tag 38) fills it in
the same transaction against the maker's own Percolator portfolio, at the quoted price.

**The quote is the price paid (engine fork, 2026-11-07).** Percolator v16 uses a trade's price only
to size its fee (`exec_price is used by the engine only as fee notional`): until this change a quoted
trade filled at Percolator's price (checked 2026-11-06: a round trip bought 0.9% above and sold
0.9% below changed the trader's equity by 0), so a maker's spread earned nothing and a stale mark
could be used against the maker. Now the maker's matcher returns `FLAG_AT_PRICE` (percolator-prog
`matcher_abi`, 1 << 23) and the engine's `execute_trade_with_fee_*_at_price_not_atomic` settles
`size × (quote − effective price)` in principal from one account to the other right after the fee
(`settle_trade_price_difference_not_atomic`): `c_tot`, the vault and insurance unchanged, refused
if the payer does not hold it. Tests: engine `fork_trade_at_price_*` (3), `tests/x1.rs`
`a_quote_is_the_price_paid` (the round trip now costs the taker 1.8%, exactly what the maker gets).
A trading key's quotes must be within its session's band (default 0.5%), since a quote now moves
money. The vault program registers
makers (`OpenMaker`, tag 44) and prices a maker's trade only as the router armed it
(`ArmQuote`, tag 45). Quotes are good once (a window of 4,096 ids), for at most 150 slots, within
1% of Percolator's price, and the taker is held to the router's margin, fees, close-only and
isolation rules. No engine change: makers are ordinary Percolator LP portfolios.

Our maker: `api/quote` on the site (key in `MAKER_SECRET_X1`, portfolio in
`MAKER_PORTFOLIO_X1`), quoting around the exchange-median price with a spread that grows with
size, the maker's position and the quote's life (the spread only changes the fee base, see above) (a wallet that asks its user first gets a
30-slot quote at a little more spread; the burner wallet 6 slots). `app/scripts/maker.ts`
sets the maker up (`setup <usdc>`), renews its matcher config (`refresh`, or `serve`, which also
answers quotes locally) and shows it (`status`). The Trade page takes a quote for a market order
when one is offered and queues the order otherwise.

Measured (load drill, 400 accounts holding positions, our maker with 200,000 test USDC): a trade
at a quote filled a median 0.3 to 0.4 s after it was sent at every rate up to 50 trades a second;
at 50 a second all 400 filled, 332 at a quote, 26.4 fills a second.

Going live on X1 needs, after the program upgrades: `cd app && npx tsx scripts/maker.ts setup
<usdc>` (with the X1 test USDC mint authority as `PERCOLATOR_FAUCET_KEY`), the two Vercel
variables it prints, `maker.ts serve` kept running (it renews the matcher config before it
expires), and the page published.

## More room: five markets on X1 (2026-11-06)

A chain caps the compute that may write one account in a block: X1 runs Solana's limits, 12M
units for one account in a 60M block (the 100M block feature is not on for X1 testnet). Every
trade writes its Percolator market account, and a trade costs about 270k to 550k units (about 85%
of it Percolator's own trade call; building the engine with other optimisation settings did not
change it), so one market account takes about 22 to 44 trades a block. Four more markets
(`deploy/x1-testnet.m1.json` to `m4.json`), each listing SOL, BTC and ETH at the same asset numbers
as the original (4, 5, 6), spread trading over five accounts, close to what a whole block holds.

- **One market per wallet.** A wallet keeps all its accounts on one market, so its margin is
  still shared across assets: the first market where it has an account (the original market
  first, so every account from before stays where it is), else the one its address places it on
  (`C.homeMarket`, `C.placedMarket`). The page finds it before reading anything of the wallet's.
- **Liquidity per market.** Each market has its own vaults (15,000 test USDC seeded each) and a
  maker portfolio (50,000 each, the same maker key; `MAKER_PORTFOLIOS_X1` for the quote API).
- **Services per market:** an executor (checks every 1 s, `POLL_MS`), a keeper and a maker renewal
  (`deploy/x1-services.sh`).
- **Not across markets:** copying a trader on another market (the page refuses it).

Measured on X1 (`scripts/split-smoke.ts`, `scripts/split-drill.ts`): a quoted trade on a new market
fills 0.6 to 1.0 s after the quote is asked for; a queued one 1.8 s after it is queued. In a burst
of 50 trades over five markets, 12 to 14 landed in one block from several markets at once. The
burst itself was limited by the public RPC, which allows this server only a few transactions a
second on top of its services (every visitor sends from their own address, so this limits our
services and drills, not the traders). Open: some trades in a burst on the new markets failed
with Percolator's `EngineLockActive` (cause not yet found; a single trade then goes through).


## Trading without the wallet in the way (2026-11-06)

What a person waits for after clicking is now mostly the chain, not their wallet. Built on X1
the same day as the split, in four steps.

**1. Quotes fetched ahead.** The Trade ticket asks for a maker quote for the order as typed, and
keeps one fresh (`C.prefetchQuote`, `C.ready`), together with a recent blockhash (cached 10 s).
A click signs at once instead of asking for a quote first. Measured: 0.23 to 0.41 s from click
to a signed quoted trade, before the wallet. Quoted trades go into the trader's track record like
queued fills (the router's `record_fill`), so the leaderboard and copy trading see them.

**2. Trading keys: one-click trading (router `session.rs`, tags 39 and 40).** The page makes a
random Ed25519 key in the browser and the wallet approves it once, on chain:
`OpenSession(key, expires, max_notional, max_trades)` writes a session account
(PDA `["session", market, wallet]`, 152 bytes). From then on `Request` and `TakeQuote` accept
the key as the signer for that wallet's accounts on that market, and nothing else does.

- **Limits, checked on chain (`session::authorize`):** until it expires (at most 30 days), a
  largest trade, and trades a day (at most 10,000). A trade that only reduces a position is never
  limited, so a user can always get out. Errors: `SessionInvalid` 0x5722, `SessionExpired`
  0x5723, `SessionLimit` 0x5724.
- **What the key cannot do:** deposit, withdraw, copy, change a profile or place standing
  orders. A withdrawal needs the wallet and only pays the wallet.
- **One key per wallet and market:** approving a new key replaces the old one in the same
  transaction. `CloseSession` (the wallet or the key itself) ends it and returns the rent.
- **The key is random, never worked out from a wallet signature.** A signature over a known text
  can be obtained by any site that asks for it, and with it the key; Ed25519 signatures are
  deterministic, so the same text always gives the same key.
- **Kept where it cannot be read (`app/src/tradingKey.ts`):** where the browser has WebCrypto
  Ed25519, the key is non-extractable and kept in IndexedDB: the page can ask it to sign, but no
  script, extension or copy of the page can read it out. Elsewhere it lives in the tab's
  sessionStorage and is gone when the tab closes.
- **Fees:** the key pays its own transaction fees. Turning one-click on sends it up to 2 XNT from
  the wallet (less if the wallet can't spare it; about 140 quoted trades); an "Add XNT" button
  tops it up, and turning it off sends what is left back.

Fee sponsor (`app/api/relay.ts`, 2026-11-07): an approved key that runs out of XNT gets 0.1 XNT from
the sponsor (3 times a day per key; only to a key a live session names; the server builds the
transfer itself). A first version co-signed trades as their fee payer, but the second signer makes
a quoted trade 1,239 bytes, over the 1,232 limit. Live: `app/scripts/sponsor-check.ts`.

Tests: `tests/x1.rs` `a_trading_key_trades_within_its_limits_and_nothing_else` (limits out of
range, a trade by the key, the size limit, a queued trade by the key, a withdrawal by the key
refused, the daily limit, a close beyond the limit allowed, replacing the key, expiry, the key
ending itself). Live: `app/scripts/oneclick-smoke.ts`. In a browser on X1: click to confirmed
0.81 s, no wallet request, the key not exportable.

**3. Setup in one approval (`SetupCard`).** A new wallet's first visit opens the trading account,
its fee ledger and track record, the token account, the first deposit, and the trading key with
its fee money, signed together (`signAllTransactions`). Wallets with no XNT get 2 XNT from the
faucet with their test USDC (the faucet sends to any wallet holding under 1 XNT).

**4. No dead ends.** A trade signed by the key:
- takes a maker quote first, closes included (a quote puts no deposit down);
- queues only if the key holds the queue's bond and deposit (0.1% of the trade's value in XNT;
  5 XNT for a 2.5 ETH close), and otherwise hands that one order to the wallet (one popup)
  instead of failing;
- is retried up to three times with a fresh quote when it fails for a passing reason
  (Percolator's `EngineLockActive` or stale-crank errors, compute running out, an old blockhash).
Error messages say whose XNT is short, the key's or the wallet's.

### Where it stands against Hyperliquid

| | Hyperliquid | Turbopump on X1 now |
|---|---|---|
| Click to confirmed, quoted trade | about 0.2 s | about 0.8 s (0.3 to 0.4 s in a local drill) |
| Wallet popup per trade | none (approved agent key) | none (approved trading key) |
| What the trading key can do | trade; not withdraw | trade within on-chain limits; not withdraw |
| Front-running | one sequencer orders trades | queued trades fill at a price posted after they land; a quoted trade fills at once at Percolator's price, so the maker carries the risk of a stale price |

What still separates us: the public RPC (it limits how many transactions a second our services
send from one address; a private RPC or sending straight to the leader would lift it), and X1's
block of 60M compute units with 12M per account (the 100M block is not on for X1 testnet).

### Open

- **Compute on the original market.** A quoted trade there uses 1.0 to 1.4M compute units out of
  1.4M allowed (measured 2026-11-07 on an ETH quote: asset catch-up 103k, the maker's portfolio
  325k, the taker's 287k, the trade 464k; half of a dozen simulations ran out). Part of it is the
  market itself (19 assets: every Percolator call scans them all; a quoted trade on the 3-asset
  markets uses about 550k). Per-asset makers (`MAKER_ASSETS_X1`, one portfolio per asset, set up
  with `MAKER_KEY=…/maker-<SYM>.json maker.ts setup`) take the maker's multi-asset re-valuation out.
- **`EngineLockActive` (0x15).** Some trades were refused with it at the moment they were sent
  and went through when sent again; the page retries them. Checked 2026-11-07: every vault's price range was valid and
  current with spans of 0 to 8 bps (the limit is 62), so quoted trades take the cohort-tolerant
  path; the refusals measured that day were compute exhaustion, not locks. The engine has 114
  `LockActive` returns (stale cohorts on the ordinary path, a side reset pending, ADL scaling,
  market mode); a refused transaction's logs do not say which.
- **Executor funding.** The five X1 executors and keepers all pay from the deployer, which the
  watchdog refills from the treasury (below 80 XNT, up to 150, keeping the treasury's 20 XNT
  reserve). On 2026-11-07 they spent about 10 XNT an hour, more than the treasury takes in.

## Credits

The trading-key design owes a lot to **Jack Levin's** work on X1:
- **Vero** (github.com/jacklevin74/vero): a session wallet that trades without a popup per trade,
  while withdrawals only ever go to the user's main wallet and need its signature. We built the
  same split into the router: the key trades, the wallet withdraws. Vero's one program per time
  window, so trades on different windows never share an account, is the same idea as our five
  markets.
- **X1 Terminal** (github.com/jacklevin74/x1-terminal), Jack's Hyperliquid trading terminal for X1
  wallets: one setup that approves a trading key with an expiry, then trading with no popups,
  and deposits that check the bridge's signatures before showing an address.
- **Hyperliquid's** approved agent keys, which X1 Terminal and HypeTerminal build on: a random
  key the wallet approves, that can trade but never withdraw, replaced by the next approval.
  We checked that behaviour live on Hyperliquid before building ours.

The prices our X1 reporter key posts come first from Jack's oracle.
