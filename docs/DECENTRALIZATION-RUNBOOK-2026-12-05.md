# Turbopump — Decentralization + Lean Migration Runbook

**Status:** draft for review (engineering + counsel). Created 2026-12-05.
**Network:** X1/devnet **testnet** — no user funds at stake. This is why the migration is cheap *now*.
**Overriding rule:** do **not** burn or remove any upgrade key yet. Decentralize everything that is
reversible; the irreversible freeze is the last step and is gated on counsel review.

---

## 1. The decision

Switch the settlement core from the Rust **v16** engine to the **percolator-lean v2** engine
(`aeyakovenko/percolator-lean@74d0e1b`, lean-svm `@2ce8b6e+`), rebuild Turbopump's router/vault stack
on top of it, decentralize everything, keep the upgrade authority in a **timelocked multisig**, and
**freeze last** — only once we are on lean and confident.

### Why lean (both goals select it)

- **Maximum performance:** lean ≈ 2.6k CU/trade vs our Rust v16 ≈ 129k *after* all perf work
  (config-shape-read, empty-slot shortcuts bought ~10%; the rest of the gap is architectural). A
  ~20–50× win across deposit / trade / refresh / withdraw. We have hit the Rust ceiling.
- **Safe to make immutable:** removing the admin key means never patching again. Our Rust engine is
  Kani-proven only in parts; lean is 42k lines of formal proof, 0 `sorry`, 0 custom axioms,
  zero-admin by construction. It is the only substrate here that is *designed* to be frozen.
- **One-way door:** the engine identity is fixed at freeze. The engine choice must be made *while we
  still hold the key* — i.e. now, on testnet, when it is cheapest.

### Why it is feasible

Nearly all of Turbopump's product lives in **our router** (`percolator-vault`), not the engine:
session keys / one-click (router tags 39/40), copy-trading, social/names/badges, spot swaps
(router tag 30), batched fills, carry fees, risk dial, isolated sub-accounts, our order book. The
engine is only the perp settlement core we CPI into. Migration = **swap the engine under the router**,
not rebuild the product.

### Honest risks

- The router↔engine seam is a real rewrite: our CPI/parse layer encodes v16 opcodes and account
  layouts (funding-cap-via-governor, `authority_funding`, trade tags, carry computed against engine
  state). Lean v2 is a different 21-opcode ABI with a smaller model — funding via our governor,
  liens, source-domain credit need remapping or reimplementation in the router.
- Lean's ABI is still moving (v1→v2 in days; CLOB and `tradeDelegate` session keys are roadmap, not
  landed). Expect rework; consider contributing the pieces we need upstream.
- Lean is young (v1 drained day one). On testnet with no funds this is acceptable — and it is the
  reason we do **not** burn the key until lean has earned the freeze.

---

## 2. The 10% protocol fee — decided

**Route the 10% `PROTOCOL_FEE_BPS` back into the protocol's own per-market insurance pool, with a
`rewardBps` slice to the LP/reward pool. Not to validators. Not to a wallet.**

- **Not validators:** X1 validators already earn DPoS rewards; redirecting trading fees sends value
  outside the system and forces a *which-validators* selection, which is itself a control surface.
- **Into insurance + reward pools** is lean v2's native `creditTradeFee` path (splits trade fees to
  `insurance` and `rewardAccrued` by `rewardBps`) — already proven, zero new code risk. It:
  - makes the fee nobody's revenue (strongest non-intermediary / non-MSB posture; retires the
    `TREASURY` key as a control point);
  - deepens the insurance backstop, lowering the cost of any residual edge case once we can no longer
    patch (serves the freeze goal);
  - is cheaper — a ledger credit, not an extra SPL transfer CPI out (what `harvest_fees` does today).
- **Keep** the existing opener/LP cut (`OPENER_FEE_BPS`) — it already pays permissionless participants.
- **Delete** the `TREASURY` transfer path, as v2 deletes `feeVault` / `SweepSurplus`.

---

## 3. Control-surface inventory (current Rust stack)

Already non-custodial / decentralized:
- User funds move via the vault PDA under program logic; redeem burns the user's own shares
  (user-signed). No human key moves user principal.
- Market governance is a PDA (`SEED_GOVERNOR`): `set_trade_fee`, `set_funding_cap`, `retire_market`
  are permissionless and drive params to compile-time `CANON_*` constants. `accept_governance` hands
  a market's authority from a human signer to the governor PDA.

Also already fine (checked in code 2026-12-05): no admin instruction in router or vault; each
trader's portfolio is owned by a PDA derived from their wallet and withdrawals only return to that
wallet; filling is permissionless (anyone, the trader included, can execute any request); only the
owner can remove a badge picture (no moderation key).

Remaining human-key control points (the decentralization targets), worst first:
1. **Price on X1 = two team keys.** The X1 build takes its mark from `REPORTER`
   (`9KhhASTNPmDGy1M2TeLRhEEbFUzy8wgTz9g4cijViXuk`) confirmed by `WITNESS`
   (`DQA2FE6ZSPHCRxLVgi4G4fb5X61D9s2phbF589TDdvvZ`); both key files are in `percolator-vault/keys/`.
   Each posts an off-chain median of exchanges (reporter: jack0.x1.xyz, then Coinbase, Kraken, OKX,
   Bybit, KuCoin; witness: Bitstamp, Gemini, Bitfinex, MEXC), but whoever holds the keys sets the price
   every fill and liquidation settles at. Under lean this is worse: a market's `oracleAuth` is frozen at
   birth, so a team key would control it permanently. → §7.
2. **Program upgrade authority** (router + vault + engine + oracle adapter) — can replace code and move
   anything. → multisig + timelock now; freeze later.
3. **`TREASURY` key** (`B9Ke1KTC8x46ZxAMTa7oU73HXEzPXt17GC7bZujxiiWV`) — **removed from the code
   2026-12-05** (branch `decentralize/2026-12-05`, not yet deployed). Every place it was paid:

   | Was paid to the treasury | Now |
   |---|---|
   | 10% of harvested fees (`protocol_cut`, vault) | stays in the vault: depositors 95%, opener 5% |
   | 10 XNT market-opening fee (vault `InitVault`) | burned (incinerator) |
   | name 1 / copy 10 / badge picture 10 / featured 1 XNT (router social) | burned |
   | forfeited request bonds (router `Sweep`) | burned |
   | 0.2% swap fee (router `Swap`) | removed; fee account dropped from the instruction |
   | `WithdrawCover` (vault tag 41: treasury takes money back out of a cover) | instruction deleted: a cover can only pay depositors |

   "Burned" = sent to `1nc1nerator11111111111111111111111111111111`; X1 (Tachyon) empties it every
   block (balance 0 on both networks, `runtime/src/bank.rs`). The fee still deters spam and name
   squatting, but nobody receives it.
   Off-chain things the treasury key also paid, still to settle: refilling the services' paying wallet
   (`watchdog.ts`), weekly volume rebates (`rebates.ts`), contest prizes (`contest.ts`), seeding loss
   covers (`covers.ts`), and the `treasury_collateral` entries in the deploy manifests.
4. **Any market still holding a human `current`/oracle authority** not yet handed to its governor PDA.
5. **Operational:** keepers / executors / oracle push — must be permissionless + incentivized so the
   protocol runs with zero team participation.
6. **Frontend** hosted only by the team — a kill-switch and a "we are the service" signal. RPC is fine:
   the page talks straight to X1's official RPC (`rpc.testnet.x1.xyz`, `app/src/chain.ts`) with no
   fallback to ours; our server-side services use a local relay (`scripts/rpc-relay.ts`) that forwards
   to the same official RPC, only to stay under its per-IP rate limits.
7. **Off-chain hedging layer** — must stay read-only on chain, own/mock account only, never a required
   counterparty or a holder/router of user funds.

Not a control point (correction): gas sponsoring. Our wallet paying a user's network fee, repaid out of
their balance at withdrawal, is a convenience, not lending in any meaningful sense, and the user can
always pay their own fee. Keep it; just make sure nothing requires our sponsor to be present.

---

## 4. Execution sequence

### Stage 0 — Spike (days) — IN PROGRESS
Stand up lean v2 on a throwaway testnet deploy and wire a minimal router path
(deposit → trade → withdraw) through its ABI. Proves the seam and surfaces feature-mapping gaps before
committing weeks. Build tree: `/home/owlx1/percolator/_spike_lean_v2` (lean-svm `2ce8b6e`,
percolator-lean `74d0e1b`).

**Stage 0a — engine on X1, direct calls: DONE 2026-12-05.**
- Build: 3,058 theorems pass hygiene audit; all 8 ELFs `--certify`; `percolator.so` SHA-256 = upstream
  `0cc3ddc0…` bit-for-bit (reproducible). 17/17 LiteSVM suites + 42/42 cargo tests pass
  (needs `cargo +1.97.1`; `../lean-svm/build/noop.so` must be built first).
- **sBPF v3 is active on X1 testnet and mainnet** (feature `HvS4VVbUxk74…`, mainnet since epoch 418).
  solana-cli 3.0.13 checks the old ID `BUwGLeF3…` and wrongly reports "inactive" and cannot parse v3
  ELFs — deploy with the Tachyon 4.0.4 CLI (`~/tachyon/target/release/solana`).
- Live testnet program `E3ZM3KmZuW2s6fn4cp9mnv3vKdKxsK9RDYwV2Kmqvwze` (upgrade authority admin.json,
  throwaway). Script `_spike_lean_v2/spike-flow.ts` replays upstream boring test 2 (2 BTC long/short,
  $100→$103, close, withdraw): **all 8 balance checks exact** (alice +5.80, bob −6.20, vault keeps 0.40
  insurance).
- CU on X1: oracle 859 · oracle+open 4,362 · oracle+close 3,650 · RefreshLeg 1,142 · deposit 1,982 ·
  withdraw 2,384 · InitDex 5,567 · CreateMarket 2,265 (v16 trade ≈ 129k).
- X1 port notes: (1) `InitDex` hard-floors `rentLamports ≥ 2_039_280` (Solana rent); X1 rent is
  1,488,440 → pass the Solana value, overfund harmless. (2) One oracle step per slot
  (`oracleSameSlot` 126): pushers must wait for a new slot and retry on 126 — load-balanced RPC lags.
  (3) Winner PnL is credited by the close/`RefreshLeg`; clients must read with `minContextSlot` or
  they see stale capital. (4) `Trade` (op11) needs BOTH owners' signatures; `TradeWithMatcher` (op23)
  only the taker's — router as matcher is the candidate seam. (5) `oracleAuth` is frozen at market
  birth: our pusher key (or an OracleAdapter PDA) becomes permanent per market.

**Stage 0b — router seam: NEXT.** Minimal router-owned PDA portfolios + CPI into op11 (router signs both
sides) and op23 (router as matcher); measure CU, confirm feature gaps (funding, liens, carry, 8-leg cap).

### Stage 1 — Port the router's engine interface to lean v2
- Dual-ABI parse/CPI layer (v16 + v2), dispatch by account data length.
- Remap/reimplement router features that leaned on v16 semantics (funding, liens, source-domain
  credit, carry).
- Keep the feature layer (sessions, copy, social, spot, batched fills, risk dial) intact.

### Stage 2 — Decentralize (everything reversible; key NOT burned)
- Move upgrade authority (vault + lean engine + oracle adapter) to **multisig + timelock**.
- `accept_governance` every market to its governor PDA; verify no human `current`/oracle authority
  remains anywhere.
- Fees on-chain per §2; delete the `TREASURY` path.
- Make every keeper / crank / liquidator / oracle-push permissionless + incentivized; verify the
  protocol runs with zero team participation (retire / unwind / force-close already permissionless).
- Open-source the client; publish an immutable build (IPFS/Arweave); document direct-to-chain and
  self-host.

### Stage 3 — Soak
Full suite + replay + keeper drills + the explicit no-team-participation test on testnet.

### Stage 4 — Freeze (IRREVERSIBLE — counsel-gated, not now)
Remove the upgrade authority on vault + engine + oracle adapter. Only after Stages 1–3 are done, lean
has earned it, and counsel has reviewed the plan and any public "decentralized" claim.

---

## 5. Lean vs. harden-in-place (why we are not keeping Rust v16)

Harden-in-place keeps all features and needs no rewrite, but: it stays ~50× slower (fails the
performance goal), diverges from the author's maintained line, and — critically — freezing a
partially-proven engine is the dangerous option. The only reason to prefer it would be if the lean
feature gap proved too costly to close; Stage 0 is what tells us.

Reconsider adopting lean wholesale only becomes unnecessary — we are already doing it. Reconsider
*reverting to Rust* only if Stage 0 shows the router↔lean seam cannot carry a core feature
(session keys, isolated accounts, carry) without upstream changes we cannot get or build in time.

---

## 6. Legal note (not legal advice)

"Money transmitter" (FinCEN MSB + state licenses), "custodian", VASP (MiCA), and security/commodity
status are legal determinations that depend on facts, operation, and jurisdiction — not on code alone.
The levers here map to the concepts those analyses use (independent control over value, custody,
intermediation), and non-custodial + no-unilateral-control is the posture that supports a non-MSB
argument — but no outcome is certified here. Counsel must review before the Stage 4 freeze and before
any public decentralization claim (claiming "decentralized" while holding the key is its own risk).

## 7. Price source without a team key

Requirement: no key we hold (alone) can set a price that fills or liquidations use.

Findings 2026-12-05:
- **xDEX pools: not usable.** X1 mainnet xDEX has no BTC, ETH or SOL pool of any size; the largest
  pool on the whole exchange holds ~$8.3k (WXNT/USDC.X), cbBTC.X/NVDA.X ~$4.4k, GOOGL.X pools ~$1.4k.
  A few hundred dollars moves such a pool far enough to liquidate traders at a fake price.
- **Pyth / Wormhole: not on X1.** The Pyth receiver (`rec5EKMG…`), Pyth push oracle and Wormhole core
  (`worm2ZoG…`, `HDwcJBJX…`) do not exist on X1 mainnet or testnet. (Our router already accepts
  verified Pyth `PriceUpdateV2` accounts on devnet — `src/pyth.rs`.)

Options:
- **A. Bring Pyth to X1.** Deploy Wormhole core + Pyth receiver (both open source) on X1, initialized
  with Wormhole's real guardian set, then freeze them. Then anyone can post a price signed by Pyth's
  publishers and verified by Wormhole's guardians; nobody on our team can fake one. Covers BTC/ETH/SOL
  and US stocks (Pyth equity feeds, with market hours). Cost: a real deployment project (guardian-set
  upgrades arrive as signed governance messages anyone can relay).
- **B. On-chain median of independent reporters.** The program takes the median of N fixed reporter
  keys (e.g. 5, needing 3 fresh). Only decentralized if the other keys belong to independent operators
  (other X1 validators, X1's own oracle team); with mostly our keys it is the same control under a
  different shape.
- Recommendation: **A as the primary source, B (with outside operators) as the fallback** for anything
  Pyth does not list. Decision pending.
