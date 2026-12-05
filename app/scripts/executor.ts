// Router executor: fills queued trades at their target price and keeps every vault's mark fresh.
// Anyone can run one (the programs check everything); whoever fills a request earns its bond.
//
// For each live vault, every second and a half (without pause while a trade is queued):
//   1. Fill every request whose target the mark is at, once Percolator's price has reached it.
//      Percolator only takes new risk on an asset that is accrued to the current slot with every
//      position on it settled, so the fill carries those cranks (see `crankPlan` in chain.ts).
//      Their number depends on the slot the transaction lands in, so two versions are sent, one
//      crank apart: only the one that matches can succeed, and the request fills once.
//   2. Expire requests nobody filled within the grace period (their bond is forfeited).
//   3. Move the mark. Once a request's target time has passed, to the first Pyth price published
//      at or after it: fetched from Hermes (one request per target) and posted on chain.
//      Otherwise to Pyth's own sponsored feed account when it is newer (free: no Hermes call, no
//      posting), never past a pending target.
//   4. Every few minutes, refresh the shared feed accounts of feeds not listed yet, so opening a
//      market (which needs a price at most 300 s old) works. One batched Hermes request.
//
// Second price source: an exchange-median price service (JACK_URL). Its prices are unsigned, so
// they reach the chain through the router's reporter key (keys/reporter-keypair.json), which is
// trusted for them. With ORACLE=pyth (default) it is only the fallback: used for a request that
// Hermes has not served 20 s after its target, which is all the router accepts there. With
// ORACLE=jack (an X1 deployment, where there is no Pyth) it is the source, and the mark is also
// refreshed from it every 30 s or on a 0.3% move. The service has no history, so the executor
// records its stream itself to know the first price at or after a target.
//
// Hermes needs an API key (Pyth's free plan covers the feeds in chain.ts FEEDS). The key is read
// from HERMES_API_KEY or ~/.config/solana/percolator-test/hermes-key and never printed.
// Roles: anyone may run an executor for any part of the work, without asking anyone (the
// programs check everything, and pay for each piece of work out of whoever needed it done):
//   EXECUTOR_ROLES=trade         fill queued requests (earns each request's bond), with the price
//                                moves and settling their fills need
//   EXECUTOR_ROLES=maintenance   carry out standing orders (earns their keeper fee), bring copiers
//                                in line, expire requests nobody filled (a quarter of the bond),
//                                keep prices and accounts current, settle epochs, sweep, convert
//   EXECUTOR_ROLES=liquidation   queue the close of every account below its level (earns its
//                                liquidation reward from that account's keeper deposit)
// Default: all three. Several can run side by side; the first to do a piece of work is paid, a
// duplicate fails harmlessly and earns nothing.
// Failover: BACKUP_AFTER_SECS=N runs this one as a backup. It does a piece of work only once it
// has been due N seconds and nobody did it: a primary that stopped, ran out of fees or fell
// behind is covered within N seconds, and while it works the backup only reads.
// Run: RPC=... npx tsx scripts/executor.ts
// On X1 testnet: NETWORK=x1-testnet npx tsx scripts/executor.ts (the price service is then the
// source, the key is ~/.config/solana/percolator-x1/deployer.json, and no Hermes key is needed).
import { AddressLookupTableAccount, AddressLookupTableProgram, ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY, Transaction, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import * as fs from "fs";
import { createRequire } from "module";
import * as C from "../src/chain";
import * as S from "../src/social";

// Both SDKs are CommonJS; this package is an ES module.
const require = createRequire(import.meta.url);
const { Wallet } = require("@coral-xyz/anchor");
const { PythSolanaReceiver } = require("@pythnetwork/pyth-solana-receiver");

// FAST (default on X1): every step of a round builds on the state the step before it left as soon
// as that is processed, not once it is confirmed (one or two slots later). Reads, simulations and
// preflight then see the newest state. Nothing the programs check depends on it: a step built on
// a state that is later dropped simply fails and is retried on the next pass.
const FAST = process.env.FAST ? process.env.FAST === "1" : C.X1;
const SNAP: "processed" | "confirmed" = FAST ? "processed" : "confirmed";
const conn = new Connection(process.env.RPC ?? C.RPC_URL, { commitment: SNAP, disableRetryOnRateLimit: true, fetch: C.politeFetch(C.X1 ? 0 : 110) });
const snapshot = () => C.marketSnapshot(conn, SNAP);
/** A signature status that the next step may build on. */
const landed = (st: { confirmationStatus?: string | null; err?: unknown } | null | undefined) =>
  !!st && !st.err && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized" || (FAST && st.confirmationStatus === "processed"));
// How often a sent transaction is looked up while waiting for it. X1's RPC answers in under
// 0.1 s and does not throttle (170 requests a second went through); the public devnet one does.
// (Devnet's public RPC allows few getSignatureStatuses calls: polled every 0.4 s it answered 429
// to all of them for many minutes, and nothing was confirmed any more.)
// (POLL_MS: an executor of one of the markets added by the split checks less often, to stay inside
// the public RPC's limit for this server.)
const POLL_MS = Number(process.env.POLL_MS ?? (C.X1 ? 150 : 1_200));
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(
  process.env.KEYPAIR ?? `${process.env.HOME}/.config/solana/${C.X1 ? "percolator-x1" : "percolator-test"}/deployer.json`, "utf8"))));
// ---- the exchange-median price service, recorded locally ----
const ORACLE = process.env.ORACLE === "jack" || (C.X1 && process.env.ORACLE !== "pyth") ? "jack" : "pyth";
const HERMES = process.env.HERMES_URL ?? "https://pyth.dourolabs.app/hermes";
const API_KEY = ORACLE === "jack" ? "" : process.env.HERMES_API_KEY ?? fs.readFileSync(`${process.env.HOME}/.config/solana/percolator-test/hermes-key`, "utf8").trim();
const receiver = new PythSolanaReceiver({ connection: conn, wallet: new Wallet(payer) });
const FAR_BEHIND = 1_000; // slots: beyond this an asset is caught up before anything else is tried
const PRIORITY = 1_000; // micro-lamports per CU: devnet needs little
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
// ---- roles and failover (see the top of the file) ----
const ROLES = new Set((process.env.EXECUTOR_ROLES ?? "trade,maintenance,liquidation").split(",").map(x => x.trim()).filter(Boolean));
const can = (role: "trade" | "maintenance" | "liquidation") => ROLES.has(role);
const BACKUP_SECS = Number(process.env.BACKUP_AFTER_SECS ?? 0);
const dueSince = new Map<string, number>();
// A price on a market with positions counts as late past this age: the primary refreshes it every
// HELD_MARK_SECS on X1 (so up to about twice that between two refreshes is normal); on devnet a
// mark moves only with a new Pyth price, minutes apart when nothing trades.
const markLateSecs = () => (C.X1 ? 2 * HELD_MARK_SECS : 300);
/** Whether to do a piece of work that is due now: always for a primary; for a backup, once it has
 *  been due `BACKUP_SECS` (asked about on every pass while it is). */
/** After a refused mark refresh, how long that vault waits before the next (see `serviceMarks`). */
const REFRESH_HOLD_MS = Number(process.env.REFRESH_HOLD_MS ?? 5_000);
const refreshHold = new Map<string, number>();
/** Requests whose expiry the router refused, and when to try again (see the expire loop). */
const expireHold = new Map<string, number>(), expireTries = new Map<string, number>();
function overdue(work: string): boolean {
  if (!BACKUP_SECS) return true;
  const now = Date.now();
  let since = dueSince.get(work);
  if (since === undefined) { since = now; dueSince.set(work, now); }
  if (dueSince.size > 5_000) for (const [k, t] of dueSince) if (now - t > 600_000) dueSince.delete(k);
  const late = now - since >= BACKUP_SECS * 1000;
  if (late && now - since < BACKUP_SECS * 1000 + 2_000) log("failover", `taking over: ${work} has waited ${BACKUP_SECS} s`);
  return late;
}
// The step the executor entered last, for the watchdog's message when a pass never finishes.
let stage = "start", stageAt = Date.now();
// A step that held the loop up for long is logged: while it runs, no price is posted and no fill
// is sent, so it shows up directly as time to fill.
const SLOW_STEP_MS = Number(process.env.SLOW_STEP_MS ?? 1500);
const enter = (s: string) => { const took = Date.now() - stageAt; if (took > SLOW_STEP_MS && stage !== "idle") log("slow", `${stage} took ${(took / 1000).toFixed(1)} s`); stage = s; stageAt = Date.now(); };
// A rate-limited RPC call must not take the executor down: log it and carry on next pass.
process.on("unhandledRejection", e => log("rpc", String((e as any)?.message ?? e).split("\n")[0].slice(0, 120)));

// Price services, first = preferred: jack0 (the X1 team's), then our own copy
// (scripts/price-service.ts, run by deploy/x1-services.sh on 127.0.0.1:8091). Each one's stream is
// recorded on its own; prices are taken from the first one whose stream is live (a message in the
// last LIVE_SECS). jack0 was down for two days in October 2026 and X1 had no price at all.
const JACKS = (process.env.JACK_URLS ?? process.env.JACK_URL ?? "http://jack0.x1.xyz:8090,http://127.0.0.1:8091").split(",").map(s => s.trim()).filter(Boolean);
const JACK = JACKS.join(" then ");
const LIVE_SECS = 15;
const JACK_SYMBOL: Record<string, string> = { XAU: "GOLD", XAG: "SILVER" };
const IDLE_JUMP = process.env.IDLE_JUMP === "1";
const IDLE_MARK_SECS = Number(process.env.IDLE_MARK_SECS ?? 600);
const IDLE_MARK_MOVE = Number(process.env.IDLE_MARK_MOVE ?? 0.005);
const HELD_MARK_SECS = Number(process.env.HELD_MARK_SECS ?? 60);
const HELD_MARK_MOVE = 0.001;
// How often accounts are re-valued while nothing needs them (a fill always settles the accounts it
// needs itself). On X1 every compute unit costs, and re-valuing all accounts on every third pass
// was four fifths of the executor's fees (measured 2026-10-10): there, only once a price has moved
// SETTLE_MOVE since the last time, or after SETTLE_SECS. Liquidation is at 15% of the positions
// and Percolator's own level at 10%, so a quarter of a percent of delay is well inside the gap.
const SETTLE_SECS = Number(process.env.SETTLE_SECS ?? (C.X1 ? 120 : 0));
const SETTLE_MOVE = Number(process.env.SETTLE_MOVE ?? 0.0025);
let settledAt = 0;
const settledPrice = new Map<number, bigint>();
function settleDue(market: Uint8Array, assets: number[]) {
  if (!SETTLE_SECS || Date.now() - settledAt > SETTLE_SECS * 1000) return true;
  return assets.some(a => {
    const now = Number(C.decodeAsset(market, a).price), then = Number(settledPrice.get(a) ?? 0n);
    return !then || Math.abs(now - then) / then >= SETTLE_MOVE;
  });
}
function settledNow(market: Uint8Array, assets: number[]) {
  settledAt = Date.now();
  for (const a of assets) settledPrice.set(a, C.decodeAsset(market, a).price);
}
// On a rate-limited RPC (public devnet) the jobs that are not about a waiting trade run this
// seldom, so the passes that fill trades are not refused for want of requests.
const SLOW_JOBS_MS = Number(process.env.SLOW_JOBS_SECS ?? (C.X1 ? 0 : 15)) * 1000;
const SWEEP_MIN = C.X1 ? 1e9 : 0.02e9; // lamports: below this a sweep is not worth its fee
let sweptAt = 0, bookRent = 0, tiersAt = 0;
const URGENT_MARK_MOVE = 0.01; // a move this large on a market with positions is posted even while trades are queued elsewhere
const reporter = (() => {
  const p = process.env.REPORTER_KEY ?? "../keys/reporter-keypair.json";
  return fs.existsSync(p) ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8")))) : null;
})();
type Sample = { t: number; price: number }; // t: unix seconds of the freshest quote used
// One record per service: url -> symbol -> samples, and when its stream last said anything.
const samplesBy = new Map<string, Map<string, Sample[]>>(JACKS.map(u => [u, new Map()]));
const heardAt = new Map<string, number>();
let jackSymbols = "", disagreeAt = 0;

/** Keeps a ten-minute record of every service's stream for `symbols` (each reconnects by itself). */
async function recordJack(symbols: string[]) {
  const want = [...new Set(symbols.map(s => JACK_SYMBOL[s] ?? s))].sort().join(",");
  if (!want || want === jackSymbols) return;
  jackSymbols = want;
  await Promise.all(JACKS.map(u => recordOne(u, want)));
}
async function recordOne(url: string, want: string) {
  const samples = samplesBy.get(url)!;
  for (;;) {
    if (jackSymbols !== want) return; // the set of markets changed: a newer recorder took over
    try {
      const r = await fetch(`${url}/v1/stream/prices?symbols=${want.toLowerCase()}`);
      if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done || jackSymbols !== want) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const line = buf.slice(0, i).split("\n").find(l => l.startsWith("data: "));
          buf = buf.slice(i + 2);
          if (!line) continue;
          heardAt.set(url, Date.now());
          for (const x of JSON.parse(line.slice(6)).data ?? []) {
            if (x.status !== "ok" || !(x.price > 0)) continue; // only prices enough exchanges agree on
            const list = samples.get(x.symbol) ?? samples.set(x.symbol, []).get(x.symbol)!;
            const t = Math.floor(new Date(x.updatedAt).getTime() / 1000);
            if (list.length && t < list[list.length - 1].t) continue;
            list.push({ t, price: x.price });
            while (list.length && list[0].t < t - 600) list.shift();
          }
        }
      }
    } catch (e: any) {
      log(`price service ${url} stream:`, String(e?.message ?? e).slice(0, 80));
    }
    await new Promise(r => setTimeout(r, 3000));
  }
}

/** The samples of `symbol` from the first service whose stream is live (said anything in the
 *  last LIVE_SECS) and that has a price for it. Not by the age of the symbol's own last price:
 *  jack0 only sends a symbol when its price changes, and a quiet minute is no outage. A switch is
 *  logged. Nothing (no price) while two live services disagree by more than 1%. */
const usingBy = new Map<string, string>();
function jackSamples(symbol: string): Sample[] {
  const sym = JACK_SYMBOL[symbol] ?? symbol;
  const now = Date.now();
  const live = JACKS.filter(u => now - (heardAt.get(u) ?? 0) < LIVE_SECS * 1000)
    .map(u => ({ u, list: samplesBy.get(u)!.get(sym) ?? [] }))
    .filter(x => x.list.length);
  if (!live.length) return [];
  // Two live services more than 1% apart: one of them is wrong, and nobody can tell which, so no
  // price is posted for this symbol until they agree again (the reporter key would otherwise put
  // a wrong price on chain, and fills and liquidations would follow it).
  if (live.length > 1) {
    const a = live[0].list[live[0].list.length - 1].price, b = live[1].list[live[1].list.length - 1].price;
    if (Math.abs(a / b - 1) > 0.01) {
      if (now - disagreeAt > 60_000) { disagreeAt = now; log(`price services disagree on ${sym} by more than 1%, no price posted: ${live[0].u} ${a}, ${live[1].u} ${b}`); }
      return [];
    }
  }
  const was = usingBy.get(sym);
  if (live[0].u !== was) { if (was) log(`${sym} prices now from ${live[0].u} (was ${was})`); usingBy.set(sym, live[0].u); }
  return live[0].list;
}

/** The first recorded price with a timestamp at or after `t`, and the timestamp of the one
 *  before it (which is before `t`), or null if the record does not cover `t` yet. */
function jackFirstAtOrAfter(symbol: string, t: number): { price: bigint; publish: number; prev: number } | null {
  const list = jackSamples(symbol);
  const i = list.findIndex(x => x.t >= t);
  if (i > 0) return { price: BigInt(Math.round(list[i].price * 1e6)), publish: list[i].t, prev: list[i - 1].t };
  // The service sends a symbol only when its price changes, and a quiet price went up to 12 s
  // without a message (measured 2026-11-05), each second of it added to the fill. Once the
  // target is HOLD_SECS past and the stream is live (jackSamples), no tick at or after the
  // target means the price at the target is the last one: it is posted at the target time.
  const last = list[list.length - 1];
  if (i < 0 && last && last.t < t && Date.now() / 1000 >= t + HOLD_SECS)
    return { price: BigInt(Math.round(last.price * 1e6)), publish: t, prev: last.t };
  return null; // too early for either, or no earlier sample to bound it
}
/** Seconds after a target with no new tick before the price is taken as unchanged at the
 *  target: room for a tick from just before the target still on its way (jack0's reached this
 *  server at most 0.17 s after their quote time, median 0.06 s, measured 2026-11-05). */
const HOLD_SECS = Number(process.env.HOLD_SECS ?? 0.4);
/** True once a request with target `t` is past its grace period. A target is in slots (an X1
 *  router since 2026-11-05) or, above C.LEGACY_TIME, in unix seconds. */
const graceOver = (t: number, slot: number | bigint, now: number) => (t > C.LEGACY_TIME ? now > t + C.ROUTER_GRACE_SECS : Number(slot) > t + C.ROUTER_GRACE_SLOTS);
/** Slot time: the price is posted this many slots before the target slot, so that it lands in
 *  the target slot or just after (a transaction sent now lands in this slot or the next). One
 *  that lands early only moves the mark; the next pass posts again. */
const POST_LEAD_SLOTS = Number(process.env.POST_LEAD_SLOTS ?? 1);
function jackLatest(symbol: string) {
  const list = jackSamples(symbol);
  return list.length >= 2 ? { price: BigInt(Math.round(list[list.length - 1].price * 1e6)), publish: list[list.length - 1].t, prev: list[list.length - 2].t } : null;
}

/** Posts a reported price and moves the vault's mark to it, in one transaction. */
/** `catchUpFirst`: for a price a trade is waiting on. The markets fell behind while it waited
 *  (routine cranking stops then), and every account has to be settled next: the catch-up rides in
 *  this transaction, ahead of the price, instead of taking a round of its own afterwards. */
/** The catch-up cranks a price push needs in front of it (`C.pushCranks`), from the market as it
 *  is now. A market too far behind for one transaction is caught up in transactions of its own
 *  first. `null`: still too far behind, so the price must not be sent (Percolator refuses it).
 *  `all`: cover every market being serviced (the accounts are settled next), otherwise only this
 *  one, so the cranks of two markets' price transactions never take each other's work. */
async function cranksForPush(v: C.Vault, all = false): Promise<{ cranks: TransactionInstruction[]; market: Uint8Array } | null> {
  for (let round = 0; ; round++) {
    const [m, clock] = await conn.getMultipleAccountsInfo([C.MARKET, SYSVAR_CLOCK_PUBKEY]);
    if (!m || !clock) return null;
    const market = new Uint8Array(m.data);
    const slot = Number(new DataView(clock.data.buffer, clock.data.byteOffset).getBigUint64(0, true));
    const own = C.decodeAsset(market, v.assetIndex);
    const shared = all && servicedAssets.length > 0;
    // (Without open positions the push is not refused; the shared catch-up still rides along.)
    if (!shared && own.oiLong === 0n && own.oiShort === 0n) return { cranks: [], market };
    const assets = shared ? [...servicedAssets.filter(a => a !== v.assetIndex), v.assetIndex] : [v.assetIndex];
    const oldest = Math.min(...assets.map(a => Number(C.decodeAsset(market, a).slotLast)));
    const crank = C.crank(payer.publicKey, v.lpPortfolio, assets);
    const k = C.pushCranks(slot, oldest);
    if (k !== null) return { cranks: Array(k).fill(crank), market };
    if (round >= 3 || !(await catchUp(`catch up ${v.feed?.symbol} before its price`, crank, slot - oldest, true))) return null;
  }
}

async function advanceReported(v: C.Vault, u: { price: bigint; publish: number; prev: number }, why: string, catchUpFirst = false, slotTime = false, tries = 3): Promise<boolean> {
  enter("advanceReported");
  if (!reporter) return false;
  // The previous timestamp must be before the new one, and the account only moves forward.
  const prev = Math.min(u.prev, u.publish - 1);
  const ready = await cranksForPush(v, catchUpFirst);
  if (!ready) {
    log("fail", `mark ${v.feed!.symbol} -> reported ${u.publish} (${why})`, "the market is too far behind for a price: not sent");
    return false;
  }
  const { cranks: lagCranks, market } = ready;
  // Our own submission (reporter slot of our key): its publish time only moves forward.
  await C.loadReporterSet(conn);
  const posted = await conn.getAccountInfo(C.submissionAddress(v.feed!.id, C.reporterIndex(reporter.publicKey)));
  // A price that is already posted (the service's timestamp has not moved since: a stock outside
  // its trading hours, say) is not posted again; the mark only moves to it.
  const have = posted ? C.decodeReport(new Uint8Array(posted.data)).publish : 0;
  // Slot time: the price's place is the slot its post lands in, so it is always posted (once a
  // slot), with a publish time that never goes back.
  const repost = slotTime || have < u.publish;
  const publish = slotTime ? Math.max(u.publish, have) : u.publish;
  // Our price, then the reporters' median (it needs a quorum of fresh, agreeing prices), then the mark.
  const ixs = [...lagCranks, ...(repost ? C.reportedPrice(reporter.publicKey, payer.publicKey, v.feed!.id, u.price, publish, Math.min(prev, publish - 1)) : []), C.advanceMark(v, C.reportAddress(v.feed!.id), market)];
  // Catch-up cranks do more work the later they land than the simulation saw: more room then.
  const head = C.X1 ? [await C.computeLimit(conn, payer.publicKey, ixs, lagCranks.length ? 1.5 : 1.2)] : budget();
  const tx = new Transaction().add(...head, ...ixs);
  try {
    const sig = await conn.sendTransaction(tx, repost ? [payer, reporter] : [payer]);
    await confirmed(sig);
    log("ok", `mark ${v.feed!.symbol} -> reported ${Number(u.price) / 1e6} at ${u.publish} (${why})`);
    return true;
  } catch (e: any) {
    const logs: string[] = e?.logs ?? [];
    log("fail", `mark ${v.feed!.symbol} -> reported ${u.publish} (${why}${lagCranks.length ? `, with ${lagCranks.length} catch-up crank(s)` : ""})`, String(e?.message ?? e).split("\n")[0].slice(0, 100), logs.filter(l => /failed|error/.test(l)).slice(-1)[0] ?? "");
    // Someone else's crank may have landed first (ours then had nothing to do), or the market fell
    // further behind meanwhile: again, with the cranks it needs now. Never without them.
    const behind = logs.some(l => l.endsWith("failed: custom program error: 0x13"));
    return (lagCranks.length || behind) && tries > 1 ? advanceReported(v, u, why, false, slotTime, tries - 1) : false;
  }
}

// ---- Hermes (rate-limited: back off for a minute on 429, as Hermes asks) ----
let hermesCalls = 0;
let backoffUntil = 0;
type Update = { vaa: string; publish: number; prev: number; feed: string };

async function hermes(path: string): Promise<any | null> {
  enter("hermes");
  if (Date.now() < backoffUntil) return null;
  hermesCalls++;
  const r = await fetch(`${HERMES}${path}`, { headers: { Authorization: `Bearer ${API_KEY}` }, signal: AbortSignal.timeout(10_000) });
  if (r.status === 429) {
    backoffUntil = Date.now() + 60_000;
    log("hermes rate limit: backing off 60 s");
    return null;
  }
  if (!r.ok) {
    log("hermes", r.status, path.split("?")[0]);
    return null;
  }
  return r.json();
}

const ids = (feeds: string[]) => feeds.map(f => `ids%5B%5D=${f}`).join("&");
const updates = (j: any): Update[] =>
  (j?.parsed ?? []).map((p: any, i: number) => ({ vaa: j.binary.data[Math.min(i, j.binary.data.length - 1)], publish: Number(p.price.publish_time), prev: Number(p.metadata.prev_publish_time), feed: p.id }));

/** The first Pyth update for `feed` published at or after `t` (prev_publish_time < t <= publish_time). */
async function firstAtOrAfter(feed: string, t: number): Promise<Update | null> {
  for (let s = t; s < t + 3; s++) {
    const u = updates(await hermes(`/v2/updates/price/${s}?${ids([feed])}&encoding=base64&parsed=true`))[0];
    if (!u) continue;
    if (u.prev < t && t <= u.publish) return u;
    if (u.publish >= t) return null;
  }
  return null;
}

// ---- chain ----
/** Waits for a signature by polling (the public RPC rate-limits the websockets confirmTransaction uses). */
async function confirmed(sig: string, processedIsEnough = FAST) {
  enter("confirmed");
  // By the clock, not by the number of polls: on a throttled RPC one poll can take many seconds,
  // and counting polls let this wait for minutes without a word (devnet, 2026-10-13).
  for (const until = Date.now() + 20_000; Date.now() < until; ) {
    await new Promise(r => setTimeout(r, POLL_MS));
    const st = (await conn.getSignatureStatuses([sig]).catch(() => null))?.value?.[0];
    if (st?.err) throw new Error(`transaction failed: ${JSON.stringify(st.err)}`);
    if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized" || (processedIsEnough && st?.confirmationStatus === "processed")) return;
  }
  throw new Error("not confirmed within 20 s");
}

/** Sends (with preflight). Only fills wait for confirmation; routine work is checked again on the
 *  next pass from chain state, so it must never hold up a trade's fill. */
async function send(label: string, ixs: TransactionInstruction[], wait = false) {
  enter("send");
  const head = await budgetFor(ixs);
  try {
    // (Through the lookup table when there is one: shorter, so more fits in a transaction.)
    const sig = ALTS.length ? await sendIxs([...head, ...ixs], false) : await conn.sendTransaction(new Transaction().add(...head, ...ixs), [payer]);
    if (wait) await confirmed(sig);
    log(wait ? "ok" : "sent", label);
    return true;
  } catch (e: any) {
    const logs: string[] = e?.logs ?? [];
    // The failing instruction is the last top-level one that started (the budget instructions come first).
    const at = logs.filter(l => l.endsWith("invoke [1]")).length - 1 - head.length;
    const ix = ixs[at];
    const what = ix?.data[0] === 5 ? `crank #${at} asset ${ix.data[10]} via ${ix.keys[2].pubkey.toBase58().slice(0, 6)}` : ix ? `instruction #${at}` : "";
    log("fail", label, String(e?.message ?? e).split("\n")[0].slice(0, 120), logs.filter(l => /failed|error/.test(l)).slice(-1)[0] ?? "", what);
    return false;
  }
}

/** Sends the Pyth builder's transactions in order (post, consume, close), confirming each by polling. */
async function sendBuilt(txs: { tx: any; signers: any[] }[]) {
  enter("sendBuilt");
  // Each transaction builds on the one before, so they go in order; only the last has to be
  // confirmed before acting on it, the others just have to have been processed.
  for (const [i, { tx, signers }] of txs.entries()) {
    tx.sign([payer, ...signers]);
    const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
    await confirmed(sig, i < txs.length - 1);
  }
}

/** Posts one verified update (ephemeral account) and moves the vault's mark to it. */
async function advancePosted(v: C.Vault, u: Update) {
  enter("advancePosted");
  const ready = await cranksForPush(v);
  if (!ready) return log("fail", `mark ${v.feed!.symbol}`, "the market is too far behind for a price: not sent");
  const { cranks, market } = ready;
  const builder = receiver.newTransactionBuilder({ closeUpdateAccounts: true });
  await builder.addPostPriceUpdates([u.vaa]);
  await builder.addPriceConsumerInstructions(async (getAccount: (id: string) => any) => [
    ...cranks.map(instruction => ({ instruction, signers: [], computeUnits: 300_000 })),
    { instruction: C.advanceMark(v, getAccount("0x" + v.feed!.id), market), signers: [] },
  ]);
  try {
    const txs = await builder.buildVersionedTransactions({ computeUnitPriceMicroLamports: PRIORITY });
    const t0 = Date.now();
    await sendBuilt(txs);
    log("ok", `mark ${v.feed!.symbol} -> Pyth ${u.publish} (target price; ${txs.length} transactions, ${((Date.now() - t0) / 1000).toFixed(1)} s, started ${(t0 / 1000 - u.publish).toFixed(1)} s after the price was published)`);
  } catch (e: any) {
    log("fail", `mark ${v.feed!.symbol} -> ${u.publish}`, String(e?.message ?? e).slice(0, 140));
  }
}

let traderKeys: PublicKey[] = [];
let traderKeysAt = 0;
/** The requests a book lists, in the order they were queued. A request lives at its owner's
 *  address, so they are found by a scan of the router's request accounts. A public RPC node's
 *  scan can be some seconds behind the chain; a request it misses would never be filled (and the
 *  mark cannot move past it), so whatever the scan lacks is looked up through the traders'
 *  accounts, each of which names its pending request and is read directly. */
async function requestsOf(v: C.Vault, b: C.Book) {
  enter("requestsOf");
  if (!b.pending.length) return [];
  const listed = (r: C.RouterRequest) => b.pending.some(p => p.id === r.id);
  // The book names its requests (since 2026-11-05): read exactly those. Only requests it does not
  // name (queued before the book was grown) need the search through the router's accounts.
  const named = b.pending.filter(p => p.key);
  const found: C.RouterRequest[] = [];
  for (let i = 0; i < named.length; i += 100) {
    const part = named.slice(i, i + 100);
    for (const [j, a] of (await conn.getMultipleAccountsInfo(part.map(p => p.key!))).entries()) {
      if (a && a.data.length === C.REQUEST_LEN) { const r = C.decodeRequest(part[j].key!, new Uint8Array(a.data)); if (listed(r)) found.push(r); }
    }
  }
  if (named.length < b.pending.length) found.push(...(await C.pendingRequests(conn, v.key)).filter(r => listed(r) && !found.some(x => x.id === r.id)));
  // (Every request named: one that is not there any more has just been filled or expired.)
  if (named.length === b.pending.length) return found;
  if (found.length < b.pending.length) {
    if (Date.now() - traderKeysAt > 20_000) {
      traderKeys = (await conn.getProgramAccounts(C.ROUTER, { filters: [{ dataSize: C.TRADER_LEN }], dataSlice: { offset: 0, length: 0 } })).map(a => a.pubkey);
      traderKeysAt = Date.now();
    }
    // (A main account's requests live at its wallet's address, an isolated account's at its own.)
    const owners: { at: PublicKey; sub: number }[] = [];
    for (let i = 0; i < traderKeys.length; i += 100) {
      const chunk = traderKeys.slice(i, i + 100);
      for (const [j, a] of (await conn.getMultipleAccountsInfo(chunk)).entries()) {
        if (!a) continue;
        const t = C.decodeTrader(new Uint8Array(a.data));
        if (t.hasPending && t.pendingVault.equals(v.key) && !found.some(r => r.id === t.pendingId)) owners.push({ at: t.sub ? chunk[j] : t.wallet, sub: t.sub });
      }
    }
    // (A settlement has no trader behind it: ours is at our own address.)
    const keys = [...owners.map(o => C.requestAddress(v.key, o.at)), C.requestAddress(v.key, payer.publicKey, true)];
    for (const [i, a] of (await conn.getMultipleAccountsInfo(keys)).entries()) {
      if (!a || a.data.length !== C.REQUEST_LEN) continue;
      const r = C.decodeRequest(keys[i], new Uint8Array(a.data), owners[i]?.sub);
      if (listed(r) && !found.some(x => x.id === r.id)) found.push(r);
    }
  }
  return found.sort((x, y) => Number(x.id - y.id));
}

type Snapshot = { book: Uint8Array | null; feed: Uint8Array | null; market: Uint8Array; slot: bigint };

const prepared = new Set<string>(); // requests whose assets were brought current while they waited
const LAND_SLOTS = 6; // slots between reading the chain and a transaction landing, roughly
const budget = () => [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: PRIORITY })];
/** The budget instructions for a transaction that is really sent. On Solana, the maximum and a
 *  small priority fee. On X1 every compute unit asked for costs 10 lamports, so: what a
 *  simulation says the instructions use plus a margin, and no priority fee. `atLeast` is for a
 *  transaction that may land in a later state than the one simulated. */
async function budgetFor(ixs: TransactionInstruction[], atLeast = 0): Promise<TransactionInstruction[]> {
  if (!C.X1) return budget();
  const fit = await C.computeLimit(conn, payer.publicKey, ixs, 1.2, ALTS);
  const units = Math.min(1_400_000, Math.max(fit.data.readUInt32LE(1), atLeast));
  return [ComputeBudgetProgram.setComputeUnitLimit({ units })];
}

/** Simulates `k` lag cranks, the settlement cranks and `tail`, and adjusts to what the chain
 *  reports: a crank with nothing to do is dropped, and a trade refused because an asset is still
 *  behind gets one more lag crank. Returns what would succeed now, or why nothing does. */
async function tune(lagCrank: TransactionInstruction, k: number, settle: TransactionInstruction[], tail: TransactionInstruction[]) {
  enter("tune");
  const seen: string[] = [];
  // A load-balanced RPC answers from nodes a slot or so apart: one says k cranks leave the asset
  // behind (21), the next that k + 1 has a crank with nothing to do (22). That is exactly the
  // boundary the fill's two versions (k and k + 1, see `race`) are sent for: stop there.
  let shortAt = -1, overAt = -1;
  for (let round = 0; round < 10; round++) {
    // The simulation replaces the blockhash, so any well-formed one will do.
    // (A transaction over 1,232 bytes cannot even be encoded: "too large", and the caller sends less.)
    let r;
    try {
      const msg = new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: PublicKey.default.toBase58(), instructions: [...budget(), ...Array(k).fill(lagCrank), ...settle, ...tail] }).compileToV0Message(ALTS);
      r = await conn.simulateTransaction(new VersionedTransaction(msg), { sigVerify: false, replaceRecentBlockhash: true });
    } catch (e: any) {
      if (/overruns|too large|Transaction too large/i.test(String(e?.message ?? e))) {
        if (settle.length > 1) { settle = settle.slice(0, Math.ceil(settle.length / 2)); continue; }
        return "too large";
      }
      throw e;
    }
    const err: any = r.value.err;
    if (!err) return { k, settle };
    const i = (err.InstructionError?.[0] ?? -1) - 2, code = err.InstructionError?.[1]?.Custom;
    seen.push(`${code ?? JSON.stringify(err.InstructionError?.[1])} at ${i} of ${k}+${settle.length}+${tail.length}`);
    const why = err.InstructionError?.[1];
    // Out of compute (with many markets the cranks alone come close to a transaction's limit):
    // settle fewer portfolios in this transaction; the rest follow on later passes.
    if ((why === "ProgramFailedToComplete" || why === "ComputationalBudgetExceeded") && settle.length > 1) settle = settle.slice(0, Math.ceil(settle.length / 2));
    else if (code === 22 && i >= 0 && i < k) {
      overAt = k;
      if (shortAt === k - 1) return { k: k - 1, settle };
      k--;
    }
    else if (code === 22 && i >= k && i < k + settle.length) settle = settle.filter((_, j) => j !== i - k);
    else if (code === 21 && i >= k && k < 12) {
      shortAt = k;
      if (overAt === k + 1) return { k, settle };
      k++;
    }
    // EngineCounterUnderflow (engine with upstream PR #226): this account cannot be settled
    // before one of the others is (seen on X1 and devnet on 2026-10-13). The others go now,
    // this one on the next pass.
    else if (code === 25 && i >= k && i < k + settle.length && settle.length > 1) settle = settle.filter((_, j) => j !== i - k);
    else return `simulation failed at instruction ${i} of ${k} + ${settle.length} + ${tail.length}: ${JSON.stringify(err)}`;
  }
  return `simulation kept changing: ${seen.join("; ")}`;
}

/** When a router liquidation was last queued for an account (`watch`): its backstop waits for it. */
const liquidationQueuedAt = new Map<string, number>();
/** When an account close to its liquidation level was last re-valued ahead of its turn (`watch`). */
const revaluedAt = new Map<string, number>();
/** How long the backstop leaves an account whose router liquidation is queued, while it still has
 *  money left: the router closes it against the vault at the next price (4 to 6 s), and Percolator's
 *  own liquidation would put the whole market on closing only. */
const BACKSTOP_WAIT_MS = 15_000;
/** When the backstop crank (`watch`) was last sent for an account. */
const backstopAt = new Map<string, number>(), backstopTries = new Map<string, number>();
/** How many liquidations are queued in one transaction (`watch`). */
const LIQ_PER_TX = Number(process.env.LIQ_PER_TX ?? 6);
/** How many fills go in one transaction when several requests share a price. */
// (Two since the fee accounts were added to a fill, 2026-10-29: three fills and three lag cranks
// came to 1,234 bytes, over a transaction's 1,232.)
// (Four with the lookup table, `ensureAlt`: the shared accounts then take a byte each.)
const FILLS_PER_TX_ENV = process.env.FILLS_PER_TX;
let FILLS_PER_TX = Number(FILLS_PER_TX_ENV ?? 2);

/** Fills requests that wait at the vault's current mark together, `FILLS_PER_TX` to a
 *  transaction, when none of them needs accounts settled first (true right after a fill at that
 *  price). Returns the ids sent in a transaction that landed; the others are filled one by one
 *  as before (a group whose simulation fails is not sent). */
/** `lazy` (router `lazy`): only the traders' own accounts must be up to date for a request to
 *  join a group; the vault's account, if out of date, is re-valued once in front of the group. */
async function fillTogether(v: C.Vault, b: C.Book, rs: C.RouterRequest[], lazy = false): Promise<bigint[]> {
  const done: bigint[] = [];
  if (FILLS_PER_TX < 2 || !rs.length) return done;
  const snap = await snapshot();
  const ready: C.RouterRequest[] = [];
  let lagCrank: TransactionInstruction | undefined, lag = 0;
  let vaultCrank: TransactionInstruction | undefined;
  for (const r of rs) {
    const plan = C.crankPlan(snap, payer.publicKey, v.lpPortfolio, v.assetIndex, r.wallet, [], r.sub);
    if (lazy) {
      const mine = C.routerPortfolio(r.wallet, r.sub);
      if (plan.resets.length || plan.settle.some(ix => ix.keys[2]?.pubkey.equals(mine))) continue;
      vaultCrank ??= plan.settle.find(ix => ix.keys[2]?.pubkey.equals(v.lpPortfolio));
    } else if (plan.settle.length || plan.resets.length) continue;
    lagCrank ??= plan.lagCrank;
    lag = Math.max(lag, plan.lag);
    ready.push(r);
  }
  if (!lagCrank || !ready.length) return done;
  const k = Math.max(1, Math.ceil((lag + LAND_SLOTS) / 10));
  if (k > 6) return done;
  const sends: Promise<void>[] = [];
  const groups: C.RouterRequest[][] = [];
  // Even groups, all sent at once: 4 requests go as 2 + 2, not 3 and then 1 on its own after
  // them (which cost the round about half a second). A group of one is an ordinary fill.
  const n = Math.ceil(ready.length / FILLS_PER_TX);
  for (let i = 0; i < n; i++) groups.push(ready.slice(Math.floor(i * ready.length / n), Math.floor((i + 1) * ready.length / n)));
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    if (!group.length) continue;
    const tail = group.map(r => C.fillRequest(payer.publicKey, v, r, lazy));
    const t = await tune(lagCrank, k, vaultCrank ? [vaultCrank] : [], tail);
    // More than one transaction's compute (a fill that books a large gain or loss costs more):
    // the group goes as two smaller ones.
    if (typeof t === "string" && /ProgramFailedToComplete|ComputationalBudgetExceeded|too large/.test(t) && group.length >= 2) {
      const half = Math.ceil(group.length / 2);
      groups.push(group.slice(0, half), group.slice(half));
      continue;
    }
    // Percolator's price has not walked to the mark yet (NotConverged, 0x570a): the requests go one
    // by one, whose path waits for it. Not a failure.
    if (typeof t === "string" && t.includes(`"Custom":${0x570a}`)) continue;
    if (typeof t === "string") {
      // What the program said (the simulation's last lines), for a group that cannot go together.
      const msg = new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: PublicKey.default.toBase58(), instructions: [...budget(), ...Array(k).fill(lagCrank), ...tail] }).compileToV0Message(ALTS);
      const sim = await conn.simulateTransaction(new VersionedTransaction(msg), { sigVerify: false, replaceRecentBlockhash: true }).catch(() => null);
      log("fail", `fill ${group.length} together on ${v.feed?.symbol} (${group.map(r => `#${r.id}${r.size === 0n ? " close" : ""}`).join(" ")})`, `${t} | ${(sim?.value.logs ?? []).filter(l => /log:|failed/.test(l)).slice(-3).join(" | ")}`);
      continue;
    }
    const crank = lagCrank;
    const pre = t.settle;
    const version = (n: number, withPre = true) => [...Array(n).fill(crank), ...(withPre ? pre : []), ...tail];
    // The groups go out side by side, and the first to land brings the assets to the current
    // slot: a later one landing in that same slot needs no lag crank at all. (The versions differ
    // only in their cranks, and at most one of them fits the slot it lands in.)
    // (Markets fill side by side as well, so even the first group may land behind another's.)
    // (On devnet a transaction can land a crank's worth of slots later than expected: one more there.)
    // (Lazy: the vault's re-valuation in front is only right for the first group to land; a
    // version without it for the others.)
    const versions = [version(t.k), version(t.k + 1), ...(C.X1 ? [] : [version(t.k + 2)]), ...(t.k > 0 ? [version(0)] : []), ...(pre.length ? [version(t.k, false), version(0, false)] : [])];
    sends.push(race(`fill ${group.length > 1 ? `${group.length} together ` : ""}on ${v.feed?.symbol}: ${group.map(r => `#${r.id}`).join(" ")} at ${Number(b.markPrice) / 1e6}`, versions).then(ok => { if (ok) done.push(...group.map(r => r.id)); }));
  }
  await Promise.all(sends);
  return done;
}

// Which version of a race landed, counted per kind of race (its first word and how many versions
// it had), so the one that usually lands goes out first.
const raceWins = new Map<string, number[]>();
// How long the first version gets before the others follow anyway (a version that neither lands
// nor fails in that time is usually just slow, and the others cannot both succeed with it).
const FIRST_ALONE_MS = Number(process.env.RACE_FIRST_MS ?? 1_500);

// ---- address lookup table (X1): the accounts every fill shares are named by a one-byte index
// instead of 32 bytes, so a transaction holds four fills instead of two (a transaction is at most
// 1,232 bytes). One table per executor key, kept in deploy/logs; ALT=0 turns it off.
let ALTS: AddressLookupTableAccount[] = [];
const ALT_ON = C.X1 && process.env.ALT !== "0";
// (One per market: an executor serves one market, and several may share a wallet.)
const altFile = () => `../deploy/logs/alt-${C.NETWORK}-${payer.publicKey.toBase58()}${process.env.MANIFEST_JSON ? "-" + C.MARKET.toBase58().slice(0, 8) : ""}.json`;
async function ensureAlt(vaults: C.Vault[]) {
  if (!ALT_ON || !vaults.length) return;
  const want = new Set<string>([C.MARKET, C.ROUTER, C.VAULT_PROGRAM, C.PERCOLATOR, C.routerAuthority(), C.tiersAddress(), SystemProgram.programId, ComputeBudgetProgram.programId, SYSVAR_CLOCK_PUBKEY,
    C.reporterSetAddress(),
    ...(reporter ? [reporter.publicKey] : []),
    // (A price is the median of every seated reporter's submission, so a fill with its price names
    // them all, and the feed's tally: about 230 bytes without the table.)
    ...vaults.flatMap(v => [v.key, C.bookAddress(v.key), v.lpPortfolio, v.delegate, C.carryAddress(v.key), C.rangeAddress(v.key),
      ...(v.feed ? [C.reportAddress(v.feed.id), C.tallyAddress(v.feed.id), ...C.reporterSlots().map(i => C.submissionAddress(v.feed!.id, i))] : [])]),
  ].map(k => k.toBase58()));
  // (Signers cannot be read from a table: the reporter signs its price posts, so it stays out.)
  if (reporter) want.delete(reporter.publicKey.toBase58());
  let addr: PublicKey | null = null;
  try { addr = new PublicKey(JSON.parse(fs.readFileSync(altFile(), "utf8")).address); } catch { /* none yet */ }
  let table = addr ? (await conn.getAddressLookupTable(addr).catch(() => null))?.value ?? null : null;
  if (!table) {
    const slot = await conn.getSlot("finalized");
    const [create, created] = AddressLookupTableProgram.createLookupTable({ authority: payer.publicKey, payer: payer.publicKey, recentSlot: slot });
    if (!(await send("create the executor's lookup table", [create], true))) return;
    fs.writeFileSync(altFile(), JSON.stringify({ address: created.toBase58() }));
    addr = created;
  }
  const have = new Set((table?.state.addresses ?? []).map(k => k.toBase58()));
  const missing = [...want].filter(k => !have.has(k)).map(k => new PublicKey(k));
  for (let i = 0; i < missing.length; i += 20) {
    await send(`add ${Math.min(20, missing.length - i)} accounts to the lookup table`, [AddressLookupTableProgram.extendLookupTable({ lookupTable: addr!, authority: payer.publicKey, payer: payer.publicKey, addresses: missing.slice(i, i + 20) })], true);
  }
  // (A table's new entries can be used from the next slot on.)
  if (missing.length) await new Promise(r => setTimeout(r, 1_500));
  table = (await conn.getAddressLookupTable(addr!).catch(() => null))?.value ?? null;
  ALTS = table ? [table] : [];
  if (table) log(`lookup table ${addr!.toBase58()}: ${table.state.addresses.length} accounts`);
}
let blockhash = { hash: "", at: 0 };
async function recentBlockhash() {
  if (Date.now() - blockhash.at > 2_000) blockhash = { hash: (await conn.getLatestBlockhash("processed")).blockhash, at: Date.now() };
  return blockhash.hash;
}
/** Sends `ixs` signed by the payer: through the lookup table when there is one. */
async function sendIxs(ixs: TransactionInstruction[], skipPreflight = true, signers: Keypair[] = []) {
  if (!ALTS.length) return conn.sendTransaction(new Transaction().add(...ixs), [payer, ...signers], { skipPreflight });
  const msg = new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: await recentBlockhash(), instructions: ixs }).compileToV0Message(ALTS);
  const tx = new VersionedTransaction(msg);
  tx.sign([payer, ...signers]);
  return conn.sendTransaction(tx, { skipPreflight });
}

/** Sends alternative versions of one action (no preflight) and waits until one lands. They differ
 *  only in their cranks and at most one can succeed. On X1 a failed transaction still pays for all
 *  the compute it asked for (about 0.011 XNT here), and sending every version at once paid for one
 *  or two failures on every fill: there the version that usually lands goes out alone first, and
 *  the others only once it has failed or after FIRST_ALONE_MS. */
async function race(label: string, variants: TransactionInstruction[][]) {
  const sigs: (string | null)[] = variants.map(() => null);
  // Each asks for what the largest of them uses in simulation, with room for one more crank.
  let most = 0;
  if (C.X1) most = Math.max(...(await Promise.all(variants.map(ixs => C.computeLimit(conn, payer.publicKey, ixs, 1.2, ALTS)))).map(ix => ix.data.readUInt32LE(1)));
  const one = async (i: number) => {
    const head = C.X1 ? [ComputeBudgetProgram.setComputeUnitLimit({ units: Math.min(1_400_000, Math.ceil(most * 1.25) + 150_000) })] : budget();
    sigs[i] = await sendIxs([...head, ...variants[i]]).catch(() => null);
  };
  const kind = `${label.split(" ")[0]}/${variants.length}`;
  const wins = raceWins.get(kind) ?? raceWins.set(kind, variants.map(() => 0)).get(kind)!;
  // Most wins first; a tie keeps the caller's order (its first guess is the slot's own count).
  const order = variants.map((_, i) => i).sort((a, b) => wins[b] - wins[a] || a - b);
  let pending = order;
  const sendRest = async () => { const rest = pending; pending = []; await Promise.all(rest.map(one)); };
  if (C.X1 && variants.length > 1) { pending = order.slice(1); await one(order[0]); if (!sigs[order[0]]) await sendRest(); }
  else if (C.X1) await sendRest();
  else { pending = []; for (const i of order) await one(i); }
  const firstAlone = Date.now() + FIRST_ALONE_MS;
  for (const until = Date.now() + 20_000; Date.now() < until && sigs.some(s => s); ) {
    await new Promise(r => setTimeout(r, POLL_MS));
    const sent = sigs.map((s, i) => [s, i] as const).filter(([s]) => s) as (readonly [string, number])[];
    const st = (await conn.getSignatureStatuses(sent.map(([s]) => s)).catch(() => null))?.value ?? [];
    const won = st.findIndex(landed);
    if (won >= 0) { wins[sent[won][1]]++; log("ok", label); return true; }
    const allFailed = st.length === sent.length && st.every(x => x?.err);
    if (pending.length && (allFailed || Date.now() > firstAlone)) { await sendRest(); continue; }
    if (allFailed) { log("fail", label, st.map(x => JSON.stringify(x!.err)).join(" / ")); return false; }
  }
  log("fail", label, "not confirmed within 20 s");
  return false;
}

/** Settles many out-of-date accounts at once: `cranks` (a plan's `settleAlone`) go out as many to a
 *  transaction as its compute allows, all transactions together, and this waits until every one has landed or failed.
 *  One after the other, a fill waited one round of about four seconds for every six accounts on
 *  its market; side by side it waits one round however many there are. Each crank catches its
 *  assets up by itself, so the transactions do not depend on each other or on the slot they land
 *  in. Returns how many transactions landed. */
async function settleAll(label: string, cranks: TransactionInstruction[]) {
  enter("settleAll");
  // What fits a transaction's compute: a crank costs about 110,000 units plus 55,000 for each
  // asset it names (measured on X1), and a transaction has 1,400,000.
  const cost = (ix: TransactionInstruction) => 110_000 + 55_000 * ix.data[9];
  const chunks: TransactionInstruction[][] = [];
  let room = 0;
  for (const ix of cranks) {
    if (!chunks.length || room < cost(ix) || chunks[chunks.length - 1].length >= 7) { chunks.push([]); room = 1_200_000; }
    chunks[chunks.length - 1].push(ix);
    room -= cost(ix);
  }
  const t0 = Date.now();
  const sigs: string[] = [];
  let refusedFirst = "";
  let txs = 0;
  const one = async (ixs: TransactionInstruction[]): Promise<void> => {
    // (X1 charges for the compute asked for. Whichever of these lands first also does the
    // market's price move, which the simulation of the others did not include: more to spare.)
    const head = C.X1 ? [await C.computeLimit(conn, payer.publicKey, ixs, 1.45, ALTS)] : budget();
    const sig = await sendIxs([...head, ...ixs], false).catch(e => { refusedFirst ||= String(e?.message ?? e).split("\n")[0].slice(0, 100); return null; });
    if (sig) { sigs.push(sig); txs++; return; }
    // Refused as a whole: one account in it may be unable to settle before another has (the
    // engine answers EngineCounterUnderflow, see `tune`). Each account then goes alone, so the
    // rest settle now and the caller's next round gets the one that had to wait.
    if (ixs.length > 1) { if (C.X1) await Promise.all(ixs.map(ix => one([ix]))); else for (const ix of ixs) await one([ix]); }
    else txs++;
  };
  // Prepared and sent side by side where the RPC allows it, one after the other where it throttles.
  if (C.X1) await Promise.all(chunks.map(one)); else for (const ixs of chunks) await one(ixs);
  let done = 0;
  for (const until = Date.now() + 12_000; Date.now() < until && sigs.length; ) {
    await new Promise(r => setTimeout(r, POLL_MS));
    const st = (await conn.getSignatureStatuses(sigs).catch(() => null))?.value ?? [];
    if (st.length !== sigs.length) continue;
    done = st.filter(landed).length;
    if (st.every(x => x && (x.err || landed(x)))) break;
  }
  log(done === txs ? "ok" : "fail", `settle ${cranks.length} account(s) ${label}: ${done} of ${txs} transaction(s) landed together in ${((Date.now() - t0) / 1000).toFixed(1)} s`, refusedFirst);
  return done;
}

/** Brings assets that are far behind up to the chain before a fill. One crank advances an asset
 *  by 10 slots and a transaction holds ten of them, so an asset 180 slots behind needs two
 *  transactions: they are sent together (three at most) instead of one per pass, which is what
 *  made fills slow, and close to their expiry, when several markets had trades queued at once.
 *  Only cranks that certainly have work are sent (a crank with nothing to do fails its whole
 *  transaction); the last few slots are left to the fill itself. */
async function catchUp(label: string, lagCrank: TransactionInstruction, lag: number, wait: boolean) {
  enter("catchUp");
  const sizes: number[] = [];
  // Further behind than three transactions cover (the services stood still, or trades were queued
  // for minutes on end): more transactions per pass, or catching up takes as long again as the
  // gap did.
  const most = lag > 300 ? 8 : 3;
  for (let left = Math.floor(lag / 10); left > 0 && sizes.length < most; left -= 10) sizes.push(Math.min(10, left));
  if (!sizes.length) return false;
  const sigs: string[] = [];
  for (const [i, n] of sizes.entries()) {
    const ixs = Array(n).fill(lagCrank);
    // The same cranks twice would be the same transaction: each gets a budget of its own.
    const head = C.X1
      ? [ComputeBudgetProgram.setComputeUnitLimit({ units: Math.min(1_400_000, (await C.computeLimit(conn, payer.publicKey, ixs, 1.2, ALTS)).data.readUInt32LE(1) + i) })]
      : [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: PRIORITY + i })];
    const sig = await conn.sendTransaction(new Transaction().add(...head, ...ixs), [payer]).catch(e => { if (i === 0) log("fail", label, String(e?.message ?? e).split("\n")[0].slice(0, 120)); return null; });
    if (sig) sigs.push(sig); else break;
  }
  if (!sigs.length) return false;
  if (wait) await confirmed(sigs[sigs.length - 1]).catch(() => undefined);
  log(wait ? "ok" : "sent", `${label} (${lag} slots behind, ${sigs.length} transaction${sigs.length > 1 ? "s" : ""})`);
  return true;
}

/** Forced closes and bookkeeping that nobody else does, while no trade is queued:
 *   - Close-outs. A close-only market (a position on it was force-reduced: the vault's Unwind, or
 *     Percolator's own liquidation) reopens only once every position on it is closed, and the
 *     vault cannot take the other side of a close there.
 *   - Liquidations. An account below the router's level is closed against the vault, before it
 *     reaches Percolator's maintenance margin (whose liquidation makes the market close-only).
 *   - A vault's tracked position is re-read when Percolator changed it outside a fill.
 *  Anyone may queue a forced close for a trader; this queues one per pass and market, and the
 *  fill path executes it at its target Pyth price like any request. */
async function watch(vaults: C.Vault[], market: Uint8Array, full: boolean, maintOn = true) {
  enter("watch");
  const closing = vaults.filter(v => C.closeOnly(market, v.assetIndex));
  if (!closing.length && !full) return false;
  const [snap, traders, fresh, ledgers] = await Promise.all([
    snapshot(),
    conn.getProgramAccounts(C.ROUTER, { filters: [{ dataSize: C.TRADER_LEN }] }),
    conn.getMultipleAccountsInfo(vaults.map(v => v.key)),
    conn.getProgramAccounts(C.ROUTER, { filters: [{ dataSize: C.CARRY.ledgerLen }] }).catch(() => []),
  ]);
  const owners = new Map(traders.map(t => { const d = C.decodeTrader(new Uint8Array(t.account.data)); return [d.portfolio.toBase58(), d] as const; }));
  // What each trading account owes the vaults (router `carry`): it counts against its equity.
  const owedBy = new Map(ledgers.map(l => [new PublicKey(l.account.data.subarray(8, 40)).toBase58(), C.totalOwed(C.decodeLedger(new Uint8Array(l.account.data)))] as const));
  const debt = (portfolio: PublicKey) => { const o = owners.get(portfolio.toBase58()); return o ? owedBy.get(C.traderAddress(o.wallet, o.sub).toBase58()) ?? 0n : 0n; };
  for (const [i, v] of vaults.entries()) {
    if (!maintOn) break;
    const lp = snap.portfolios.find(p => p.pubkey.equals(v.lpPortfolio));
    if (!lp || !fresh[i]) continue;
    const held = C.decodePortfolio(lp.data, v.assetIndex, snap.market).position;
    const tracked = C.decodeVault(v.key, new Uint8Array(fresh[i]!.data)).inventory;
    if (held !== tracked) await send(`sync ${v.feed?.symbol} vault position ${Number(tracked) / 1e6} -> ${Number(held) / 1e6}`, [C.syncInventory(v)]);
  }
  // An epoch that is over with deposits or withdrawals waiting, while the vault holds a position
  // (a flat vault is rolled directly by the keeper): settle it at a committed price if its
  // withdrawals fit in the vault's cash, otherwise it has to get flat first.
  let sent = false;
  for (const [i, v] of vaults.entries()) {
    if (!maintOn) break;
    const lp = snap.portfolios.find(p => p.pubkey.equals(v.lpPortfolio));
    if (!lp || !fresh[i]) continue;
    const cur = C.decodeVault(v.key, new Uint8Array(fresh[i]!.data));
    const over = BigInt(snap.slot) >= cur.epochStart + cur.epochLen;
    if (!over || cur.needsFlat || (cur.pendingDeposit === 0n && cur.pendingWithdraw === 0n)) continue;
    if (C.decodePortfolio(lp.data, v.assetIndex, snap.market).position === 0n || C.closeOnly(snap.market, v.assetIndex)) continue;
    const s = await C.fetchVault(conn, v.key);
    if (!s.book) continue;
    // One settlement in the queue is enough (this scan also runs while trades are queued).
    if (s.book.pending.length && (await requestsOf(v, s.book)).some(r => r.settle)) continue;
    if (C.canSettleOpen(s)) sent = (await send(`queue settlement of ${v.feed?.symbol} epoch ${cur.epoch}`, [C.requestSettle(payer.publicKey, v.key)], true)) || sent;
    else await send(`require flat ${v.feed?.symbol} (withdrawals exceed the vault's cash)`, [C.requireFlat(v)]);
  }
  // Each listed asset's leverage tier is on record (SetTier; anyone may send it, the router
  // decides the tier from the vault's feed). A new listing, or a slot reused by another asset,
  // would otherwise open at the default tier and be liquidated only at the major level.
  if (maintOn && Date.now() - tiersAt > 600_000) {
    tiersAt = Date.now();
    const rec = await C.fetchTiers(conn).catch(() => null);
    const L2 = (await import("../src/layout.json")).default as any;
    for (const v of vaults) {
      const gen = C.decodeAsset(snap.market, v.assetIndex).marketId;
      const ok = rec && v.assetIndex < L2.router.tier_slots && new DataView(rec.buffer, rec.byteOffset).getBigUint64(L2.router.tiers.generation + v.assetIndex * 8, true) === gen;
      if (!ok) await send(`record the leverage tier of ${v.feed?.symbol}`, [C.setTier(payer.publicKey, v.key)]);
    }
  }
  const queue = (v: C.Vault, wallet: PublicKey, why: string, sub = 0) =>
    send(`queue ${why} ${v.feed?.symbol} for ${wallet.toBase58().slice(0, 6)}${sub ? ` (isolated ${sub})` : ""}`, [C.requestClose(payer.publicKey, wallet, v.key, sub)], true);
  // Everything below is liquidation work (an executor without that role stops here).
  if (!can("liquidation")) return sent;
  const busy = new Set<string>();
  for (const v of closing) {
    const holder = snap.portfolios.find(p => { const o = owners.get(p.pubkey.toBase58()); return o && !o.hasPending && C.decodePortfolio(p.data, v.assetIndex, snap.market).position !== 0n; });
    if (!holder) continue;
    const t = owners.get(holder.pubkey.toBase58())!;
    busy.add(holder.pubkey.toBase58());
    if (!overdue(`close-out ${holder.pubkey.toBase58()}`)) continue;
    sent = (await queue(v, t.wallet, "close-out", t.sub)) || sent;
  }
  // Every account below its level, by market. They are queued together, several to a transaction
  // and all transactions at once, so a market's liquidations get the same target time, fill at one
  // price and go out together (`fillTogether`). One by one, each got its own price a second or so
  // later, and each new price meant re-valuing every account on the market before its fill.
  const due = new Map<string, { v: C.Vault; ixs: TransactionInstruction[]; why: string[] }>();
  for (const p of snap.portfolios) {
    const o = owners.get(p.pubkey.toBase58());
    if (!o || o.hasPending || busy.has(p.pubkey.toBase58())) continue;
    const h = C.accountHealth(snap.market, p.data, debt(p.pubkey));
    // Back above its level (or closed): its next liquidation, if any, starts a new wait.
    if (!h.liquidatable && h.settled) liquidationQueuedAt.delete(p.pubkey.toBase58());
    if (!h.liquidatable || !overdue(`liquidate ${p.pubkey.toBase58()}`)) continue;
    // Close the largest position first; the next pass looks again.
    const worst = h.positions.reduce((a, b) => (b.notional > a.notional ? b : a));
    const v = vaults.find(x => x.assetIndex === worst.asset);
    if (!v || C.closeOnly(snap.market, v.assetIndex)) continue;
    const d = due.get(v.key.toBase58()) ?? due.set(v.key.toBase58(), { v, ixs: [], why: [] }).get(v.key.toBase58())!;
    d.ixs.push(C.requestClose(payer.publicKey, o.wallet, v.key, o.sub));
    // The first time only: a router liquidation that keeps filling nothing (the vault has no room
    // on that side) is queued again on every scan, and must not hold the backstop off for ever.
    if (!liquidationQueuedAt.has(p.pubkey.toBase58())) liquidationQueuedAt.set(p.pubkey.toBase58(), Date.now());
    d.why.push(`(equity ${(Number(h.equity) / 1e6).toFixed(2)} on ${(Number(h.notional) / 1e6).toFixed(2)} notional) ${v.feed?.symbol} for ${o.wallet.toBase58().slice(0, 6)}${o.sub ? ` (isolated ${o.sub})` : ""}`);
  }
  // Accounts whose booked value still looks fine but whose positions have lost since they were
  // last re-valued (`accountHealth.estimate`), to below their level or close to it. The router
  // only liquidates on booked values, and the routine re-valuing reaches every account only every
  // 30 s or so: these are re-valued now (a crank of the account books its profit and loss), so the
  // next scan, 6 s later, can queue their liquidation before they fall to Percolator's own level.
  const ahead: { pubkey: PublicKey; assets: number[]; why: string }[] = [];
  for (const p of snap.portfolios) {
    const o = owners.get(p.pubkey.toBase58());
    if (!o || o.hasPending || busy.has(p.pubkey.toBase58())) continue;
    const h = C.accountHealth(snap.market, p.data, debt(p.pubkey));
    if (h.liquidatable || !h.near || !h.settled) continue;
    const k = p.pubkey.toBase58();
    if (Date.now() - (revaluedAt.get(k) ?? 0) < 10_000) continue;
    revaluedAt.set(k, Date.now());
    ahead.push({ pubkey: p.pubkey, assets: h.positions.map(q => q.asset), why: `${o.wallet.toBase58().slice(0, 6)} (${(Number(h.estimate) / 1e6).toFixed(2)} at today's price against a level of ${(Number(h.floor) / 1e6).toFixed(2)})` });
  }
  for (let i = 0; i < ahead.length; i += LIQ_PER_TX) {
    const part = ahead.slice(i, i + LIQ_PER_TX);
    await send(`re-value ${part.length} account(s) close to liquidation: ${part.map(a => a.why).join("; ")}`, part.map(a => C.crank(payer.publicKey, a.pubkey, a.assets)), false);
  }
  const sends: Promise<boolean>[] = [];
  for (const { ixs, why } of due.values()) {
    for (let i = 0; i < ixs.length; i += LIQ_PER_TX) {
      const part = why.slice(i, i + LIQ_PER_TX);
      sends.push(send(part.length === 1 ? `queue liquidation ${part[0]}` : `queue ${part.length} liquidations: ${part.join("; ")}`, ixs.slice(i, i + LIQ_PER_TX), true));
    }
  }
  for (const ok of await Promise.all(sends)) sent = ok || sent;
  // The last step: an account already below Percolator's own maintenance margin was not closed in
  // time through the router (it fell too fast, or the vault had no room left on that side to take
  // the close). Percolator liquidates it itself, by auto-deleveraging the other side, but only on
  // a crank of an account that is already up to date: the executor's routine crank only brings it
  // up to date, so a second one is sent here. Percolator then puts the market on closing only
  // until it is emptied (see the Docs, "When a price moves fast"), which is better than leaving
  // the account to fall further into debt.
  for (const p of snap.portfolios) {
    const o = owners.get(p.pubkey.toBase58());
    if (!o) continue;
    const h = C.accountHealth(snap.market, p.data);
    if (!h.settled || h.notional === 0n) continue;
    let need = 0n;
    for (const q of h.positions) need += q.notional * C.levels(snap.market, q.asset).mm;
    if (h.equity * 10_000n >= need) continue;
    const k = p.pubkey.toBase58();
    // A router liquidation of it is queued and it still has money left: that closes it against
    // the vault in a few seconds and keeps the market open; Percolator's own would not. Only
    // once it is past zero, or the close has not happened in BACKSTOP_WAIT_MS, does the backstop go.
    if (h.equity > 0n && Date.now() - (liquidationQueuedAt.get(k) ?? 0) < BACKSTOP_WAIT_MS) continue;
    if (Date.now() - (backstopAt.get(k) ?? 0) < 30_000 || !overdue(`backstop ${k}`)) continue;
    // An account already past zero is not closed by a crank (only one with something left is);
    // it is tried a few times, then left to the router's close-out and logged once.
    const tries = (backstopTries.get(k) ?? 0) + 1;
    if (h.equity <= 0n && tries > 3) {
      if (tries === 4) log("fail", `backstop: ${o.wallet.toBase58().slice(0, 6)} owes money (equity ${(Number(h.equity) / 1e6).toFixed(2)}); a crank does not close it`);
      backstopTries.set(k, tries);
      continue;
    }
    backstopTries.set(k, tries);
    backstopAt.set(k, Date.now());
    sent = (await send(`backstop: Percolator's own liquidation of ${o.wallet.toBase58().slice(0, 6)} (equity ${(Number(h.equity) / 1e6).toFixed(2)} on ${(Number(h.notional) / 1e6).toFixed(2)}, under its maintenance margin)`, [C.crank(payer.publicKey, p.pubkey, h.positions.map(q => q.asset))], true)) || sent;
  }
  return sent;
}

/** Routine upkeep while no trade is queued: finalize parked sides, keep every listed asset within
 *  ~50 slots of the chain (one crank advances all of them by 10), and every third pass settle
 *  the positions that price moves left out of date, so a fill has little left to do. */
async function upkeep(vaults: C.Vault[], market: Uint8Array, slot: bigint, pass: number, force = false) {
  enter("upkeep");
  // IDLE_JUMP=1 is for a Percolator build in which a market with no positions catches up in
  // one crank (a prototype, not deployed anywhere): such markets are then left alone until
  // someone trades on them, and only markets with positions are kept current.
  const all = vaults.map(v => v.assetIndex);
  const every = IDLE_JUMP ? all.filter(a => { const s = C.decodeAsset(market, a); return s.oiLong !== 0n || s.oiShort !== 0n; }) : all;
  const resets = all.flatMap(a => C.finalizeResets(market, a));
  if (resets.length) await send("finalize side reset", resets);
  // One transaction has compute for about ten cranks of four assets (and a crank names at most
  // 16). With more markets than that, each pass works on the four furthest behind, which rotates
  // through all of them.
  const age = new Map(every.map(a => [a, C.decodeAsset(market, a).slotLast]));
  const assets = [...every].sort((a, b) => Number(age.get(a)! - age.get(b)!)).slice(0, 4);
  const oldest = assets.map(a => age.get(a)!).reduce((m, t) => (t < m ? t : m), slot);
  const lag = Number(slot - oldest);
  if (!assets.length) return;
  const vehicle = vaults[0].lpPortfolio;
  const due = settleDue(market, all);
  if (force && !due) return;
  // `force`: the settling pass that runs while trades are queued. Routine cranking is off then,
  // so the assets are usually far behind: they are caught up first, then the accounts settled.
  if (force && lag > 60) await catchUp("catch up before settling accounts", C.crank(payer.publicKey, vehicle, assets), lag, true);
  // Far behind, nothing can be settled yet (a settling transaction would need a crank for every
  // ten slots of the gap, thousands of them): only catch up, on every pass.
  if (lag > FAR_BEHIND) { if (!force) await catchUp("catch up", C.crank(payer.publicKey, vehicle, assets), lag, false); return; }
  if (due && ((pass % 3 === 0 && lag <= 60) || force)) {
    const snap = await snapshot();
    const plan = C.crankPlan(snap, payer.publicKey, vehicle, undefined, undefined, assets);
    // Still too far behind for one transaction to bridge (it holds about ten lag cranks, and more
    // do not even fit in its size): the next pass catches up further.
    if (plan.lag > 100) return;
    // Many accounts and the assets close to current: all at once (see `settleAll`).
    if (plan.settle.length > 6 && plan.lag < 10) { if (await settleAll("out of date", plan.settleAlone)) settledNow(snap.market, all); return; }
    if (plan.settle.length) {
      const t = await tune(plan.lagCrank, Math.max(1, Math.ceil((plan.lag + LAND_SLOTS) / 10)), plan.settle.slice(0, 6), []);
      if (typeof t === "string") log("fail", "settle positions", t);
      else if (t.settle.length) { await send(`settle ${t.settle.length} out-of-date portfolio(s)`, [...Array(t.k).fill(plan.lagCrank), ...t.settle]); if (plan.settle.length <= 6) settledNow(snap.market, all); }
      return;
    }
    // Nothing is out of date: the next look is a period away, or a price move.
    settledNow(snap.market, all);
  }
  if (lag > 50) await send(`crank ${assets.length} asset(s) (${lag} slots behind)`, Array(Math.min(10, Math.ceil(lag / 10))).fill(C.crank(payer.publicKey, vehicle, assets)));
  // Funding: a fill moves its market's rate a step toward its target; a market nobody trades
  // gets that step here, every FUNDING_REFRESH_SECS, right behind the cranks that bring its asset
  // to the current slot (the router only sets a rate on an asset accrued to now).
  if (!force && lag <= 60 && Date.now() - fundingAt > FUNDING_REFRESH_SECS * 1000) {
    fundingAt = Date.now();
    const held = vaults.filter(v => {
      const a = C.decodeAsset(market, v.assetIndex);
      return C.fundingOf(market, v.assetIndex).capE9 > 0n && (a.oiLong !== 0n || a.oiShort !== 0n);
    }).slice(0, 3);
    if (held.length) {
      const snap = await snapshot();
      const plan = C.crankPlan(snap, payer.publicKey, vehicle, undefined, undefined, held.map(v => v.assetIndex));
      const tail = held.map(v => C.refreshFunding(v));
      const t = await tune(plan.lagCrank, Math.max(1, Math.ceil((plan.lag + LAND_SLOTS) / 10)), [], tail);
      if (typeof t === "string") log("fail", "funding refresh", t);
      else await race(`funding refresh: ${held.map(v => v.feed?.symbol).join(", ")}`, [[...Array(t.k).fill(plan.lagCrank), ...tail], [...Array(t.k + 1).fill(plan.lagCrank), ...tail]]);
    }
  }
}
/** How often a market nobody trades gets its funding step (`upkeep`). */
const FUNDING_REFRESH_SECS = Number(process.env.FUNDING_REFRESH_SECS ?? 300);
let fundingAt = 0;

/** Executes a queued epoch settlement: the vault's own position has to be settled at the mark
 *  (one crank on its portfolio once its asset is current), then the router rolls the epoch. */
async function settleEpoch(v: C.Vault, r: C.RouterRequest, what: string) {
  const [snap, va] = await Promise.all([snapshot(), conn.getAccountInfo(v.key)]);
  if (!va) return;
  const cur = C.decodeVault(v.key, new Uint8Array(va.data));
  const own = { ...snap, portfolios: snap.portfolios.filter(p => p.pubkey.equals(v.lpPortfolio)) };
  const plan = C.crankPlan(own, payer.publicKey, v.lpPortfolio, v.assetIndex);
  const k = Math.max(1, Math.ceil((plan.lag + LAND_SLOTS) / 10));
  if (k > 8) {
    await send(`catch up for settlement ${what} (${plan.lag} slots behind)`, Array(Math.min(k, 12)).fill(plan.lagCrank), true);
    return;
  }
  const tail = [C.settleEpoch(payer.publicKey, cur, r, C.marketHeader(snap.market).nextMarketId)];
  const t = await tune(plan.lagCrank, k, plan.settle, tail);
  if (typeof t === "string") {
    log("fail", `settle epoch ${cur.epoch} of ${what}`, t);
    // 0x560e: the withdrawals do not fit in the vault's cash after all. It has to get flat.
    if (t.includes('"Custom":22030') && !cur.needsFlat) await send(`require flat ${v.feed?.symbol}`, [C.requireFlat(v)]);
    return;
  }
  const version = (n: number) => [...Array(n).fill(plan.lagCrank), ...t.settle, ...tail];
  await race(`settle epoch ${cur.epoch} of ${what} at ${Number(C.decodeAsset(snap.market, v.assetIndex).price) / 1e6} with the vault's position open`, [version(t.k), version(t.k + 1)]);
}

/** A market's book and queued requests as read at the start of a round, and whether the round
 *  moved its mark. */
/** `lazy`: the market's fills at this price may re-value only the trader and the vault (router
 *  `lazy`: the price range since everyone was last up to date is narrow), so the round does not
 *  re-value every holder first. */
type Round = { b: C.Book; reqs: C.RouterRequest[]; moved: boolean; lazy?: boolean };

/** Whether fills on `v` at the mark `b` holds go lazily (see `Round.lazy`), for `waiting`
 *  requests at that price. The router must allow it (the price range). And while few accounts
 *  hold positions, a burst of trades at one price is faster the old way: everyone re-valued at
 *  once in a few transactions side by side, then the fills in groups. So lazily when few trades
 *  wait (`LAZY_BUSY`) or many accounts hold positions (`LAZY_HOLDERS`), where re-valuing them all
 *  is what does not scale. (Load drill, 60 holders, November 2026: lazy 1.9 s at one trade a
 *  second against 3.2 s; the old way 3.2-3.8 s against lazy 5-5.5 s at 6 to 12 a second.) */
const LAZY_BUSY = Number(process.env.LAZY_BUSY ?? 3);
const LAZY_HOLDERS = Number(process.env.LAZY_HOLDERS ?? 200);
/** Lazy fills sent side by side on one market. Since 2026-11-06 the router's fill brings the
 *  trader's and the vault's accounts and the asset to the current slot itself, so a lazy fill
 *  carries no cranks (which, sent side by side, failed on one another: one with nothing left to
 *  do fails its transaction). */
const LAZY_PARALLEL = Number(process.env.LAZY_PARALLEL ?? 6);
const lazyWhy = new Map<string, string>();
async function lazyNow(v: C.Vault, b: C.Book, waiting = 1): Promise<boolean> {
  if (!C.LAZY_FILLS) return false;
  const [m, ra] = await conn.getMultipleAccountsInfo([C.MARKET, C.rangeAddress(v.key)]).catch(() => [null, null]);
  const why = (w: string) => { if (lazyWhy.get(v.key.toBase58()) !== w) { lazyWhy.set(v.key.toBase58(), w); log(`lazy ${v.feed?.symbol}: ${w}`); } return w === "yes"; };
  if (!m || !ra || ra.data.length !== C.RANGE_LEN) return why("no price range account");
  const market = new Uint8Array(m.data);
  const positions = C.assetPositionCount(market, v.assetIndex);
  if (waiting > LAZY_BUSY && positions <= LAZY_HOLDERS) return why(`busy, few holders (${positions})`);
  const r = C.decodeRange(new Uint8Array(ra.data));
  if (C.lazyReady(market, v.assetIndex, b, r, false)) return why("yes");
  return why(!r.valid ? "range spoilt" : r.markAt !== b.markPublish ? `range missed a mark (${r.markAt} vs ${b.markPublish})` : `range too wide or indices moved (${r.low}-${r.high})`);
}
const rangeTried = new Set<string>();
const tapeTried = new Set<string>();
const growTriedAt = new Map<string, number>();

/** Slot time with lazy settlement: the target price, the mark move, the vault's (and, when the
 *  price moved, the trader's) re-valuation and the first fill at that price, all in one
 *  transaction, so the trade fills in the slot its price is posted in. Tried once per target
 *  (ONE_TX=0 turns it off); if it does not land, the usual way follows (price, then fills). */
const ONE_TX = process.env.ONE_TX !== "0";
const oneTxTried = new Set<string>();
async function priceAndFill(v: C.Vault, b: C.Book, j: { price: bigint; publish: number; prev: number }, r: C.RouterRequest, market: Uint8Array, slot: number): Promise<boolean> {
  enter("priceAndFill");
  const key = `${v.key.toBase58()}:${r.target}`;
  if (!reporter || oneTxTried.has(key)) return false;
  oneTxTried.add(key);
  const a = C.decodeAsset(market, v.assetIndex);
  // (No catch-up crank here. Percolator refuses a new price for an asset with positions more than
  // 10 slots behind where it lands, so beyond 6 it goes the usual way, which catches up first.)
  if (slot - Number(a.slotLast) > 6) return false;
  await C.loadReporterSet(conn);
  const [posted, pf, ta] = await conn.getMultipleAccountsInfo([C.submissionAddress(v.feed!.id, C.reporterIndex(reporter.publicKey)), C.routerPortfolio(r.wallet, r.sub), C.traderAddress(r.wallet, r.sub)]);
  // Without a fee ledger the router lets the account only reduce, and the fill would trade
  // nothing: such a request goes the usual way, which opens the ledger first.
  if (!ta || !C.decodeTrader(new Uint8Array(ta.data)).hasLedger) return false;
  const have = posted ? C.decodeReport(new Uint8Array(posted.data)).publish : 0;
  const publish = Math.max(j.publish, have);
  // The trader is re-valued only if it holds the asset and the price moves (otherwise its crank
  // would have nothing to do, which fails the whole transaction).
  const holds = !!pf && C.decodePortfolio(new Uint8Array(pf.data), v.assetIndex, market).position !== 0n;
  const moves = j.price !== b.markPrice;
  // (The router's fill brings the trader's and the vault's accounts and the asset to the current
  // slot itself: no cranks here.)
  void holds; void moves;
  const ixs = [
    ...C.reportedPrice(reporter.publicKey, payer.publicKey, v.feed!.id, j.price, publish, Math.min(j.prev, publish - 1)),
    C.advanceMark(v, C.reportAddress(v.feed!.id), market),
    C.fillRequest(payer.publicKey, v, r, true),
  ];
  // (Through the lookup table: the median names every reporter's submission and the tally, which
  // without it makes this transaction about 160 bytes too large.)
  const all = [ComputeBudgetProgram.setComputeUnitLimit({ units: Number(process.env.ONE_TX_UNITS ?? 1_200_000) }), ...ixs];
  try {
    const sig = await sendIxs(all, true, [reporter]);
    await confirmed(sig);
    const st = (await conn.getSignatureStatuses([sig]).catch(() => null))?.value?.[0];
    if (st?.err) throw new Error(JSON.stringify(st.err));
    log("ok", `price and fill ${v.feed?.symbol} #${r.id} in one transaction at ${Number(j.price) / 1e6} (slot ${r.target})`);
    return true;
  } catch (e: any) {
    log("fail", `price and fill ${v.feed?.symbol} #${r.id} in one transaction`, String(e?.message ?? e).split("\n")[0].slice(0, 160));
    return false;
  }
}

/** Steps 0 and 1 of servicing a market (below): gets ready for queued requests and, once the
 *  earliest target has passed, moves the mark to the price at that target. Every market does
 *  this side by side at the start of a round, so the accounts are then re-valued once for all of
 *  them (`settleRound`) instead of once per market. `withCatchUp`: this market's price transaction
 *  may carry the catch-up cranks (only one per round does: the cranks of two would collide). */
async function markPhase(v: C.Vault, now: number, snap: Snapshot, withCatchUp: boolean): Promise<Round | null> {
  enter("markPhase");
  if (!snap.book) return null;
  let b = C.decodeBook(snap.book);
  const reqs = await requestsOf(v, b);
  const live = reqs.filter(r => !graceOver(r.target, snap.slot, now));
  let moved = false;

  // 0. While a request waits for its target time, bring every asset its fill will touch up to
  //    the chain (once per request), so the fill itself has only a few seconds to catch up.
  for (const r of live.filter(r => r.target > b.markPublish && C.routerAhead(r.target, snap.slot, now) && !prepared.has(`${v.key}:${r.id}`))) {
    prepared.add(`${v.key}:${r.id}`);
    const plan = C.crankPlan(await snapshot(), payer.publicKey, v.lpPortfolio, v.assetIndex, r.settle ? undefined : r.wallet, [], r.sub);
    if (plan.lag <= 15) continue;
    await catchUp(`get ready for ${v.feed?.symbol} #${r.id}`, plan.lagCrank, plan.lag, false);
  }

  // 1. Time-critical: once the earliest pending target has passed, post the first Pyth price at
  //    or after it (only while its requests can still fill), then fill at it right away.
  const waiting = live.filter(r => r.target > b.markPublish).map(r => r.target);
  const earliest = waiting.length ? Math.min(...waiting) : null;
  // (Wall time decides when to ask Hermes: the chain clock can run a second or two behind it.)
  // The router does not move the mark past a request that is still in the book at or before it
  // (it would lose its price), so such a request is filled, or expired, first: steps 2 and 3.
  const owed = reqs.some(r => r.target <= b.markPublish);
  // (Hermes is asked 0.6 s after the target, for its update to be out. The price service's stream
  // is read as it comes: the first tick stamped at the target second goes at once, and a quiet
  // price HOLD_SECS after it.)
  const slotNow = Number(snap.slot);
  if (C.X1 && !owed && earliest !== null && earliest <= C.LEGACY_TIME && slotNow >= earliest - POST_LEAD_SLOTS && slotNow < earliest + C.ROUTER_GRACE_SLOTS - 8) {
    // Slot time: the price as it is now, posted so that it lands in the target slot. The router
    // stamps the post with its slot: nobody picks which price is the first at or after it.
    const j = jackLatest(v.feed!.symbol);
    // The first trade at the target in the same transaction as its price, while lazy fills are
    // allowed (the price range is narrow and has seen the current mark).
    const first = live.find(r => r.target === earliest && !r.settle);
    const atTarget = live.filter(r => r.target === earliest).length;
    const oneTx = !!j && ONE_TX && C.LAZY_FILLS && !!first && (await lazyNow(v, b, atTarget)) && (await priceAndFill(v, b, j, first, snap.market, slotNow));
    moved = oneTx;
    if (j && !moved) moved = await advanceReported(v, j, `price for slot ${earliest}`, withCatchUp, true);
    if (moved) {
      const ba = await conn.getAccountInfo(C.bookAddress(v.key));
      if (ba) b = C.decodeBook(new Uint8Array(ba.data));
      // (The request filled in the price's own transaction is done: not tried again this pass.)
      const left = oneTx ? reqs.filter(r => r.id !== first!.id) : reqs;
      const leftLive = oneTx ? live.filter(r => r.id !== first!.id) : live;
      return { b, reqs: left, moved, lazy: await lazyNow(v, b, leftLive.filter(r => b.markPrev < r.target && r.target <= b.markPublish).length) };
    }
  } else if (!owed && earliest !== null && earliest > C.LEGACY_TIME && Math.max(now, Date.now() / 1000) >= earliest + (ORACLE === "jack" ? 0 : 0.6) && now < earliest + C.ROUTER_GRACE_SECS - 3) {
    const u = ORACLE === "pyth" ? await firstAtOrAfter(v.feed!.id, earliest).catch(() => null) : null;
    if (u && u.publish > b.markPublish) {
      await advancePosted(v, u);
      moved = true;
    } else if (ORACLE === "jack" || Date.now() / 1000 >= earliest + C.REPORT_FALLBACK_SECS + 1) {
      // No Pyth price for this target (Hermes down, out of quota, or no Pyth on this chain):
      // the recorded exchange-median price at the target, through the reporter key.
      const j = jackFirstAtOrAfter(v.feed!.symbol, earliest);
      if (j && j.publish > b.markPublish) moved = await advanceReported(v, j, ORACLE === "jack" ? "target price" : "fallback: no Pyth price for this target", withCatchUp);
    }
    if (moved) {
      const ba = await conn.getAccountInfo(C.bookAddress(v.key));
      if (ba) b = C.decodeBook(new Uint8Array(ba.data));
    }
  }
  return { b, reqs, moved };
}

/** After the round's price moves: every account they left out of date, on all markets, settled
 *  at once (each account by one crank, losses before gains: `crankPlan`), so the fills that
 *  follow carry no settling of their own. One market after another, each price move was
 *  followed by a re-valuation of every account on it before that market's fill. */
async function settleRound(vaults: C.Vault[]) {
  enter("settleRound");
  for (let attempt = 0; attempt < 3; attempt++) {
    const snap = await snapshot();
    const plan = C.crankPlan(snap, payer.publicKey, vaults[0].lpPortfolio, undefined, undefined, servicedAssets);
    if (!plan.settle.length) return;
    // (A settling crank catches its assets up by at most 10 slots itself.)
    if (plan.lag > 60) { await catchUp("catch up before settling the round", plan.lagCrank, plan.lag, true); continue; }
    if (plan.lag >= 10) await send(`catch up for the round (${plan.lag} slots behind)`, Array(Math.max(1, Math.ceil((plan.lag - 1) / 10))).fill(plan.lagCrank));
    if ((await settleAll("after the round's price moves", plan.settleAlone)) === 0) return;
    settledNow(snap.market, servicedAssets);
  }
}

/** Vaults whose meter this executor has tried to start, and wallets known to have a fee ledger. */
const carryTried = new Set<string>();
const ledgered = new Set<string>();
/** Opens a fee ledger for each of `wallets` that has none (the executor pays the rent, about
 *  0.008 of the chain's coin each). Returns the wallets still without one. */
/** Accounts are named by their trader address (`acctKey`): a wallet's main and isolated
 *  accounts each have their own ledger. */
const acctKey = (r: { wallet: PublicKey; sub: number }) => C.traderAddress(r.wallet, r.sub).toBase58();
async function ensureLedgers(accts: { wallet: PublicKey; sub: number }[]): Promise<Set<string>> {
  const todo = [...new Map(accts.filter(a => !ledgered.has(acctKey(a))).map(a => [acctKey(a), a])).values()];
  if (!todo.length) return new Set();
  const accs = await conn.getMultipleAccountsInfo(todo.map(a => C.traderAddress(a.wallet, a.sub)), "confirmed").catch(() => null);
  if (!accs) return new Set(todo.map(acctKey));
  const open: { wallet: PublicKey; sub: number }[] = [];
  todo.forEach((a, i) => {
    const t = accs[i] ? C.decodeTrader(new Uint8Array(accs[i]!.data)) : null;
    if (t?.hasLedger) ledgered.add(acctKey(a));
    else if (t) open.push(a);
  });
  for (let i = 0; i < open.length; i += 6) {
    const part = open.slice(i, i + 6);
    if (await send(`open fee ledger for ${part.map(a => a.wallet.toBase58().slice(0, 6) + (a.sub ? `/${a.sub}` : "")).join(", ")}`, part.map(a => C.openLedger(payer.publicKey, a.wallet, a.sub)))) part.forEach(a => ledgered.add(acctKey(a)));
  }
  return new Set(todo.filter(a => !ledgered.has(acctKey(a))).map(acctKey));
}

async function serviceVault(v: C.Vault, now: number, snap: Snapshot, queued: boolean, round: Round | null, tradeOn = true, maintOn = true): Promise<boolean> {
  enter("serviceVault");
  if (!snap.book || !round) {
    if (!snap.book && maintOn) await send(`open book ${v.feed?.symbol}`, [C.openBook(payer.publicKey, v.key)]);
    return false;
  }
  // The vault's holding-fee meter (router `carry`): started once, by whoever gets there first.
  if (maintOn && !C.decodeBook(snap.book).hasCarry && !carryTried.has(v.key.toBase58())) {
    carryTried.add(v.key.toBase58());
    await send(`start the holding-fee meter of ${v.feed?.symbol}`, [C.openCarry(payer.publicKey, v.key)]);
  }
  // A book made when books held 32 requests: grown to 128 (a router from 2026-11-05 on refuses it
  // until then; an older router does not know the instruction, so it is tried once a minute).
  if (maintOn && snap.book.length < C.BOOK_LEN && Date.now() - (growTriedAt.get(v.key.toBase58()) ?? 0) > 60_000) {
    growTriedAt.set(v.key.toBase58(), Date.now());
    if (await send(`grow the queue of ${v.feed?.symbol} to 128 places`, [C.growBook(payer.publicKey, v.key)], true)) return false;
  }
  // The vault's liquidation tape (liquidation-triggered orders read it): opened once, on X1.
  if (C.X1 && maintOn && !tapeTried.has(v.key.toBase58())) {
    tapeTried.add(v.key.toBase58());
    if (!(await conn.getAccountInfo(C.liqTapeAddress(v.key)))) await send(`open the liquidation tape of ${v.feed?.symbol}`, [C.openLiqTape(payer.publicKey, v.key)]);
  }
  // The vault's price range (lazy settlement): opened once, by whoever gets there first.
  if (C.LAZY_FILLS && maintOn && C.decodeBook(snap.book).slotTime && !rangeTried.has(v.key.toBase58())) {
    rangeTried.add(v.key.toBase58());
    if (!(await conn.getAccountInfo(C.rangeAddress(v.key)))) await send(`open the price range of ${v.feed?.symbol}`, [C.openRange(payer.publicKey, v.key)]);
  }
  const { b, reqs } = round;
  const live = reqs.filter(r => !graceOver(r.target, snap.slot, now));
  // An account without a fee ledger can only reduce: one is opened (paid here) for every trader
  // whose request waits, before its fill. A request whose ledger is not open yet waits a pass.
  const unledgered = tradeOn ? await ensureLedgers(live.filter(r => !r.settle)) : new Set<string>();

  // 2. Fill requests the mark is at. The cranks in front bring every asset involved to the
  //    current slot (which also walks Percolator's price to the mark) and settle the positions
  //    that leaves out of date; a miss is retried next pass.
  const refused = new Set<bigint>();
  const tried = new Set<bigint>(); // settlements executed (or attempted) in this pass
  const grouped = new Set<bigint>(); // filled together with others below, in this pass
  const handled = new Set<bigint>(); // filled (or tried) one by one in this pass
  // The round has already settled the accounts (`settleRound`): the requests at the mark can go
  // together from the first one on. (Any that still need settling are left out of the group by
  // `fillTogether` and go one by one below.)
  let filledOne = true;
  let notConverged = false;
  // Lazy settlement (router `lazy`): the fills at this price re-value only their traders and the
  // vault. Those are re-valued side by side first (a few to a transaction, like the round's
  // settle), so that the fills can then go several to a transaction.
  const atMarkReqs = live.filter(r => tradeOn && !r.settle && b.markPrev < r.target && r.target <= b.markPublish && !unledgered.has(acctKey(r)));
  const lazyVault = atMarkReqs.length > 0 && (round.moved ? !!round.lazy : C.LAZY_FILLS && (await lazyNow(v, b, atMarkReqs.length)));
  if (lazyVault && atMarkReqs.length > 1) {
    const want = new Set([v.lpPortfolio.toBase58(), ...atMarkReqs.map(r => C.routerPortfolio(r.wallet, r.sub).toBase58())]);
    const p = C.crankPlan(await snapshot(), payer.publicKey, v.lpPortfolio, v.assetIndex);
    // (Each crank names every asset its account holds: an account is re-valued as a whole, and
    // only with all of them brought to the current slot in the same transaction.)
    const theirs = p.settleAlone.filter(ix => want.has(ix.keys[2]?.pubkey.toBase58() ?? ""));
    if (theirs.length > 1) {
      // Four to a transaction, each simulated first and cleared of accounts that turn out to have
      // nothing to re-value (one such crank fails its whole transaction); sent together, and the
      // fills wait for them.
      const k0 = Math.max(0, Math.ceil(p.lag / 10));
      const chunks = Array.from({ length: Math.ceil(theirs.length / 4) }, (_, i) => theirs.slice(4 * i, 4 * i + 4));
      await Promise.all(chunks.map(async (chunk, i) => {
        const t = await tune(p.lagCrank, i === 0 ? k0 : 0, chunk, []);
        if (typeof t === "string" || !t.settle.length) return;
        await send(`settle ${t.settle.length} account(s) for the fills on ${v.feed?.symbol} (lazy)`, [...Array(t.k).fill(p.lagCrank), ...t.settle], true);
      }));
    }
  }
  const fillOne = async (r: C.RouterRequest, mayGroup: boolean) => {
    if (notConverged) return;
    const what = `${v.feed?.symbol} #${r.id}`;
    if (r.settle) { await settleEpoch(v, r, what); tried.add(r.id); return; }
    if (grouped.has(r.id) || handled.has(r.id)) return;
    // After the first fill at this price, the accounts on the market are settled to it: the
    // other requests at the same price go out together, a few to a transaction (a crash brings
    // many liquidations at once, and one at a time each waited for all those before it).
    // (Not the ones this pass has already filled or tried one by one.)
    // Lazy: each fill re-values only its own trader and the vault (see `fillTogether`).
    const lazy = lazyVault;
    if (filledOne && mayGroup) {
      const rest = live.filter(x => !x.settle && !unledgered.has(acctKey(x)) && !grouped.has(x.id) && !handled.has(x.id) && x.id !== r.id && b.markPrev < x.target && x.target <= b.markPublish);
      for (const ids of await fillTogether(v, b, [r, ...rest], lazy)) grouped.add(ids);
      if (grouped.has(r.id)) return;
    }
    filledOne = true;
    handled.add(r.id);
    // Getting ready (catching up, settling the market's accounts) and the fill follow each other
    // here without going back through the whole pass in between, which cost seconds each time.
    for (let attempt = 0; attempt < 4; attempt++) {
    const full = C.crankPlan(await snapshot(), payer.publicKey, v.lpPortfolio, v.assetIndex, r.wallet, [], r.sub);
    // Lazy: of the accounts out of date, only the trader's and the vault's are re-valued.
    const mineOrVault = (ix: TransactionInstruction) => ix.keys[2]?.pubkey.equals(C.routerPortfolio(r.wallet, r.sub)) || ix.keys[2]?.pubkey.equals(v.lpPortfolio);
    // (Lazy: none at all. The router's fill brings the trader's and the vault's accounts and the
    // asset to the current slot itself; the others wait.)
    void mineOrVault;
    const plan = lazy ? { ...full, settle: [], settleAlone: [] } : full;
    const k = lazy ? 0 : Math.max(1, Math.ceil((plan.lag + LAND_SLOTS) / 10));
    if (k > 6) {
      // Too far behind to catch up inside the fill: advance first, wait, then fill.
      if (!(await catchUp(`catch up for ${what}`, plan.lagCrank, plan.lag, true))) break;
      continue;
    }
    if (plan.settle.length > 3) {
      // More accounts to settle than fit in the fill's own transaction: all of them at once,
      // then the fill. (A settling crank catches up at most 10 slots by itself.)
      // Further behind than that (routine cranking stops while a trade waits for its price):
      // the catch-up goes out just ahead of them, without waiting for it. Should a settling
      // transaction overtake it, an account or two stay out of date and go with the fill.
      if (plan.lag >= 10) await send(`catch up for ${what} (${plan.lag} slots behind)`, Array(Math.max(1, Math.ceil((plan.lag - 1) / 10))).fill(plan.lagCrank));
      if ((await settleAll(`for ${what}`, plan.settleAlone)) === 0) break;
      continue;
    }
    const tail = [...plan.resets, C.fillRequest(payer.publicKey, v, r, lazy)];
    let t = await tune(plan.lagCrank, k, plan.settle, plan.settle.length > 3 ? [] : tail);
    if (typeof t !== "string" && plan.settle.length > 3 && t.settle.length <= 3) t = await tune(plan.lagCrank, t.k, t.settle, tail);
    if (typeof t === "string" ? t.includes("ProgramFailedToComplete") : t.settle.length > 3) {
      // Settling this many accounts does not fit in one transaction with the fill (compute
      // budget): settle first, wait, fill next pass. The price does not move again meanwhile.
      const first = typeof t === "string" ? await tune(plan.lagCrank, k, plan.settle.slice(0, 6), []) : { k: t.k, settle: t.settle.slice(0, 6) };
      if (typeof first === "string") { log("fail", `settle for ${what}`, first); break; }
      if (!(await send(`settle ${first.settle.length} account(s) for ${what}`, [...Array(first.k).fill(plan.lagCrank), ...first.settle], true))) break;
      continue;
    }
    // Refused whatever the cranks: Percolator will not take this trade (the router ends the
    // cases it can foresee itself, without trading). It is expired below once it has stalled.
    // Percolator's price has not walked to the new mark yet (NotConverged, 0x570a): nothing at
    // this price can fill until it has. The market waits for the next pass; nothing is refused.
    if (typeof t === "string" && t.includes(`"Custom":${0x570a}`)) { notConverged = true; break; }
    if (typeof t === "string") { log("fail", `fill ${what}`, t); refused.add(r.id); break; }
    const tuned = t;
    // The lag crank count is right for the slot simulated; one more is right from the next
    // 10-slot boundary on. Whichever matches the landing slot fills; the other fails harmlessly.
    const version = (n: number) => [...Array(n).fill(plan.lagCrank), ...tuned.settle, ...tail];
    // (A version without lag cranks too, for landing just behind another market's fill.)
    // (Lazy fills land among others on the market: one of them may have brought the asset to the
    // slot already, which the version without lag cranks is for. The trader's own crank catches
    // the asset up by itself.)
    await race(`${lazy ? "lazy " : ""}${r.size === 0n ? "forced close" : "fill"} ${what} size ${Number(r.size) / 1e6} at ${Number(b.markPrice) / 1e6} (${tuned.k} lag + ${tuned.settle.length} settle cranks)`, lazy && tuned.k === 0 && !tuned.settle.length ? [version(0)] : tuned.k > 0 && (!tuned.settle.length || lazy) && C.X1 ? [version(tuned.k), version(tuned.k + 1), version(0)] : C.X1 ? [version(tuned.k), version(tuned.k + 1)] : [version(tuned.k), version(tuned.k + 1), version(tuned.k + 2)]);
    if (r.target <= C.LEGACY_TIME) log(`  ${what}: done ${(Date.now() / 1000 - C.routerUnix(r.target)).toFixed(1)} s after its price slot ${r.target}`);
    else log(`  ${what}: ${Math.round(Date.now() / 1000 - (r.target - C.ROUTER_DELAY_SECS))} s from request to result (${(Date.now() / 1000 - r.target).toFixed(1)} s after its price time)`);
    break;
    }
  };
  // Lazy: the requests whose traders are up to date go in groups; the others each re-value only
  // their own trader (and the vault), so they do not wait on one another: LAZY_PARALLEL at once.
  if (lazyVault && atMarkReqs.length > 1 && LAZY_PARALLEL > 1) {
    for (const ids of await fillTogether(v, b, atMarkReqs, true)) grouped.add(ids);
    const rest = atMarkReqs.filter(r => !grouped.has(r.id));
    for (let i = 0; i < rest.length && !notConverged; i += LAZY_PARALLEL) await Promise.all(rest.slice(i, i + LAZY_PARALLEL).map(r => fillOne(r, false)));
  }
  for (const r of live.filter(r => tradeOn && b.markPrev < r.target && r.target <= b.markPublish && !unledgered.has(acctKey(r)))) {
    if (notConverged) break;
    await fillOne(r, true);
  }

  // 3. Expire requests past their grace period, and a request this pass could not fill once
  //    the mark has held its price for the stall time: it is in the way of every request behind
  //    it (the mark cannot move past it), and a liquidation may be among them.
  const stalled = b.markSet > 0 && now > b.markSet + C.ROUTER_STALL_SECS;
  // A settlement whose epoch has rolled already (another one, or the keeper, got there first)
  // has nothing left to do and goes at once: the mark cannot move past it while it is queued.
  let dead = false;
  if (reqs.some(r => r.settle && !tried.has(r.id))) {
    const va = await conn.getAccountInfo(v.key);
    const cur = va && C.decodeVault(v.key, new Uint8Array(va.data));
    dead = !!cur && (snap.slot < cur.epochStart + cur.epochLen || (cur.pendingDeposit === 0n && cur.pendingWithdraw === 0n));
  }
  for (const r of reqs.filter(r => maintOn && (expireHold.get(r.key.toBase58()) ?? 0) <= Date.now() && (graceOver(r.target, snap.slot, now) || (dead && r.settle && !tried.has(r.id)) || (stalled && refused.has(r.id) && b.markPrev < r.target && r.target <= b.markPublish)) && overdue(`expire ${r.id}`))) {
    const ok = await send(`expire ${v.feed?.symbol} #${r.id}${graceOver(r.target, snap.slot, now) ? "" : dead && r.settle ? " (its epoch has rolled)" : " (it cannot fill, and others are waiting behind it)"}`, [C.expireRequest(payer.publicKey, r)]);
    // A request the router will not expire (a leftover no queue lists) is not tried again at
    // once: each try is a simulation, and these ran at ~12 a second, most of the RPC's
    // transaction allowance. A minute, doubling to an hour.
    const k = r.key.toBase58();
    if (ok) { expireHold.delete(k); expireTries.delete(k); }
    else { const n = (expireTries.get(k) ?? 0) + 1; expireTries.set(k, n); expireHold.set(k, Date.now() + Math.min(3_600_000, 60_000 * 2 ** (n - 1))); }
  }

  // 4. Free: move the mark to Pyth's sponsored feed account when it is newer, never past a
  //    pending target.
  // While trades are queued on other markets they come first, with one exception: a market with
  // positions whose price has moved 1% or more is brought up to date at once. Liquidations and
  // stops depend on it, and in a fast market there is always a trade queued somewhere.
  if (!maintOn) return reqs.length > 0;
  if (ORACLE === "jack" && live.length === 0 && reqs.length === 0) {
    // No sponsored feed accounts here: refresh the mark from the price service every 30 s or
    // on a 0.3% move (each refresh is a transaction, so not on every tick). That is for a market
    // with positions, where liquidations depend on the mark. A market nobody holds a position on
    // needs no more than a price that is roughly right for the next trader to look at (the trade
    // itself fills at the price at its target time): every 10 minutes, or on a 0.5% move.
    const j = jackLatest(v.feed!.symbol);
    const moved = j && b.markPrice > 0n ? Math.abs(Number(j.price) / Number(b.markPrice) - 1) : 1;
    const a = C.decodeAsset(snap.market, v.assetIndex);
    const held = a.oiLong !== 0n || a.oiShort !== 0n;
    const [every, move] = held ? [HELD_MARK_SECS, 0.003] : [IDLE_MARK_SECS, IDLE_MARK_MOVE];
    const urgent = held && moved >= URGENT_MARK_MOVE;
    // With positions open: at once on a 0.3% move, after 30 s on a 0.1% move, and every 60 s
    // whatever the price did. Each update is followed by a re-valuation of every account on the
    // market, which is most of what the service costs; a price that has not moved needs neither.
    // (Slot time: the mark's own times are slots; its age is counted from when it was set.)
    const age = j ? (b.slotTime ? (b.markSet ? now - b.markSet : every) : j.publish - b.markPublish) : 0;
    const newer = !!j && (b.slotTime || j.publish > b.markPublish);
    // (A refresh the router refused, nearly always the witness's price not yet there or too far
    // off, waits REFRESH_HOLD_MS before the next try: each try is a simulation against the RPC's
    // transaction allowance, and they ran at ~3 a second. A price a queued trade needs never waits.)
    const rk = v.key.toBase58();
    if ((!queued || urgent) && j && newer && (urgent || (refreshHold.get(rk) ?? 0) <= Date.now()) && (age >= every || moved >= move || (held && age >= 30 && moved >= HELD_MARK_MOVE))) {
      const ok = await advanceReported(v, j, urgent && queued ? "refresh: the price moved 1% or more" : held ? "refresh" : "refresh, no positions", false, b.slotTime);
      if (ok) refreshHold.delete(rk); else refreshHold.set(rk, Date.now() + REFRESH_HOLD_MS);
    }
  } else if (snap.feed && live.length === 0 && reqs.length === 0) {
    const p = C.decodePyth(snap.feed);
    const a = C.decodeAsset(snap.market, v.assetIndex);
    const urgent = (a.oiLong !== 0n || a.oiShort !== 0n) && b.markPrice > 0n && Math.abs(Number(p.e6) / Number(b.markPrice) - 1) >= URGENT_MARK_MOVE;
    if (p.publish > b.markPublish && (!queued || urgent)) {
      const ready = await cranksForPush(v);
      if (ready) await send(`mark ${v.feed!.symbol} -> sponsored ${p.publish}`, [...ready.cranks, C.advanceMark(v, C.feedAccount(v.feed!.id), ready.market)]);
    }
  }
  return reqs.length > 0;
}

// ---- loss covers and margin top-ups ----
let coverAt = 0;
let tookOver = false;
async function serviceCovers(vaults: C.Vault[]) {
  enter("serviceCovers");
  const covers = await conn.getMultipleAccountsInfo(vaults.map(v => C.coverAddress(v.key)));
  const pools = await conn.getMultipleAccountsInfo(vaults.map(v => C.workPoolAddress(v.key)));
  // Keeper pay from the vault's work pool, right after the work (only while the pool has money:
  // a claim that fails would take the work down with it; if it fails anyway, the work goes alone).
  const withPay = async (label: string, work: TransactionInstruction, v: C.Vault, pool: { data: Buffer } | null) =>
    (pool && C.decodePoolBalance(new Uint8Array(pool.data)) > 0n && (await send(`${label} (with keeper pay)`, [work, C.claimKeeperPay(v, C.ata(payer.publicKey, C.MINT))])))
    || (await send(label, [work]));
  for (const [i, v] of vaults.entries()) {
    const c = covers[i];
    const s = await C.fetchVault(conn, v.key);
    if (c && C.decodeCover(new Uint8Array(c.data)).coveredEpoch < s.vault.epoch) await withPay(`apply the loss cover of ${v.feed?.symbol} for epoch ${s.vault.epoch}`, C.coverLoss(s.vault), s.vault, pools[i]);
    if (C.marginThin(s)) await withPay(`top up ${v.feed?.symbol}'s margin from its cash reserve`, C.topUpMargin(s.vault), s.vault, pools[i]);
  }
}

// ---- standing orders ----
const orderRetry = new Map<string, number>(); // order address -> not before (ms)
/** Refusals in a row per order: an order the account cannot afford (it is refused for margin
 *  every time its condition holds) is tried again later each time, 30 s doubling to 15 min, so
 *  it does not cost a transaction simulation every pass for as long as it stands. */
const orderFails = new Map<string, number>();
const orderBackoff = (k: string) => { const n = (orderFails.get(k) ?? 0) + 1; orderFails.set(k, n); return Math.min(30_000 * 2 ** (n - 1), 900_000); };
let ordersAt = 0;
let orderCache: C.StandingOrder[] = [];
/** Carries out the standing orders whose condition holds at their vault's mark (stop,
 *  take-profit, limit, a TWAP slice that is due), records a trailing stop's better mark once it
 *  is 0.1% better than the one recorded, and removes orders that can do nothing any more. Each is
 *  one small transaction; the request it queues is then filled like any other. */
async function serviceOrders(vaults: C.Vault[], books: Map<string, C.Book>, market: Uint8Array, now: number, slot: bigint) {
  enter("serviceOrders");
  if (Date.now() - ordersAt > (C.X1 ? 4_000 : 6_000)) {
    const accs = await conn.getProgramAccounts(C.ROUTER, { filters: [{ dataSize: C.ORDER_LEN }] });
    orderCache = accs.map(a => C.decodeOrder(a.pubkey, new Uint8Array(a.account.data)));
    ordersAt = Date.now();
  }
  const due = orderCache.filter(o => !o.queued && (orderRetry.get(o.key.toBase58()) ?? 0) <= Date.now() && vaults.some(v => v.key.equals(o.vault)) && books.has(o.vault.toBase58()));
  if (!due.length) return;
  const accs = await conn.getMultipleAccountsInfo(due.flatMap(o => [C.routerPortfolio(o.wallet, o.sub), C.traderAddress(o.wallet, o.sub)]));
  // Liquidation-triggered orders read their vault's liquidation tape.
  const tapeVaults = [...new Set(due.filter(o => o.kind === C.ORDER.LIQ).map(o => o.vault.toBase58()))];
  const tapeAccs = tapeVaults.length ? await conn.getMultipleAccountsInfo(tapeVaults.map(k => C.liqTapeAddress(new PublicKey(k)))) : [];
  const tapes = new Map(tapeVaults.map((k, i) => [k, tapeAccs[i] ? C.decodeTape(new Uint8Array(tapeAccs[i]!.data)) : []] as const));
  const queuedNow = new Set<string>(); // an account has one request at a time: its other orders wait for the next pass
  for (const [i, o] of due.entries()) {
    const v = vaults.find(x => x.key.equals(o.vault))!, b = books.get(o.vault.toBase58())!;
    const pf = accs[2 * i], tr = accs[2 * i + 1];
    if (!pf || !tr) continue;
    const held = C.decodePortfolio(new Uint8Array(pf.data), v.assetIndex, market).position;
    const what = C.orderAction(o, b.markPrice, held, now, market, v.assetIndex, tapes.get(o.vault.toBase58()));
    if (what === "wait" || !overdue(`${what} order ${o.key.toBase58()}`)) continue;
    // A trail's record is only worth a transaction once the mark is clearly better.
    if (what === "record" && (o.peak === 0n || (b.markPrice > o.peak ? b.markPrice - o.peak : o.peak - b.markPrice) * 1000n < o.peak)) continue;
    if (what === "fire" && (queuedNow.has(acctKey(o)) || C.decodeTrader(new Uint8Array(tr.data)).hasPending || b.pending.length >= 30 || C.closeOnly(market, v.assetIndex))) continue;
    // A vault closing its position to pay withdrawals takes only trades that shrink it, and
    // trades that only reduce the trader's own position (every stop, take-profit and trailing
    // stop is one). Any other order would be queued, filled with nothing and due again at
    // once. It waits.
    if (what === "fire" && o.kind > C.ORDER.TRAIL && v.needsFlat && slot >= v.epochStart + v.epochLen) {
      const buys = o.size > 0n, size = buys ? o.size : -o.size;
      const closes = held !== 0n && (held > 0n) !== buys && size <= (held > 0n ? held : -held);
      if (!closes && (buys ? v.inventory <= 0n : v.inventory >= 0n)) { orderRetry.set(o.key.toBase58(), Date.now() + 30_000); continue; }
    }
    const name = ["stop", "take-profit", "trailing stop", "limit", "TWAP", "grid level", "cross trigger", "ratio trigger", "liquidation trigger"][o.kind] ?? "order";
    const ok = await send(`${what === "fire" ? "carry out" : what === "record" ? "record a better mark for" : "remove"} ${name} of ${o.wallet.toBase58().slice(0, 6)} on ${v.feed?.symbol} (mark ${Number(b.markPrice) / 1e6})`, [C.triggerOrder(payer.publicKey, o)], true);
    // Refused (not enough margin, the mark moved back): leave it a while. Done: read the orders again.
    if (ok) { ordersAt = 0; orderFails.delete(o.key.toBase58()); if (what === "fire") queuedNow.add(acctKey(o)); } else orderRetry.set(o.key.toBase58(), Date.now() + orderBackoff(o.key.toBase58()));
  }
}

// ---- liquidation shields (router `shield`, 2026-11-07) ----
let shieldsAt = 0;
let shieldCache: C.Shield[] = [];
const shieldRetry = new Map<string, number>();
/** Adds margin from the wallet to every shielded account near liquidation (router `TriggerShield`:
 *  anyone may; the router checks it is near, and moves only from the wallet into its own account). */
async function serviceShields(market: Uint8Array) {
  enter("serviceShields");
  if (Date.now() - shieldsAt > 10_000) {
    const accs = await conn.getProgramAccounts(C.ROUTER, { filters: [{ dataSize: C.SHIELD_LEN }, { memcmp: { offset: 8, bytes: C.MARKET.toBase58() } }] });
    shieldCache = accs.map(a => C.decodeShield(a.pubkey, new Uint8Array(a.account.data))).filter(x => x.used < x.maxTotal);
    shieldsAt = Date.now();
  }
  const due = shieldCache.filter(x => (shieldRetry.get(x.key.toBase58()) ?? 0) <= Date.now());
  if (!due.length) return;
  const accs = await conn.getMultipleAccountsInfo(due.flatMap(x => [C.routerPortfolio(x.wallet), C.ledgerAddress(x.wallet)]));
  for (const [i, x] of due.entries()) {
    const pf = accs[2 * i], led = accs[2 * i + 1];
    if (!pf) continue;
    const owed = led ? C.totalOwed(C.decodeLedger(new Uint8Array(led.data))) : 0n;
    if (!C.shieldDue(x, market, new Uint8Array(pf.data), owed)) continue;
    const ok = await send(`shield: add ${Number(x.step) / 1e6} USDC to ${x.wallet.toBase58().slice(0, 6)}, near liquidation`, [C.triggerShield(payer.publicKey, x.wallet)], true);
    if (ok) shieldsAt = 0; else shieldRetry.set(x.key.toBase58(), Date.now() + 30_000);
  }
}

// ---- copy trading and track records ----
let copiesAt = 0;
let copyCache: S.Copy[] = [];
const copyRetry = new Map<string, number>();
/** The last copy request sent per follower and market: what it held and aimed for, and how many
 *  times in a row that same request was sent (see `serviceCopies`). */
const copyTries = new Map<string, { held: bigint; target: bigint; at: number; n: number }>();
/** Brings every follower whose position has left its leader's in line (router `TriggerCopy`:
 *  anyone may, the size is the router's to compute). Where the follower's margin does not take
 *  the whole difference, the step that it does take is sent. One request per wallet at a time. */
/** Where each leader trades (the first market with its account: `C.homeMarket`'s rule), and the
 *  vaults of every market, for leaders on another market than their followers (router
 *  2026-11-07). Refreshed every few minutes. */
const leaderHome = new Map<string, { market: PublicKey; at: number }>();
let allVaults: { list: C.Vault[]; at: number } = { list: [], at: 0 };
async function leaderMarket(leader: PublicKey): Promise<PublicKey> {
  const k = leader.toBase58(), got = leaderHome.get(k);
  if (got && Date.now() - got.at < 300_000) return got.market;
  let m = C.MARKET;
  if (C.MARKETS.length > 1) {
    const infos = await conn.getMultipleAccountsInfo(C.MARKETS.map(x => C.traderAddress(leader, 0, x.key)));
    const i = infos.findIndex(a => !!a);
    if (i >= 0) m = C.MARKETS[i].key;
  }
  leaderHome.set(k, { market: m, at: Date.now() });
  return m;
}
async function serviceCopies(vaults: C.Vault[], books: Map<string, C.Book>, market: Uint8Array) {
  enter("serviceCopies");
  if (Date.now() - copiesAt > (C.X1 ? 6_000 : 20_000)) {
    const accs = await conn.getProgramAccounts(C.ROUTER, { filters: [{ dataSize: S.COPY_LEN }, { memcmp: { offset: 0, bytes: S.COPY_TAG } }, { memcmp: { offset: 8, bytes: C.MARKET.toBase58() } }] });
    copyCache = accs.map(a => S.decodeCopy(a.pubkey, new Uint8Array(a.account.data)));
    copiesAt = Date.now();
  }
  const due = copyCache.filter(c => (copyRetry.get(c.key.toBase58()) ?? 0) <= Date.now());
  if (!due.length) return;
  const homes = await Promise.all(due.map(c => leaderMarket(c.leader)));
  const away = [...new Set(homes.filter(m => !m.equals(C.MARKET)).map(m => m.toBase58()))].map(k => new PublicKey(k));
  const awayData = new Map<string, Uint8Array>();
  if (away.length) {
    const infos = await conn.getMultipleAccountsInfo(away);
    away.forEach((m, i) => { if (infos[i]) awayData.set(m.toBase58(), new Uint8Array(infos[i]!.data)); });
    if (Date.now() - allVaults.at > 300_000) allVaults = { list: await C.listVaults(conn, true), at: Date.now() };
  }
  const accs = await conn.getMultipleAccountsInfo(due.flatMap((c, i) => [C.routerPortfolio(c.follower), C.traderAddress(c.follower), C.routerPortfolio(c.leader, 0, homes[i]), C.ledgerAddress(c.follower)]));
  const abs = (x: bigint) => (x < 0n ? -x : x);
  for (const [i, c] of due.entries()) {
    const pf = accs[4 * i], tr = accs[4 * i + 1], lpf = accs[4 * i + 2], led = accs[4 * i + 3];
    // What the follower owes the vaults counts against its margin at the fill (router `carry`).
    const owed = led ? C.totalOwed(C.decodeLedger(new Uint8Array(led.data))) : 0n;
    if (!pf || !tr || !lpf || C.decodeTrader(new Uint8Array(tr.data)).hasPending) continue;
    const fd = new Uint8Array(pf.data), ld = new Uint8Array(lpf.data);
    const eq = (d: Uint8Array) => { const p = C.decodePortfolio(d, 0); return p.capital + p.pnl; };
    const home = homes[i], here = home.equals(C.MARKET), homeData = here ? market : awayData.get(home.toBase58());
    if (!homeData) continue;
    for (const v of vaults) {
      // The leader's vault for this feed on its own market (the same vault when it trades here).
      const lv = here ? v : allVaults.list.find(x => x.market.equals(home) && x.canonical && x.feedHex === v.feedHex);
      if (!lv) continue;
      const b = books.get(v.key.toBase58());
      if (!b || b.pending.length >= 28 || C.closeOnly(market, v.assetIndex)) continue; // (the last 4 places are for forced closes and settlements)
      const price = C.decodeAsset(market, v.assetIndex).price;
      const held = C.decodePortfolio(fd, v.assetIndex, market).position, lead = C.decodePortfolio(ld, lv.assetIndex, homeData).position;
      const target = S.copyTarget(lead, eq(ld), eq(fd), c.ratioBps, c.maxNotional, price);
      if (!S.copyDue(held, target, price)) continue;
      // The whole difference, or as far towards it as the follower's margin goes.
      let size = 0n;
      const room = C.marginRoom(market, fd, v.assetIndex, owed);
      const grows = target !== 0n && (held === 0n || (held > 0n) !== (target > 0n) || abs(target) > abs(held));
      if (grows && abs(target) > room) {
        const reach = target > 0n ? room : -room;
        size = reach - held;
        // The router takes no less than a quarter of the difference, or the follower's equity
        // in notional if that is less (nobody can keep a follower's place in the queue taken
        // with slivers).
        const quarter = abs(target - held) / 4n, oneX = eq(fd) > 0n && price > 0n ? eq(fd) * C.UNIT / price : abs(target - held);
        const minPart = quarter < oneX ? quarter : oneX;
        if (size === 0n || (size > 0n) !== (target - held > 0n) || abs(size) * price / C.UNIT < S.MIN_COPY_NOTIONAL || abs(size) < minPart) { copyRetry.set(c.key.toBase58(), Date.now() + 60_000); continue; }
      }
      const who = `${c.follower.toBase58().slice(0, 6)} to ${c.leader.toBase58().slice(0, 6)}`;
      // The last request for this follower here traded nothing (the router refused it at its
      // fill: margin, a close-only market...): the same request again would too. It waits, longer
      // each time, until the follower's or the leader's position changes.
      const tryKey = `${c.key.toBase58()}:${v.key.toBase58()}`, last = copyTries.get(tryKey);
      if (last && last.held === held && last.target === target) {
        const wait = Math.min(600_000, 30_000 * 2 ** Math.min(5, last.n));
        if (Date.now() - last.at < wait) continue;
        if (last.n === 1) log("copy", `${who} on ${v.feed?.symbol}: its last copy traded nothing; trying again less often`);
      }
      if (!overdue(`copy ${tryKey}`)) continue;
      const ok = await send(`copy: bring ${who} in line on ${v.feed?.symbol} (${Number(held) / 1e6} -> ${Number(size === 0n ? target : held + size) / 1e6})`, [S.triggerCopy(payer.publicKey, c, v.key, size, here ? undefined : { market: home, vault: lv.key })], true);
      if (!ok) copyRetry.set(c.key.toBase58(), Date.now() + 30_000);
      else copyTries.set(tryKey, { held, target, at: Date.now(), n: last && last.held === held && last.target === target ? last.n + 1 : 1 });
      break; // one request per wallet at a time: its other markets follow on later passes
    }
  }
}

let convertAt = 0;
const convertRetry = new Map<string, number>();
/** Turns traders' booked profit into capital (router `ConvertPnl`, which anyone may send). A gain
 *  is booked as profit first, and a withdrawal only pays out capital: without this a trader who
 *  won could take out the margin but not the winnings. A few accounts a minute. */
async function convertProfits(vaults: C.Vault[], market: Uint8Array) {
  enter("convertProfits");
  if (Date.now() - convertAt < 45_000 || !vaults.length) return;
  convertAt = Date.now();
  const accs = await conn.getProgramAccounts(C.ROUTER, { filters: [{ dataSize: C.TRADER_LEN }, { memcmp: { offset: 8, bytes: C.MARKET.toBase58() } }] });
  const traders = accs.map(a => C.decodeTrader(new Uint8Array(a.account.data))).filter(t => !t.hasPending && (convertRetry.get(t.portfolio.toBase58()) ?? 0) <= Date.now());
  let sent = 0;
  for (let i = 0; i < traders.length && sent < 4; i += 100) {
    const chunk = traders.slice(i, i + 100);
    const pfs = await conn.getMultipleAccountsInfo(chunk.map(t => t.portfolio));
    for (const [j, t] of chunk.entries()) {
      if (sent >= 4 || !pfs[j]) continue;
      const d = new Uint8Array(pfs[j]!.data);
      if (C.decodePortfolio(d, 0).pnl < 1_000_000n) continue;
      sent++;
      // Percolator converts for an account it has just looked at: the account's own crank goes first.
      // Only for an account with no position: that is when it can withdraw, and Percolator
      // releases little of a gain while the position that made it is still open.
      if (C.openPositions(d) !== 0) { sent--; continue; }
      const ixs = [C.crank(payer.publicKey, t.portfolio, [vaults[0].assetIndex]), C.routerConvertPnl(t.wallet, t.sub)];
      // Refused (nothing released yet, or the account moved meanwhile): leave it for ten minutes.
      if (!(await send(`turn the profit of ${t.wallet.toBase58().slice(0, 6)} into capital`, ixs, true))) convertRetry.set(t.portfolio.toBase58(), Date.now() + 600_000);
    }
  }
}

let statsAt = 0;
/** Opens a track record for every trading account that has none (a few per pass; it costs its
 *  rent once). From then on the router books that account's deposits, withdrawals and fills. */
async function openTrackRecords() {
  enter("openTrackRecords");
  if (Date.now() - statsAt < 60_000) return;
  statsAt = Date.now();
  const accs = await conn.getProgramAccounts(C.ROUTER, { filters: [{ dataSize: C.TRADER_LEN }, { memcmp: { offset: 8, bytes: C.MARKET.toBase58() } }] });
  const without = accs.map(a => C.decodeTrader(new Uint8Array(a.account.data))).filter(t => !t.hasStats && t.sub === 0); // (isolated accounts have none)
  for (const t of without.slice(0, 4)) {
    // Refused (a router that does not have track records yet): leave it for ten minutes.
    if (!(await send(`open the track record of ${t.wallet.toBase58().slice(0, 6)}`, [S.openStats(payer.publicKey, t.wallet)], true))) { statsAt = Date.now() + 540_000; return; }
  }
  if (without.length > 4) statsAt = 0;
}

let refreshAt = 0;
/** Every 5 minutes, the track record of each account with an open position is brought up to its
 *  value now (router `RefreshRecord`), so a losing position that is not traded again (an isolated
 *  account, or any account left alone) still shows its loss in the days the contest counts. */
async function refreshRecords() {
  enter("refreshRecords");
  if (Date.now() - refreshAt < 300_000) return;
  refreshAt = Date.now();
  const [accs, stats] = await Promise.all([
    conn.getProgramAccounts(C.ROUTER, { filters: [{ dataSize: C.TRADER_LEN }, { memcmp: { offset: 8, bytes: C.MARKET.toBase58() } }] }),
    conn.getProgramAccounts(C.ROUTER, { filters: [{ dataSize: S.STATS_LEN }, { memcmp: { offset: 40, bytes: C.MARKET.toBase58() } }], dataSlice: { offset: 8, length: 32 } }),
  ]);
  const recorded = new Set(stats.map(a => new PublicKey(a.account.data).toBase58()));
  const traders = accs.map(a => ({ ...C.decodeTrader(new Uint8Array(a.account.data)), key: a.pubkey })).filter(t => recorded.has(t.wallet.toBase58()) && (t.sub !== 0 || t.hasStats));
  const due: TransactionInstruction[] = [];
  for (let i = 0; i < traders.length; i += 100) {
    const chunk = traders.slice(i, i + 100);
    const pfs = await conn.getMultipleAccountsInfo(chunk.map(t => t.portfolio));
    chunk.forEach((t, j) => { if (pfs[j] && C.openPositions(new Uint8Array(pfs[j]!.data)) > 0) due.push(S.refreshRecord(t)); });
  }
  for (let i = 0; i < due.length; i += 5) await send(`refresh ${due.slice(i, i + 5).length} track record(s)`, due.slice(i, i + 5), true);
}

let vaultList: C.Vault[] = [];
let servicedAssets: number[] = []; // the asset of every market being serviced
let idleNames = "?";
let lastFeedRefresh = 0;
const posted = new Map<string, number>(); // feed id -> when its listing price was last posted
let refreshing = false;
/** Keeps the shared (shard 0) feed accounts of unlisted feeds under ~4 minutes old, so opening a
 *  market works. One batched Hermes request for all stale ones, every 3 minutes at most. */
async function refreshUnlistedFeeds(listed: Set<string>) {
  const wall = Math.floor(Date.now() / 1000);
  if (ORACLE === "jack") {
    // No Pyth here: a market is listed at the reported price, so the reporter keeps one posted
    // (at most 3 minutes old) for each feed that has no market yet.
    for (const f of C.FEEDS.filter(f => !listed.has(f.id))) {
      const j = jackLatest(f.symbol);
      if (!reporter || !j || wall - (posted.get(f.id) ?? 0) < 180) continue;
      posted.set(f.id, wall);
      // (Listing reads the median: the other reporters post every feed too.)
      await C.loadReporterSet(conn);
      const post = C.reportedPrice(reporter.publicKey, payer.publicKey, f.id, j.price, j.publish, Math.min(j.prev, j.publish - 1));
      const tx = new Transaction().add(...(await budgetFor(post)), ...post);
      try {
        await confirmed(await conn.sendTransaction(tx, [payer, reporter]));
        log("ok", `posted ${f.symbol} ${Number(j.price) / 1e6} for listing`);
      } catch (e: any) {
        log("fail", `post ${f.symbol}`, String(e?.message ?? e).split("\n")[0].slice(0, 120));
      }
    }
    return;
  }
  if (wall - lastFeedRefresh < 180) return;
  lastFeedRefresh = wall;
  const stale: string[] = [];
  const accs = await conn.getMultipleAccountsInfo(C.FEEDS.map(f => C.feedAccount(f.id)));
  C.FEEDS.forEach((f, i) => {
    if (listed.has(f.id)) return;
    const a = accs[i];
    if (!a || wall - C.decodePyth(new Uint8Array(a.data)).publish > 200) stale.push(f.id);
  });
  if (!stale.length) return;
  const j = await hermes(`/v2/updates/price/latest?${ids(stale)}&encoding=base64`);
  if (!j) return;
  try {
    const builder = receiver.newTransactionBuilder({ closeUpdateAccounts: true });
    await builder.addUpdatePriceFeed(j.binary.data, 0);
    await sendBuilt(await builder.buildVersionedTransactions({ computeUnitPriceMicroLamports: PRIORITY }));
    log("ok", `refreshed ${stale.length} unlisted feed account(s)`);
  } catch (e: any) {
    log("fail", "refresh feeds", String(e?.message ?? e).slice(0, 140));
  }
}

// Watchdog: the loop below ends every pass by noting the time. If no pass has ended for three
// minutes the process is stuck in a way no time limit caught (it froze for 8.5 minutes on
// 2026-10-08 with trades waiting); it exits, and the service script starts it again.
let lastPass = Date.now();
const WATCHDOG_MS = Number(process.env.WATCHDOG_SECS ?? 180) * 1000;
setInterval(() => {
  if (Date.now() - lastPass > WATCHDOG_MS) {
    log("watchdog", `no pass finished for ${Math.round((Date.now() - lastPass) / 1000)} s (last entered: ${stage}, ${Math.round((Date.now() - stageAt) / 1000)} s ago): exiting to be restarted`);
    process.exit(3);
  }
}, 10_000).unref();

(async () => {
  log("executor", payer.publicKey.toBase58(), "router", C.ROUTER.toBase58(), "prices:", ORACLE === "jack" ? `${JACK} (reported)` : `Pyth via ${HERMES}${reporter ? `, fallback ${JACK} (reported)` : ""}`);
  let lastStats = Date.now();
  let vaults: C.Vault[] = [];
  let vaultsAt = 0;
  let pass = 0;
  let watchAt = 0;
  let upkeepAt = 0;
  let slowAt = 0;
  for (;;) {
    let waiting = false; // a trade is queued: come back sooner
    try {
      // The vault list is re-read every 20 seconds, so a market opened just now is serviced
      // before its first request can expire; everything else is one batched read per pass (the
      // public devnet RPC allows about 100 requests per 10 seconds).
      if (!vaults.length || Date.now() - vaultsAt > 20_000) {
        enter("list vaults");
        vaultList = await C.listVaults(conn);
        const open = vaultList.filter(v => v.market.equals(C.MARKET) && v.canonical && v.status === 1 && v.feed);
        // A market nobody has money in (no liquidity, no position, nothing queued to come in or
        // out) is left alone: keeping its price and its clock current costs fees for nobody's
        // benefit. It is picked up again within 20 seconds of its first deposit request.
        // (No shares outstanding: the supply of the vault's share mint, which also counts shares
        // waiting in escrow for a withdrawal.)
        const mints = await conn.getMultipleAccountsInfo(open.map(v => v.shareMint));
        const shares = new Map(open.map((v, i) => [v.key.toBase58(), mints[i] ? new DataView(mints[i]!.data.buffer, mints[i]!.data.byteOffset).getBigUint64(36, true) : 1n]));
        const empty = (v: C.Vault) => shares.get(v.key.toBase58()) === 0n && v.inventory === 0n && v.pendingDeposit === 0n && v.pendingWithdraw === 0n;
        const idle = open.filter(empty).map(v => v.feed!.symbol).sort().join(", ");
        if (idle !== idleNames) { idleNames = idle; log(idle ? `not servicing empty market(s): ${idle}` : "no empty markets"); }
        vaults = open.filter(v => !empty(v));
        // Nothing fills on a market left alone, but a trade can still be queued on it, and a
        // wallet with a request waiting can trade nowhere else. Such a request is expired as soon
        // as the router allows (its grace period), which frees the wallet.
        const idleVaults = open.filter(empty);
        if (idleVaults.length) {
          const books = await conn.getMultipleAccountsInfo(idleVaults.map(v => C.bookAddress(v.key)));
          for (const [i, v] of idleVaults.entries()) {
            if (!books[i] || C.decodeBook(new Uint8Array(books[i]!.data)).len === 0) continue;
            const late = Date.now() / 1000 - C.ROUTER_GRACE_SECS - 5;
            const slotNow = await conn.getSlot().catch(() => 0);
            const past = (t: number) => (t <= C.LEGACY_TIME ? slotNow > 0 && t < slotNow - C.ROUTER_GRACE_SLOTS - 14 : t < late);
            for (const r of (await C.pendingRequests(conn, v.key)).filter(r => past(r.target))) {
              await send(`expire ${v.feed?.symbol} #${r.id} (queued on a market that is not serviced)`, [C.expireRequest(payer.publicKey, r)]);
            }
          }
        }
        servicedAssets = vaults.map(v => v.assetIndex);
        await ensureAlt(vaults).catch(e => log("error", "lookup table", String(e?.message ?? e).slice(0, 140)));
        if (ALTS.length && !FILLS_PER_TX_ENV) FILLS_PER_TX = 4;
        vaultsAt = Date.now();
        // Runs in the background. Where the service is the source, every feed is recorded, so
        // a market that is not open yet has a price to be listed at.
        if (reporter) recordJack([...(ORACLE === "jack" ? C.FEEDS.map(f => f.symbol) : []), ...vaults.map(v => v.feed!.symbol)]);
      }
      const keys = [SYSVAR_CLOCK_PUBKEY, C.MARKET, ...vaults.flatMap(v => [C.bookAddress(v.key), C.feedAccount(v.feed!.id)])];
      enter("read books and feeds");
      const accs = await conn.getMultipleAccountsInfo(keys);
      const clock = new DataView(accs[0]!.data.buffer, accs[0]!.data.byteOffset);
      const now = Number(clock.getBigInt64(32, true));
      const slot = clock.getBigUint64(0, true);
      C.noteSlot(slot);
      const market = new Uint8Array(accs[1]!.data);
      let busy = false;
      // A backup takes over for this pass when a fill, or a price on a market with positions, is
      // overdue by BACKUP_AFTER_SECS: the primary is not doing its work. (A primary always is.)
      const books0 = vaults.map((_, i) => (accs[2 + 2 * i] ? C.decodeBook(new Uint8Array(accs[2 + 2 * i]!.data)) : null));
      // (Slot time: targets are slots, and the mark's age is counted from when it was set.)
      const lateFill = books0.some(b => !!b && b.pending.some(p => (p.target <= C.LEGACY_TIME ? (Number(slot) - p.target) * C.SLOT_SECS > BACKUP_SECS : p.target < now - BACKUP_SECS)));
      const lateMark = books0.some((b, i) => { const a = C.decodeAsset(market, vaults[i].assetIndex); return !!b && (a.oiLong !== 0n || a.oiShort !== 0n) && now - (b.slotTime ? b.markSet : b.markPublish) > markLateSecs() + BACKUP_SECS; });
      const takeover = !BACKUP_SECS || lateFill || lateMark;
      if (BACKUP_SECS && takeover !== tookOver) { tookOver = takeover; log("failover", takeover ? `taking over (${lateFill ? "a fill" : "a price"} is ${BACKUP_SECS} s overdue)` : "standing by: the primary is keeping up"); }
      const tradeOn = can("trade") && takeover, maintOn = can("maintenance") && takeover;
      // While any trade is queued, routine cranking stops: the fill carries the exact cranks it
      // needs, and one landing in between would make one of those a no-op and fail the fill.
      // The fill catches up whatever the request needs itself.
      const queued = vaults.some((_, i) => accs[2 + 2 * i] && C.decodeBook(new Uint8Array(accs[2 + 2 * i]!.data)).pending.length > 0);
      // Liquidations and close-outs are looked for whether or not trades are queued: a busy
      // market always has some, and an account below the level cannot wait for a quiet moment.
      // While trades are queued the scan runs every 6 seconds at most (it reads every account).
      const scan = queued || !C.X1 ? Date.now() - watchAt > 6_000 : pass % 3 === 1;
      if (vaults.length && (scan || !queued) && (maintOn || can("liquidation"))) {
        if (scan) watchAt = Date.now();
        const sent = await watch(vaults, market, scan, maintOn).catch(e => { log("error", "watch", String(e?.message ?? e).slice(0, 140)); return false; });
        if (sent && !queued) continue;
      }
      if (!queued && vaults.length && maintOn) await upkeep(vaults, market, slot, pass++).catch(e => log("error", "upkeep", String(e?.message ?? e).slice(0, 140)));
      // On a busy network a trade is queued somewhere nearly all the time. Accounts that no fill
      // touches would then never be re-valued after a price move, and an account that is not
      // re-valued cannot be liquidated: every 30 seconds they are settled anyway. (This can make
      // one fill's cranks miss, and that fill is retried on the next pass.)
      else if (queued && vaults.length && maintOn && Date.now() - upkeepAt > 30_000) {
        upkeepAt = Date.now();
        await upkeep(vaults, market, slot, 0, true).catch(e => log("error", "upkeep", String(e?.message ?? e).slice(0, 140)));
      }
      waiting = queued;
      // Markets with trades queued first; the others after them (while trades are queued, all
      // that is done for those is an urgent price update).
      const hasPending = (i: number) => !!accs[2 + 2 * i] && C.decodeBook(new Uint8Array(accs[2 + 2 * i]!.data)).pending.length > 0;
      const order = [...vaults.keys()].sort((x, y) => Number(hasPending(y)) - Number(hasPending(x)));
      const snaps = vaults.map((_, i) => ({ market, slot, book: accs[2 + 2 * i] ? new Uint8Array(accs[2 + 2 * i]!.data) : null, feed: accs[3 + 2 * i] ? new Uint8Array(accs[3 + 2 * i]!.data) : null }));
      // One round for all markets: every due price move at once, then one re-valuation of the
      // accounts they left out of date, then each market's fills. Requests on every market
      // target the same seconds (the router's batch grid), so a round serves all of them.
      const pending = tradeOn ? order.filter(hasPending) : [];
      const mark = async (i: number, n: number) =>
        [i, await markPhase(vaults[i], now, snaps[i], n === 0).catch(e => { log("error", vaults[i].feed?.symbol, String(e?.message ?? e).slice(0, 140)); return null; })] as const;
      // (Side by side where the RPC allows it; one after the other on a throttled one.)
      const rounds = new Map<number, Round | null>(C.X1 ? await Promise.all(pending.map(mark)) : await pending.reduce(async (acc, i, n) => [...(await acc), await mark(i, n)], Promise.resolve([] as (readonly [number, Round | null])[])));
      // (Markets whose fills go lazily skip it: their fills re-value only the trader and the vault.)
      if ([...rounds.values()].some(r => r?.moved && !r.lazy)) await settleRound(vaults).catch(e => log("error", "settle round", String(e?.message ?? e).slice(0, 140)));
      const service = (i: number) => {
        const v = vaults[i];
        // (A market with nothing queued gets an empty round: only its routine price refresh.)
        const round = rounds.has(i) ? rounds.get(i)! : snaps[i].book ? { b: C.decodeBook(snaps[i].book!), reqs: [], moved: false } : null;
        return serviceVault(v, now, snaps[i], queued, round, tradeOn, maintOn).catch(e => { log("error", v.feed?.symbol, String(e?.message ?? e).slice(0, 140)); return false; });
      };
      // The markets' fills side by side on X1 (each is checked by simulation first, and a version
      // that does not fit the slot it lands in fails harmlessly); one after the other elsewhere.
      if (C.X1) busy = (await Promise.all(order.map(service))).some(Boolean) || busy;
      else for (const i of order) busy = (await service(i)) || busy;
      const books = new Map(vaults.flatMap((v, i) => (accs[2 + 2 * i] ? [[v.key.toBase58(), C.decodeBook(new Uint8Array(accs[2 + 2 * i]!.data))] as [string, C.Book]] : [])));
      // Once an hour: what expired requests left in the books is burned (to the incinerator).
      if (maintOn && Date.now() - sweptAt > 3_600_000) {
        sweptAt = Date.now();
        bookRent ||= await conn.getMinimumBalanceForRentExemption(accs[2]?.data.length ?? 0);
        for (const [i, v] of vaults.entries()) {
          const spare = (accs[2 + 2 * i]?.lamports ?? 0) - bookRent;
          if (accs[2 + 2 * i] && spare >= SWEEP_MIN) await send(`sweep ${(spare / 1e9).toFixed(3)} ${C.X1 ? "XNT" : "SOL"} left by expired requests on ${v.feed?.symbol} (burned)`, [C.sweepBook(v.key)]);
        }
      }
      // Every 30 s, with nothing queued: pay out a vault's loss cover after its roll, and move its
      // cash reserve into its margin if that ran thin.
      if (maintOn && !queued && Date.now() - coverAt > 30_000) {
        coverAt = Date.now();
        await serviceCovers(vaults).catch(e => log("error", "covers", String(e?.message ?? e).slice(0, 140)));
      }
      if (can("maintenance")) {
        await serviceOrders(vaults, books, market, now, slot).catch(e => log("error", "orders", String(e?.message ?? e).slice(0, 140)));
        await serviceCopies(vaults, books, market).catch(e => log("error", "copies", String(e?.message ?? e).slice(0, 140)));
        await serviceShields(market).catch(e => log("error", "shields", String(e?.message ?? e).slice(0, 140)));
      }
      if (maintOn && Date.now() - slowAt >= SLOW_JOBS_MS) {
        slowAt = Date.now();
        if (!queued) await openTrackRecords().catch(e => log("error", "track records", String(e?.message ?? e).slice(0, 140)));
        if (!queued) await refreshRecords().catch(e => log("error", "refresh records", String(e?.message ?? e).slice(0, 140)));
        await convertProfits(vaults, market).catch(e => log("error", "profits", String(e?.message ?? e).slice(0, 140)));
      }
      // Low priority, in the background, and only while no trade is waiting.
      if (maintOn && !busy && !refreshing) {
        refreshing = true;
        refreshUnlistedFeeds(new Set(vaults.map(v => v.feed!.id))).finally(() => (refreshing = false));
      }
      if (Date.now() - lastStats > 600_000) {
        log(`hermes requests in the last 10 min: ${hermesCalls}`);
        hermesCalls = 0;
        lastStats = Date.now();
      }
    } catch (e: any) {
      log("error", String(e?.message ?? e).slice(0, 140));
    }
    lastPass = Date.now();
    enter("idle");
    await new Promise(r => setTimeout(r, waiting ? (C.X1 ? 200 : 500) : 1500));
  }
})();
