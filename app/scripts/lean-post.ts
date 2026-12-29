// The instructions that set a fresh reporters' median for a lean market (router AggregatePrice),
// shared by the lean keeper and lean-setup.
//
// Where reporters post only now and then (Solana devnet: they post only when Pyth fails, and the
// router there takes 1 of its 2 team seats), the caller can post a seated key's price itself in the
// transaction that takes the median (as the v16 executor does): LEAN_POST_KEY (a seated reporter
// key) with LEAN_POST_PRICES (its price service, default 127.0.0.1:8091). Unset (X1): only the
// aggregation, over the reporters' own posts.
import fs from "fs";
import { Connection, Keypair, TransactionInstruction } from "@solana/web3.js";
import * as C from "../src/chain";

export function medianMaker(conn: Connection, payer: Keypair, log: (...a: unknown[]) => void = console.log) {
  const postKey = process.env.LEAN_POST_KEY ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.env.LEAN_POST_KEY, "utf8")))) : undefined;
  const POST_PRICES = process.env.LEAN_POST_PRICES ?? "http://127.0.0.1:8091";
  /** The instructions that set a fresh median for `feedHex` (with our post first when configured). */
  async function median(feedHex: string): Promise<TransactionInstruction[]> {
    // The seats now, from the chain (read at most once a minute): a median that names a seat somebody
    // left is refused, and no trade would fill.
    await C.loadReporterSet(conn).catch(() => {});
    const agg = [C.aggregatePrice(payer.publicKey, feedHex)];
    if (!postKey) return agg;
    try {
      const seat = C.reporterIndex(postKey.publicKey);
      const f = C.FEEDS.find(x => x.id === feedHex);
      if (seat < 0 || !f) return agg;
      const res = await fetch(`${POST_PRICES}/v1/prices?symbols=${f.symbol.toLowerCase()}`, { signal: AbortSignal.timeout(3_000) });
      const q = ((await res.json()).data ?? []).find((x: any) => x.status === "ok" && x.price > 0);
      if (!q) return agg;
      const t = Math.floor(new Date(q.updatedAt).getTime() / 1000);
      if (Date.now() / 1000 - t > 20) return agg;
      // Our last post, read each time (a post in a transaction that failed never landed). Publish
      // times must rise (strictly where there is no slot time).
      const a = await conn.getAccountInfo(C.submissionAddress(feedHex, seat), "confirmed");
      const had = a ? C.decodeReport(new Uint8Array(a.data)).publish : 0;
      const publish = Math.max(t, C.SLOT_TIME ? had : had + 1);
      if (publish > Date.now() / 1000 + 4) return agg;
      return C.reportedPrice(postKey.publicKey, payer.publicKey, feedHex, BigInt(Math.round(q.price * 1e6)), publish, Math.max(0, Math.min(had, publish - 1)));
    } catch (e: any) {
      log("own price post skipped:", String(e?.message ?? e).slice(0, 100));
      return agg;
    }
  }
  /** Signers a transaction needs besides the payer (our reporter key when its post is in it). */
  const signersFor = (ixs: TransactionInstruction[]) =>
    postKey && ixs.some(ix => ix.keys.some(k => k.isSigner && k.pubkey.equals(postKey.publicKey))) ? [postKey] : [];
  return { postKey, median, signersFor };
}
