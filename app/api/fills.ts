// GET /api/fills?network=…&lean=1 : the latest fills on the lean markets (everybody's).
// GET /api/fills?network=…&wallet=…&need=<vault>:<position e6>,… : the wallet's fills back to the
// opening of each position named (api/_fills.ts). Kept by the CDN briefly: the URL changes with
// the positions, so a new fill asks again.
import { walletFills } from "./_fills.js";
import { networkOf } from "./_config.js";
import { oddParam, shared } from "./_shared.js";
import { leanFills, leanOf, makerWallet } from "./_lean.js";

export const config = { maxDuration: 60 };

export default async function handler(req: any, res: any) {
  if (oddParam(req, ["network", "lean", "wallet", "need"])) return res.status(400).json({ error: "unknown parameter" });
  const net = networkOf(req), x1 = req?.query?.network === "x1-testnet";
  // ?lean=1: the latest fills on the network's lean markets, everybody's (api/_lean.ts).
  if (req?.query?.lean) {
    try {
      const rows = await shared(`lean ${x1}`, 12_000, () => leanFills(net.rpc, leanOf(req?.query?.network), { max: 300, maker: makerWallet(req?.query?.network) }));
      res.setHeader("Cache-Control", "public, s-maxage=15, stale-while-revalidate=60");
      return res.status(200).json({ fills: rows.slice(0, 500) });
    } catch (e: any) {
      res.setHeader("Cache-Control", "public, s-maxage=10");
      return res.status(502).json({ error: String(e?.message ?? e).replace(/https?:\/\/\S+/g, "the RPC").replace(/api-key=[^&\s"]+/g, "api-key=***") });
    }
  }
  try {
    const wallet = String(req?.query?.wallet ?? "");
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(wallet)) return res.status(400).json({ error: "wallet" });
    const need = new Map<string, number>();
    for (const part of String(req?.query?.need ?? "").split(",").filter(Boolean).slice(0, 8)) {
      const [v, q] = part.split(":");
      if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v) && /^-?\d+$/.test(q ?? "")) need.set(v, Number(q));
    }
    const r = await shared(`wallet ${x1} ${wallet} ${[...need].sort().join()}`, 20_000, () => walletFills({ rpc: net.rpc, market: net.market, x1, wallet, need }));
    res.setHeader("Cache-Control", "public, s-maxage=20, stale-while-revalidate=120");
    return res.status(200).json(r);
  } catch (e: any) {
    res.setHeader("Cache-Control", "public, s-maxage=10");
    return res.status(502).json({ error: String(e?.message ?? e).replace(/https?:\/\/\S+/g, "the RPC").replace(/api-key=[^&\s"]+/g, "api-key=***") });
  }
}
