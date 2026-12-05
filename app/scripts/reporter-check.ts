// How fresh each reporter's on-chain prices are, and the current median, per feed.
//   NETWORK=x1-testnet npx tsx scripts/reporter-check.ts
import { Connection } from "@solana/web3.js";
import * as C from "../src/chain";

const conn = new Connection(process.env.RPC ?? C.RPC_URL, "confirmed");
const slot = await conn.getSlot("confirmed");
const set = await C.loadReporterSet(conn, 0);
console.log(`reporter set ${set.onChain ? `v${set.version}` : "(not created yet: the build's starting list)"}: quorum ${set.quorum}, seats ${C.reporterSlots().map(i => `#${i} ${set.keys[i].toBase58().slice(0, 8)}…`).join(", ")}`);
const slots = C.reporterSlots();
for (const f of C.FEEDS) {
  const accs = await conn.getMultipleAccountsInfo([C.reportAddress(f.id), ...slots.map(i => C.submissionAddress(f.id, i))]);
  const parts = slots.map((i, k) => {
    const a = accs[k + 1];
    if (!a) return `#${i} never`;
    const r = C.decodeReport(new Uint8Array(a.data));
    return `#${i} ${Number(r.e6) / 1e6} (${slot - r.slot} slots ago)`;
  });
  const m = accs[0] ? C.decodeReport(new Uint8Array(accs[0].data)) : null;
  const fresh = slots.filter((_, k) => accs[k + 1] && slot - C.decodeReport(new Uint8Array(accs[k + 1]!.data)).slot <= C.REPORT_FRESH_SLOTS).length;
  console.log(`${f.symbol}: median ${m ? `${Number(m.e6) / 1e6} (${slot - m.slot} slots ago)` : "none"} | ${parts.join(" | ")}${fresh < C.reportQuorum() ? "  (NO QUORUM NOW: marks wait)" : ""}`);
}
