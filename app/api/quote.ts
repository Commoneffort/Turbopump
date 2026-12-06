// GET /api/quote?network=x1-testnet&vault=<vault>&trader=<trading account>&size=<e6 units, + = buy>[&life=<slots>]
// GET /api/quote?network=x1-testnet&lean=<lean market>&trader=<trading account>&size=…   (lean v2)
// Our maker's signed quote (api/_maker.ts), good for a few slots. MAKER_SECRET_X1 holds the
// maker's keypair (JSON byte array) and MAKER_PORTFOLIO_X1 its Percolator portfolio (set up with
// scripts/maker.ts setup). 404 when no quote is offered: the trade then goes through the queue.
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { networkOf } from "./_config.js";
import { makeLeanQuote, makeQuote, type Maker } from "./_maker.js";
import { leanOf } from "./_lean.js";

let conns: Record<string, Connection> = {};

export default async function handler(req: any, res: any) {
  res.setHeader("Cache-Control", "no-store");
  const x1 = req?.query?.network === "x1-testnet";
  const net = networkOf(req);
  const secret = process.env[x1 ? "MAKER_SECRET_X1" : "MAKER_SECRET"], portfolio = process.env[x1 ? "MAKER_PORTFOLIO_X1" : "MAKER_PORTFOLIO"];
  if (req.query.lean && secret) {
    try {
      const conn = (conns[net.rpc] ??= new Connection(net.rpc, "processed"));
      const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(secret)));
      const q = await makeLeanQuote(conn, kp, leanOf(req?.query?.network).vaults, new PublicKey(String(req.query.lean)), new PublicKey(String(req.query.trader)), BigInt(String(req.query.size)), req.query.life ? Number(req.query.life) : undefined);
      return res.status(200).json(q);
    } catch (e: any) {
      return res.status(404).json({ error: String(e?.message ?? e).replace(/https?:\/\/\S+/g, "the RPC") });
    }
  }
  if (!secret || !portfolio) return res.status(404).json({ error: "no maker on this network" });
  let vault: PublicKey, trader: PublicKey, size: bigint;
  try {
    vault = new PublicKey(String(req.query.vault));
    trader = new PublicKey(String(req.query.trader));
    size = BigInt(String(req.query.size));
  } catch {
    return res.status(400).json({ error: "vault, trader and size are needed" });
  }
  try {
    const conn = (conns[net.rpc] ??= new Connection(net.rpc, "processed"));
    const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(secret)));
    const life = req.query.life ? Number(req.query.life) : undefined;
    // (MAKER_PORTFOLIOS_X1: {"<market>": "<portfolio>", ...} for the markets added by the split;
    // the original market's portfolio stays in MAKER_PORTFOLIO_X1.)
    const more = JSON.parse(process.env[x1 ? "MAKER_PORTFOLIOS_X1" : "MAKER_PORTFOLIOS"] ?? "{}") as Record<string, string>;
    // (MAKER_ASSETS_X1: [{"secret": [...], "portfolio": "...", "market": "...", "asset": 4}, ...]: a
    // maker of its own for one asset on a market, chosen before the market's maker for it.)
    const one = JSON.parse(process.env[x1 ? "MAKER_ASSETS_X1" : "MAKER_ASSETS"] ?? "[]") as { secret: number[]; portfolio: string; market: string; asset: number }[];
    const makers: Maker[] = [{ kp, portfolio: new PublicKey(portfolio), market: new PublicKey(net.market) },
      ...Object.entries(more).map(([mk, pf]) => ({ kp, portfolio: new PublicKey(pf), market: new PublicKey(mk) })),
      ...one.map(x => ({ kp: Keypair.fromSecretKey(Uint8Array.from(x.secret)), portfolio: new PublicKey(x.portfolio), market: new PublicKey(x.market), asset: x.asset }))];
    const q = await makeQuote(conn, makers, vault, trader, size, life);
    return res.status(200).json(q);
  } catch (e: any) {
    return res.status(404).json({ error: String(e?.message ?? e).replace(/https?:\/\/\S+/g, "the RPC") });
  }
}
