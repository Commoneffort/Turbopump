// Companion to drain-check.ts: which program the busiest prefix is, what the deployer's plain
// transfers pay, and the compute its busiest transactions ask for.
import { Connection, PublicKey } from "@solana/web3.js";
import * as C from "../src/chain";
const conn = new Connection(C.RPC_URL, "confirmed");
const ME = new PublicKey("AGrJS23h2GHm99BXLChQgANAUxZpsGkQBhU3zzKgU8hD");
(async () => {
  console.log("engine", C.PERCOLATOR.toBase58(), "router", C.ROUTER.toBase58(), "vault", C.VAULT_PROGRAM.toBase58());
  const sigs = (await conn.getSignaturesForAddress(ME, { limit: 300 })).filter(s => !s.err);
  const to = new Map<string, { n: number; xnt: number }>(), cu: Record<string, number[]> = {};
  for (let i = 0; i < sigs.length; i += 25) {
    const txs = await conn.getTransactions(sigs.slice(i, i + 25).map(s => s.signature), { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
    for (const t of txs) {
      if (!t?.meta) continue;
      const m = t.transaction.message, keys = m.staticAccountKeys;
      for (const ix of m.compiledInstructions) {
        const p = keys[ix.programIdIndex];
        if (p.equals(new PublicKey("11111111111111111111111111111111")) && ix.data[0] === 2) {
          const dest = keys[ix.accountKeyIndexes[1]].toBase58();
          const g = to.get(dest) ?? { n: 0, xnt: 0 }; g.n++; g.xnt += Number(Buffer.from(ix.data).readBigUInt64LE(4)) / 1e9; to.set(dest, g);
        }
        if (p.toBase58().startsWith("Comput") && ix.data[0] === 2) {
          const prog = m.compiledInstructions.map(x => keys[x.programIdIndex].toBase58().slice(0, 6)).filter(x => x !== "Comput").join("+");
          (cu[prog] ??= []).push(Buffer.from(ix.data).readUInt32LE(1));
        }
      }
      if (!cu.__used) cu.__used = [];
    }
  }
  console.log("transfers by destination:"); for (const [d, g] of [...to].sort((a, b) => b[1].xnt - a[1].xnt).slice(0, 8)) console.log(" ", d, g.n, "x", (g.xnt / g.n).toFixed(4), "=", g.xnt.toFixed(3), "XNT");
  console.log("compute asked:"); for (const [k, v] of Object.entries(cu)) if (v.length) console.log(" ", k, v.length, "tx, median", v.sort((a, b) => a - b)[v.length >> 1]);
})();
