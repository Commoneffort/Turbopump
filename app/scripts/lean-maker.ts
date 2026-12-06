// Our maker on the lean v2 markets (router LeanTakeQuote, vault program lean_maker): the same
// maker key as v16's (MAKER_KEY), one lean maker account and portfolio per lean market.
//
//   NETWORK=x1-testnet npx tsx scripts/lean-maker.ts setup <usdc>   opens the maker on every lean market
//                                    (once) and deposits <usdc> into each portfolio from the key's wallet
//   NETWORK=x1-testnet npx tsx scripts/lean-maker.ts status         collateral and position per market
//   NETWORK=x1-testnet npx tsx scripts/lean-maker.ts drill [SYMBOL] a test trader buys and sells on quotes
//                                    (as /api/quote?lean= signs them), filled in the slot they land in
// The maker's prices come from MAKER_PRICES (as api/_maker.ts).
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as C from "../src/chain";
import * as L from "../src/lean";
import { sendRetry } from "./lean-drill-send";
import { makeLeanQuote } from "../api/_maker";

const NETWORK = process.env.NETWORK ?? "x1-testnet";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(fs.readFileSync(`${HERE}/../../deploy/${NETWORK}.lean.json`, "utf8"));
const conn = new Connection(process.env.RPC ?? C.RPC_URL, "confirmed");
const key = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8"))));
const maker = key(process.env.MAKER_KEY ?? `${process.env.HOME}/.config/solana/percolator-x1/maker.json`);
const dex = new PublicKey(cfg.dex), mint = new PublicKey(cfg.mint);
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} s`, ...a);
const usd = (n: bigint) => (Number(n) / 1e6).toFixed(2);

/** Reads see at least the last confirmed transaction's slot (the public RPC is several nodes). */
let minSlot = 0;
async function send(label: string, ixs: TransactionInstruction[], signer: Keypair) {
  const { sig, slot } = await sendRetry(conn, label, ixs, [signer], 600_000);
  minSlot = Math.max(minSlot, slot);
  log(label, sig.slice(0, 16));
  return sig;
}

async function status() {
  for (const v of cfg.vaults) {
    const market = new PublicKey(v.market), acct = L.leanMakerAccount(market, maker.publicKey), pf = L.leanMakerPortfolio(acct);
    const [ma, pa] = await conn.getMultipleAccountsInfo([market, pf], "confirmed");
    if (!pa) { log(`${v.symbol}: no maker`); continue; }
    const m = L.decodeMarket(ma!.data), p = L.decodePortfolio(pa.data);
    const leg = p.legs.find(l => l.market.equals(market));
    log(`${v.symbol}: maker ${acct.toBase58()}, collateral ${usd(p.capital)}, equity ${usd(L.equity(p, new Map([[v.market, m]])))}, position ${leg ? Number(L.legSize(leg, m)) / 1e6 : 0}`);
  }
}

async function setup(amount: bigint) {
  const ata = getAssociatedTokenAddressSync(mint, maker.publicKey);
  for (const v of cfg.vaults) {
    const market = new PublicKey(v.market), acct = L.leanMakerAccount(market, maker.publicKey), pf = L.leanMakerPortfolio(acct);
    if (!(await conn.getAccountInfo(acct, "confirmed"))) await send(`open lean maker ${v.symbol}`, [L.openLeanMaker(maker.publicKey, dex, market)], maker);
    if (amount > 0n) await send(`deposit ${usd(amount)} into the ${v.symbol} maker portfolio`, [L.engineDeposit(dex, mint, pf, maker.publicKey, ata, amount)], maker);
  }
  await status();
}

async function drill(symbol: string) {
  const v = cfg.vaults.find((x: any) => x.symbol === symbol);
  const market = new PublicKey(v.market);
  const trader = key(process.env.TRADER_KEY ?? `${process.env.HOME}/.config/solana/percolator-x1/lean-drill-trader.json`);
  const me = trader.publicKey, pfl = L.traderPortfolio(dex, me), tAddr = L.traderAddress(dex, me);
  const rec = L.recordAccounts(dex, me);
  const record = (await conn.getAccountInfo(rec[0], "confirmed")) ? rec : [];
  const held = async () => {
    let got;
    for (let i = 0; ; i++) {
      try { got = await conn.getMultipleAccountsInfo([pfl, market], { commitment: "confirmed", minContextSlot: minSlot }); break; }
      catch (e: any) { if (i > 40 || !/Minimum context slot|429|Too Many/.test(String(e?.message))) throw e; await new Promise(r => setTimeout(r, /429|Too Many/.test(String(e?.message)) ? 2000 : 250)); }
    }
    const [pa, ma] = got;
    const p = L.decodePortfolio(pa!.data), m = L.decodeMarket(ma!.data), leg = p.legs.find(l => l.market.equals(market));
    return { size: leg ? L.legSize(leg, m) : 0n, capital: p.capital, mark: m.mark, others: p.legs.map(l => l.market).filter(k => !k.equals(market)) };
  };
  let h = await held();
  if (h.size !== 0n) throw new Error("start flat");
  if (h.capital < 20_000_000n) {
    const ata = getAssociatedTokenAddressSync(mint, me);
    const bal = BigInt((await conn.getTokenAccountBalance(ata)).value.amount);
    await send(`deposit ${usd(bal)} USDC`, [L.engineDeposit(dex, mint, pfl, me, ata, bal)], trader);
  }
  const size = BigInt(Math.round(Number(process.env.SIZE ?? (symbol === "BTC" ? 0.002 : symbol === "ETH" ? 0.03 : 1)) * 1e6));
  for (const s of [size, -size]) {
    const ask = Date.now();
    const before = h.size;
    for (let attempt = 0; ; attempt++) {
      try {
        const q = await makeLeanQuote(conn, maker, cfg.vaults, market, tAddr, s, 20);
        log(`quote ${s > 0n ? "buy" : "sell"} ${Number(size) / 1e6} ${symbol} at ${(Number(q.price) / 1e6).toFixed(2)} (mark ${usd(h.mark)}, spread ${q.spreadBps} bps), good to slot ${q.expiry}`);
        await send(`take the quote`, L.takeQuote(me, me, dex, q as L.LeanQuote, h.others, record), trader);
        break;
      } catch (e: any) {
        h = await held();
        if (h.size !== before || attempt >= 2) throw e;
        log(`  no fill (${String(e?.message ?? e).slice(0, 120)}): asking again`);
      }
    }
    h = await held();
    log(`  position ${Number(h.size) / 1e6} ${symbol}, ${((Date.now() - ask) / 1000).toFixed(1)} s from asking to confirmed`);
  }
  if (h.size !== 0n) throw new Error("not flat after the round trip");
  log("LEAN QUOTE DRILL PASSED");
}

const [cmd, arg] = process.argv.slice(2);
(cmd === "setup" ? setup(BigInt(Math.round(Number(arg ?? 0) * 1e6))) : cmd === "drill" ? drill(arg ?? "BTC") : status())
  .catch(e => { log("FAILED", String(e?.message ?? JSON.stringify(e)).slice(0, 600)); process.exit(1); });
