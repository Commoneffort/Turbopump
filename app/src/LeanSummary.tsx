// The wallet's lean v2 account on the Portfolio page: equity, positions on each lean market with
// their open profit, the track record, and shares held in lean vaults. Read from the chain directly.
import { useEffect, useState } from "react";
import { useConnection } from "@solana/wallet-adapter-react";
import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as C from "./chain";
import * as L from "./lean";
import { LEAN, LEAN_DEX } from "./leanConfig";
import { Stat, fmt } from "./shared";

type Pos = { symbol: string; size: bigint; mark: bigint; pnl: bigint; iso: boolean };
type Sum = { equity: bigint; free: bigint; mm: bigint; positions: Pos[]; isoEquity: bigint; isoCount: number; stats?: ReturnType<typeof L.decodeStats>; shares: { symbol: string; value: number }[] };

const usd = (x: bigint) => `${x < 0n ? "−" : ""}$${fmt(Math.abs(Number(x)) / 1e6, 2)}`;
const qty = (x: bigint) => fmt(Number(x < 0n ? -x : x) / 1e6, 4).replace(/\.?0+$/, "");

export async function readLeanSummary(conn: Connection, me: PublicKey): Promise<Sum | null> {
  if (!LEAN || !LEAN_DEX) return null;
  const vs = LEAN.vaults;
  const keys = [L.traderPortfolio(LEAN_DEX, me), L.statsAddress(LEAN_DEX, me),
    ...vs.map(v => new PublicKey(v.market)),
    ...vs.flatMap(v => { const k = L.leanVaultKeys(LEAN_DEX!, v.feed, new PublicKey(v.market)); return [k.vault, k.shareMint, getAssociatedTokenAddressSync(k.shareMint, me)]; })];
  const a = (await conn.getMultipleAccountsInfo(keys, "confirmed")).map(L.made);
  const shares = vs.flatMap((v, i) => {
    const [va, mint, mine] = a.slice(2 + vs.length + 3 * i, 5 + vs.length + 3 * i);
    const held = mine && mine.data.length >= 72 ? Buffer.from(mine.data).readBigUInt64LE(64) : 0n;
    if (!va || !mint || held === 0n) return [];
    const supply = Buffer.from(mint.data).readBigUInt64LE(36);
    const nav = C.decodeVault(new PublicKey(v.vault), va.data).lastNav;
    return supply > 0n ? [{ symbol: v.symbol, value: Number(held * nav / supply) / 1e6 }] : [];
  });
  const markets = new Map<string, L.LeanMarket>();
  const symbolOf = new Map<string, string>();
  vs.forEach((v, i) => { const x = a[2 + i]; if (x) { markets.set(v.market, L.decodeMarket(x.data)); symbolOf.set(v.market, v.symbol); } });
  // Isolated accounts: one per market (sub = the market's engine id), each its own portfolio.
  const subs = [...markets.values()].map(m => Number(m.marketId)).filter(x => x > 0 && x < 256);
  const isoInfo = subs.length ? (await conn.getMultipleAccountsInfo(subs.map(sub => L.isoAcct(LEAN_DEX!, me, sub).portfolio), "confirmed")).map(L.made) : [];
  const legsOf = (p: ReturnType<typeof L.decodePortfolio>, iso: boolean): Pos[] => p.legs.flatMap(l => {
    const m = markets.get(l.market.toBase58());
    if (!m) return [];
    const size = L.legSize(l, m);
    return size === 0n ? [] : [{ symbol: symbolOf.get(l.market.toBase58())!, size, mark: m.mark, pnl: L.legPnl(l, m), iso }];
  });
  const isos = isoInfo.flatMap(x => (x ? [L.decodePortfolio(x.data)] : []));
  const isoEquity = isos.reduce((t, p) => t + L.equity(p, markets), 0n);
  if (!a[0] && !isos.length) return shares.length ? { equity: 0n, free: 0n, mm: 0n, positions: [], isoEquity: 0n, isoCount: 0, shares } : null;
  const p = a[0] ? L.decodePortfolio(a[0].data) : undefined;
  return {
    equity: p ? L.equity(p, markets) : 0n, free: p?.capital ?? 0n, mm: p ? L.maintenance(p, markets) : 0n,
    positions: [...(p ? legsOf(p, false) : []), ...isos.flatMap(x => legsOf(x, true))], isoEquity, isoCount: isos.length,
    stats: a[1] ? L.decodeStats(Buffer.from(a[1].data)) : undefined, shares,
  };
}

export default function LeanSummary({ me, tick, go }: { me: PublicKey; tick: number; go: (to: string) => void }) {
  const { connection } = useConnection();
  const [s, setS] = useState<Sum | null>();
  useEffect(() => { readLeanSummary(connection, me).then(setS).catch(() => setS(null)); }, [connection, me.toBase58(), tick]);
  if (!s) return null;
  return (
    <section className="card pf-card">
      <h2>Lean engine account <button className="btn quiet" onClick={() => go("/lean")}>open →</button></h2>
      <div className="lean-stats">
        <Stat label="Equity (cross)" value={usd(s.equity)} sub={s.mm > 0n ? `keep above ${usd(s.mm)}` : "no position"} />
        <Stat label="Free collateral" value={usd(s.free)} />
        {s.isoCount > 0 && <Stat label="Isolated accounts" value={usd(s.isoEquity)} sub={`${s.isoCount} market${s.isoCount === 1 ? "" : "s"}, each on its own`} />}
        {s.stats && <Stat label="Record profit" value={usd(s.stats.pnl)} sub={`${s.stats.trades} trades`} />}
        {s.shares.length > 0 && <Stat label="Vault shares" value={`$${fmt(s.shares.reduce((t, x) => t + x.value, 0), 2)}`} sub={s.shares.map(x => x.symbol).join(", ")} />}
      </div>
      {s.positions.length > 0 && (
        <table className="tbl"><thead><tr><th>Market</th><th>Margin</th><th>Side</th><th className="r">Size</th><th className="r">Mark</th><th className="r">Open PnL</th></tr></thead><tbody>
          {s.positions.map(x => (
            <tr key={x.symbol + x.iso}><td>{x.symbol}</td><td className="muted">{x.iso ? "Isolated" : "Cross"}</td><td className={x.size > 0n ? "up" : "down"}>{x.size > 0n ? "Long" : "Short"}</td><td className="r mono">{qty(x.size)}</td>
              <td className="r mono">${fmt(Number(x.mark) / 1e6, 2)}</td><td className={`r mono ${x.pnl >= 0n ? "up" : "down"}`}>{usd(x.pnl)}</td></tr>
          ))}
        </tbody></table>
      )}
    </section>
  );
}
