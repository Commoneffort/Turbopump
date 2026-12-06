// The lean v2 markets for the server functions (they do not read the deploy folder): a copy of
// deploy/<network>.lean.json's addresses (deploy/release-check.sh refuses a vault missing here).
import { PublicKey } from "@solana/web3.js";
import { ROUTER } from "./_config.js";
import { b58, rpc, transactions } from "./_execution.js";

export const LEAN_X1 = {
  dex: "DGcgcdNvDP8KU21VKsHQbFuVp5dDmNN5oxBdVjs4rTY6",
  vaults: [
    { symbol: "BTC", vault: "3VKjhbsgqKe2Y7Vv1EUrYvtMCZMf9ZCbWrbaUJ2g8PSo", market: "AcJKvGJBcyeEy5LQwUFNbo8PXDbkqhqeu8wgPGSvhghA", feed: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43" },
    { symbol: "ETH", vault: "9q7i3tyqbGJHchMXmdSRhGBwf1Xgo34uUC6uzbEozxuF", market: "B5bsQW72XW7RdFdp4wphsXpWKrbF8RYrnC8q8jaE5jMv", feed: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace" },
    { symbol: "SOL", vault: "H64AasmtXpmqytCM7HYPNJQcHxKDXHPrpkvUhC5Z7KXA", market: "2S1ifhjUMbBr6bckBGS9dmk9K8gtqwxDDyYBkwhTqK4D", feed: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d" },
  ],
};
export const LEAN_DEVNET = {
  dex: "7YNwZagZD7CnsVpVtPErZTCXvQg21HBNTfxyKez1thY3",
  vaults: [
    { symbol: "BTC", vault: "AX5ZsS9NegE6ZCwT8SFviFWGDQzPmn76M9kqVEozgj1z", market: "5CPXHnrcZdKGSrHaZUqE6x24suGSAkaTBw2nFXzVTdQ8", feed: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43" },
    { symbol: "ETH", vault: "9eTGJKMMSEYDNn3Z9svTRzJPWW1nA5tQk7LGiFbTXSrZ", market: "BkxLVvMvW4wCE6CftvFsgq4MV3UhVkUpUNfAi7NMwuv6", feed: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace" },
    { symbol: "SOL", vault: "BKmpgXpM1fs7bGM7Mg62LZbhSAndrMFitzN69Vg53JN6", market: "DdanrXKAGAUsmyP1RrjMzfGt4rvEba7hANWAjSDKAAQu", feed: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d" },
  ],
};
export type LeanMarkets = typeof LEAN_X1;
/** The lean markets of a network (the `network` query parameter, as networkOf reads it). */
export const leanOf = (network: unknown): LeanMarkets => (network === "x1-testnet" ? LEAN_X1 : LEAN_DEVNET);
/** Router LeanFill (the vault is its 6th account: index 5). */
const R_LEAN_FILL = 64;
const book = (vault: string) => PublicKey.findProgramAddressSync([Buffer.from("book"), new PublicKey(vault).toBuffer()], new PublicKey(ROUTER))[0].toBase58();

/** Each lean market's volume over the last 24 hours, by symbol. Every fill writes its vault's
 *  router book, so the book's transaction list holds the market's fills; each logs
 *  "fill <id> <traded> <price>" (as on v16). */
export async function leanVolume24h(url: string, lean: LeanMarkets = LEAN_X1): Promise<Record<string, { volume: number; trades: number; hours: number }>> {
  const now = Math.floor(Date.now() / 1000), since = now - 86_400;
  const out: Record<string, { volume: number; trades: number; hours: number }> = {};
  const bySymbol = new Map(lean.vaults.map(v => [v.vault, v.symbol]));
  const sigs = new Set<string>();
  for (const v of lean.vaults) {
    let before: string | undefined, oldest = now;
    for (let page = 0; page < 4; page++) {
      const l: any[] = await rpc(url, "getSignaturesForAddress", [book(v.vault), { limit: 1000, commitment: "confirmed", ...(before ? { before } : {}) }], 4).catch(() => []);
      for (const x of l) { if ((x.blockTime ?? 0) < since) break; oldest = x.blockTime ?? oldest; if (!x.err) sigs.add(x.signature); }
      if (l.length < 1000 || (l[l.length - 1].blockTime ?? 0) < since) break;
      before = l[l.length - 1].signature;
    }
    out[v.symbol] = { volume: 0, trades: 0, hours: Math.round((now - oldest) / 360) / 10 };
  }
  for (const tx of await transactions(url, [...sigs], 20, 8)) {
    if (!tx) continue;
    const msg = tx.transaction.message;
    const keys: string[] = [...msg.accountKeys, ...(tx.meta?.loadedAddresses?.writable ?? []), ...(tx.meta?.loadedAddresses?.readonly ?? [])];
    const logs = (tx.meta?.logMessages ?? []).filter((l: string) => l.startsWith("Program log: fill ")).map((l: string) => l.split(" ").slice(3).map(Number));
    let n = 0;
    for (const ix of msg.instructions) {
      if (keys[ix.programIdIndex] !== ROUTER || b58(ix.data)[0] !== R_LEAN_FILL) continue;
      const log = logs[n++], sym = bySymbol.get(keys[ix.accounts[5]]);
      if (!log || !sym || log[1] === 0) continue;
      out[sym].volume += Math.abs(log[1]) / 1e6 * (log[2] / 1e6);
      out[sym].trades++;
    }
  }
  for (const m of Object.values(out)) m.volume = Math.round(m.volume * 100) / 100;
  return out;
}
