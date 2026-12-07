// The lean v2 markets for the server functions (they do not read the deploy folder): a copy of
// deploy/<network>.lean.json's addresses (deploy/release-check.sh refuses a vault missing here).
import { Keypair, PublicKey } from "@solana/web3.js";
import { ROUTER, VAULT_PROGRAM } from "./_config.js";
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
/** Router LeanFill (the vault is account 5, the wallet account 3) and LeanTakeQuote (the trading
 *  account 1, the lean market 4). */
const R_LEAN_FILL = 64, R_LEAN_TAKE_QUOTE = 65;
const book = (vault: string) => PublicKey.findProgramAddressSync([Buffer.from("book"), new PublicKey(vault).toBuffer()], new PublicKey(ROUTER))[0].toBase58();
/** The maker's account on a lean market (vault program ["maker", market, maker wallet]). */
const makerAccount = (market: string, maker: string) => PublicKey.findProgramAddressSync([Buffer.from("maker"), new PublicKey(market).toBuffer(), new PublicKey(maker).toBuffer()], new PublicKey(VAULT_PROGRAM))[0].toBase58();
/** The quoting maker's wallet on a network (its key is MAKER_SECRET_X1 / MAKER_SECRET). */
export function makerWallet(network: unknown): string | undefined {
  try { const sk = process.env[network === "x1-testnet" ? "MAKER_SECRET_X1" : "MAKER_SECRET"]; return sk ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(sk))).publicKey.toBase58() : undefined; } catch { return undefined; }
}

/** One fill on a lean market: queued (filled at the median) or on a maker's quote (instant).
 *  `size` is the trader's side (+ bought). */
export type LeanFillRow = { sig: string; time: number; symbol: string; wallet: string; size: number; price: number; quote: boolean };

/** The fills on every lean market of `lean`, newest first: back to `since` (unix seconds), at
 *  most `max` transactions read per market and source. Every queued fill writes its vault's router
 *  book and logs "fill <id> <traded> <price>"; every quoted one writes the maker's account and logs
 *  "quote <id> <traded> <price>". */
export async function leanFills(url: string, lean: LeanMarkets, o: { since?: number; max?: number; maker?: string } = {}): Promise<LeanFillRow[]> {
  const since = o.since ?? 0, max = o.max ?? 4000;
  const byVault = new Map(lean.vaults.map(v => [v.vault, v.symbol])), byMarket = new Map(lean.vaults.map(v => [v.market, v.symbol]));
  const sources = lean.vaults.flatMap(v => [book(v.vault), ...(o.maker ? [makerAccount(v.market, o.maker)] : [])]);
  const sigs = new Map<string, number>();
  await Promise.all(sources.map(async addr => {
    let before: string | undefined, n = 0;
    while (n < max) {
      const l: any[] = await rpc(url, "getSignaturesForAddress", [addr, { limit: Math.min(1000, max - n), commitment: "confirmed", ...(before ? { before } : {}) }], 4).catch(() => []);
      for (const x of l) { if ((x.blockTime ?? 0) < since) { n = max; break; } if (!x.err) sigs.set(x.signature, x.blockTime ?? 0); }
      n += l.length;
      if (l.length < 1000) break;
      before = l[l.length - 1].signature;
    }
  }));
  const out: LeanFillRow[] = [];
  const traders = new Map<string, LeanFillRow[]>();
  const list = [...sigs.keys()];
  const txs = await transactions(url, list, 20, 8);
  // A busy public RPC drops some batches: those are asked for again, a few at a time.
  const missing = list.map((_, i) => i).filter(i => !txs[i]);
  if (missing.length) (await transactions(url, missing.map(i => list[i]), 5, 2)).forEach((t, j) => { if (t) txs[missing[j]] = t; });
  txs.forEach((tx, i) => {
    if (!tx) return;
    const msg = tx.transaction.message;
    const keys: string[] = [...msg.accountKeys, ...(tx.meta?.loadedAddresses?.writable ?? []), ...(tx.meta?.loadedAddresses?.readonly ?? [])];
    const logs: string[] = tx.meta?.logMessages ?? [];
    const fills = logs.filter(l => l.startsWith("Program log: fill ")).map(l => l.split(" ").slice(3).map(Number));
    const quotes = logs.filter(l => l.startsWith("Program log: quote ")).map(l => l.split(" ").slice(3).map(Number));
    let nf = 0, nq = 0;
    for (const ix of msg.instructions) {
      if (keys[ix.programIdIndex] !== ROUTER) continue;
      const tag = b58(ix.data)[0];
      const time = tx.blockTime ?? sigs.get(list[i]) ?? 0;
      if (tag === R_LEAN_FILL) {
        const log = fills[nf++], sym = byVault.get(keys[ix.accounts[5]]);
        if (log && sym && log[1]) out.push({ sig: list[i], time, symbol: sym, wallet: keys[ix.accounts[3]], size: log[1] / 1e6, price: log[2] / 1e6, quote: false });
      } else if (tag === R_LEAN_TAKE_QUOTE) {
        const log = quotes[nq++], sym = byMarket.get(keys[ix.accounts[4]]);
        if (!log || !sym || !log[1]) continue;
        const row = { sig: list[i], time, symbol: sym, wallet: keys[ix.accounts[1]], size: log[1] / 1e6, price: log[2] / 1e6, quote: true };
        out.push(row);
        traders.set(row.wallet, [...(traders.get(row.wallet) ?? []), row]);
      }
    }
  });
  // A quote names the trading account: its wallet is in that account (bytes 40..72).
  const tk = [...traders.keys()];
  for (let i = 0; i < tk.length; i += 100) {
    const r = await rpc(url, "getMultipleAccounts", [tk.slice(i, i + 100), { encoding: "base64", commitment: "confirmed" }], 3).catch(() => undefined);
    (r?.value ?? []).forEach((a: any, j: number) => {
      if (!a) return;
      const d = Buffer.from(a.data[0], "base64");
      if (d.length >= 72) { const w = new PublicKey(d.subarray(40, 72)).toBase58(); for (const row of traders.get(tk[i + j]) ?? []) row.wallet = w; }
    });
  }
  return out.sort((a, b) => b.time - a.time);
}

/** Each lean market's volume over the last 24 hours, by symbol (queued and quoted fills). */
export async function leanVolume24h(url: string, lean: LeanMarkets = LEAN_X1, maker?: string): Promise<Record<string, { volume: number; trades: number; hours: number }>> {
  const now = Math.floor(Date.now() / 1000);
  const out: Record<string, { volume: number; trades: number; hours: number }> = {};
  for (const v of lean.vaults) out[v.symbol] = { volume: 0, trades: 0, hours: 24 };
  for (const f of await leanFills(url, lean, { since: now - 86_400, maker })) {
    out[f.symbol].volume += Math.abs(f.size) * f.price;
    out[f.symbol].trades++;
  }
  for (const m of Object.values(out)) m.volume = Math.round(m.volume * 100) / 100;
  return out;
}
