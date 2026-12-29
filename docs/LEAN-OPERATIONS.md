# Lean v2 trading: how it works and how anyone can run it

Updated 2026-12-29.

Stage 1 of the [decentralization runbook](DECENTRALIZATION-RUNBOOK-2026-12-05.md): trading moved from
the Rust v16 engine to the lean v2 engine, with our router and vaults on top. Live on **X1 testnet and
Solana devnet**, at engine commit `1ca436a9` since 2026-12-28 (the v16 markets were retired on 2026-12-28: `X1_V16=1` / `DEVNET_V16=1` start their services again).

## Addresses

The programs have the same addresses on both networks; for devnet read `deploy/devnet.lean.json`.

| What | Address |
|---|---|
| Lean engine | `E3ZM3KmZuW2s6fn4cp9mnv3vKdKxsK9RDYwV2Kmqvwze` |
| Vault program | `BSync6F8gtJs3Wj4w8L6H3ZtS397w2XoCYGEAJGmeYX` |
| Router | `DkK9TSMpVXLq26HeqxTXLysXyRKDYHTKU94SLFDWgjw3` |
| Lean dex (test USDC) | see `deploy/x1-testnet.lean.json` |
| Vaults and their markets | see `deploy/x1-testnet.lean.json` |

Every other account is derived (`app/src/lean.ts`, `leanVaultKeys`).

## Who can do what

Nobody holds a key over a lean dex or market. The engine has no dex admin; a market's only
authorities are two addresses of our vault program, fixed when the market is created:

- **Price pushes** (`lean_oracle` address of the vault): the vault signs them only when the router
  asks, at the reporters' median (`LeanPushMark`), or for anyone once the price is 150 slots old
  (`LeanHeartbeat`). Each push is one engine step: the engine refuses a move larger than its limit,
  so a big move takes several slots.
- **Fee rewards** (the vault itself): `LeanHarvest`, anyone, pays them into the vault, which
  splits them like v16 fees (depositors, opener 5%, work pool). No key receives any.

- **Insurance and bad-debt buffer**: no authority (the zero key), and `max_front_bps` 0: money put
  in can only ever pay losses. Nobody can take it out.

Nobody sets the funding either: the engine charges it from the premium of trade prices.

The upgrade keys of the three programs are the only human power left (Stage 2: multisig +
timelock; Stage 4, key removal, is not planned without counsel).

## The flows

| Step | Instruction | Who |
|---|---|---|
| Open a trading account | router `LeanOpenAccount` (60) | the trader |
| Deposit | engine `DepositCollateral` (op 6) into the account's portfolio | the trader |
| Ask to trade | router `LeanRequest` (62): size, reduce-only; margin is checked over every leg | the trader (or a one-click session key) |
| Take the median | router `Advance` (5) + router `AggregatePrice` in the same transaction | anyone |
| Fill | router `LeanFill` (64): at the mark once it holds the request's price | anyone (earns the request's bond) |
| Withdraw | router `LeanWithdraw` (61): only to the wallet's own token account | the trader |
| Vault deposit / withdraw request | vault `RequestDeposit` (17) / `RequestWithdraw` (18), then `Claim` (20) | the depositor |
| Roll an epoch (vault flat) | vault `LeanRollEpoch` (54) | anyone |
| Roll an epoch (vault holds a position) | router `RequestSettle` (9) then `Settle` (10): at a delayed price | anyone |
| Leavers cannot be paid | vault `LeanRequireFlat` (56): the vault only reduces until flat | anyone |
| ... and a trader stays put | router `LeanUnwind` (66), 6 epochs later: closes that trader against the vault at the current price, no spread | anyone |
| Quiet market | vault `LeanHeartbeat` (52) | anyone |
| Thin vault liquidity | vault `LeanTopUp` (57): the vault's cash reserve into its liquidity | anyone |
| Fees into the vault | vault `LeanHarvest` (55) | anyone |
| Liquidation | vault `LeanLiquidate` (58): the vault takes over what makes the account whole again, caller gets the engine's fee | anyone |
| Instant trade | router `LeanTakeQuote` (65) with a maker's signature | the trader (or a session key) |

The feed's report account keeps its last 250 medians, so a request still fills at the first one at or
after its target when more were taken before anyone advanced.

**Partial fills.** `LeanFill` cuts a trade to the room the vault has (its position limit: 2x its value, now or at the last epoch if that was less, on BTC
and ETH, 1x elsewhere, 80% of that for ordinary trades; and its limit per fill). The rest is not traded.
The page says only "confirmed".

A fill or settlement whose price the lean market has not reached yet moves the market one step and
**succeeds** (so the step is kept); it is then sent again in the next slot. It fails
(`NotConverged`) only when no step was possible in that slot.

## Run the keeper yourself

Everything the keeper does is permissionless. It pays only transaction fees and earns request
bonds and liquidation fees.

```bash
git clone <this repository> && cd percolator-vault/app && npm install
# any funded X1 key; collateral token account only needed to receive liquidation fees
NETWORK=x1-testnet RPC=https://rpc.testnet.x1.xyz KEYPAIR=~/my-key.json npx tsx scripts/lean-keeper.ts
```

Several keepers can run at once: a request is filled once; the others' attempts fail in
simulation and cost nothing.

Status (read-only): `NETWORK=x1-testnet npx tsx scripts/lean-status.ts`.
Drill (a test trader buys, closes and withdraws): `scripts/lean-drill.ts`.
Opening a new lean vault (10 XNT opening fee, burned): `FEEDS=SOL scripts/lean-setup.ts`.

## Upgrading the programs

- **Vault first, then router**, on each network, and restart the keeper with the vault: since
  2026-12-29 a feed's report is longer (its last 250 medians), and a vault program from before cannot
  read it.
- **No way back past 2026-12-29** for the same reason: a rollback build must read the longer reports.
- Once a wallet has a record, its fills and withdrawals also name the markets of the record's last
  snapshot (`L.recordWith`), which a liquidation may have closed since.

## Talk to the chain directly

The page is a convenience. `app/src/lean.ts` builds every instruction above from public data,
with no server involved; the Rust builders are in `src/lean.rs` (engine) and the tests in
`lean-tests/tests/` show each flow end to end against the real engine binary.

## On lean since 2026-12-06

- **Standing orders**: stop, take-profit, trailing stop, limit, grid, TWAP (`PlaceOrder` /
  `CancelOrder` / `TriggerOrder`). Cross, ratio and liquidation orders read v16 data and are
  refused on lean, and so are orders placed by a one-click key (the wallet signs them). A stop or
  take-profit filled in part stays for the rest. After a fill that traded nothing an order waits 5 s
  (the price went past its limit) or 60 s (no room). The keeper triggers them and keeps the book's mark fresh (every 15 s while
  orders or shields wait, 60 s with open positions). Live drill: `scripts/lean-drill-orders.ts`.
- **Copy trading**: leader and follower main accounts on the same dex (`SetCopy` / `TriggerCopy`).
- **Liquidation shield**: steps of the wallet's own approved USDC into its account near the
  maintenance floor (`SetShield` / `TriggerShield`).
- **Track records** (`OpenStats` / `RefreshRecord`): profit counts trading only. The router keeps a
  snapshot (`["lean_snap", dex, wallet]`) of equity and each leg's basis and K at the last
  action; money that arrived outside trading (an engine deposit, a shield step) is booked as
  deposited. Once a wallet has a record, every `LeanFill` and `LeanWithdraw` of it must name the
  record and snapshot (`L.recordAccounts`) or it is refused; the keeper does this. Live drill:
  `scripts/lean-drill-record.ts`.

- **Funding and fees** (no fee ledger on lean): funding is the engine's own, from the average
  premium of trade prices over the mark: at most 10 bps per 8 hours, a full premium fading to
  nothing in 36,000 slots without trades. The *side fee* is 5 bps more spread on a fill that
  grows the vault's position. The *liquidation fee* is the engine's own `liq_fee_bps`.
- **Price age**: the engine takes any price up to the market's `max_staleness` (216,000 slots, a
  day; after that anyone may wind the market down). The router asks for one at most 900 slots old
  in every market held before money leaves an account (`LeanWithdraw`) or a position grows, and
  `LeanLiquidate` refuses an older one too. The page sends `LeanHeartbeat` along when it is needed.
- **Liquidation**: `LeanLiquidate` takes over what makes the account's margin whole (engine op 15)
  and gives the caller the fee; where the vault was not the other side it takes the position on, up
  to its position limit, but only with the feed's report passed and the mark within 0.05% of the
  current median (send `AggregatePrice` and `LeanHeartbeat` first in the same transaction). An account that cannot pay its loss: engine op 12, sent by the keeper.
- **One-click trading**: `OpenSession` on the lean dex; the browser key signs `LeanRequest`s
  (`L.requestAs`) and quotes within the session's limits (from the page: 1 day, $5,000 a trade, 200
  trades and $100,000 a day, quotes within 50 bps). It is sent 1 XNT, which covers the 0.1% queue
  deposit (5 XNT per $1,000) up to about $190; past that the wallet signs. Turning it off returns all
  but about 0.01 XNT. `api/relay` tops up its fees (X1). Orders, deposits, withdrawals and copying need the wallet.
- **Isolated sub-accounts**: `LeanOpenAccount` with a sub number (1-255); each has its own
  portfolio and request address (`["isolated", dex, wallet, sub]`).
- **Trading page**: the Trade tab on both networks (`app/src/LeanDesk.tsx`).

Engine behaviour to know: whoever pays anything in a trade (a spread, a fee) must have every
maintenance lock full and the money for it, while a trade at the mark that only reduces is always
let through. So the vault prices a trader's reducing fill at the mark when the account could not pay
the spread (`closes_at_the_mark`): any losing account can close itself, even below maintenance. The
engine refuses a trade when either account is out of date in another market it holds, so a fill
settles both first. Gains are paid from what losers have settled: the vault is settled before the
trader in every fill, and the keeper settles losers where winners wait.

- **Maker quotes (instant lane)**: a maker's lean portfolio is owned by a vault-program address of
  its maker account (`["lean_mkr", maker]`), so the engine's two-owner trade can run in one
  transaction: the router signs for the taker, the vault program for the maker. Vault
  `LeanOpenMaker` (59), `LeanMakerWithdraw` (60, only to the maker wallet's own token account),
  `LeanQuoteTrade` (61, router-signed, each quote id once); router `LeanTakeQuote` (65): the
  maker's Ed25519 signature over the v16 quote message (asset = the market's engine id), 1% band
  around the lean mark, margin, isolated, close-only and session checks, the track record.
  `/api/quote?lean=<market>` signs with our maker key; the Trade tab asks for a quote first (good for
  10 slots with a trading key, 40 with a wallet popup; beyond 6 slots the maker adds 0.5 bps a second)
  and queues when none is offered or when the quote ran out (`0x5721`). Live drill (0.3-0.6 s from asking to confirmed):
  `scripts/lean-maker.ts drill BTC`. Our maker: `scripts/lean-maker.ts setup|status`.
- **When a price source is down**: the quote service waits at most 300 ms (less than a slot) for the
  first source, then prices from the reporters' median. Until 2026-12-28 it waited for the dead
  source and quotes arrived nearly expired.
- **Markets**: BTC, ETH, SOL (market ids 1-3; a fill is recorded under its market's id).
- **Depositors**: the Trade tab's "Provide liquidity" panel (vault 17/18/20, as v16).
- **Board, Portfolio, volume, fills log, watchdog**: lean accounts and records. Since 2026-12-29 the
  leaderboard lists only wallets with a lean account or record; bullish or bearish comes from the
  lean positions held now
  (`app/src/leanConfig.ts`, `api/_lean.ts`; fills in `deploy/logs/fills-<net>-lean.jsonl`).
- **Keeper confirmations**: `scripts/lean-keeper.ts` polls signature status instead of waiting on a
  websocket, which could stall it for minutes (2026-12-28, X1).

## Stage 3 soak (since 2026-12-06)

`deploy/lean-soak.sh` runs the four live drills every hour (market trade, track record, orders +
shield, maker quotes) into `deploy/logs/lean-soak.log`; the watchdog alerts on a failure.
No-team-participation test, 2026-12-06: our keeper stopped, a keeper on a brand-new key over the
public RPC (as "Run the keeper yourself" above) passed the market, record and orders drills.

## Solana devnet (since 2026-12-06)

- Engine `E3ZM3KmZ…` uploaded with `app/scripts/write-buffer.ts` and a raw DeployWithMaxDataLen
  (solana-cli 3.0 cannot read sBPF v3). Devnet takes new uploads only as v3 (our v0 and v2 builds
  were refused), so the devnet vault and router are v3 builds (`deploy/upgrade-program.sh`, checked
  by `./test.sh` on v3 too) and the upgrade itself goes through `app/scripts/upgrade-raw.ts`.
- `InitReporterSet` ran on devnet (the two team keys, quorum 1; X1 has five seats, quorum 3). A lean market's price is the
  reporters' median on the Solana build as well; the devnet lean keeper posts the seat-1 key's
  price (`keys/witness-keypair.json`, `LEAN_POST_KEY`) with each median it takes.
- Service: `devnet-lean-keeper` in `deploy/devnet-services.sh` (slower polls, public RPC). The v16
  executor, keeper and fills log are off on devnet (`DEVNET_V16=1` / `DEVNET_V16_KEEPER=1`): the
  v16 keeper binary could no longer decode the market, and their requests used up this server's
  share of the public devnet RPC.
- Drill (2026-12-06): market drill passed over the public RPC (fills in 20 to 45 s) and over the
  Helius upload key (8 s). Setup: `NETWORK=devnet KEYPAIR=~/.config/solana/percolator-test/deployer.json
  LEAN_POST_KEY=../keys/witness-keypair.json FEEDS=BTC,ETH,SOL SEED_USDC=300 npx tsx scripts/lean-setup.ts`.
- Not yet on devnet: maker quotes (the maker is not set up there) and the hourly soak.

## Speed and room (X1, since 2026-12-29)

- The keeper's fast lane (`fastLane` in `scripts/lean-keeper.ts`) sends the median, the price and
  the fill in one transaction as soon as a request's slot comes, without simulating or waiting for
  a confirmation. Its log line: `done <id> size <n> in <slots> slots, <n> tries`. 3 or 4 slots is
  the router's own minimum wait. Devnet still uses the older path (its waits are in seconds).
- A full vault fills orders with nothing traded ("fill over the vault's limits"). A limit or grid
  order that got nothing is tried again after 20 s. To add room:
  `DEPOSIT=BTC:2000 npx tsx scripts/lean-deposit.ts`, then `CLAIM=BTC` after the epoch settles.
- Telegram alerts (`scripts/alerts-bot.ts`, X1): fills are seen as position changes, every 10 s.
  Test without messaging anyone: `DRY_WATCH=<wallet> npx tsx scripts/alerts-bot.ts`.

## Not yet on lean

The vaults' loss cover,
retiring an idle market, and the mainnet rule for sponsored gas (gas as a debt repaid at withdrawal;
testnet tops keys up for free). Forced close goes through `LeanLiquidate` instead of v16's
`RequestClose`.
