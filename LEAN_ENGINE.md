# The lean engine: Yakovenko's percolator-lean, unmodified

Turbopump's settlement engine is [aeyakovenko/percolator-lean](https://github.com/aeyakovenko/percolator-lean),
built from his source exactly as he publishes it. We do not change one line of it: every fix,
review and audit that lands upstream applies to us as is. Everything that is ours (vaults, the
router, prices, orders, copy trading, track records, fees) lives in our own programs, which call
the engine like any other program.

| | |
|---|---|
| Upstream | https://github.com/aeyakovenko/percolator-lean (compiler: https://github.com/aeyakovenko/lean-svm) |
| Our forks | https://github.com/Commoneffort/percolator-lean, https://github.com/Commoneffort/lean-svm (mirrors: no commits of ours) |
| Pinned commit | see `deploy/lean-engine.pin` (1ca436a9, moved 2026-12-28 from 05ee246) |
| Binary | `percolator.so`, certified by lean-svm, SHA-256 in the pin |
| Program | `E3ZM3KmZuW2s6fn4cp9mnv3vKdKxsK9RDYwV2Kmqvwze` (X1 testnet, Solana devnet) |

## Build

    deploy/build-lean-engine.sh

clones the fork into `../lean-engine/percolator-lean` (remote `upstream` = Yakovenko), checks out
the pinned commit, refuses a tree with local changes or a commit not on his main branch, builds
with the lean-svm version his `lake-manifest.json` pins, and checks the SHA-256.

## Moving to a newer upstream commit

1. `deploy/build-lean-engine.sh <commit>` and diff `Percolator/Core/Abi/` (layouts, instructions) and
   `Percolator/Core/Impl/` against the pinned commit; its hash should be the one in his `programs.json`.
2. Port `src/lean.rs` (offsets, encoders), `app/src/lean.ts` (reader), and anything that reads
   the engine's accounts, then `./test.sh`: `lean-tests/` runs the new binary in LiteSVM and checks
   every offset and encoder.
3. Update `deploy/lean-engine.pin` (commit + SHA-256) and the comment in `src/lean.rs`.
4. Upgrade the engine program, then the vault and router, on each network. A layout change means a
   new dex and new markets (`app/scripts/lean-setup.ts`): old accounts do not read under the new
   code.

## What changed in our code for 1ca436a9 (from 05ee246)

- Dex 136 → 80 B, never written after its creation but by `CreateMarket`: markets no longer wait for
  each other. Market 464 → 456 B, portfolio 976 → 904 B; no ADL index, no exit window.
- Every call on an account passes all its markets, ascending by market number (`markets_of`), and
  the account must be up to date in those it does not trade: `lean_vault::refresh` before each fill,
  withdrawal, quote and liquidation.
- One `Trade` (op 11) nets, flips and hands over by itself; no modes. New accounts sign their creation.
- Liquidation is a partial takeover (op 15) with the fee in the taker's account, and op 12 for
  accounts that cannot pay. Our vault may take a position on within its limit.
- Funding is the engine's own premium funding. The holding fee the vault used to add is gone.
- Ours: withdrawals and growing positions need a price at most 900 slots old; markets may be wound
  down after 24 hours without one; `lean-tests/tests/fuzz.rs` drives the binary at random and checks
  the money after every call.

## What changed in our code for 05ee246 (from 74d0e1b)

- Dex 128 → 136 B, Market 368 → 464 B (fields from byte 304 moved; `rewardBps`, `deficitMode`,
  `lastRampSlot` gone; insurance authority, bad-debt buffer and fronting fields added).
- `K` indices carry 4 more digits: a leg's PnL is `basis × ΔK / (POS_SCALE × K_SCALE)`.
- A position's size is the engine's `basis × side OI / side basis` (no longer read from the ADL index).
- `CreateMarket`: no exit window or reward share; the whole trade fee goes to the reward recipient
  (our vault). Insurance and the new bad-debt buffer have optional withdraw authorities (ours: none).
- Bad debt is paid from the market's buffer; a loss that empties it winds the market down. Our vault
  gives 20% of each harvest to the buffer (`LEAN_BACKSTOP_BPS`), what the market's insurance kept
  before, so vault economics are unchanged; `lean-setup.ts BUFFER_USDC=` seeds new markets.
- Ops 15 (force-close pair) and 18 (tombstone) retired; insurance receipts moved out of the core.
