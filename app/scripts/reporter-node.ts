// A price reporter for the router's on-chain median: any key seated in the router's reporter set
// (the team's second key keys/witness-keypair.json today; outside operators once the reporters
// vote them in: scripts/reporters.ts).
//
// Every REPORTER_EVERY_MS it posts its own price for each feed into its own submission account
// (one transaction for all feeds). The router's `AggregatePrice` takes the median of the prices
// posted in the last REPORT_FRESH_SLOTS (2) slots and keeps it only if the set's quorum of reporters
// agree within REPORT_AGREE_BPS. A price older than that does not count, so a reporter posts about
// every slot: then every price in the median a request fills at was posted after the request.
// One reporter, or one price source, alone cannot move a market.
//
// Run it on its own machine with its own price source (default: our price service on
// 127.0.0.1:8092, which reads Bitstamp, Gemini, Bitfinex and MEXC; the executor, reporter 0,
// reads jack0.x1.xyz, then 127.0.0.1:8091 on Coinbase, Kraken, OKX, Bybit and KuCoin).
// Cost: about one transaction a slot, roughly 1 XNT a day at X1 fees.
//
//   NETWORK=x1-testnet npx tsx scripts/reporter-node.ts
//   env: REPORTER_KEY (default ../keys/witness-keypair.json), REPORTER_PRICES (price service URL),
//        REPORTER_SYMBOLS (default: every feed), REPORTER_EVERY_MS (default 400)
//   (the old WITNESS_KEY / WITNESS_PRICES / WITNESS_SYMBOLS names still work)
import fs from "fs";
import { Connection, Keypair, Transaction } from "@solana/web3.js";
import * as C from "../src/chain";

const env = (k: string) => process.env[`REPORTER_${k}`] ?? process.env[`WITNESS_${k}`];
const conn = new Connection(process.env.RPC ?? C.RPC_URL, { commitment: "confirmed" });
const key = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(env("KEY") ?? "../keys/witness-keypair.json", "utf8"))));
await C.loadReporterSet(conn, 0);
let index = C.reporterIndex(key.publicKey);
if (index < 0) throw new Error(`${key.publicKey.toBase58()} holds no seat in the reporter set`);
const SOURCE = env("PRICES") ?? "http://127.0.0.1:8092";
const SYMBOLS = (env("SYMBOLS") ?? C.FEEDS.map(f => f.symbol).join(",")).split(",").map(s => s.trim()).filter(Boolean);
const EVERY = Number(process.env.REPORTER_EVERY_MS ?? 400);
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

const feeds = SYMBOLS.map(s => C.FEEDS.find(f => f.symbol === s)).filter((f): f is NonNullable<typeof f> => !!f);
log(`reporter ${index}`, key.publicKey.toBase58(), "prices from", SOURCE, "for", feeds.map(f => f.symbol).join(", "));

// Our last posted publish time per feed (read from chain once, then kept here).
const last = new Map<string, number>();
let quotes = new Map<string, { price: number; t: number }>();
let quotesAt = 0;

async function pass() {
  // Our seat can change only by a vote (or removal for silence): re-read the set every minute.
  await C.loadReporterSet(conn);
  const seat = C.reporterIndex(key.publicKey);
  if (seat < 0) throw new Error("no longer seated in the reporter set");
  if (seat !== index) { index = seat; last.clear(); }
  // Quotes at most once a second (the price service's own pace).
  if (Date.now() - quotesAt > 1000) {
    const r = await fetch(`${SOURCE}/v1/prices?symbols=${feeds.map(f => f.symbol.toLowerCase()).join(",")}`, { signal: AbortSignal.timeout(5_000) });
    if (!r.ok) throw new Error(`price service HTTP ${r.status}`);
    const q = new Map<string, { price: number; t: number }>();
    for (const x of (await r.json()).data ?? []) {
      if (x.status === "ok" && x.price > 0) q.set(String(x.symbol).toUpperCase(), { price: x.price, t: Math.floor(new Date(x.updatedAt).getTime() / 1000) });
    }
    quotes = q;
    quotesAt = Date.now();
  }
  if (last.size < feeds.length) {
    const accs = await conn.getMultipleAccountsInfo(feeds.map(f => C.submissionAddress(f.id, index)));
    feeds.forEach((f, i) => last.set(f.id, accs[i] ? C.decodeReport(new Uint8Array(accs[i]!.data)).publish : 0));
  }
  const now = Math.floor(Date.now() / 1000);
  const ixs = [];
  const sent: [string, number][] = [];
  for (const f of feeds) {
    const q = quotes.get(f.symbol);
    if (!q || now - q.t > 20) continue; // no fresh quote: say nothing rather than something stale
    const had = last.get(f.id) ?? 0;
    // The publish time never goes back (slot time: the post's slot orders prices).
    const publish = Math.max(q.t, had);
    ixs.push(C.postPrice(key.publicKey, f.id, BigInt(Math.round(q.price * 1e6)), publish, Math.max(0, Math.min(had, publish - 1))));
    sent.push([f.id, publish]);
  }
  if (!ixs.length) return;
  const tx = new Transaction().add(...(C.X1 ? [await C.computeLimit(conn, key.publicKey, ixs, 1.3)] : []), ...ixs);
  await conn.sendTransaction(tx, [key], { skipPreflight: true });
  for (const [id, p] of sent) last.set(id, p);
}

let failures = 0;
for (;;) {
  const t0 = Date.now();
  try {
    await pass();
    if (failures) log(`posting again after ${failures} failed pass(es)`);
    failures = 0;
  } catch (e: any) {
    last.clear(); // re-read our accounts next time
    if (failures++ % 50 === 0) log("fail", String(e?.message ?? e).split("\n")[0].slice(0, 160));
  }
  await new Promise(r => setTimeout(r, Math.max(0, EVERY - (Date.now() - t0))));
}
