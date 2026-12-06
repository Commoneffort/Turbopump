// Live drill of standing orders and the shield on lean (X1 testnet), with the keeper
// (scripts/lean-keeper.ts) running: it triggers and fills. Uses the trader of lean-drill.ts.
//  1. a limit buy above the mark (its condition holds at once): triggered and filled by the keeper;
//  2. a take-profit below the mark on that long (holds at once): triggered, closes the long;
//  3. a stop far away: placed, then cancelled (its rent back);
//  4. a shield (USDC approval + SetShield): stays idle on a healthy account; removed + revoked;
//  5. everything withdrawn.
//
//   NETWORK=x1-testnet RPC=... npx tsx scripts/lean-drill-orders.ts
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { createApproveInstruction, createRevokeInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as C from "../src/chain";
import * as L from "../src/lean";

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
const SIZE = 2_000n; // 0.002 BTC
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} s`, ...a);
let minSlot = 0;

async function send(label: string, ixs: TransactionInstruction[]) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ...ixs);
  tx.feePayer = me;
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  tx.sign(trader);
  const sig = await conn.sendRawTransaction(tx.serialize());
  const res = await conn.confirmTransaction(sig, "confirmed");
  minSlot = Math.max(minSlot, res.context.slot);
  log(label, sig.slice(0, 16));
}
async function read(keys: PublicKey[]) {
  for (let i = 0; ; i++) {
    try { return await conn.getMultipleAccountsInfo(keys, { commitment: "confirmed", minContextSlot: minSlot }); }
    catch (e: any) { if (i > 40 || !/Minimum context slot/.test(String(e?.message))) throw e; await new Promise(r => setTimeout(r, 250)); }
  }
}
async function state() {
  const [pa, ma] = await read([pfl, k.market]);
  const p = L.decodePortfolio(pa!.data), m = L.decodeMarket(ma!.data);
  const leg = p.legs.find(l => l.market.equals(k.market));
  return { size: leg ? L.legSize(leg, m) : 0n, capital: p.capital, mark: m.mark, legs: p.legs.map(l => l.market) };
}
/** Waits until `done` holds (the keeper's work), up to `secs`. */
async function until(label: string, done: () => Promise<boolean>, secs = 120) {
  const start = Date.now();
  while (!(await done())) {
    if (Date.now() - start > secs * 1000) throw new Error(`${label}: not done after ${secs} s`);
    await new Promise(r => setTimeout(r, 500));
  }
  log(`${label} after ${((Date.now() - start) / 1000).toFixed(1)} s`);
}
const gone = async (a: PublicKey) => !(await read([a]))[0];

async function main() {
  log(`order drill on ${NETWORK}: trader ${me.toBase58()}`);
  const bal = BigInt((await conn.getTokenAccountBalance(ata)).value.amount);
  if (bal > 50_000_000n) await send(`deposit ${Number(bal - 50_000_000n) / 1e6} USDC (50 kept for the shield)`, [L.engineDeposit(dex, mint, pfl, me, ata, bal - 50_000_000n)]);
  let st = await state();
  log(`account: collateral ${Number(st.capital) / 1e6}, position ${st.size}, mark ${Number(st.mark) / 1e6}`);
  if (st.size !== 0n) throw new Error("start flat");

  // 1. Limit buy 1% above the mark: the keeper triggers it and fills it.
  const limit = (st.mark * 101n) / 100n;
  if (await gone(L.orderAddress(k.vault, me, 0))) await send(`place limit buy 0.002 at ${Number(limit) / 1e6}`, [L.placeOrder(me, k, 0, L.ORDER_LIMIT, SIZE, limit)]);
  else log("limit order 0 already placed (an earlier run): waiting on it");
  await until("limit filled by the keeper", async () => (await state()).size > 0n && (await gone(L.orderAddress(k.vault, me, 0))));
  st = await state();
  log(`  long ${Number(st.size) / 1e6} BTC`);

  // 3. (before 2: while the long is open) a stop far below, then cancelled.
  await send("place stop at half the mark", [L.placeOrder(me, k, 2, L.ORDER_STOP, 0n, st.mark / 2n, { reduceOnly: true })]);
  await send("cancel the stop", [L.cancelOrder(me, L.orderAddress(k.vault, me, 2))]);
  if (!(await gone(L.orderAddress(k.vault, me, 2)))) throw new Error("stop not removed");
  log("  stop cancelled");

  // 4. Shield: approve 20 USDC to it, steps of 10, within 20% of the floor; a healthy account: idle.
  const shield = L.shieldAddress(dex, me);
  await send("approve 20 USDC + set shield", [createApproveInstruction(ata, shield, me, 20_000_000n), L.setShield(me, dex, 10_000_000n, 20_000_000n, 2_000)]);
  await new Promise(r => setTimeout(r, 6_000));
  const sh = L.decodeShield((await read([shield]))[0]!.data);
  if (sh.used !== 0n) throw new Error("the shield moved margin on a healthy account");
  log("  shield idle on a healthy account (6 s of keeper scans)");
  await send("remove shield + revoke", [L.removeShield(me, dex), createRevokeInstruction(ata, me)]);

  // 2. Take-profit 1% below the mark on the long: triggers at once and closes it.
  st = await state();
  const take = (st.mark * 99n) / 100n;
  await send(`place take-profit at ${Number(take) / 1e6}`, [L.placeOrder(me, k, 1, L.ORDER_TAKE, 0n, take, { reduceOnly: true })]);
  await until("take-profit closed the long", async () => (await state()).size === 0n && (await gone(L.orderAddress(k.vault, me, 1))));

  // 5. Out.
  st = await state();
  // A trader with a track record must name it on every withdrawal.
  const rec = L.recordAccounts(dex, me);
  const record = (await conn.getAccountInfo(rec[0], "confirmed")) ? rec : [];
  await send(`withdraw ${Number(st.capital) / 1e6} USDC`, [L.withdraw(me, dex, mint, ata, st.capital, st.legs, record)]);
  log(`wallet holds ${Number((await conn.getTokenAccountBalance(ata)).value.amount) / 1e6} USDC`);
  log("ORDER DRILL PASSED");
}
main().catch(e => { log("ORDER DRILL FAILED", String(e?.message ?? e).slice(0, 500)); process.exit(1); });
