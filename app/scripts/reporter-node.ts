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
// Several keys in one process (REPORTER_KEYS, a test setup on one server, where the public RPC's
// per-address send limit cannot carry one process per key posting every slot): each key keeps its
// own price source (REPORTER_PRICES, one URL per key), and their posts share transactions, two keys
// to a transaction.
//
//   NETWORK=x1-testnet npx tsx scripts/reporter-node.ts
//   env: REPORTER_KEY (default ../keys/witness-keypair.json) or REPORTER_KEYS (comma list),
//        REPORTER_PRICES (price service URL, or a comma list matching REPORTER_KEYS),
//        REPORTER_SYMBOLS (default: every feed), REPORTER_EVERY_MS (default 400)
//   (the old WITNESS_KEY / WITNESS_PRICES / WITNESS_SYMBOLS names still work)
import fs from "fs";
import { ComputeBudgetProgram, Connection, Keypair, Transaction, TransactionInstruction } from "@solana/web3.js";
import * as C from "../src/chain";

const env = (k: string) => process.env[`REPORTER_${k}`] ?? process.env[`WITNESS_${k}`];
const conn = new Connection(process.env.RPC ?? C.RPC_URL, { commitment: "confirmed" });
const keyPaths = (process.env.REPORTER_KEYS ?? env("KEY") ?? "../keys/witness-keypair.json").split(",").map(s => s.trim()).filter(Boolean);
const sources = (env("PRICES") ?? "http://127.0.0.1:8092").split(",").map(s => s.trim());
const SYMBOLS = (env("SYMBOLS") ?? C.FEEDS.map(f => f.symbol).join(",")).split(",").map(s => s.trim()).filter(Boolean);
const EVERY = Number(process.env.REPORTER_EVERY_MS ?? 400);
const PER_TX = 2; // keys whose posts share a transaction
const UNITS_PER_POST = Number(process.env.REPORTER_UNITS_PER_POST ?? 20_000);
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const feeds = SYMBOLS.map(s => C.FEEDS.find(f => f.symbol === s)).filter((f): f is NonNullable<typeof f> => !!f);

type Quote = { price: number; t: number };
type Rep = { key: Keypair; source: string; index: number; last: Map<string, number>; quotes: Map<string, Quote>; quotesAt: number };
await C.loadReporterSet(conn, 0);
const reps: Rep[] = keyPaths.map((p, i) => {
  const key = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8"))));
  const index = C.reporterIndex(key.publicKey);
  if (index < 0) throw new Error(`${key.publicKey.toBase58()} holds no seat in the reporter set`);
  return { key, source: sources[i] ?? sources[0], index, last: new Map(), quotes: new Map(), quotesAt: 0 };
});
for (const r of reps) log(`reporter seat ${r.index}`, r.key.publicKey.toBase58(), "prices from", r.source, "for", feeds.map(f => f.symbol).join(", "));

async function quotesOf(r: Rep) {
  // Quotes at most once a second (the price service's own pace).
  if (Date.now() - r.quotesAt <= 1000) return;
  const res = await fetch(`${r.source}/v1/prices?symbols=${feeds.map(f => f.symbol.toLowerCase()).join(",")}`, { signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`price service ${r.source} HTTP ${res.status}`);
  const q = new Map<string, Quote>();
  for (const x of (await res.json()).data ?? []) {
    if (x.status === "ok" && x.price > 0) q.set(String(x.symbol).toUpperCase(), { price: x.price, t: Math.floor(new Date(x.updatedAt).getTime() / 1000) });
  }
  r.quotes = q;
  r.quotesAt = Date.now();
}

/** This pass's posts of one reporter (and what each sets its last publish time to). */
async function postsOf(r: Rep): Promise<{ ixs: TransactionInstruction[]; sent: [string, number][] }> {
  // Its seat can change only by a vote (or removal for silence): the set is re-read every minute.
  const seat = C.reporterIndex(r.key.publicKey);
  if (seat < 0) throw new Error(`${r.key.publicKey.toBase58()} is no longer seated`);
  if (seat !== r.index) { r.index = seat; r.last.clear(); }
  await quotesOf(r);
  if (r.last.size < feeds.length) {
    const accs = await conn.getMultipleAccountsInfo(feeds.map(f => C.submissionAddress(f.id, r.index)));
    feeds.forEach((f, i) => r.last.set(f.id, accs[i] ? C.decodeReport(new Uint8Array(accs[i]!.data)).publish : 0));
  }
  const now = Math.floor(Date.now() / 1000);
  const ixs: TransactionInstruction[] = [];
  const sent: [string, number][] = [];
  for (const f of feeds) {
    const q = r.quotes.get(f.symbol);
    if (!q || now - q.t > 20) continue; // no fresh quote: say nothing rather than something stale
    const had = r.last.get(f.id) ?? 0;
    // The publish time never goes back (slot time: the post's slot orders prices).
    const publish = Math.max(q.t, had);
    ixs.push(C.postPrice(r.key.publicKey, f.id, BigInt(Math.round(q.price * 1e6)), publish, Math.max(0, Math.min(had, publish - 1))));
    sent.push([f.id, publish]);
  }
  return { ixs, sent };
}

async function pass() {
  await C.loadReporterSet(conn);
  for (let i = 0; i < reps.length; i += PER_TX) {
    const group = reps.slice(i, i + PER_TX);
    const posts = await Promise.all(group.map(r => postsOf(r).catch(e => { log("skip", r.index, String(e?.message ?? e).slice(0, 100)); return null; })));
    const ixs = posts.flatMap(p => p?.ixs ?? []);
    if (!ixs.length) continue;
    // The first key pays every transaction's fee (one wallet to keep funded).
    const signers = [reps[0].key, ...group.filter((_, k) => posts[k]?.ixs.length).map(r => r.key).filter(k => !k.publicKey.equals(reps[0].key.publicKey))];
    // A fixed budget, no simulation (a simulation counts against the RPC's send limit too). X1
    // charges for what a transaction asks for: about what a post needs, measured in the tests.
    const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: UNITS_PER_POST * ixs.length }), ...ixs);
    tx.feePayer = reps[0].key.publicKey;
    await conn.sendTransaction(tx, signers, { skipPreflight: true });
    group.forEach((r, k) => posts[k]?.sent.forEach(([id, p]) => r.last.set(id, p)));
  }
}

let failures = 0;
for (;;) {
  const t0 = Date.now();
  try {
    await pass();
    if (failures) log(`posting again after ${failures} failed pass(es)`);
    failures = 0;
  } catch (e: any) {
    for (const r of reps) r.last.clear(); // re-read our accounts next time
    if (failures++ % 50 === 0) log("fail", String(e?.message ?? e).split("\n")[0].slice(0, 160));
  }
  await new Promise(r => setTimeout(r, Math.max(0, EVERY - (Date.now() - t0))));
}
