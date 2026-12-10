// Trading bots on the lean markets (X1 testnet), so the lean desk shows real trades: four test
// wallets with their own styles trade BTC, ETH and SOL every few minutes, each through the router
// like a person on the page: about half the time at a maker's quote (an instant fill), else through
// the queue (the lean keeper fills it at the next median). Each has a track record, so it shows on
// the boards. Sizes stay small: every queued request holds a refundable deposit of 0.1% of its
// notional in XNT until it fills.
//
//   NETWORK=x1-testnet RPC=... KEYPAIR=<deploy wallet> npx tsx scripts/lean-bots.ts
//
// Keys: ~/.config/solana/percolator-x1/lean-bot-<name>.json (made on first run). The deploy wallet
// gives each its XNT and test USDC once (topped up when low).
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { Connection, Keypair, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createTransferInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as C from "../src/chain";
import * as L from "../src/lean";
import { sendRetry } from "./lean-drill-send";

const NETWORK = process.env.NETWORK ?? "x1-testnet";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(fs.readFileSync(`${HERE}/../../deploy/${NETWORK}.lean.json`, "utf8"));
const conn = new Connection(process.env.RPC ?? C.RPC_URL, "confirmed");
const load = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8"))));
const funder = load(process.env.KEYPAIR ?? `${process.env.HOME}/.config/solana/percolator-x1/deployer.json`);
const KEYS = process.env.BOT_KEYS_DIR ?? `${process.env.HOME}/.config/solana/percolator-x1`;
/** Where instant quotes come from (the site's quote API, signed by the maker). */
const QUOTE_API = process.env.QUOTE_API ?? "https://turbopumpx.vercel.app/api/quote";
const dex = new PublicKey(cfg.dex), mint = new PublicKey(cfg.mint);
const MARKETS = cfg.vaults.map((v: any) => ({ symbol: v.symbol as string, k: L.leanVaultKeys(dex, v.feed, new PublicKey(v.market)) }));
const say = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const rand = (a: number, b: number) => a + Math.random() * (b - a);

type Style = "trend" | "fade" | "random" | "whale";
type Bot = { name: string; style: Style; kp: Keypair; nextAt: number; coin: number; usdc: number; holdUntil?: number };
const BOTS: Bot[] = ([
  ["lean-trend", "trend", 3, 300], ["lean-fade", "fade", 3, 300], ["lean-random", "random", 3, 300], ["lean-whale", "whale", 5, 600],
] as [string, Style, number, number][]).map(([name, style, coin, usdc]) => {
  const file = `${KEYS}/${name}.json`;
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
  return { name, style, kp: load(file), nextAt: Date.now() + rand(5_000, 60_000), coin, usdc };
});

// ---- reading
async function read(keys: PublicKey[]) {
  for (let i = 0; ; i++) {
    try { return await conn.getMultipleAccountsInfo(keys, "confirmed"); }
    catch (e: any) { if (i > 10) throw e; await sleep(2000); }
  }
}
type View = { mark: bigint; m: L.LeanMarket; held: bigint; equity: number; free: bigint; others: PublicKey[]; pending: boolean; markets: Map<string, L.LeanMarket> };
async function view(b: Bot, k: L.LeanVaultKeys): Promise<View> {
  const me = b.kp.publicKey;
  const ms = await read(MARKETS.map(x => x.k.market));
  const markets = new Map<string, L.LeanMarket>();
  MARKETS.forEach((x, i) => { if (ms[i]) markets.set(x.k.market.toBase58(), L.decodeMarket(ms[i]!.data)); });
  const [pa, ra] = await read([L.traderPortfolio(dex, me), L.requestAddress(k.vault, me, false)]);
  const m = markets.get(k.market.toBase58())!;
  const p = pa ? L.decodePortfolio(pa.data) : undefined;
  const leg = p?.legs.find(l => l.market.equals(k.market));
  return {
    mark: m.mark, m, markets, held: leg ? L.legSize(leg, m) : 0n, pending: !!ra,
    equity: p ? Number(L.equity(p, markets)) / 1e6 : 0, free: p?.capital ?? 0n,
    others: (p?.legs ?? []).map(l => l.market).filter(x => !x.equals(k.market)),
  };
}

// ---- setup: coin, test USDC, the trading account, money in it, a track record
async function send(b: Bot, label: string, ixs: TransactionInstruction[], signers: Keypair[]) {
  const { sig } = await sendRetry(conn, label, ixs, signers);
  say(`${b.name}: ${label} ${sig.slice(0, 12)}`);
  return sig;
}
async function setup(b: Bot) {
  const me = b.kp.publicKey, ata = getAssociatedTokenAddressSync(mint, me), pfl = L.traderPortfolio(dex, me);
  const coin = await conn.getBalance(me);
  const [pa] = await read([pfl]);
  const inAcct = pa ? Number(L.decodePortfolio(pa.data).capital) / 1e6 : 0;
  const inWallet = Number((await conn.getTokenAccountBalance(ata).catch(() => ({ value: { amount: "0" } }))).value.amount) / 1e6;
  const fund: TransactionInstruction[] = [];
  if (coin < b.coin * 0.5e9) fund.push(SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: me, lamports: Math.round(b.coin * 1e9) - coin }));
  // (Only for a fresh bot or one that lost most of its money: profits and losses stay its own.)
  if (inAcct + inWallet < b.usdc * 0.3) fund.push(createAssociatedTokenAccountIdempotentInstruction(funder.publicKey, ata, me, mint),
    createTransferInstruction(getAssociatedTokenAddressSync(mint, funder.publicKey), ata, funder.publicKey, BigInt(Math.round((b.usdc - inAcct - inWallet) * 1e6))));
  if (fund.length) await send(b, "funded by the deploy wallet", fund, [funder]);
  if (!(await conn.getAccountInfo(L.traderAddress(dex, me)))) await send(b, "open trading account", [L.openAccount(me, dex)], [b.kp]);
  const bal = BigInt((await conn.getTokenAccountBalance(ata).catch(() => ({ value: { amount: "0" } }))).value.amount);
  if (bal > 0n) await send(b, `deposit ${(Number(bal) / 1e6).toFixed(2)} USDC`, [L.engineDeposit(dex, mint, pfl, me, ata, bal)], [b.kp]);
  if (!(await conn.getAccountInfo(L.statsAddress(dex, me)))) {
    const legs = L.decodePortfolio((await read([pfl]))[0]!.data).legs.map(l => l.market);
    await send(b, "open track record", [L.openStats(me, dex, me, legs)], [b.kp]);
  }
}

// ---- deciding
const history = new Map<string, { t: number; p: number }[]>();
function remember(sym: string, mark: bigint) {
  const h = history.get(sym) ?? [];
  h.push({ t: Date.now(), p: Number(mark) / 1e6 });
  while (h.length && h[0].t < Date.now() - 3_600_000) h.shift();
  history.set(sym, h);
}
/** The move over the last ~20 minutes, as a fraction (0 until there is history). */
function move(sym: string): number {
  const h = history.get(sym) ?? [];
  const now = h[h.length - 1], then = h.find(x => x.t >= Date.now() - 20 * 60_000);
  return now && then && then.p > 0 ? now.p / then.p - 1 : 0;
}
/** The position (USD, + long) the bot wants on `sym` now. */
function targetUsd(b: Bot, sym: string, heldUsd: number, equity: number): number {
  const mv = move(sym), cap = Math.max(0, equity * 2.5);
  const clamp = (x: number) => Math.max(-cap, Math.min(cap, x));
  switch (b.style) {
    // Without a clear move: flat ones take a small position either way, holders sometimes close.
    case "trend": return Math.abs(mv) < 0.0005 ? (heldUsd === 0 ? clamp((Math.random() < 0.5 ? -1 : 1) * rand(30, 80)) : heldUsd * (Math.random() < 0.3 ? 0 : 1)) : clamp(Math.sign(mv) * rand(60, 160));
    case "fade": return Math.abs(mv) < 0.0008 ? (heldUsd === 0 ? clamp((Math.random() < 0.5 ? -1 : 1) * rand(30, 80)) : heldUsd * (Math.random() < 0.4 ? 0 : 1)) : clamp(-Math.sign(mv) * rand(50, 140));
    case "random": return heldUsd !== 0 && Math.random() < 0.35 ? 0 : clamp((Math.random() < 0.5 ? -1 : 1) * rand(30, 150));
    case "whale": {
      if (heldUsd !== 0 && (b.holdUntil ?? 0) > Date.now()) return heldUsd;
      if (heldUsd !== 0) return 0;
      b.holdUntil = Date.now() + rand(10, 30) * 60_000;
      return clamp((Math.random() < 0.55 ? 1 : -1) * rand(200, 320));
    }
  }
}

async function quote(k: L.LeanVaultKeys, trader: PublicKey, size: bigint): Promise<L.LeanQuote | undefined> {
  try {
    const r = await fetch(`${QUOTE_API}?network=${NETWORK}&lean=${k.market.toBase58()}&trader=${trader.toBase58()}&size=${size}&life=20`, { signal: AbortSignal.timeout(5000) });
    const q = r.ok ? await r.json() : undefined;
    return q?.signature ? q : undefined;
  } catch { return undefined; }
}

async function turn(b: Bot) {
  const me = b.kp.publicKey;
  const { symbol, k } = MARKETS[Math.floor(Math.random() * MARKETS.length)];
  const v = await view(b, k);
  if (v.pending) return say(`${b.name}: ${symbol} request still waiting, skipped`);
  const price = Number(v.mark) / 1e6;
  if (!(price > 0)) return;
  const heldUsd = Number(v.held) / 1e6 * price;
  const want = targetUsd(b, symbol, heldUsd, v.equity);
  const deltaUsd = want - heldUsd;
  if (Math.abs(deltaUsd) < 10) return say(`${b.name}: ${symbol} keeps ${heldUsd.toFixed(0)} USD`);
  let size = BigInt(Math.round((deltaUsd / price) * 1e6));
  // A close is exact (reduce-only); an open stays inside the opening margin.
  const closing = want === 0 || (Math.sign(want) === Math.sign(heldUsd) && Math.abs(want) < Math.abs(heldUsd));
  if (want === 0) size = -v.held;
  if (size === 0n) return;
  const label = `${size > 0n ? "buy" : "sell"} ${(Math.abs(Number(size)) / 1e6).toPrecision(3)} ${symbol} (~$${Math.abs(deltaUsd).toFixed(0)}, ${b.style})`;
  const record = L.recordAccounts(dex, me);
  if (Math.random() < 0.5) {
    const q = await quote(k, L.traderAddress(dex, me), size);
    if (q) {
      await send(b, `${label} at $${(Number(q.price) / 1e6).toFixed(2)} (maker quote)`, L.takeQuote(me, me, dex, q, v.others, record), [b.kp]);
      return;
    }
  }
  await send(b, `${label} (queued)`, [L.request(me, k, size, closing, v.others)], [b.kp]);
}

async function main() {
  say(`lean bots on ${NETWORK}: ${BOTS.map(b => `${b.name} ${b.kp.publicKey.toBase58().slice(0, 6)}`).join(", ")}; markets ${MARKETS.map(m => m.symbol).join(", ")}`);
  for (const b of BOTS) await setup(b).catch(e => say(`${b.name}: setup failed`, String(e?.message ?? e).slice(0, 200)));
  let lastSetup = Date.now();
  for (;;) {
    try {
      const ms = await read(MARKETS.map(x => x.k.market));
      MARKETS.forEach((x, i) => { if (ms[i]) remember(x.symbol, L.decodeMarket(ms[i]!.data).mark); });
    } catch { /* next round */ }
    for (const b of BOTS) {
      if (b.nextAt > Date.now()) continue;
      b.nextAt = Date.now() + rand(Number(process.env.BOT_MIN_SECS ?? 90), Number(process.env.BOT_MAX_SECS ?? 300)) * 1000;
      await turn(b).catch(e => say(`${b.name}: FAIL`, String(e?.message ?? e).slice(0, 220)));
    }
    if (Date.now() - lastSetup > 3_600_000) {
      lastSetup = Date.now();
      for (const b of BOTS) await setup(b).catch(e => say(`${b.name}: setup failed`, String(e?.message ?? e).slice(0, 200)));
    }
    await sleep(15_000);
  }
}
main().catch(e => { say("fatal", String(e?.message ?? e)); process.exit(1); });
