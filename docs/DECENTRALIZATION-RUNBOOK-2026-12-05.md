# Turbopump — Decentralization + Lean Migration Runbook

**Status (2026-12-29):** Stage 0 passed; Stage 1 (trading on Lean) is live on both test networks, at engine
commit `1ca436a9`, and the v16 markets are retired. The upgrade keys (Stage 2) and outside price reporters
are still open. How it runs today: [LEAN-OPERATIONS.md](LEAN-OPERATIONS.md). The text below is the plan as
written on 2026-12-05.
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
   | 10% of harvested fees (`protocol_cut`, vault) | no key: up to 10% to the market's work pool (reporters, keepers; self-capped at 200 USDC), the rest to depositors; opener 5% |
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

**Stage 0b — router seam: DONE 2026-12-05 (X1 testnet).** Seam program `4hNu3wjnMRp8LBLReFyEzsHq7hKNocyUE3G6RmmkRS6t`
(stand-in for the router; source + script in `spikes/lean-v2-seam/`, result `_spike_lean_v2/seam-flow.result.json`).
A fresh lean market (`C5GusVB5…`) whose `oracleAuth` is the router's PDA, priced from our LIVE 5-reporter
BTC median (router AggregatePrice → seam reads the report → op 4), then:
- Router-owned portfolios: op 5 with an owner PDA `["owner", wallet]` works (portfolio at a seam PDA,
  created by the seam, owned by the engine). Deposits (op 6) stay permissionless.
- **op 11 with the router signing BOTH sides works**: open + close 0.01 BTC at the median (43,564 →
  43,554), capital accounted, then op 7 withdraw signed by the router PDA paid alice all of it.
- **op 23 with the router as matcher works** when the trader signs the trade themselves (EOA portfolio):
  the engine calls the router back for the quote (here: the mark, full size).
- **op 23 with the router as caller AND matcher is impossible**: "Cross-program invocation reentrancy
  not allowed" (router → engine → router). So delayed/executor fills cannot use op 23.
- CU (one tx: median + mark + fill): router median 27.7k (engine-independent) · op 4 0.6k · **op 11
  engine 4.1k** (v16 trade ≈ 129k) · seam overhead ~25k, mostly `find_program_address` — pass bumps
  in the real router. op 23 engine 10.7k including the router's 5k quote callback.

**Seam decision: op 11, router-owned portfolios, router PDA as each market's oracle authority** — the same
custody shape as v16 today. op 23 stays available for a later "trader signs, instant fill" lane (the
maker lane), not for delayed fills.

Design points found for Stage 1:
1. The mark is market-wide and moves one clamped step per slot (`maxMoveBps ≤ 1500`, halved on
   consecutive slots). The router pushes the CURRENT median as mark each slot; a request's delayed
   target-slot price is applied with op 11's `execPrice` (spread moved between the two parties,
   clamped to `maxMoveBps` of mark). Big gaps → the fill waits for the ramp, as `isRamping` does for op 23.
2. `oracleAuth` is frozen per market: the router's oracle PDA seeds can never change, or markets are
   orphaned. Good for decentralization (no human key), but pick the seeds once.
3. One oracle step per slot (err 126): batch every fill of a slot behind one push.
4. 8 legs per portfolio = 8 markets per cross-margin account (X1 runs 5); isolated sub-accounts map
   to separate portfolios (`["pfl", wallet, sub]`).
5. Funding is built into op 4 (`fundingCfg`); ours is off today (create markets with funding off).
   Carry, liens, fees to the vault, sessions, copy, risk dial stay router-side ledgers.
6. `CreateMarket` caps `maxOi × price ≤ $100B` (a 10 M-unit cap failed at BTC's price; 1,000 BTC passed).

### Stage 1 — Port the router's engine interface to lean v2 — DONE (started 2026-12-05, live since 2026-12-06)

Both engines run side by side: v16 markets keep their handlers untouched while lean markets are
built next to them; v16 markets are wound down only once lean markets carry the same features.

**Mapping (decided):**

| v16 | lean v2 |
|---|---|
| market group (many asset slots) | one `Dex` per collateral mint (opened once by anyone; no admin) |
| asset slot of a vault | one lean `Market` per vault (`CreateMarket`, permissionless) |
| vault's LP portfolio + matcher delegate | lean `Portfolio` owned by the vault PDA `["lean_lp", vault]` |
| trader portfolio (router) | lean `Portfolio` owned by the router PDA `["lean_owner", wallet, sub]` (sub = isolated account) |
| PushMark (vault, router-gated) → engine oracle authority | market `oracleAuth` = vault PDA `["lean_oracle", vault]` — **permanent, seeds never change** |
| matcher fill (armed by the router) | router → vault `LeanTrade` (router-gated) → op 11; the router PDA signs the trader side, the vault PDA its own (signer privilege carries through the nested CPI) |
| harvest of the asset's insurance excess | `rewardBps` of every trade fee accrues to `rewardRecipient` = vault PDA; `ClaimReward` → buffer → depositors/opener/work pool as today |
| vault insurance budget | `DepositInsurance` receipt owned by the vault PDA (`["lean_ins", vault]`) |
| liquidation through the router fill | lean `Liquidate` mode 1 takeover by the vault's portfolio (anyone triggers, is paid the fee by the engine); mode 0 for bankrupt accounts |
| v16 cranks, lazy settlement, crank-order fix | not needed (O(1) `RefreshLeg`, permissionless) |
| funding (off) | `fundingCfg = 0` |

**Vault state:** a lean vault is the same `VaultState` (epochs, tickets, NAV pricing, work pool,
opener fees reused) followed by a `LeanExt` block, so its account is longer than
`VAULT_ACCOUNT_LEN` and every v16 handler's `load_vault` refuses it. Engine-free handlers
(request deposit/withdraw, claim, work pool, opener fees) accept both via `load_vault_any`.

**Milestones:**
1. DONE `e36e43db` — `src/lean.rs` interface + `lean-tests/` (LiteSVM 0.18, certified binary).
2. Vault: open a lean vault (dex check, market, LP portfolio, oracle PDA, insurance receipt);
   `LeanPushMark` + `LeanTrade` (router-gated); epoch roll with NAV from lean equity; harvest via
   `ClaimReward`; top-up / cover / unwind equivalents. Tests in `lean-tests` with our built .so.
3. Router: trader lean portfolios (open, deposit, withdraw incl. sessions + isolated subs); request →
   fill through `LeanTrade` at the delayed median; close-only, reduce-only, orders, copy, shield,
   carry ledger reading lean positions; liquidation via takeover; margin/tier/dial checks on lean
   equity.
4. Off-chain: executor, keeper, maker, watchdog, app (`chain.ts` decoders + builders), docs.
5. X1 testnet: deploy, open lean markets beside v16, drills; then move users and wind v16 down.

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
- **Decided 2026-12-05: B, the on-chain median.** Option A needs no guardians of our own (Wormhole's
  19 guardians sign; anyone relays), but it is a deployment project and still covers only what Pyth
  lists. A stays possible later as one more source.

### 7.1 What was built (branch `decentralize/2026-12-05`)

- `PostPrice` (router tag 11) now writes into the reporter's **own** submission account
  (`["submission", feed, slot_index]`). Only keys in `reporter::REPORTERS` (5 slots) can post,
  each only into its own slot.
- `AggregatePrice` (new tag 45, **anyone** may send) takes the median of the submissions posted in
  the last `FRESH_SLOTS` = 2 slots, and writes it into the feed's report account only if `QUORUM`
  reporters are within `AGREE_BPS` = 1.5% of the median. Every filled slot's account must be passed,
  in order, so the caller cannot leave a reporter out to choose the median.
- Freshness is tied to the request delay: `FRESH_SLOTS < DELAY_SLOTS` (3) is a compile-time assert
  in the router. Every price in the median a request fills at was posted *after* the request landed,
  so nobody sees any part of their fill price before asking. Cost: reporters post about every slot
  (one tx for all feeds, roughly 1 XNT/day each at X1 fees).
- The agreeing reporters' spread is stored with the price and read as its confidence, so it raises
  the risk dial exactly as the old witness gap did. The witness check in `Advance` is gone.
- Slots: 0 = team reporter (the executor, `9Khh…`), 1 = team second key (the old witness, `DQA2…`),
  2–4 empty, for outside operators. `QUORUM` = 2 on X1 deployments while only the team's two keys
  exist (the same trust as reporter + witness before); **raise to 3 once slots 2–4 are filled.**
  Solana deployments keep quorum 1 (there the report only rescues requests Pyth did not serve).
- Off chain: `app/scripts/reporter-node.ts` (was `witness.ts`) is the package an outside operator
  runs with their own key and price source; `reporter-check.ts` shows every reporter's freshness and
  the median; the executor posts slot 0's price and aggregates in the same transaction; the Health
  page shows how many reporters agreed and their spread.
- Tests: 199 pass (median, quorum, 1 outlier, 2 colluding of 5, spread → dial, stale submissions,
  caller leaving a reporter out or reordering, a reporter writing another's slot).

### 7.2 Who chooses reporters: the reporters (option C, built 2026-12-05)

Decided by the user: the reporters govern their own set. Built in `router/src/reporters.rs`:

- The seats (up to 8) and the quorum live in an on-chain account (`["reporter_set"]`). Anyone creates
  it once (`InitReporterSet`, tag 46) from the build's starting list; after that the compiled
  `REPORTERS` list is never read. `PostPrice` and `AggregatePrice` read the set.
- A seated reporter proposes (tag 47): seat a key in an empty seat, remove a seat, or set the
  quorum. Reporters vote (tag 48). Approved at **more than half of the seated reporters, and at
  least the quorum**. Then a **7-day timelock**; after it anyone applies it (tag 49).
- Every applied change bumps the set's version; proposals made for an older version can't apply
  and anyone closes them (tag 50), as anyone can close one not approved within 30 days.
- **Silent reporters**: on X1 anyone removes a reporter with no BTC price for ~1 day (216,000 slots)
  without a vote (tag 51). Not on Solana, where reporters only post when Pyth fails.
- **Limits no vote can break**: the quorum stays above half of the seated reporters and at most
  their number; seating a reporter raises it to keep it above half (2 of 2 → 2 of 3 → 3 of 4 →
  3 of 5); a removal that would leave fewer reporters than the quorum is refused.
- Tools: `app/scripts/reporters.ts` (status, init, propose-add/remove/quorum, vote, execute,
  close, remove-silent).
- What still overrides it: the program upgrade key. Stage 2 (multisig + timelock) and Stage 4
  (burn) close that.

Deploy step (both networks): after the router upgrade, run
`NETWORK=… npx tsx scripts/reporters.ts init` **before** restarting the executor and reporter nodes:
`PostPrice` refuses every post until the set exists.

### 7.3 Still to do for the price

1. Recruit outside operators (other X1 validators, X1's oracle team). Each runs
   `reporter-node.ts` on their own machine with their own exchange sources. Seating each one is a
   reporters' vote plus 7 days; no program upgrade.
2. With 5 seated the quorum is 3 of 5 automatically; from then on no team key, and no two, set a price.
3. Move the team's second key to a separate machine with its own provider (today both team keys run
   on one server).
4. Reporter pay: the capped work pool (proposed, not built) would pay reporters per accepted median.

## 8. Fee and treasury decisions (2026-12-05)

- **The treasury is eliminated.** No key receives any fee (commit `d1610343`):
  - The 10% platform share of vault fees **stays in the market**: it now fills the market's work
    pool (section 9), which pays reporters and keepers and caps itself; depositors get the rest
    (85-95%), the opener 5%. No key receives any of it.
  - Market-opening fee, name / copy / badge / featured fees, and forfeited request bonds are
    **burned** (sent to the incinerator, emptied by X1 every block).
  - The 0.2% swap fee is removed.
  - Loss-cover withdrawal (tag 41) is deleted: a cover only pays depositors.
- **Removed with it** (all were paid from the treasury): the weekly contest, volume rebates and the
  first-month fee refund, with their payout scripts.
- **Gas sponsoring stays.** It is not a control point: the sponsor pays fees for others, and on
  mainnet that is ledger debt repaid at withdrawal (see the mainnet-drain rule).

## 9. The work pool (built 2026-12-05)

Decided by the user: up to 10% of fees pays the people who keep a market running, and the share
adjusts itself (nobody, team included, sets it). Built in `src/processor/workpool.rs` (vault) and
the router's tally (`credit_tally`):

- **Funding:** each `HarvestFees` puts up to 10% into the vault's pool (`OpenWorkPool`, tag 47,
  anyone opens it), but only until the pool holds 200 USDC. Beyond that the depositors keep it.
  Example: a quiet market harvesting 50 USDC gives 5 USDC (10%); a busy one harvesting 100,000 USDC
  tops the pool up by at most 200 USDC (0.2%). The pool's money stays in the vault's buffer, set
  aside like the opener's cut (outside the vault's value), and leaves only as pay.
- **Reporters:** `AggregatePrice` credits each reporter whose price agreed with the median in the
  feed's tally (`["tally", feed]`), at most once per 150 slots (about a minute), so calling it more
  often earns nothing. `PayReporters` (tag 48, anyone; the keeper sends it hourly) pays 0.002 USDC
  per credit to each seat holder's collateral account, pro rata if the pool is short; what a short
  pool cannot pay is not owed later. A new seat holder starts from 0. Each market on a feed pays from
  its own pool.
- **Keepers:** `ClaimKeeperPay` (tag 49), in the same transaction right after the work, pays 0.02 USDC
  for the roll of a flat vault (once per epoch), a margin top-up or a cover payment; at most 8 an
  epoch. Fills, liquidations, trigger orders, expiries and settlements with a position are already
  paid by the trader's bond (unchanged).
- The rates and cap are constants (testnet starting values): changing them is a program upgrade,
  so they freeze at the key burn. Revisit them from real testnet costs before mainnet.

## 10. Five-reporter test on X1 testnet (prepared 2026-12-05, waiting for funds)

- X1 deployment build starts the reporter set with 5 seats, quorum 3: seat 0 the executor
  (`9Khh…`), seat 1 `DQA2…` (old witness), seats 2-4 new keys `keys/reporter-seat{2,3,4}.json`
  (`ARa4…`, `5TCb…`, `Quuq…`). Each reads its own price source: executor jack0 + 8091, seat 1 8092,
  seats 2-4 ports 8093/8094/8095 (coinbase+bitstamp+okx, kraken+gemini+bybit,
  kucoin+bitfinex+mexc: only nine exchanges are supported, so they overlap partly).
- **One-server limit:** the public RPC allows ~40 sends per 5 s per IP for the whole server. Seats
  1-4 therefore run in one process (`reporter-node.ts` with `REPORTER_KEYS`), two keys per
  transaction, every 0.8 s (~2.5 tx/s). This tests the median, quorum, tally and pay; it does not
  test independent operators (each would have its own machine and RPC, where this limit does not
  bind). Watch whether quorum misses delay fills (FRESH_SLOTS = 2 is tight at 0.8 s).
- Deploy order: fund deployer (`AGrJS23h…`, ~3 XNT for the upgrade buffer + running costs) and seat
  keys (rent for their price accounts, ~0.05 XNT each); upgrade vault + router (devnet,x1 build;
  router grew to ~548 KB, extend the program account if needed); `scripts/reporters.ts init`;
  restart services (`deploy/x1-services.sh stop && start`); `OpenWorkPool` per vault happens in the
  keeper before its first harvest.
- Mainnet starts from its own list with outside operators, not these five team keys.
