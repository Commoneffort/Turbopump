// The trade page on the lean v2 engine (the Trade tab wherever a network has lean markets: X1
// testnet and Solana devnet). The same desk as the v16 page: market bar, chart windows with the
// liquidation map, the ticket (market, limit, TP / SL), the account, and the positions, orders,
// shield, copy, track record and market tabs below; the vault's liquidity under "Earn".
// It reads the chain directly (the lean accounts are not in /api/state's copy).
import { useEffect, useMemo, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { Connection, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { createApproveInstruction, createAssociatedTokenAccountIdempotentInstruction, createRevokeInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as C from "./chain";
import * as L from "./lean";
import { T } from "./theme";
import { useDayStats } from "./Chart";
import { Cell, Charts } from "./Desk";
import { CloseSlider } from "./PositionTools";
import { Icon, Send, Stat, fmt, priceDp, short } from "./shared";
import { TradingKey, createTradingKey, forgetTradingKey, loadTradingKey } from "./tradingKey";
import { LEAN } from "./leanConfig";

// (A network without lean markets shows a note instead of the desk: see below.)
const CFG = LEAN ?? { mint: PublicKey.default.toBase58(), dex: PublicKey.default.toBase58(), vaults: [] };
const DEX = new PublicKey(CFG.dex);
const MINT = new PublicKey(CFG.mint);
const ORDER_SLOTS = 8;
const E6 = 1e6;
const usd6 = (x: bigint, dp = 2) => `${x < 0n ? "-" : ""}$${fmt(Math.abs(Number(x)) / E6, dp)}`;
const qty = (x: bigint) => fmt(Number(x) / E6, 4).replace(/\.?0+$/, "") || "0";
const toE6 = (s: string) => BigInt(Math.round(Number(s || 0) * E6));
const abs = (x: bigint) => (x < 0n ? -x : x);
const pct = (x: number, dp = 2) => `${x >= 0 ? "+" : "−"}${fmt(Math.abs(x) * 100, dp)}%`;
const money = (x: number, dp = 2) => `$${fmt(x, dp)}`;
const signedMoney = (x: number) => `${x >= 0 ? "+" : "−"}$${fmt(Math.abs(x))}`;
const compact = (x: number) => (x >= 1e6 ? `$${fmt(x / 1e6, 2)}M` : x >= 1e3 ? `$${fmt(x / 1e3, 1)}k` : `$${fmt(x, 0)}`);
const ORDER_NAMES = ["Stop", "Take-profit", "Trailing stop", "Limit", "TWAP", "Grid"];
const symbolOf = (market: PublicKey) => CFG.vaults.find(v => v.market === market.toBase58())?.symbol ?? short(market.toBase58());

type Snap = {
  market: L.LeanMarket;
  /** Every lean market of the network (for the account's equity, positions and the other charts). */
  markets: Map<string, L.LeanMarket>;
  portfolio?: L.LeanPortfolio;
  hasTrader: boolean;
  walletUsdc: bigint;
  pending?: ReturnType<typeof L.decodeRequest>;
  orders: ReturnType<typeof L.decodeOrder>[];
  shield?: ReturnType<typeof L.decodeShield>;
  copy?: ReturnType<typeof L.decodeCopy>;
  stats?: ReturnType<typeof L.decodeStats>;
  hasRecord: boolean;
  /** One-click trading: the browser's key for this dex, when the router's session approves it. */
  key?: TradingKey;
  keyLamports: number;
  sessionExpires?: number;
  /** The market's vault, as a depositor sees it. */
  vault: C.Vault;
  shareSupply: bigint;
  myShares: bigint;
  ticket?: C.Ticket;
  slot: number;
};

async function readAll(conn: Connection, k: L.LeanVaultKeys, me?: PublicKey): Promise<Snap> {
  const all = CFG.vaults.map(v => new PublicKey(v.market));
  const keys = [k.vault, k.shareMint, ...all];
  if (me) {
    keys.push(L.traderAddress(DEX, me), L.traderPortfolio(DEX, me), getAssociatedTokenAddressSync(MINT, me), L.requestAddress(k.vault, me, false),
      L.shieldAddress(DEX, me), L.copyAddress(DEX, me), L.statsAddress(DEX, me), L.snapAddress(DEX, me));
    keys.push(L.ticketAddress(k.vault, me), getAssociatedTokenAddressSync(k.shareMint, me));
    for (let i = 0; i < ORDER_SLOTS; i++) keys.push(L.orderAddress(k.vault, me, i));
  }
  const res = await conn.getMultipleAccountsInfoAndContext(keys, "confirmed");
  const got = res.value;
  const vault = C.decodeVault(k.vault, got[0]!.data);
  const shareSupply = Buffer.from(got[1]!.data).readBigUInt64LE(36);
  const markets = new Map<string, L.LeanMarket>();
  all.forEach((m, i) => { const x = got[2 + i]; if (x) markets.set(m.toBase58(), L.decodeMarket(x.data)); });
  const market = markets.get(k.market.toBase58())!;
  const base = { market, markets, vault, shareSupply, myShares: 0n, slot: res.context.slot };
  if (!me) return { ...base, hasTrader: false, walletUsdc: 0n, orders: [], hasRecord: false, keyLamports: 0 };
  const a = [undefined, ...got.slice(2 + all.length)];
  const tk = a[9], sh = a[10]?.data;
  const key = (await loadTradingKey(C.NETWORK, DEX, me)) ?? undefined;
  const [sa, ka] = await conn.getMultipleAccountsInfo([L.sessionAddress(DEX, me), ...(key ? [key.publicKey] : [])], "confirmed");
  const session = C.decodeSession(sa ? new Uint8Array(sa.data) : null);
  const approved = !!key && !!session && session.key.equals(key.publicKey) && session.expires > Date.now() / 1000 + 30;
  const portfolio = a[2] ? L.decodePortfolio(a[2].data) : undefined;
  // A leg on a market not in this network's list (an older one): read it so equity is whole.
  const extra = (portfolio?.legs ?? []).map(l => l.market).filter(m => !markets.has(m.toBase58()));
  if (extra.length) (await conn.getMultipleAccountsInfo(extra, "confirmed")).forEach((x, i) => x && markets.set(extra[i].toBase58(), L.decodeMarket(x.data)));
  const tok = a[3]?.data;
  return {
    portfolio,
    hasTrader: !!a[1],
    walletUsdc: tok && tok.length >= 72 ? Buffer.from(tok).readBigUInt64LE(64) : 0n,
    pending: a[4] ? L.decodeRequest(a[4].data) : undefined,
    shield: a[5] ? L.decodeShield(a[5].data) : undefined,
    copy: a[6] ? L.decodeCopy(a[6].data) : undefined,
    stats: a[7] ? L.decodeStats(Buffer.from(a[7].data)) : undefined,
    hasRecord: !!a[8],
    orders: a.slice(11).flatMap(x => (x ? [L.decodeOrder(x.data)] : [])),
    ...base,
    ticket: tk ? C.decodeTicket(tk.data) : undefined,
    myShares: sh && sh.length >= 72 ? Buffer.from(sh).readBigUInt64LE(64) : 0n,
    key: approved ? key : undefined,
    keyLamports: ka?.lamports ?? 0,
    sessionExpires: approved ? session!.expires : undefined,
  };
}

/** One position of the account: size, entry, mark, open PnL and the estimated liquidation price. */
type Pos = { market: PublicKey; sym: string; size: bigint; sizeN: number; mark: number; entry: number; pnl: number; liq?: number };
function positionsOf(snap: Snap): Pos[] {
  const p = snap.portfolio;
  if (!p) return [];
  const eq = Number(L.equity(p, snap.markets)) / E6, mmAll = Number(L.maintenance(p, snap.markets)) / E6;
  const out: Pos[] = [];
  for (const l of p.legs) {
    const m = snap.markets.get(l.market.toBase58());
    if (!m) continue;
    const size = L.legSize(l, m);
    if (size === 0n) continue;
    const sizeN = Number(size) / E6, mark = Number(m.mark) / E6, pnl = Number(L.legPnl(l, m)) / E6;
    const entry = mark - pnl / sizeN;
    // Where equity meets maintenance if only this market's price moves (the other legs held still):
    // eq + size (p − mark) = mm_other + |size| p mm.
    const mmr = Number(m.mmBps) / 10_000, mmHere = Math.abs(sizeN) * mark * mmr;
    const den = sizeN - Math.abs(sizeN) * mmr;
    const liq = den !== 0 ? (mmAll - mmHere - eq + sizeN * mark) / den : undefined;
    out.push({ market: l.market, sym: symbolOf(l.market), size, sizeN, mark, entry, pnl, liq: liq && liq > 0 ? liq : undefined });
  }
  return out;
}

export default function LeanDesk({ route, send, busy, tick, go }: { route: string[]; send: Send; busy?: string; tick: number; go: (to: string) => void }) {
  const { connection } = useConnection();
  const { publicKey: me } = useWallet();
  // #/lean/BTC, or the last one chosen, or the first.
  const want = route[0] === "lean" ? route[1]?.toUpperCase() : undefined;
  const saved = (() => { try { return localStorage.getItem("percolator-lean-symbol") ?? undefined; } catch { return undefined; } })();
  const entry = CFG.vaults.find(v => v.symbol === want) ?? CFG.vaults.find(v => v.symbol === saved) ?? CFG.vaults[0];
  useEffect(() => { if (entry) try { localStorage.setItem("percolator-lean-symbol", entry.symbol); } catch { /* storage unavailable */ } }, [entry?.symbol]);
  const k = useMemo(() => entry && L.leanVaultKeys(DEX, entry.feed, new PublicKey(entry.market)), [entry?.feed, entry?.market]);
  const [snap, setSnap] = useState<Snap>();
  const [err, setErr] = useState<string>();
  const [poll, setPoll] = useState(0);
  const [panel, setPanel] = useState<"trade" | "earn">("trade");
  const [vol, setVol] = useState<Record<string, { volume: number; trades: number }>>();
  const symbols = useMemo(() => CFG.vaults.map(v => v.symbol), []);
  const day = useDayStats(symbols);
  useEffect(() => { fetch(`/api/volume?network=${C.NETWORK}`).then(r => r.json()).then(j => setVol(j.lean)).catch(() => {}); }, []);
  useEffect(() => { const t = setInterval(() => document.hidden || setPoll(p => p + 1), 2_000); return () => clearInterval(t); }, []);
  useEffect(() => { setSnap(undefined); }, [k?.market.toBase58()]);
  useEffect(() => {
    if (!k) return;
    let live = true;
    readAll(connection, k, me ?? undefined).then(s => { if (live) { setSnap(s); setErr(undefined); } }).catch(e => live && setErr(String(e?.message ?? e)));
    return () => { live = false; };
  }, [connection, k, me?.toBase58(), tick, poll]);

  if (!LEAN || !entry || !k) return <div className="desk-msg">No lean markets on this network yet: switch the network at the top right.</div>;
  if (!snap) return <div className="desk-msg">{err ? `Could not read the market: ${err}` : "Loading market…"}</div>;

  const sym = entry.symbol;
  const mark = Number(snap.market.mark) / E6;
  const positions = positionsOf(snap);
  const here = positions.find(x => x.market.equals(k.market));
  const legMarkets = snap.portfolio?.legs.map(l => l.market) ?? [];
  const record = snap.hasRecord && me ? L.recordAccounts(DEX, me) : [];
  const priceOf = (s: string) => { const v = CFG.vaults.find(x => x.symbol === s); const m = v && snap.markets.get(v.market); return m ? Number(m.mark) / E6 : 0; };
  const posLine = (x: Pos) => ({ price: x.entry, title: `${x.pnl > 0 ? "▲" : x.pnl < 0 ? "▼" : "•"} ${x.sym} ${x.size > 0n ? "LONG" : "SHORT"} ${qty(abs(x.size))} · ${signedMoney(x.pnl)}`, color: T.blue });
  const lines = [
    ...(here ? [posLine(here)] : []),
    ...(here?.liq ? [{ price: here.liq, title: "Liq.", color: T.orange }] : []),
    ...snap.orders.filter(o => o.trigger > 0n).map(o => ({
      price: Number(o.trigger) / E6,
      title: o.kind === L.ORDER_STOP ? "SL" : o.kind === L.ORDER_TAKE ? "TP" : o.size > 0n ? "Buy" : "Sell",
      color: o.kind === L.ORDER_STOP ? T.red : o.kind === L.ORDER_TAKE ? T.green : T.textSecondary,
    })),
  ];
  const linesOf = (s: string) => positions.filter(x => x.sym === s).map(posLine);
  // The chart windows' "Trade" buttons and the market picker lead to this desk.
  const goLean = (to: string) => go(to.replace(/^\/trade\//, "/lean/"));

  return (
    <main className="desk nowg lean-engine">
      <LeanBar sym={sym} snap={snap} day={day} vol={vol} go={goLean} />
      <section className="desk-chart panel">
        <Charts sym={sym} price={mark} lines={lines} linesOf={linesOf} symbols={symbols} priceOf={priceOf}
          compare={me ? positions.map(x => ({ sym: x.sym, long: x.size > 0n })) : undefined} go={goLean} />
      </section>
      <section className="desk-ticket panel">
        <div className="ptabs">
          <button className={panel === "trade" ? "on" : ""} onClick={() => setPanel("trade")}>Trade</button>
          <button className={panel === "earn" ? "on" : ""} onClick={() => setPanel("earn")}>Earn</button>
        </div>
        {panel === "trade"
          ? <DeskTicket me={me ?? undefined} k={k} sym={sym} snap={snap} here={here} legMarkets={legMarkets} record={record} send={send} busy={busy} />
          : <div className="earn lean-panels"><Liquidity me={me ?? undefined} symbol={sym} k={k} snap={snap} send={send} busy={busy} /></div>}
        <button className="portfolio-btn" onClick={() => go("/portfolio")} title="Your positions, results and trading statistics across every market">
          <span>Portfolio</span><b aria-hidden>→</b>
        </button>
        {me && snap.hasTrader && <div className="ticket-acct lean-panels"><Account me={me} snap={snap} legMarkets={legMarkets} record={record} send={send} busy={busy} /></div>}
      </section>
      <section className="desk-bottom panel">
        <Bottom me={me ?? undefined} k={k} sym={sym} snap={snap} positions={positions} legMarkets={legMarkets} record={record} send={send} busy={busy} go={goLean} />
      </section>
    </main>
  );
}

/** The market bar: the picker (every lean market), the price, the day's change, volume, open
 *  interest, the vault and the margin rules. */
function LeanBar({ sym, snap, day, vol, go }: { sym: string; snap: Snap; day: Record<string, { last: number; change: number; high: number; low: number }>; vol?: Record<string, { volume: number; trades: number }>; go: (to: string) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);
  const m = snap.market, price = Number(m.mark) / E6;
  const before = useRef(price);
  const dir = price > before.current ? "up" : price < before.current ? "down" : "";
  useEffect(() => { before.current = price; }, [price]);
  const changeOf = (s: string, p: number) => { const d = day[s]; return d && d.last > 0 ? p / (d.last / (1 + d.change)) - 1 : undefined; };
  const change = changeOf(sym, price), d = day[sym];
  const dp = priceDp(price);
  const oi = Number(m.oiLong > m.oiShort ? m.oiLong : m.oiShort) / E6 * price;
  const lev = Number(m.imBps) > 0 ? 10_000 / Number(m.imBps) : 0;
  return (
    <header className="mbar">
      <div className="msel" ref={box}>
        <button className="msel-btn" onClick={() => setOpen(o => !o)} aria-expanded={open}>
          <Icon symbol={sym} />
          <span className="msel-sym">{sym}</span>
          <span className="msel-lev">{fmt(lev, 0)}×</span>
          <svg width="10" height="6" viewBox="0 0 10 6" aria-hidden><path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
        </button>
        {open && (
          <div className="msel-menu">
            <div className="msel-head"><span>Market</span><span>Price</span><span>24h</span><span>24h volume</span><span>Open interest</span></div>
            {CFG.vaults.map(v => {
              const mm = snap.markets.get(v.market), p = mm ? Number(mm.mark) / E6 : 0, ch = changeOf(v.symbol, p);
              const o = mm ? Number(mm.oiLong > mm.oiShort ? mm.oiLong : mm.oiShort) / E6 * p : 0;
              return (
                <button key={v.symbol} className={v.symbol === sym ? "msel-row on" : "msel-row"} onClick={() => { setOpen(false); go(`/lean/${v.symbol}`); }}>
                  <span className="msel-name"><Icon symbol={v.symbol} />{v.symbol}</span>
                  <span className="mono">{fmt(p, priceDp(p))}</span>
                  <span className={`mono ${ch === undefined ? "" : ch >= 0 ? "up" : "down"}`}>{ch === undefined ? "—" : pct(ch)}</span>
                  <span className="mono">{vol?.[v.symbol] ? compact(vol[v.symbol].volume) : "—"}</span>
                  <span className="mono">{compact(o)}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>
      <div className={`mbar-price mono ${dir}`}>{fmt(price, dp)}</div>
      <div className="mbar-stats">
        <Cell label="24h change" value={change === undefined ? "—" : pct(change)} tone={change === undefined ? undefined : change >= 0 ? "up" : "down"} />
        <Cell label="24h high" value={d ? fmt(Math.max(d.high, price), dp) : "—"} />
        <Cell label="24h low" value={d ? fmt(Math.min(d.low, price), dp) : "—"} />
        <Cell label="24h volume" value={vol?.[sym] ? compact(vol[sym].volume) : "—"} sub={vol?.[sym] ? `${vol[sym].trades} trades` : undefined} title="Everything traded on this market in the last 24 hours, counted from its fills on chain" />
        <Cell label="Open interest" value={money(oi, 0)} title={`${qty(m.oiLong)} long / ${qty(m.oiShort)} short`} />
        <Cell label="Vault liquidity" value={usd6(snap.vault.lastNav, 0)} title="What the vault, which takes the other side of every trade, was worth at its last roll" />
        <Cell label="Margin" value={`${Number(m.imBps) / 100}% / ${Number(m.mmBps) / 100}%`} title="To open a position / to keep it (below that it can be liquidated)" />
        <Cell label="Engine" value="Lean v2" title="Settled by the Lean v2 risk engine, whose rules are proved in Lean 4. Fills are at the reporters' median a moment after you ask." />
      </div>
    </header>
  );
}

/** The order ticket: market (queued at the next median, or a maker's instant quote), limit, and
 *  take-profit / stop-loss for the position held. */
function DeskTicket({ me, k, sym, snap, here, legMarkets, record, send, busy }: { me?: PublicKey; k: L.LeanVaultKeys; sym: string; snap: Snap; here?: Pos; legMarkets: PublicKey[]; record: PublicKey[]; send: Send; busy?: string }) {
  const [mode, setMode] = useState<"market" | "limit" | "protect">("market");
  const [side, setSide] = useState<1n | -1n>(1n);
  const [text, setText] = useState("");
  const [unit, setUnit] = useState<"coin" | "usd">("coin");
  const [limit, setLimit] = useState("");
  const [tp, setTp] = useState("");
  const [sl, setSl] = useState("");
  const [closePct, setClosePct] = useState(100);
  useEffect(() => { setClosePct(100); setText(""); }, [sym]);
  const m = snap.market, price = Number(m.mark) / E6, dp = priceDp(price);
  const held = here?.size ?? 0n;
  const typed = Number(text) || 0;
  const coins = unit === "coin" ? typed : price > 0 ? typed / price : 0;
  const want = BigInt(Math.round(coins * E6));
  const atPrice = mode === "limit" && Number(limit) > 0 ? Number(limit) : price;
  const notional = coins * atPrice;
  const im = Number(m.imBps) / 10_000, fee = Number(m.tradeFeeBps) / 10_000;
  const eq = snap.portfolio ? Number(L.equity(snap.portfolio, snap.markets)) / E6 : 0;
  // Margin the account's positions already use to stay open (at each market's opening rate).
  const used = (snap.portfolio?.legs ?? []).reduce((t, l) => {
    const mm = snap.markets.get(l.market.toBase58());
    return mm ? t + Math.abs(Number(L.legSize(l, mm)) / E6) * Number(mm.mark) / E6 * Number(mm.imBps) / 10_000 : t;
  }, 0);
  const free = Math.max(0, eq - used);
  const heldN = Number(held) / E6;
  const after = heldN + Number(side) * coins;
  const reduces = held !== 0n && Math.sign(heldN) !== Number(side) && Math.abs(after) <= Math.abs(heldN) + 1e-12;
  const marginNeed = reduces ? 0 : notional * im;
  const maxCoins = price > 0 && im > 0 ? free / (price * (im + fee)) : 0;
  const setShare = (f: number) => {
    const c = reduces ? Math.abs(heldN) * f : maxCoins * f;
    setText(c > 0 ? String(unit === "coin" ? +c.toFixed(6) : +(c * price).toFixed(2)) : "");
  };
  const others = legMarkets.filter(x => !x.equals(k.market));
  const queue = (s: bigint, reduce: boolean, label: string) => snap.key
    ? send(label, [L.requestAs(snap.key.publicKey, me!, k, s, reduce, others)], { key: snap.key })
    : send(label, [L.request(me!, k, s, reduce, others)]);
  // First a maker's quote (the instant lane: filled in the slot it lands in, at the quoted price);
  // when none is offered, the queue (filled at the next median, a few seconds).
  const req = async (s: bigint, reduce: boolean, label: string) => {
    if (!me) return;
    const q = await fetch(`/api/quote?network=${C.NETWORK}&lean=${k.market.toBase58()}&trader=${L.traderAddress(DEX, me).toBase58()}&size=${s}&life=${snap.key ? 6 : 20}`)
      .then(r => (r.ok ? r.json() : undefined)).catch(() => undefined) as L.LeanQuote | undefined;
    if (!q?.signature) return queue(s, reduce, label);
    const actor = snap.key?.publicKey ?? me;
    return send(`${label} at $${fmt(Number(q.price) / E6, 2)} (instant)`, L.takeQuote(actor, me, DEX, q, others, record), snap.key ? { key: snap.key } : undefined);
  };
  const freeSlot = (n = 1) => [...Array(ORDER_SLOTS).keys()].filter(i => !snap.orders.some(o => o.index === i)).slice(0, n);
  const blocker = !me ? "" : !snap.hasTrader ? "" : snap.pending ? "Waiting for your request to fill" : mode === "protect" ? (held === 0n ? "No position to protect" : !(Number(tp) > 0) && !(Number(sl) > 0) ? "Enter a price" : "")
    : want === 0n ? "Enter a size" : mode === "limit" && !(Number(limit) > 0) ? "Enter a limit price" : !reduces && marginNeed + notional * fee > free + 1e-9 ? `Needs ${money(marginNeed + notional * fee)} free margin; you have ${money(free)}` : "";
  const submit = () => {
    if (!me || blocker) return;
    const s = side * want;
    if (mode === "market") return req(s, reduces, `${side > 0n ? "Long" : "Short"} ${qty(want)} ${sym}`);
    if (mode === "limit") {
      const [slot] = freeSlot();
      if (slot === undefined) return;
      return send(`Limit ${side > 0n ? "buy" : "sell"} ${qty(want)} ${sym} at $${limit}`, [L.placeOrder(me, k, slot, L.ORDER_LIMIT, s, toE6(limit), { reduceOnly: false })]);
    }
    const kinds = [...(Number(tp) > 0 ? [[L.ORDER_TAKE, tp] as const] : []), ...(Number(sl) > 0 ? [[L.ORDER_STOP, sl] as const] : [])];
    const slots = freeSlot(kinds.length);
    if (slots.length < kinds.length) return;
    return send(kinds.map(([kd, p]) => `${kd === L.ORDER_TAKE ? "TP" : "SL"} $${p}`).join(", "), kinds.map(([kd, p], i) => L.placeOrder(me, k, slots[i], kd, 0n, toE6(p), { reduceOnly: true })));
  };
  const closeNow = () => {
    if (!me || held === 0n) return;
    const part = closePct >= 100 ? -held : -(held * BigInt(closePct)) / 100n;
    if (part !== 0n) req(part, true, closePct >= 100 ? `Close ${sym} position` : `Close ${closePct}% of ${sym}`);
  };
  return (
    <div className="ticket">
      <div className="otabs">
        {([["market", "Market"], ["limit", "Limit"], ["protect", "TP / SL"]] as const).map(([md, label]) => (
          <button key={md} className={mode === md ? "on" : ""} onClick={() => setMode(md)}>{label}</button>
        ))}
      </div>
      {mode !== "protect" && (
        <div className="side">
          <button className={side > 0n ? "on up" : ""} onClick={() => setSide(1n)}>{mode === "market" ? "Long" : "Buy"}</button>
          <button className={side < 0n ? "on down" : ""} onClick={() => setSide(-1n)}>{mode === "market" ? "Short" : "Sell"}</button>
        </div>
      )}
      {held !== 0n && (
        <div className="curpos"><span>Position</span><b className={`mono ${held > 0n ? "up" : "down"}`}>{held > 0n ? "Long" : "Short"} {qty(abs(held))} {sym}</b>
          {here && <em className={`mono ${here.pnl >= 0 ? "up" : "down"}`}>{signedMoney(here.pnl)}</em>}</div>
      )}
      {mode === "protect" ? (
        <>
          <label className="inp"><span>Take profit</span><input value={tp} onChange={e => setTp(e.target.value.replace(/[^0-9.]/g, ""))} placeholder={held > 0n ? `above ${fmt(price, dp)}` : `below ${fmt(price, dp)}`} inputMode="decimal" /></label>
          <label className="inp"><span>Stop loss</span><input value={sl} onChange={e => setSl(e.target.value.replace(/[^0-9.]/g, ""))} placeholder={held > 0n ? `below ${fmt(price, dp)}` : `above ${fmt(price, dp)}`} inputMode="decimal" /></label>
          <p className="fine">Each closes the whole position when the price crosses it (the keeper queues the close; it fills at the next median).</p>
        </>
      ) : (
        <>
          {mode === "limit" && <label className="inp"><span>Price</span><input value={limit} onChange={e => setLimit(e.target.value.replace(/[^0-9.]/g, ""))} placeholder={fmt(price, dp)} inputMode="decimal" /></label>}
          <label className="inp">
            <span>Size</span>
            <input value={text} onChange={e => setText(e.target.value.replace(/[^0-9.]/g, ""))} placeholder="0.00" inputMode="decimal" />
            <button className="unit" onClick={() => { setText(typed > 0 && price > 0 ? String(unit === "coin" ? +(typed * price).toFixed(2) : +(typed / price).toFixed(6)) : ""); setUnit(unit === "coin" ? "usd" : "coin"); }} title="Switch between coins and dollars">{unit === "coin" ? sym : "USD"}</button>
          </label>
          <div className="quick">
            {[0.25, 0.5, 0.75, 1].map(f => <button key={f} disabled={reduces ? held === 0n : maxCoins === 0} onClick={() => setShare(f)} title={reduces ? `${f * 100}% of your position` : `${f * 100}% of your free margin`}>{f * 100}%</button>)}
          </div>
          <div className="sum">
            <div><span>Order value</span><b className="mono">{money(notional)}</b></div>
            {!reduces && <div title={`${Number(m.imBps) / 100}% of the order's value, out of ${money(free)} free`}><span>Margin needed</span><b className="mono">{money(marginNeed)}</b></div>}
            <div><span>Fee ({Number(m.tradeFeeBps) / 100}%)</span><b className="mono">{money(notional * fee)}</b></div>
            <div><span>Position after</span><b className="mono">{Math.abs(after) < 1e-12 ? "flat" : `${after > 0 ? "long" : "short"} ${fmt(Math.abs(after), 4).replace(/\.?0+$/, "")} ${sym}`}</b></div>
            {here?.liq && <div><span>Liquidation price now</span><b className="mono">{fmt(here.liq, dp)}</b></div>}
            <div><span>Largest order now</span><b className="mono">{me && snap.hasTrader ? `${fmt(maxCoins, 4).replace(/\.?0+$/, "") || "0"} ${sym}` : "—"}</b></div>
          </div>
        </>
      )}
      <div className="ticket-go">
        {!me ? <div className="connect"><WalletMultiButton /></div>
          : !snap.hasTrader ? (
            <div className="lean-setup">
              <p className="fine">One trading account per wallet on this engine, shared by all its markets (cross margin). Rent is about 0.01 {C.COIN}.</p>
              <button className="submit neutral" disabled={!!busy} onClick={() => send("Open trading account", [L.openAccount(me, DEX)])}>Open trading account</button>
            </div>
          )
          : <button className={`submit ${mode === "protect" ? "neutral" : side > 0n ? "up" : "down"}`} disabled={!!blocker || !!busy} onClick={submit}>
              {busy ? `${busy}…` : mode === "protect" ? "Set TP / SL" : `${mode === "limit" ? (side > 0n ? "Buy" : "Sell") : side > 0n ? "Long" : "Short"} ${want > 0n ? `${qty(want)} ` : ""}${sym}`}
            </button>}
        {me && snap.hasTrader && held !== 0n && mode === "market" && (
          <>
            <div className="closeparts">
              <button className="closepos" disabled={!!snap.pending || !!busy} onClick={closeNow}>
                Close {closePct < 100 ? `${closePct}% of ` : ""}{held > 0n ? "long" : "short"} {qty(closePct >= 100 ? abs(held) : abs(held) * BigInt(closePct) / 100n)} {sym}
              </button>
            </div>
            <CloseSlider pct={closePct} onChange={setClosePct} disabled={!!snap.pending || !!busy} />
          </>
        )}
        {blocker && me && snap.hasTrader && blocker !== "Enter a size" && blocker !== "Enter a price" && <div className="why">{blocker}</div>}
        {me && snap.hasTrader && <OneClick me={me} snap={snap} send={send} busy={busy} />}
      </div>
      {snap.pending && (
        <div className="outcome">Waiting for the keeper: {snap.pending.size > 0n ? "buy" : "sell"} {qty(abs(snap.pending.size))}
          {snap.pending.kind === 2 ? " (a standing order)" : snap.pending.kind === 3 ? " (copy)" : ""}… usually a few seconds.</div>
      )}
      {mode === "market" && want > 0n && <p className="fine">Fills at the reporters' median a moment after you ask (nobody can trade ahead of you), or at once on a maker's quote when one is offered. A small refundable {C.COIN} deposit goes with each request.</p>}
    </div>
  );
}

/** The tabs under the chart: positions on every lean market, open orders, the shield, copying,
 *  the track record and the market's rules. */
function Bottom({ me, k, sym, snap, positions, legMarkets, record, send, busy, go }: { me?: PublicKey; k: L.LeanVaultKeys; sym: string; snap: Snap; positions: Pos[]; legMarkets: PublicKey[]; record: PublicKey[]; send: Send; busy?: string; go: (to: string) => void }) {
  type Tab = "positions" | "orders" | "shield" | "copy" | "record" | "market";
  const [tab, setTab] = useState<Tab>("positions");
  const tabs: [Tab, string, number?][] = [["positions", "Positions", positions.length], ["orders", "Open orders", snap.orders.length], ["shield", "Shield"], ["copy", "Copy trading"], ["record", "Track record"], ["market", "Market details"]];
  const m = snap.market;
  const closeOn = (x: Pos) => {
    if (!me) return;
    const v = CFG.vaults.find(z => z.market === x.market.toBase58());
    if (!v) return;
    const kk = L.leanVaultKeys(DEX, v.feed, x.market);
    const others = legMarkets.filter(z => !z.equals(x.market));
    send(`Close ${x.sym} position`, snap.key ? [L.requestAs(snap.key.publicKey, me, kk, -x.size, true, others)] : [L.request(me, kk, -x.size, true, others)], snap.key ? { key: snap.key } : undefined);
  };
  const needAcct = !me ? <div className="quiet">Connect a wallet.</div> : !snap.hasTrader ? <div className="quiet">Open a trading account first (in the ticket).</div> : null;
  return (
    <>
      <div className="ptabs wide">
        {tabs.map(([t, label, n]) => <button key={t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>{label}{n ? <em>{n}</em> : null}</button>)}
      </div>
      <select className="ptabs-pick" value={tab} aria-label="Show" onChange={e => setTab(e.target.value as Tab)}>
        {tabs.map(([t, label, n]) => <option key={t} value={t}>{label}{n ? ` (${n})` : ""}</option>)}
      </select>
      <div className="bottom-body lean-panels">
        {tab === "positions" && (needAcct ?? (positions.length === 0 ? <div className="quiet">No open positions.</div> : (
          <table className="tbl lefts">
            <thead><tr><th>Market</th><th>Size</th><th>Value</th><th>Entry</th><th>Mark</th><th>PnL</th><th title="If only this market's price moves">Liq. price</th><th /></tr></thead>
            <tbody>
              {positions.map(x => (
                <tr key={x.market.toBase58()}>
                  <td><button className="link" onClick={() => go(`/lean/${x.sym}`)}><Icon symbol={x.sym} />{x.sym}</button></td>
                  <td className={`mono ${x.size > 0n ? "up" : "down"}`}>{x.size > 0n ? "" : "−"}{qty(abs(x.size))}</td>
                  <td className="mono">{money(Math.abs(x.sizeN) * x.mark)}</td>
                  <td className="mono">{fmt(x.entry, priceDp(x.entry))}</td>
                  <td className="mono">{fmt(x.mark, priceDp(x.mark))}</td>
                  <td className={`mono ${x.pnl >= 0 ? "up" : "down"}`}>{signedMoney(x.pnl)}</td>
                  <td className="mono">{x.liq ? fmt(x.liq, priceDp(x.liq)) : "—"}</td>
                  <td className="r"><button className="btn tiny" disabled={!!busy || !!snap.pending} onClick={() => closeOn(x)}>Close</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )))}
        {tab === "orders" && (needAcct ?? <Orders me={me!} k={k} snap={snap} size={positions.find(x => x.market.equals(k.market))?.size ?? 0n} send={send} busy={busy} />)}
        {tab === "shield" && (needAcct ?? <Shield me={me!} snap={snap} send={send} busy={busy} />)}
        {tab === "copy" && (needAcct ?? <Copy me={me!} snap={snap} send={send} busy={busy} />)}
        {tab === "record" && (needAcct ?? <Record me={me!} snap={snap} legMarkets={legMarkets} send={send} busy={busy} />)}
        {tab === "market" && (
          <div className="lean-stats">
            <Stat label="Market" value={`${sym} perpetual`} sub={`engine market ${m.marketId}`} />
            <Stat label="Margin" value={`${Number(m.imBps) / 100}% to open`} sub={`${Number(m.mmBps) / 100}% to keep`} />
            <Stat label="Trade fee" value={`${Number(m.tradeFeeBps) / 100}%`} sub={`liquidation fee ${Number(m.liqFeeBps) / 100}%`} />
            <Stat label="Open interest" value={`${qty(m.oiLong)} long`} sub={`${qty(m.oiShort)} short, at most ${qty(m.maxOi)}`} />
            <Stat label="Insurance" value={usd6(m.insurance)} />
            <Stat label="Largest price step" value={`${Number(m.maxMoveBps) / 100}%`} sub="per oracle update" />
          </div>
        )}
      </div>
    </>
  );
}

type P = { me: PublicKey; snap: Snap; send: Send; busy?: string };

function Account({ me, snap, legMarkets, record, send, busy }: P & { legMarkets: PublicKey[]; record: PublicKey[] }) {
  const [amt, setAmt] = useState("");
  const eq = snap.portfolio ? L.equity(snap.portfolio, snap.markets) : 0n;
  const mm = snap.portfolio ? L.maintenance(snap.portfolio, snap.markets) : 0n;
  const ata = getAssociatedTokenAddressSync(MINT, me);
  const free = snap.portfolio?.capital ?? 0n;
  const health = mm > 0n ? Number(eq) / Number(mm) : Infinity;
  return (
    <section className="card">
      <h2>Account</h2>
      <div className="lean-stats">
        <Stat label="Equity" value={usd6(eq)} sub={mm > 0n ? `keep above ${usd6(mm)} (${health === Infinity ? "" : `${fmt(health, 1)}×`})` : "no position"} />
        <Stat label="Free collateral" value={usd6(free)} />
        <Stat label="Wallet USDC" value={usd6(snap.walletUsdc)} />
      </div>
      <div className="lean-row">
        <input className="mono" inputMode="decimal" placeholder="USDC" value={amt} onChange={e => setAmt(e.target.value)} />
        <button className="btn primary" disabled={!!busy || !(Number(amt) > 0)} onClick={() => send(`Deposit ${amt} USDC`, [L.engineDeposit(DEX, MINT, L.traderPortfolio(DEX, me), me, ata, toE6(amt))])}>Deposit</button>
        <button className="btn" disabled={!!busy || !(Number(amt) > 0) || !!snap.pending} title={snap.pending ? "Wait for your request to fill" : ""}
          onClick={() => send(`Withdraw ${amt} USDC`, [L.withdraw(me, DEX, MINT, ata, toE6(amt), legMarkets, record)])}>Withdraw</button>
        <button className="btn quiet" disabled={!!busy || free === 0n} onClick={() => setAmt(String(Number(free) / E6))}>max</button>
      </div>
    </section>
  );
}

function Orders({ me, k, snap, size, send, busy }: P & { k: L.LeanVaultKeys; size: bigint }) {
  const [kind, setKind] = useState(L.ORDER_STOP);
  const [price, setPrice] = useState("");
  const [amt, setAmt] = useState("");
  const free = [...Array(ORDER_SLOTS).keys()].find(i => !snap.orders.some(o => o.index === i));
  const closing = kind === L.ORDER_STOP || kind === L.ORDER_TAKE;
  const place = () => {
    if (free === undefined) return;
    const s = closing ? 0n : toE6(amt);
    send(`${ORDER_NAMES[kind]} at $${price}`, [L.placeOrder(me, k, free, kind, s, toE6(price), { reduceOnly: closing })]);
  };
  return (
    <section className="card">
      <h2>Standing orders</h2>
      <p className="muted small">Stops and take-profits close the whole position when the mark crosses the price; a limit order buys (size +) or sells (size −) at that price or better.</p>
      <div className="lean-row">
        <select value={kind} onChange={e => setKind(Number(e.target.value))}>
          <option value={L.ORDER_STOP}>Stop</option><option value={L.ORDER_TAKE}>Take-profit</option><option value={L.ORDER_LIMIT}>Limit</option>
        </select>
        <input className="mono" inputMode="decimal" placeholder="price" value={price} onChange={e => setPrice(e.target.value)} />
        {!closing && <input className="mono" inputMode="decimal" placeholder="size (+ buy, − sell)" value={amt} onChange={e => setAmt(e.target.value)} />}
        <button className="btn primary" disabled={!!busy || !(Number(price) > 0) || free === undefined || (closing ? size === 0n : !Number(amt))} onClick={place}>Place</button>
      </div>
      {snap.orders.length > 0 && (
        <table className="tbl"><tbody>
          {snap.orders.map(o => (
            <tr key={o.index}>
              <td>{ORDER_NAMES[o.kind] ?? `kind ${o.kind}`}</td>
              <td className="r mono">{usd6(o.trigger)}</td>
              <td className="r mono">{o.size === 0n ? "whole position" : qty(o.size)}</td>
              <td className="muted small">{o.queuedId ? "triggered" : "waiting"}</td>
              <td className="r"><button className="btn quiet" disabled={!!busy || !!o.queuedId} onClick={() => send("Cancel order", [L.cancelOrder(me, L.orderAddress(k.vault, me, o.index))])}>cancel</button></td>
            </tr>
          ))}
        </tbody></table>
      )}
    </section>
  );
}

function Shield({ me, snap, send, busy }: P) {
  const [step, setStep] = useState("10");
  const [max, setMax] = useState("50");
  const ata = getAssociatedTokenAddressSync(MINT, me);
  const sh = snap.shield;
  return (
    <section className="card">
      <h2>Liquidation shield</h2>
      <p className="muted small">When your account nears liquidation, the keeper moves steps of your own wallet USDC into it — only into your account, never more than the total you allow.</p>
      {sh ? (
        <>
          <p className="small">On: steps of {usd6(sh.step)}, at most {usd6(sh.maxTotal)}, used {usd6(sh.used)}, acts within {sh.triggerBps / 100}% of the maintenance floor.</p>
          <button className="btn" disabled={!!busy} onClick={() => send("Remove shield", [L.removeShield(me, DEX), createRevokeInstruction(ata, me)])}>Remove</button>
        </>
      ) : (
        <div className="lean-row">
          <input className="mono" inputMode="decimal" placeholder="step USDC" value={step} onChange={e => setStep(e.target.value)} />
          <input className="mono" inputMode="decimal" placeholder="total USDC" value={max} onChange={e => setMax(e.target.value)} />
          <button className="btn primary" disabled={!!busy || !(Number(step) > 0) || !(Number(max) >= Number(step))}
            onClick={() => send("Set shield", [createApproveInstruction(ata, L.shieldAddress(DEX, me), me, toE6(max)), L.setShield(me, DEX, toE6(step), toE6(max), 2_000)])}>Turn on</button>
        </div>
      )}
    </section>
  );
}

function Copy({ me, snap, send, busy }: P) {
  const [leader, setLeader] = useState("");
  const [ratio, setRatio] = useState("100");
  const valid = (() => { try { return !new PublicKey(leader).equals(me); } catch { return false; } })();
  return (
    <section className="card">
      <h2>Copy a trader</h2>
      {snap.copy ? (
        <>
          <p className="small">Copying <span className="mono">{short(snap.copy.leader)}</span> at {snap.copy.ratioBps / 100}% of its leverage.</p>
          <button className="btn" disabled={!!busy} onClick={() => send("Stop copying", [L.stopCopy(me, DEX)])}>Stop</button>
        </>
      ) : (
        <>
          <p className="muted small">Your account follows the leader's leverage on this engine. Starting costs 10 {C.COIN} burned + 10 to the leader.</p>
          <div className="lean-row">
            <input className="mono" placeholder="leader wallet" value={leader} onChange={e => setLeader(e.target.value.trim())} />
            <input className="mono" inputMode="numeric" placeholder="%" value={ratio} onChange={e => setRatio(e.target.value)} style={{ width: "5em" }} />
            <button className="btn primary" disabled={!!busy || !valid || !(Number(ratio) > 0)}
              onClick={() => send("Copy trader", [L.setCopy(me, DEX, new PublicKey(leader), Math.round(Number(ratio) * 100))])}>Copy</button>
          </div>
        </>
      )}
    </section>
  );
}

function Record({ me, snap, legMarkets, send, busy }: P & { legMarkets: PublicKey[] }) {
  const s = snap.stats;
  return (
    <section className="card">
      <h2>Track record</h2>
      {s ? (
        <div className="lean-stats">
          <Stat label="Profit" value={usd6(s.pnl)} sub={`since ${new Date(s.startTime * 1000).toLocaleDateString()}`} />
          <Stat label="Trades" value={String(s.trades)} sub={`${s.daysUp} days up, ${s.daysDown} down`} />
          <Stat label="Worst drop" value={usd6(s.maxDrawdown)} />
          <Stat label="Paid in / out" value={`${usd6(s.deposited, 0)} / ${usd6(s.withdrawn, 0)}`} />
        </div>
      ) : (
        <>
          <p className="muted small">A public record of your trading profit. Only trading counts: money you put in, by any route, is booked as a deposit.</p>
          <button className="btn primary" disabled={!!busy || !!snap.pending} onClick={() => send("Open track record", [L.openStats(me, DEX, me, legMarkets)])}>Start my record</button>
        </>
      )}
    </section>
  );
}

/** One-click trading on the lean dex: a key kept in this browser (it cannot be exported) that the
 *  router lets queue trades for the wallet: at most $5,000 a trade, 200 trades a day, for a day.
 *  Closing is never limited; deposits, withdrawals and orders still need the wallet. The key pays
 *  each request's refundable deposit, so it holds a little XNT. */
function OneClick({ me, snap, send, busy }: P) {
  const XNT = LAMPORTS_PER_SOL;
  const on = async () => {
    const key = await createTradingKey(C.NETWORK, DEX, me);
    const top = Math.max(0, 2 * XNT - snap.keyLamports);
    await send("Turn on one-click trading", [
      ...(top > 0 ? [SystemProgram.transfer({ fromPubkey: me, toPubkey: key.publicKey, lamports: top })] : []),
      C.openSession(me, key.publicKey, Math.floor(Date.now() / 1000) + 86_400 - 60, 5_000n * 1_000_000n, 200, DEX, 100_000n * 1_000_000n, 50),
    ]);
  };
  const off = async () => {
    await send("Turn off one-click trading", [C.closeSession(me, me, DEX)]);
    await forgetTradingKey(C.NETWORK, DEX, me);
  };
  return snap.key ? (
    <p className="small lean-oneclick">
      One-click on until {new Date(snap.sessionExpires! * 1000).toLocaleTimeString()} · key holds {fmt(snap.keyLamports / XNT, 2)} {C.COIN}
      {snap.keyLamports < 0.5 * XNT && <> <button className="btn quiet" disabled={!!busy} onClick={() => send("Top up trading key", [SystemProgram.transfer({ fromPubkey: me, toPubkey: snap.key!.publicKey, lamports: 2 * XNT - snap.keyLamports })])}>top up</button></>}
      {" "}<button className="btn quiet" disabled={!!busy} onClick={off}>turn off</button>
    </p>
  ) : (
    <p className="small lean-oneclick muted">
      <button className="btn quiet" disabled={!!busy} onClick={on}>Turn on one-click trading</button> trades without a wallet popup for a day ($5,000 a trade at most; sends 2 {C.COIN} to the key for request deposits).
    </p>
  );
}

/** Providing liquidity: deposits into this market's vault, which takes the other side of every
 *  trade. Requests wait for the end of the vault's epoch (deposits and withdrawals all at one
 *  price, so nobody can time them), then are claimed: shares for a deposit, USDC for a withdrawal. */
function Liquidity({ me, symbol, k, snap, send, busy }: { me?: PublicKey; symbol: string; k: L.LeanVaultKeys; snap: Snap; send: Send; busy?: string }) {
  const [amt, setAmt] = useState("");
  const v = snap.vault, t = snap.ticket;
  const SH = 10 ** C.SHARE_DECIMALS;
  const price = snap.shareSupply > 0n ? Number(v.lastNav) / E6 / (Number(snap.shareSupply) / SH) : 1;
  const mine = (Number(snap.myShares) / SH) * price;
  const waiting = !!t && (t.deposit > 0n || t.withdraw > 0n);
  const claimable = waiting && t!.epoch < v.epoch;
  const slotsLeft = Number(v.epochStart + v.epochLen) - snap.slot;
  const shareAta = me ? getAssociatedTokenAddressSync(k.shareMint, me) : undefined;
  const shares = BigInt(Math.round(Number(amt) * SH));
  return (
    <section className="card">
      <h2>Provide liquidity · {symbol} vault</h2>
      <p className="muted small">The vault takes the other side of every trade on this market. It earns the spread, fees and funding, and loses when traders win.
        Deposits and withdrawals wait for the end of the vault's period and all go through at that period's price; then you claim.</p>
      <div className="lean-stats">
        <Stat label="Vault value" value={usd6(v.lastNav, 0)} sub={`period ${v.epoch}${slotsLeft > 0 ? `, about ${fmt(slotsLeft * 0.4 / 3600, 1)} h left` : ", ends at the next roll"}`} />
        <Stat label="Share price" value={`$${fmt(price, 4)}`} />
        {me && <Stat label="Yours" value={`$${fmt(mine, 2)}`} sub={`${fmt(Number(snap.myShares) / SH, 4)} shares`} />}
      </div>
      {!me ? <p className="small muted">Connect a wallet to deposit.</p> : (
        <>
          {waiting && (
            <p className="small">
              {t!.deposit > 0n ? `Deposit of ${usd6(t!.deposit)}` : `Withdrawal of ${fmt(Number(t!.withdraw) / SH, 4)} shares`}{" "}
              {claimable ? "is ready." : `waits for period ${t!.epoch} to end.`}{" "}
              {claimable && <button className="btn primary" disabled={!!busy} onClick={() => send("Claim", [
                createAssociatedTokenAccountIdempotentInstruction(me, shareAta!, me, k.shareMint),
                createAssociatedTokenAccountIdempotentInstruction(me, getAssociatedTokenAddressSync(MINT, me), me, MINT),
                C.claim(v, me, t!.epoch)])}>Claim</button>}
            </p>
          )}
          <div className="lean-row">
            <input className="mono" inputMode="decimal" placeholder="USDC or shares" value={amt} onChange={e => setAmt(e.target.value)} />
            <button className="btn primary" disabled={!!busy || !(Number(amt) > 0) || claimable} title={claimable ? "Claim first" : ""}
              onClick={() => send(`Deposit ${amt} USDC into the vault`, [C.requestDeposit(v, me, toE6(amt))])}>Deposit USDC</button>
            <button className="btn" disabled={!!busy || !(Number(amt) > 0) || claimable || shares > snap.myShares}
              onClick={() => send(`Withdraw ${amt} shares`, [
                createAssociatedTokenAccountIdempotentInstruction(me, shareAta!, me, k.shareMint),
                C.requestWithdraw(v, me, shares)])}>Withdraw shares</button>
            <button className="btn quiet" disabled={!!busy || snap.myShares === 0n} onClick={() => setAmt(String(Number(snap.myShares) / SH))}>all shares</button>
          </div>
        </>
      )}
    </section>
  );
}
