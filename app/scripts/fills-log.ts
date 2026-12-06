// Keeps every fill of every trading account, for the weekly payouts. A track record on chain holds
// only an account's last 16 fills, so this reads all of them every two minutes and appends the new
// ones to deploy/logs/fills-<network>.jsonl, one JSON object a line:
//   {"wallet": "...", "time": unix, "asset": n, "size": signed units, "price": dollars}
// It also notes each account's total trade count at each read ({"wallet", "trades", "at"} lines
// with "count": true), so a payout can tell when fills went by unlogged (more than 16 between two
// reads) and treat those as not refundable.
//
//   NETWORK=x1-testnet|devnet npx tsx scripts/fills-log.ts          runs until stopped
//   NETWORK=...               npx tsx scripts/fills-log.ts once     one read
//
// Run by deploy/x1-services.sh and deploy/devnet-services.sh.
import { Connection } from "@solana/web3.js";
import * as fs from "fs";
import { PublicKey } from "@solana/web3.js";
import * as C from "../src/chain";
import * as S from "../src/social";
import * as L from "../src/lean";
import { LEAN } from "../src/leanConfig";

export const FILLS_FILE = `../deploy/logs/fills-${C.X1 ? "x1" : "devnet"}.jsonl`;
/** Lean v2 fills, kept apart (their markets are not v16 assets): the same lines with "symbol". */
export const LEAN_FILLS_FILE = `../deploy/logs/fills-${C.X1 ? "x1" : "devnet"}-lean.jsonl`;
export type LoggedFill = { wallet: string; time: number; asset: number; size: number; price: number };
export type CountLine = { count: true; wallet: string; trades: number; at: number };
const EVERY_MS = 120_000;
const key = (f: LoggedFill) => `${f.wallet}:${f.time}:${f.asset}:${f.size}:${f.price}`;

/** Everything logged so far: fills (oldest first) and trade-count readings. */
export function readLog(file = FILLS_FILE): { fills: LoggedFill[]; counts: CountLine[] } {
  const fills: LoggedFill[] = [], counts: CountLine[] = [];
  if (!fs.existsSync(file)) return { fills, counts };
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line);
      if (o.count) counts.push(o); else fills.push(o);
    } catch { /* a line cut short by a crash */ }
  }
  fills.sort((a, b) => a.time - b.time);
  return { fills, counts };
}

async function readOnce(conn: Connection, seen: Set<string>) {
  const accs = await conn.getProgramAccounts(C.ROUTER, { filters: [{ dataSize: S.STATS_LEN }, { memcmp: { offset: 40, bytes: C.MARKET.toBase58() } }] });
  const out: string[] = [];
  const at = Math.floor(Date.now() / 1000);
  let added = 0;
  for (const a of accs) {
    const s = S.decodeStats(new Uint8Array(a.account.data));
    const wallet = s.wallet.toBase58();
    for (const f of s.fills) {
      const row: LoggedFill = { wallet, time: f.time, asset: f.asset, size: f.size, price: f.price };
      const k = key(row);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(JSON.stringify(row));
      added++;
    }
    out.push(JSON.stringify({ count: true, wallet, trades: s.trades, at } satisfies CountLine));
  }
  if (out.length) fs.appendFileSync(FILLS_FILE, out.join("\n") + "\n");
  return { accounts: accs.length, added };
}

/** The lean records (keyed by the lean dex); a fill's asset is its market's engine id. */
async function readLeanOnce(conn: Connection, seen: Set<string>) {
  if (!LEAN) return { accounts: 0, added: 0 };
  const mk = LEAN.vaults.map(v => new PublicKey(v.market));
  const ms = await conn.getMultipleAccountsInfo(mk);
  const decoded = ms.flatMap((a, i) => (a ? [{ m: L.decodeMarket(a.data), symbol: LEAN!.vaults[i].symbol }] : []));
  const symbolOf = new Map(decoded.map(x => [Number(x.m.marketId), x.symbol] as const));
  // Fills recorded before the router named the market (asset 0): the market whose mark is
  // nearest the fill's price (BTC, ETH and SOL are far apart).
  const nearest = (price: number) => decoded.reduce((b, x) => (Math.abs(Math.log(price / (Number(x.m.mark) / 1e6))) < Math.abs(Math.log(price / (Number(b.m.mark) / 1e6))) ? x : b)).symbol;
  const accs = await conn.getProgramAccounts(C.ROUTER, { filters: [{ dataSize: S.STATS_LEN }, { memcmp: { offset: 40, bytes: LEAN.dex } }] });
  const out: string[] = [];
  const at = Math.floor(Date.now() / 1000);
  let added = 0;
  for (const a of accs) {
    const s = S.decodeStats(new Uint8Array(a.account.data));
    const wallet = s.wallet.toBase58();
    for (const f of s.fills) {
      const row = { wallet, time: f.time, asset: f.asset, symbol: symbolOf.get(f.asset) ?? (f.asset === 0 && decoded.length ? nearest(f.price) : `#${f.asset}`), size: f.size, price: f.price };
      const k = key(row);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(JSON.stringify(row));
      added++;
    }
    out.push(JSON.stringify({ count: true, wallet, trades: s.trades, at } satisfies CountLine));
  }
  if (out.length) fs.appendFileSync(LEAN_FILLS_FILE, out.join("\n") + "\n");
  return { accounts: accs.length, added };
}

if (process.argv[1]?.endsWith("fills-log.ts")) (async () => {
  const conn = new Connection(process.env.RPC ?? C.RPC_URL, { commitment: "confirmed", disableRetryOnRateLimit: true, fetch: C.politeFetch() });
  const seen = new Set(readLog().fills.map(key));
  const leanSeen = new Set(readLog(LEAN_FILLS_FILE).fills.map(key));
  const once = process.argv[2] === "once";
  for (;;) {
    try {
      const r = await readOnce(conn, seen);
      console.log(`${new Date().toISOString()} ${r.accounts} track records, ${r.added} new fills (${seen.size} logged)`);
      const l = await readLeanOnce(conn, leanSeen);
      if (LEAN) console.log(`${new Date().toISOString()} lean: ${l.accounts} track records, ${l.added} new fills (${leanSeen.size} logged)`);
    } catch (e: any) { console.log(`${new Date().toISOString()} read failed: ${e?.message ?? e}`); }
    if (once) return;
    await new Promise(ok => setTimeout(ok, EVERY_MS));
  }
})();
