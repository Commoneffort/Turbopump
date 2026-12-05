// Companion to drain-check.ts: compute asked vs used by the deployer's transactions (X1 charges
// for what is asked), by kind, over its last 300 transactions.
import { Connection, PublicKey } from "@solana/web3.js";
import * as C from "../src/chain";
const conn = new Connection(C.RPC_URL, "confirmed");
const ME = new PublicKey("AGrJS23h2GHm99BXLChQgANAUxZpsGkQBhU3zzKgU8hD");
(async () => {
  const sigs = await conn.getSignaturesForAddress(ME, { limit: 300 });
  const g = new Map<string, { n: number; ask: number; used: number; fee: number }>();
  for (let i = 0; i < sigs.length; i += 25) {
    const txs = await conn.getTransactions(sigs.slice(i, i + 25).map(s => s.signature), { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
    for (const t of txs) {
      if (!t?.meta) continue;
      const m = t.transaction.message, keys = m.staticAccountKeys;
      let ask = 200_000;
      const names: string[] = [];
      for (const ix of m.compiledInstructions) {
        const p = keys[ix.programIdIndex];
        if (p.toBase58().startsWith("Comput")) { if (ix.data[0] === 2) ask = Buffer.from(ix.data).readUInt32LE(1); continue; }
        names.push(p.equals(C.PERCOLATOR) ? `engine:${ix.data[0]}` : p.equals(C.ROUTER) ? `router:${ix.data[0]}` : p.toBase58().slice(0, 6));
      }
      const k = [...new Set(names)].join("+") + (t.meta.err ? " FAILED" : "");
      const x = g.get(k) ?? { n: 0, ask: 0, used: 0, fee: 0 };
      x.n++; x.ask += ask; x.used += t.meta.computeUnitsConsumed ?? 0; x.fee += t.meta.fee / 1e9; g.set(k, x);
    }
  }
  const hours = (sigs[0].blockTime! - sigs[sigs.length - 1].blockTime!) / 3600;
  for (const [k, x] of [...g].sort((a, b) => b[1].fee - a[1].fee).slice(0, 12))
    console.log(`${(x.fee / hours).toFixed(2).padStart(6)} XNT/h  ${String(x.n).padStart(4)} tx  asked ${Math.round(x.ask / x.n).toString().padStart(8)}  used ${Math.round(x.used / x.n).toString().padStart(8)}  ${k}`);
})();
