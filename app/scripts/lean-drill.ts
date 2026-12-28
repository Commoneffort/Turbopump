// Live drill of lean v2 trading (Stage 1, Milestone 5): a test trader (its own key, funded from the
// deploy wallet) opens a trading account on the lean dex, deposits, buys through the router, closes
// with a reduce-only request and withdraws everything, timing each step. The keeper
// (scripts/lean-keeper.ts) must be running: it advances, fills and settles.
//
//   NETWORK=x1-testnet RPC=... KEYPAIR=<deploy wallet> SYMBOL=BTC SIZE=0.002 USDC=50 npx tsx scripts/lean-drill.ts
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createTransferInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as C from "../src/chain";
import * as L from "../src/lean";
import { sendRetry } from "./lean-drill-send";

const NETWORK = process.env.NETWORK ?? "x1-testnet";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(fs.readFileSync(process.env.LEAN_CONFIG ?? `${HERE}/../../deploy/${NETWORK}.lean.json`, "utf8"));
const conn = new Connection(process.env.RPC ?? C.RPC_URL, "confirmed");
const load = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8"))));
const funder = load(process.env.KEYPAIR ?? `${process.env.HOME}/.config/solana/percolator-x1/deployer.json`);
const TRADER_FILE = process.env.TRADER_KEY ?? `${process.env.HOME}/.config/solana/percolator-x1/lean-drill-trader.json`;
if (!fs.existsSync(TRADER_FILE)) fs.writeFileSync(TRADER_FILE, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
const trader = load(TRADER_FILE);
const SYMBOL = process.env.SYMBOL ?? "BTC";
const SIZE = BigInt(Math.round(Number(process.env.SIZE ?? 0.002) * 1e6));
/** The trader's coin for fees, bonds and deposits (COIN, default 2; a tenth is plenty on Solana). */
const COIN = Math.round(Number(process.env.COIN ?? 2) * 1e9);
const USDC = BigInt(Math.round(Number(process.env.USDC ?? 50) * 1e6));
const entry = cfg.vaults.find((v: any) => v.symbol === SYMBOL);
if (!entry) throw new Error(`no lean vault for ${SYMBOL}`);
const dex = new PublicKey(cfg.dex), mint = new PublicKey(cfg.mint);
const k = L.leanVaultKeys(dex, entry.feed, new PublicKey(entry.market));
const pfl = L.traderPortfolio(dex, trader.publicKey);
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} s`, ...a);
const usd = (n: bigint) => (Number(n) / 1e6).toFixed(2);

/** The account's other markets (one it is flat in still counts while a gain waits there). */
const otherMarkets = async (wallet: PublicKey, market: PublicKey) => {
  const a = await conn.getAccountInfo(L.traderPortfolio(dex, wallet), "confirmed");
  return a ? L.legMarkets(L.decodePortfolio(a.data)).filter(m => !m.equals(market)) : [];
};

async function send(label: string, ixs: TransactionInstruction[], signers: Keypair[]) {
  const { sig, slot } = await sendRetry(conn, label, ixs, signers);
  minSlot = Math.max(minSlot, slot); // later reads see at least this slot
  log(label, sig.slice(0, 16));
}
let minSlot = 0;
/** Reads accounts as of at least the last confirmed transaction's slot (the public RPC is several
 *  nodes: one can be behind; it is asked again). */
async function read(keys: PublicKey[]) {
  for (let i = 0; ; i++) {
    try { return await conn.getMultipleAccountsInfo(keys, { commitment: "confirmed", minContextSlot: minSlot }); }
    catch (e: any) { if (i > 40 || !/Minimum context slot|429|Too Many/.test(String(e?.message))) throw e; await new Promise(r => setTimeout(r, /429|Too Many/.test(String(e?.message)) ? 2000 : 250)); }
  }
}
async function position() {
  const [pa, ma] = await read([pfl, k.market]);
  if (!pa || !ma) return { size: 0n, capital: 0n, mark: 0n };
  const p = L.decodePortfolio(pa.data), m = L.decodeMarket(ma.data);
  const leg = p.legs.find(l => l.market.equals(k.market));
  return { size: leg ? L.legSize(leg, m) : 0n, capital: p.capital, legs: p.legs.length, mark: m.mark };
}
async function waitGone(label: string, limitSecs = 120) {
  const req = L.requestAddress(k.vault, trader.publicKey, false);
  const start = Date.now();
  while ((await read([req]))[0]) {
    if (Date.now() - start > limitSecs * 1000) throw new Error(`${label}: not filled after ${limitSecs} s`);
    await new Promise(r => setTimeout(r, 400));
  }
  log(`${label} done after ${((Date.now() - start) / 1000).toFixed(1)} s`);
}

async function main() {
  log(`drill on ${NETWORK}: trader ${trader.publicKey.toBase58()}, ${SYMBOL} vault ${k.vault.toBase58()}`);
  // The vault must hold capital in its LP (its first epoch rolled) or every fill is cut to 0.
  for (;;) {
    const la = await conn.getAccountInfo(k.lp);
    const cap = la ? L.decodePortfolio(la.data).capital : 0n;
    if (cap > 0n) { log(`vault LP holds ${usd(cap)} USDC`); break; }
    log("waiting for the vault's first epoch roll (LP empty)");
    await new Promise(r => setTimeout(r, 15_000));
  }
  const tAta = getAssociatedTokenAddressSync(mint, trader.publicKey);
  // A request carries a refundable deposit of 0.1% of its notional in the chain's coin (router
  // EXPIRY_DEPOSIT_BPS; 0.002 BTC is about 0.44 XNT) plus its bond: the trader holds 2 coin (a 0.006 BTC close needs 1.3).
  const coin = await conn.getBalance(trader.publicKey);
  // Test USDC the trader already has: its account's collateral plus its wallet's.
  const inWallet = BigInt((await conn.getTokenAccountBalance(tAta).catch(() => ({ value: { amount: "0" } }))).value.amount);
  const held = (await position()).capital + inWallet;
  const fund = [
    ...(coin < COIN ? [SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: trader.publicKey, lamports: COIN - coin })] : []),
    createAssociatedTokenAccountIdempotentInstruction(funder.publicKey, tAta, trader.publicKey, mint),
    ...(held < USDC ? [createTransferInstruction(getAssociatedTokenAddressSync(mint, funder.publicKey), tAta, funder.publicKey, USDC)] : []),
  ];
  if (fund.length > 1) await send("fund trader (coin to 2, test USDC if its account is short)", fund, [funder]);
  if (!(await conn.getAccountInfo(L.traderAddress(dex, trader.publicKey)))) await send("open trading account", [L.openAccount(trader.publicKey, dex)], [trader]);
  const bal = BigInt((await conn.getTokenAccountBalance(tAta)).value.amount);
  if (bal > 0n) await send(`deposit ${usd(bal)} USDC`, [L.engineDeposit(dex, mint, pfl, trader.publicKey, tAta, bal)], [trader]);
  let p = await position();
  log(`account: collateral ${usd(p.capital)}, position ${p.size}`);

  await send(`request buy ${Number(SIZE) / 1e6} ${SYMBOL}`, [L.request(trader.publicKey, k, SIZE, false, await otherMarkets(trader.publicKey, k.market))], [trader]);
  await waitGone("buy");
  p = await position();
  log(`after buy: position ${Number(p.size) / 1e6} ${SYMBOL} at mark ${usd(p.mark)}, collateral ${usd(p.capital)}`);
  if (p.size === 0n) throw new Error("the buy filled at size 0 (the vault's limits cut it)");

  await send(`request reduce-only sell ${Number(p.size) / 1e6} ${SYMBOL}`, [L.request(trader.publicKey, k, -p.size, true, await otherMarkets(trader.publicKey, k.market))], [trader]);
  await waitGone("close");
  p = await position();
  log(`after close: position ${p.size}, collateral ${usd(p.capital)}`);
  if (p.size !== 0n) throw new Error("still holding a position after the reduce-only close");

  // Every leg still on the account (a closed leg stays until cleared) is named, so it is settled first.
  const legMarkets = L.decodePortfolio((await read([pfl]))[0]!.data).legs.map(l => l.market);
  // A trader with a track record must name it on every withdrawal.
  const rec = L.recordAccounts(dex, trader.publicKey);
  const record = (await conn.getAccountInfo(rec[0], "confirmed")) ? rec : [];
  await send(`withdraw ${usd(p.capital)} USDC (legs: ${legMarkets.length}${record.length ? ", record named" : ""})`, [L.withdraw(trader.publicKey, dex, mint, tAta, p.capital, legMarkets, record)], [trader]);
  const back = BigInt((await conn.getTokenAccountBalance(tAta)).value.amount);
  p = await position();
  log(`withdrawn: wallet holds ${usd(back)} USDC, account collateral ${usd(p.capital)}`);
  log("DRILL PASSED");
}
main().catch(e => { log("DRILL FAILED", String(e?.message ?? e).slice(0, 400)); process.exit(1); });
