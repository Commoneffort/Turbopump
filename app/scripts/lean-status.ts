// Read-only status of lean v2 trading on a network: each feed's reporter median (price, age), and
// for each lean vault in deploy/<network>.lean.json its market (mark, open interest, staleness),
// LP (collateral, position), epoch and queued requests.
//
//   NETWORK=x1-testnet npx tsx scripts/lean-status.ts
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { Connection, PublicKey } from "@solana/web3.js";
import * as C from "../src/chain";
import * as L from "../src/lean";

const NETWORK = process.env.NETWORK ?? "x1-testnet";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG = process.env.LEAN_CONFIG ?? `${HERE}/../../deploy/${NETWORK}.lean.json`;
const conn = new Connection(process.env.RPC ?? C.RPC_URL, "confirmed");
const usd = (n: bigint) => (Number(n) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 });

async function main() {
  const slot = BigInt(await conn.getSlot("confirmed"));
  console.log(`${NETWORK} at slot ${slot}`);
  for (const f of C.FEEDS) {
    const a = await conn.getAccountInfo(L.reportAddress(f.id));
    if (!a) { console.log(`  ${f.symbol}: no report`); continue; }
    const d = Buffer.from(a.data);
    console.log(`  ${f.symbol} median ${usd(d.readBigUInt64LE(40))}, posted ${slot - d.readBigUInt64LE(72)} slots ago`);
  }
  if (!fs.existsSync(CONFIG)) { console.log(`no lean vaults yet (${CONFIG})`); return; }
  const cfg = JSON.parse(fs.readFileSync(CONFIG, "utf8"));
  console.log(`dex ${cfg.dex}`);
  for (const v of cfg.vaults) {
    const k = L.leanVaultKeys(new PublicKey(cfg.dex), v.feed, new PublicKey(v.market));
    const [va, ma, la, ba] = await conn.getMultipleAccountsInfo([k.vault, k.market, k.lp, k.book]);
    if (!va || !ma || !la) { console.log(`  ${v.symbol}: missing accounts`); continue; }
    const vs = C.decodeVault(k.vault, va.data), m = L.decodeMarket(ma.data), lp = L.decodePortfolio(la.data);
    const leg = lp.legs.find(l => l.market.equals(k.market));
    const size = leg ? L.legSize(leg, m) : 0n;
    const book = ba ? L.decodeBook(ba.data) : null;
    console.log(`  ${v.symbol} vault ${k.vault.toBase58()}`);
    console.log(`    market mark ${usd(m.mark)}, set ${slot - m.lastOracleSlot} slots ago (stale after ${m.maxStaleness}), OI long ${usd(m.oiLong)} short ${usd(m.oiShort)}, insurance ${usd(m.insurance)}, bad-debt buffer ${usd(m.buffer)}, status ${m.status}, rewards ${usd(m.rewardAccrued)}`);
    console.log(`    LP collateral ${usd(lp.capital)}, position ${Number(size) / 1e6} ${v.symbol}${leg ? `, open PnL ${usd(L.legPnl(leg, m))}` : ""}`);
    console.log(`    epoch ${vs.epoch} (ends in ${vs.epochStart + vs.epochLen - slot} slots), NAV ${usd(vs.lastNav)}, pending in ${usd(vs.pendingDeposit)}, pending out ${vs.pendingWithdraw} shares${vs.needsFlat ? ", MUST GET FLAT" : ""}`);
    if (book) console.log(`    book: ${book.entries.length} queued, mark ${usd(book.markPrice)} at ${book.markPublish}`);
  }
}
main().catch(e => { console.error(e); process.exit(1); });
