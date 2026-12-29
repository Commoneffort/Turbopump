# Turbopump

A perpetual-futures exchange where nobody can trade ahead of you, built on [Percolator](https://github.com/aeyakovenko/percolator-lean), Anatoly Yakovenko's risk engine.

- **App:** https://turbopumpx.vercel.app
- **Docs:** https://turbopumpx.vercel.app/#/docs
- **Status:** live on X1 testnet and Solana devnet, on Percolator's Lean v2 engine. **Unaudited: test funds only.**

Each market has a vault: a pool of depositors' money that takes the other side of trades and earns the fees. A trade against a vault fills at the first price published *after* it was sent, so nobody can trade against depositors at a price they already know.

| | X1 testnet | Solana devnet |
|---|---|---|
| Markets | BTC, ETH, SOL | BTC, ETH, SOL |
| Queued trade | Price at least 3 slots after it lands; about 2 to 3 s from sent to filled | Price at least 4 s after it lands; slower over the public RPC |
| Instant trade (a maker's signed quote) | About 0.3 to 0.6 s from asking to filled | Not yet: no maker there |
| One-click trading | Yes | Yes, through the queue |
| Price | Median of 5 reporters, 3 must agree | Median of 2 reporters, 1 is enough |

## Two authors

**Percolator** keeps the books: margin, profit and loss, funding, the liquidation rule and bad debt. It is Anatoly Yakovenko's work, and we run his source with no line changed ([LEAN_ENGINE.md](LEAN_ENGINE.md)). **Turbopump** is everything in this repository:

- **Vault program** (`src/`): one pooled vault per market. Takes the other side of queued trades within its limits, collects fees, settles deposits and withdrawals in epochs, takes over liquidated positions.
- **Router program** (`router/`): the only way to trade with a vault. Queue, fills, makers' quotes, trading keys, standing orders, copy trading, track records, the liquidation shield, the reporters' median, spot swaps on xDEX.
- **Keeper** (`app/scripts/lean-keeper.ts`): does the upkeep. Anyone can run one.
- **Web app** (`app/`): the trading desk, spot, portfolio, leaderboard and docs.

## How a trade fills

1. **Request.** You send a size. It gets a target: on X1 3 slots after it lands, rounded up to a 2-slot grid (the wait doubles at each step of the risk dial); on Solana 4 seconds, on a 2-second grid.
2. **Price.** It fills at the first median published at or after that target. Nobody could know it when the request was sent, and whoever carries out the fill cannot choose another.
3. **Fill.** Anyone may do it and earns the request's bond (0.02 XNT / 0.002 SOL). The vault takes the other side, up to its limit; a trade larger than the room left fills in part.
4. **No backing out.** A request cannot be cancelled. If nobody fills it within its grace period (250 slots on X1, 90 s on Solana) it expires and nothing is traded.

A request also carries a deposit of 0.10% of the trade's value in the chain's coin (at most 5 XNT / 0.01 SOL), returned when it fills and kept only if it expires after its price was known.

**Instant trades (X1).** The page first asks `/api/quote` for a maker's signed price: for one account, one size, within 1% of the market, good for 10 slots with a trading key and 40 with a wallet popup. It fills at exactly that price, against the maker's own money and never the vault's. If no maker quotes, or the quote runs out, the order goes to the queue by itself. A price source that is down delays a quote by at most 0.3 s; the reporters' median is used instead.

## Rules of a market

Fixed in the programs; whoever opens a market only picks the feed.

| | BTC, ETH | SOL |
|---|---|---|
| Margin to open / liquidated below | 5% (20×) / 3.5% | 10% (10×) / 6% |
| Liquidation fee (to whoever does it) | 0.5% | 1% |
| Most the vault holds | 2× its value | 1× its value |
| Most one trade adds to that | 0.5× | 0.25× |

- **Trade fee:** 0.05% on each side. Queued trades also pay the vault's spread: 0.10%, or 0.15% when the vault's position grows.
- **Where fees go:** 20% to the market's bad-debt buffer. Of the rest, 5% to whoever opened the market, up to 10% to a pool that pays reporters and keepers (until it holds 200 USDC), and the remainder to depositors. There is no platform share.
- **Burned:** the fees for opening a market, names, badge pictures, the featured row, and half of the fee for starting to copy a trader (the other half goes to that trader).
- **Funding:** set by the engine from how far trades are from the index price. At most 0.10% per 8 hours, fading to nothing over 36,000 slots without trades.
- **Price age:** withdrawing, growing a position and liquidating need a price at most 900 slots old. A market without a price for 216,000 slots can be wound down by anyone.
- **Risk dial:** when the reporters disagree by 0.2% or more, opening needs 2 to 4 times the margin and the vault takes less. Closing is never held back.

## Who is trusted with what

A Lean market has no admin, and nobody has a key to its insurance or its bad-debt buffer. What is left:

- **Upgrade keys.** On both test networks we can still replace the programs.
- **Price reporters.** We run all of them today. Outside operators join by the reporters' own vote on chain, with a 7-day wait.

The full threat model is in [SECURITY.md](SECURITY.md).

## Run a keeper

Any funded key works. It pays transaction fees and earns bonds and liquidation fees.

```bash
git clone https://github.com/Commoneffort/Turbopump percolator-vault
cd percolator-vault/app && npm install
NETWORK=x1-testnet RPC=https://rpc.testnet.x1.xyz KEYPAIR=~/my-key.json npx tsx scripts/lean-keeper.ts
```

Every step, its instruction and who may call it: [docs/LEAN-OPERATIONS.md](docs/LEAN-OPERATIONS.md).

## Addresses

| | |
|---|---|
| Vault program | `BSync6F8gtJs3Wj4w8L6H3ZtS397w2XoCYGEAJGmeYX` |
| Router program | `DkK9TSMpVXLq26HeqxTXLysXyRKDYHTKU94SLFDWgjw3` |
| Lean engine | `E3ZM3KmZuW2s6fn4cp9mnv3vKdKxsK9RDYwV2Kmqvwze` |
| Dex, X1 testnet | `H75ppoS5s3K9JQcJXLLGrJijMnfoLFwvh3TB7myeTaeX` |
| Dex, Solana devnet | `2dWE4NRSYZXWFrp5LgWr9KpGMhLoVnGiuKvnzbLZKLjc` |

The programs have the same addresses on both networks. Markets and vaults: `deploy/x1-testnet.lean.json` and `deploy/devnet.lean.json`.

## Build and test

```bash
deploy/build-lean-engine.sh   # Yakovenko's engine at the pinned commit, checked by its hash
./test.sh                     # builds the vault and router, runs every test
```

- `lean-tests/` runs the vault and router against the real Lean engine binary, with a fuzz test that counts the money after every call. `./test.sh` skips it, with a note, when the engine build or Rust toolchain 1.97.1 is missing.
- `tests/` covers the shared code and the older v16 paths, which are still in the programs. It needs Percolator v16 checked out beside this repository: [docs/history/README-v16.md](docs/history/README-v16.md#tests).
- `deploy/lean-soak.sh` runs live drills on X1 testnet every hour (queued trade, track record, orders and shield, instant trades); the watchdog alerts when one fails.

Page only: `cd app && npm install && npm run dev`.

## Layout

```
src/          the vault program (Lean: src/lean.rs, src/processor/lean_vault.rs, lean_maker.rs)
router/       the router program (Lean: router/src/lean_core.rs, lean_record.rs)
lean-tests/   tests against the Lean engine binary
tests/        shared and v16 tests
app/          web app; app/api: server functions (quotes, faucet, fee sponsor, charts); app/scripts: keeper, reporters, watchdog, drills
deploy/       addresses, engine pin, release, upgrade and service scripts
docs/         operations guide, decentralization runbook; docs/history: v16 documentation
```

## Documents

- [docs/LEAN-OPERATIONS.md](docs/LEAN-OPERATIONS.md): how trading runs, step by step
- [LEAN_ENGINE.md](LEAN_ENGINE.md): the engine version we run and how to move to a newer one
- [SECURITY.md](SECURITY.md): threat model and known limits
- [docs/DECENTRALIZATION-RUNBOOK-2026-12-05.md](docs/DECENTRALIZATION-RUNBOOK-2026-12-05.md): the plan for removing our remaining powers
- History, v16: [README](docs/history/README-v16.md), [security reviews](docs/history/SECURITY-v16.md), [speed work](docs/SPEED-FORK.md), [layout switch](docs/PERCOLATOR-LAYOUT-2026-11-20.md), [hackathon submission](docs/SUBMISSION.md)

## Credits

- **Anatoly Yakovenko**: Percolator, the risk engine.
- **Jack Levin**: one-click trading follows his [Vero](https://github.com/jacklevin74/vero) session wallet and [X1 Terminal](https://github.com/jacklevin74/x1-terminal), and his price oracle is one of the sources we read on X1.
- **Hyperliquid**: approved agent keys that trade but cannot withdraw.
