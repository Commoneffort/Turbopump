// Live drill of a lean track record (X1 testnet), keeper running. Uses the trader of lean-drill.ts.
//  1. opens the trader's record (once);
//  2. puts money in straight through the engine (past the router);
//  3. buys and sells 0.002 BTC through the keeper (which must name the record);
//  4. withdraws everything naming the record;
//  then checks: the engine deposit is booked as deposited, the withdrawal as withdrawn, and the
//  profit is only the round trip's (a few cents of fees and price move), not the deposit.
//
//   NETWORK=x1-testnet RPC=... npx tsx scripts/lean-drill-record.ts
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as C from "../src/chain";
import * as L from "../src/lean";
import { sendRetry } from "./lean-drill-send";

const NETWORK = process.env.NETWORK ?? "x1-testnet";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(fs.readFileSync(`${HERE}/../../deploy/${NETWORK}.lean.json`, "utf8"));
const conn = new Connection(process.env.RPC ?? C.RPC_URL, "confirmed");
const trader = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(
  process.env.TRADER_KEY ?? `${process.env.HOME}/.config/solana/percolator-x1/lean-drill-trader.json`, "utf8"))));
const entry = cfg.vaults.find((v: any) => v.symbol === (process.env.SYMBOL ?? "BTC"));
const dex = new PublicKey(cfg.dex), mint = new PublicKey(cfg.mint);
const k = L.leanVaultKeys(dex, entry.feed, new PublicKey(entry.market));
const me = trader.publicKey;
const pfl = L.traderPortfolio(dex, me);
const ata = getAssociatedTokenAddressSync(mint, me);
const rec = L.recordAccounts(dex, me);
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} s`, ...a);
const usd = (n: bigint) => (Number(n) / 1e6).toFixed(6);
let minSlot = 0;

/** The account's other markets (one it is flat in still counts while a gain waits there). */
const otherMarkets = async (wallet: PublicKey, market: PublicKey) => {
  const a = await conn.getAccountInfo(L.traderPortfolio(dex, wallet), "confirmed");
  return a ? L.legMarkets(L.decodePortfolio(a.data)).filter(m => !m.equals(market)) : [];
};

async function send(label: string, ixs: TransactionInstruction[]) {
  const { sig, slot } = await sendRetry(conn, label, ixs, [trader]);
  minSlot = Math.max(minSlot, slot);
  log(label, sig.slice(0, 16));
}
async function read(keys: PublicKey[]) {
  for (let i = 0; ; i++) {
    try { return await conn.getMultipleAccountsInfo(keys, { commitment: "confirmed", minContextSlot: minSlot }); }
    catch (e: any) { if (i > 40 || !/Minimum context slot|429|Too Many/.test(String(e?.message))) throw e; await new Promise(r => setTimeout(r, /429|Too Many/.test(String(e?.message)) ? 2000 : 250)); }
  }
}
async function state() {
  const [pa, ma] = await read([pfl, k.market]);
  const p = L.decodePortfolio(pa!.data), m = L.decodeMarket(ma!.data);
  const leg = p.legs.find(l => l.market.equals(k.market));
  return { size: leg ? L.legSize(leg, m) : 0n, capital: p.capital, legs: p.legs.map(l => l.market) };
}
const stats = async () => L.decodeStats((await read([rec[0]]))[0]!.data);
async function trade(size: bigint, reduceOnly: boolean) {
  if (size === 0n) throw new Error("nothing to trade (size 0)");
  const before = (await state()).size;
  await send(`request ${Number(size) / 1e6} BTC`, [L.request(me, k, size, reduceOnly, await otherMarkets(me, k.market))]);
  const req = L.requestAddress(k.vault, me, false), start = Date.now();
  while ((await read([req]))[0]) {
    if (Date.now() - start > 120_000) throw new Error("not filled after 120 s");
    await new Promise(r => setTimeout(r, 400));
  }
  // Gone without a fill: the keeper expired it (no new BTC price from the reporters in time).
  if ((await state()).size === before) throw new Error(`request expired unfilled after ${((Date.now() - start) / 1000).toFixed(0)} s: no new BTC price in time`);
  log(`  filled by the keeper after ${((Date.now() - start) / 1000).toFixed(1)} s`);
}

async function main() {
  log(`record drill on ${NETWORK}: trader ${me.toBase58()}`);
  let st = await state();
  if (st.size !== 0n) throw new Error("start flat");
  if (!(await read([rec[0]]))[0]) await send("open track record", [L.openStats(me, dex, me, st.legs)]);
  // Money put in since the record's last update (e.g. by the page) is booked first, so this
  // run measures its own deposit only.
  else await send("refresh record (books earlier outside money)", [L.refreshRecord(dex, me, st.legs)]);
  const s0 = await stats();
  log(`record: start ${usd(s0.startEquity)}, deposited ${usd(s0.deposited)}, withdrawn ${usd(s0.withdrawn)}, profit ${usd(s0.pnl)}, trades ${s0.trades}`);

  const bal = BigInt((await conn.getTokenAccountBalance(ata)).value.amount);
  if (bal === 0n) throw new Error("trader wallet holds no USDC (run lean-drill.ts first)");
  await send(`deposit ${usd(bal)} USDC straight through the engine`, [L.engineDeposit(dex, mint, pfl, me, ata, bal)]);
  await trade(2_000n, false);
  st = await state();
  await trade(-st.size, true);
  st = await state();
  await send(`withdraw ${usd(st.capital)} USDC (record named)`, [L.withdraw(me, dex, mint, ata, st.capital, st.legs, rec)]);

  const s1 = await stats();
  const dDep = s1.deposited - s0.deposited, dOut = s1.withdrawn - s0.withdrawn, dPnl = s1.pnl - s0.pnl;
  log(`record: deposited +${usd(dDep)}, withdrawn +${usd(dOut)}, profit ${dPnl >= 0n ? "+" : ""}${usd(dPnl)}, trades +${s1.trades - s0.trades}`);
  if (dDep < bal || dDep > bal + 16n) throw new Error(`engine deposit ${usd(bal)} booked as ${usd(dDep)}`);
  if (dOut !== st.capital) throw new Error("withdrawal not booked");
  if (dPnl > 1_000_000n || dPnl < -5_000_000n) throw new Error(`profit ${usd(dPnl)} is not a round trip's`);
  if (s1.trades - s0.trades !== 2) throw new Error("the keeper's fills were not booked");
  log("RECORD DRILL PASSED");
}
main().catch(e => { log("RECORD DRILL FAILED", String(e?.message ?? e).slice(0, 500)); process.exit(1); });
