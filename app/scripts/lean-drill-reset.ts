// Puts the lean drill trader back to the start every drill expects, after a run that broke off
// halfway (a dropped connection mid-drill can leave a position, a pending request, an order or the
// shield behind): waits out a pending request, cancels its standing orders, removes the shield,
// closes any position with a reduce-only request (the keeper fills it), and withdraws everything
// to the trader's wallet. Does nothing on a clean account. The soak runs it before every round.
//
//   NETWORK=x1-testnet RPC=... npx tsx scripts/lean-drill-reset.ts
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { createRevokeInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as C from "../src/chain";
import * as L from "../src/lean";
import { sendRetry } from "./lean-drill-send";

const NETWORK = process.env.NETWORK ?? "x1-testnet";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(fs.readFileSync(`${HERE}/../../deploy/${NETWORK}.lean.json`, "utf8"));
const conn = new Connection(process.env.RPC ?? C.RPC_URL, "confirmed");
const trader = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(
  process.env.TRADER_KEY ?? `${process.env.HOME}/.config/solana/percolator-x1/lean-drill-trader.json`, "utf8"))));
const me = trader.publicKey;
const dex = new PublicKey(cfg.dex), mint = new PublicKey(cfg.mint);
const pfl = L.traderPortfolio(dex, me), ata = getAssociatedTokenAddressSync(mint, me);
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} s`, ...a);
let minSlot = 0;
const send = async (label: string, ixs: Parameters<typeof sendRetry>[2]) => {
  const { sig, slot } = await sendRetry(conn, label, ixs, [trader]);
  minSlot = Math.max(minSlot, slot);
  log(label, sig.slice(0, 16));
};
async function read(keys: PublicKey[]) {
  for (let i = 0; ; i++) {
    try { return await conn.getMultipleAccountsInfo(keys, { commitment: "confirmed", minContextSlot: minSlot }); }
    catch (e: any) { if (i > 40 || !/Minimum context slot|429|Too Many/.test(String(e?.message))) throw e; await new Promise(r => setTimeout(r, /429|Too Many/.test(String(e?.message)) ? 2000 : 250)); }
  }
}
async function waitGone(a: PublicKey, label: string, secs = 120) {
  const start = Date.now();
  while ((await read([a]))[0]) {
    if (Date.now() - start > secs * 1000) throw new Error(`${label}: still there after ${secs} s`);
    await new Promise(r => setTimeout(r, 500));
  }
}

async function main() {
  const vaults = cfg.vaults.map((v: any) => ({ symbol: v.symbol, k: L.leanVaultKeys(dex, v.feed, new PublicKey(v.market)) }));
  let did = 0;
  // 1. A request still waiting: the keeper fills or expires it.
  for (const { symbol, k } of vaults) {
    const req = L.requestAddress(k.vault, me, false);
    if ((await read([req]))[0]) { log(`${symbol}: waiting for a pending request`); await waitGone(req, `${symbol} request`); did++; }
  }
  // 2. Standing orders the drills place (indexes 0-2), and the shield.
  for (const { symbol, k } of vaults) for (const i of [0, 1, 2]) {
    const o = L.orderAddress(k.vault, me, i);
    if ((await read([o]))[0]) { await send(`${symbol}: cancel order ${i}`, [L.cancelOrder(me, o)]); did++; }
  }
  if ((await read([L.shieldAddress(dex, me)]))[0]) { await send("remove shield + revoke", [L.removeShield(me, dex), createRevokeInstruction(ata, me)]); did++; }
  // 3. Positions: a reduce-only request closes each.
  const pa = (await read([pfl]))[0];
  if (!pa) { log("no trading account: nothing to reset"); return log("RESET PASSED"); }
  for (const { symbol, k } of vaults) {
    const [p, m] = await read([pfl, k.market]);
    const leg = L.decodePortfolio(p!.data).legs.find(l => l.market.equals(k.market));
    const size = leg ? L.legSize(leg, L.decodeMarket(m!.data)) : 0n;
    if (size === 0n) continue;
    await send(`${symbol}: close the leftover ${Number(size) / 1e6}`, [L.request(me, k, -size, true, [])]);
    await waitGone(L.requestAddress(k.vault, me, false), `${symbol} close`);
    did++;
  }
  // 4. Everything back to the wallet.
  const p = L.decodePortfolio((await read([pfl]))[0]!.data);
  if (p.legs.some(l => l.market && !l.market.equals(PublicKey.default)) && did) log(`legs left: ${p.legs.length} (settled on withdrawal)`);
  if (p.capital > 0n) {
    const rec = L.recordAccounts(dex, me);
    const record = (await read([rec[0]]))[0] ? rec : [];
    await send(`withdraw ${Number(p.capital) / 1e6} USDC to the wallet`, [L.withdraw(me, dex, mint, ata, p.capital, p.legs.map(l => l.market), record)]);
    did++;
  }
  log(did ? "account reset" : "already clean");
  log("RESET PASSED");
}
main().catch(e => { log("RESET FAILED", String(e?.message ?? JSON.stringify(e)).slice(0, 500)); process.exit(1); });
