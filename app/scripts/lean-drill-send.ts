// Sending for the live lean drills over a public RPC that is several nodes: a node a step behind
// can say "Blockhash not found", or a transaction is dropped and expires. Those are retried with a
// fresh blockhash (after checking the first one did not land: an expired blockhash cannot land
// later). A transaction that lands and fails is not retried: its program logs are in the error.
import { ComputeBudgetProgram, Connection, Keypair, Transaction, TransactionInstruction } from "@solana/web3.js";

const TRANSIENT = /Blockhash not found|block height exceeded|has expired|was not confirmed|timed out|timeout|429|Too Many|fetch failed|ECONNRESET|socket|503|502/i;
const errText = (e: any) => (e?.message ? String(e.message) : typeof e === "object" ? JSON.stringify(e) : String(e));

export async function sendRetry(conn: Connection, label: string, ixs: TransactionInstruction[], signers: Keypair[], units = 400_000): Promise<{ sig: string; slot: number }> {
  let last = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    let sig = "";
    try {
      const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
      const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units }), ...ixs);
      tx.feePayer = signers[0].publicKey;
      tx.recentBlockhash = blockhash;
      tx.sign(...signers);
      sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 10 });
      const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
      if (res.value.err) {
        const t = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }).catch(() => null);
        const logs = (t?.meta?.logMessages ?? []).filter(l => /log:|failed|error/i.test(l)).slice(-4).join(" | ");
        throw Object.assign(new Error(`${label}: ${JSON.stringify(res.value.err)} ${logs}`), { landed: true });
      }
      return { sig, slot: res.context.slot };
    } catch (e: any) {
      if (e?.landed) throw e;
      last = errText(e);
      if (!TRANSIENT.test(last)) throw new Error(`${label}: ${last}`);
      if (sig) {
        const st = (await conn.getSignatureStatus(sig, { searchTransactionHistory: true }).catch(() => null))?.value;
        if (st && !st.err && st.confirmationStatus && st.confirmationStatus !== "processed") return { sig, slot: st.slot };
      }
      await new Promise(r => setTimeout(r, 1000 + attempt * 1000));
    }
  }
  throw new Error(`${label}: gave up after 5 tries (${last.slice(0, 200)})`);
}
