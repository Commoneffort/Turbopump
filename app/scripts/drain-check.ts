// Where the X1 deployer's XNT goes (2026-11-07): its last 1000 transactions, a sample grouped by what they did.
//   NETWORK=x1-testnet RPC=http://127.0.0.1:18899 npx tsx scripts/drain-check.ts
import { Connection, PublicKey } from "@solana/web3.js";
import * as C from "../src/chain";
const conn = new Connection(C.RPC_URL, "confirmed");
const ME = new PublicKey("AGrJS23h2GHm99BXLChQgANAUxZpsGkQBhU3zzKgU8hD");
(async () => {
  console.log("balance", (await conn.getBalance(ME)) / 1e9, "XNT");
  const sigs = await conn.getSignaturesForAddress(ME, { limit: 1000 });
  const span = (sigs[0].blockTime! - sigs[sigs.length - 1].blockTime!) / 3600;
  console.log(sigs.length, "transactions over", span.toFixed(2), "h;", sigs.filter(s => s.err).length, "failed");
  const groups = new Map<string, { n: number; fee: number; other: number }>();
  const pick = sigs.filter((_, i) => i % 4 === 0); // a sample of 250
  for (let i = 0; i < pick.length; i += 25) {
    const txs = await conn.getTransactions(pick.slice(i, i + 25).map(s => s.signature), { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
    for (const t of txs) {
      if (!t?.meta) continue;
      const keys = t.transaction.message.staticAccountKeys ?? (t.transaction.message as any).accountKeys;
      const me = keys.findIndex((k: PublicKey) => k.equals(ME));
      const delta = (t.meta.preBalances[me] - t.meta.postBalances[me]) / 1e9;
      const progs = [...new Set(t.transaction.message.compiledInstructions.map((ix: any) => keys[ix.programIdIndex].toBase58().slice(0, 6)))].filter(p => p !== "Comput").join("+");
      const tags = t.transaction.message.compiledInstructions.filter((ix: any) => keys[ix.programIdIndex].equals(C.ROUTER)).map((ix: any) => ix.data[0]).join(",");
      const k = `${progs}${tags ? " router:" + tags : ""}${t.meta.err ? " FAILED" : ""}`;
      const g = groups.get(k) ?? { n: 0, fee: 0, other: 0 };
      g.n++; g.fee += t.meta.fee / 1e9; g.other += delta - (me === 0 ? t.meta.fee / 1e9 : 0);
      groups.set(k, g);
    }
  }
  const rows = [...groups].sort((a, b) => (b[1].fee + b[1].other) - (a[1].fee + a[1].other));
  const scale = sigs.length / pick.length / span;
  for (const [k, g] of rows.slice(0, 15)) console.log(`${(scale * (g.fee + g.other)).toFixed(3).padStart(8)} XNT/h  fees ${(scale * g.fee).toFixed(3)} other ${(scale * g.other).toFixed(3)}  ${(g.n * scale).toFixed(0)}/h  ${k}`);
})();
