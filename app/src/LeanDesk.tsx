// The trade page on the lean v2 engine (the Trade tab wherever a network has lean markets: X1
// testnet and Solana devnet), the same desk as the v16 page: market bar; chart windows with the
// wallet's lines, followed traders' fills, notes and the liquidation heat; the widgets column; the
// ticket (market, limit, TP / SL, trailing stop, TWAP, grid; cross or isolated margin; a note to
// followers); the account; and tabs for positions in every account, open orders, the shield, copy
// trading, the track record and the market's rules. "Earn" is the market's vault.
// It reads the chain directly (the lean accounts are not in /api/state's copy).
import { useEffect, useMemo, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { Connection, LAMPORTS_PER_SOL, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { createApproveInstruction, createAssociatedTokenAccountIdempotentInstruction, createRevokeInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import bs58 from "bs58";
import * as C from "./chain";
import * as L from "./lean";
import * as S from "./social";
import { T } from "./theme";
import { Trade, useDayStats } from "./Chart";
import { Cell, Charts } from "./Desk";
import { CloseSlider } from "./PositionTools";
import { PULSE, PULSE_BOARD_MS, Trades, Who, Whale, marketFills } from "./Pulse";
import { marksFor, nameOf, useBoard, useMe, useNotes, usePictures } from "./Traders";
import { ColumnWidget, LiqLevel, LiqTable, LiquidationsView, Messages, TopTraders, VaultEvents, WidgetColumn, XFeed } from "./Widgets";
import { Icon, Send, Stat, ago, fmt, priceDp, short } from "./shared";
import { TradingKey, createTradingKey, forgetTradingKey, loadTradingKey } from "./tradingKey";
import { LEAN, LEAN_ASSET_BASE, noteLeanMarket } from "./leanConfig";

// (A network without lean markets shows a note instead of the desk: see below.)
const CFG = LEAN ?? { mint: PublicKey.default.toBase58(), dex: PublicKey.default.toBase58(), vaults: [] };
const DEX = new PublicKey(CFG.dex);
const MINT = new PublicKey(CFG.mint);
const ORDER_SLOTS = 8;
const E6 = 1e6;
const usd6 = (x: bigint, dp = 2) => `${x < 0n ? "-" : ""}$${fmt(Math.abs(Number(x)) / E6, dp)}`;
const qty = (x: bigint) => fmt(Number(x) / E6, 4).replace(/\.?0+$/, "") || "0";
const qtyN = (x: number) => fmt(Math.abs(x), 4).replace(/\.?0+$/, "") || "0";
const toE6 = (s: string) => BigInt(Math.round(Number(s || 0) * E6));
const abs = (x: bigint) => (x < 0n ? -x : x);
const pct = (x: number, dp = 2) => `${x >= 0 ? "+" : "−"}${fmt(Math.abs(x) * 100, dp)}%`;
const money = (x: number, dp = 2) => `$${fmt(x, dp)}`;
const signedMoney = (x: number) => `${x >= 0 ? "+" : "−"}$${fmt(Math.abs(x))}`;
const compact = (x: number) => (x >= 1e6 ? `$${fmt(x / 1e6, 2)}M` : x >= 1e3 ? `$${fmt(x / 1e3, 1)}k` : `$${fmt(x, 0)}`);
const ORDER_NAMES = ["Stop loss", "Take profit", "Trailing stop", "Limit", "TWAP", "Grid"];
const symbolOf = (market: PublicKey) => CFG.vaults.find(v => v.market === market.toBase58())?.symbol ?? short(market.toBase58());
const keysOf = (market: PublicKey) => { const v = CFG.vaults.find(z => z.market === market.toBase58()); return v ? L.leanVaultKeys(DEX, v.feed, market) : undefined; };
/** An isolated account is numbered by its market's engine id (one per market, as on v16). */
const isoSub = (m: L.LeanMarket) => Number(m.marketId);
const MARGIN_KEY = (sym: string) => `pv:lean-margin:${C.NETWORK}:${sym}`;

type Req = ReturnType<typeof L.decodeRequest>;
type OrderRow = ReturnType<typeof L.decodeOrder> & { acct: L.LeanAcct; address: PublicKey };
/** One of the wallet's accounts on the dex: the main one or an isolated one. */
type AcctSnap = { acct: L.LeanAcct; exists: boolean; portfolio?: L.LeanPortfolio; pending?: Req };
type Snap = {
  market: L.LeanMarket;
  /** Every lean market of the network (for equity, positions and the other charts). */
  markets: Map<string, L.LeanMarket>;
  /** The main account and one isolated account per market (`exists` false until opened). */
  accts: AcctSnap[];
  walletUsdc: bigint;
  /** Standing orders on this market, of the main account and of this market's isolated one. */
  orders: OrderRow[];
  /** Requests waiting in this market's book, everybody's. */
  queue: { address: PublicKey; r: Req }[];
  shield?: ReturnType<typeof L.decodeShield>;
  copy?: ReturnType<typeof L.decodeCopy>;
  stats?: ReturnType<typeof L.decodeStats>;
  hasRecord: boolean;
  /** What a trade or withdrawal of a main account with a record names. */
  record: PublicKey[];
  /** One-click trading: the browser's key for this dex, when the router's session approves it. */
  key?: TradingKey;
  keyLamports: number;
  sessionExpires?: number;
  /** The market's vault, as a depositor sees it. */
  vault: C.Vault;
  /** The vault's own position, and the router's risk dial: how much it takes now (`L.vaultRoom`). */
  vaultHeld: bigint;
  /** Its money on the engine now (`L.vaultRoom`). */
  vaultEquity: bigint;
  dial: number;
  shareSupply: bigint;
  myShares: bigint;
  ticket?: C.Ticket;
  slot: number;
};
const mainOf = (s: Snap) => s.accts[0];
/** Every one of these markets has a price new enough for an instant trade (router lean_core.rs). */
const pricesCurrent = (s: Snap, at: PublicKey[]) => at.every(x => { const m = s.markets.get(x.toBase58()); return !!m && L.priceCurrent(m, BigInt(s.slot)); });

async function readAll(conn: Connection, k: L.LeanVaultKeys, me?: PublicKey): Promise<Snap> {
  const all = CFG.vaults.map(v => new PublicKey(v.market));
  const res = await conn.getMultipleAccountsInfoAndContext([k.vault, k.shareMint, k.book, k.lp, ...all], "confirmed");
  const got = res.value.map(L.made);
  // (The reporters' seats, for a price this page sets itself: a withdrawal at an old price.)
  await C.loadReporterSet(conn).catch(() => {});
  const vault = C.decodeVault(k.vault, got[0]!.data);
  const shareSupply = Buffer.from(got[1]!.data).readBigUInt64LE(36);
  const book = got[2] ? L.decodeBook(got[2].data) : undefined;
  const markets = new Map<string, L.LeanMarket>();
  all.forEach((m, i) => { const x = got[4 + i]; if (x) { const d = L.decodeMarket(x.data); markets.set(m.toBase58(), d); noteLeanMarket(d.marketId, symbolOf(m)); } });
  const market = markets.get(k.market.toBase58())!;
  const reqs = book?.entries.length ? (await conn.getMultipleAccountsInfo(book.entries.map(e => e.request), "confirmed")).map(L.made) : [];
  const queue = (book?.entries ?? []).flatMap((e, i) => { const a = reqs[i]; if (!a) return []; const r = L.decodeRequest(a.data); return r.kind === 1 ? [] : [{ address: e.request, r }]; });
  const lp = got[3] ? L.decodePortfolio(got[3].data) : undefined;
  const lpLeg = lp?.legs.find(l => l.market.equals(k.market));
  const vaultEquity = lp ? lp.capital + lp.totalLockedMm + (lpLeg ? L.legPnl(lpLeg, market) : 0n) : 0n;
  const vaultHeld = lpLeg ? L.legSize(lpLeg, market) : 0n;
  const dial = C.riskDial(got[2] ? C.decodeBook(new Uint8Array(got[2].data)).priceDial : 1, C.tierOfFeed(k.feedHex), Math.floor(Date.now() / 1000)).dial;
  const base = { vaultHeld, vaultEquity, dial, market, markets, vault, shareSupply, myShares: 0n, slot: res.context.slot, queue };
  if (!me) return { ...base, accts: [{ acct: L.mainAcct(DEX, PublicKey.default), exists: false }], walletUsdc: 0n, orders: [], hasRecord: false, record: [], keyLamports: 0 };
  const accts = [L.mainAcct(DEX, me), ...[...markets.values()].map(isoSub).filter(n => n >= 1 && n <= 255).map(n => L.isoAcct(DEX, me, n))];
  const isoHere = accts.find(a => a.sub === isoSub(market));
  const orderOwners = [accts[0], ...(isoHere ? [isoHere] : [])];
  const head = [getAssociatedTokenAddressSync(MINT, me), L.shieldAddress(DEX, me), L.copyAddress(DEX, me), L.statsAddress(DEX, me), L.snapAddress(DEX, me),
    L.ticketAddress(k.vault, me), getAssociatedTokenAddressSync(k.shareMint, me)];
  const per = accts.flatMap(a => [a.trader, a.portfolio, L.requestAddress(k.vault, a.owner, false)]);
  const ords = orderOwners.flatMap(a => Array.from({ length: ORDER_SLOTS }, (_, i) => L.orderAddress(k.vault, a.owner, i)));
  const x = (await conn.getMultipleAccountsInfo([...head, ...per, ...ords], "confirmed")).map(L.made);
  const [tok, sh, cp, st, sn, tk, shr] = x.slice(0, head.length);
  const accSnaps: AcctSnap[] = accts.map((acct, i) => {
    const [t, p, r] = x.slice(head.length + 3 * i, head.length + 3 * i + 3);
    return { acct, exists: !!t, portfolio: p ? L.decodePortfolio(p.data) : undefined, pending: r ? L.decodeRequest(r.data) : undefined };
  });
  const orders: OrderRow[] = [];
  x.slice(head.length + per.length).forEach((a, i) => { if (a) orders.push({ ...L.decodeOrder(a.data), acct: orderOwners[Math.floor(i / ORDER_SLOTS)], address: ords[i] }); });
  // A leg on a market not in this network's list (an older one): read it so equity is whole.
  const extra = [...new Set(accSnaps.flatMap(a => a.portfolio?.legs ?? []).map(l => l.market.toBase58()))].filter(m => !markets.has(m)).map(m => new PublicKey(m));
  if (extra.length) (await conn.getMultipleAccountsInfo(extra, "confirmed")).forEach((a, i) => { if (L.made(a)) markets.set(extra[i].toBase58(), L.decodeMarket(a!.data)); });
  const key = (await loadTradingKey(C.NETWORK, DEX, me)) ?? undefined;
  const [sa, ka] = await conn.getMultipleAccountsInfo([L.sessionAddress(DEX, me), ...(key ? [key.publicKey] : [])], "confirmed");
  const session = C.decodeSession(L.made(sa) ? new Uint8Array(sa!.data) : null);
  const approved = !!key && !!session && session.key.equals(key.publicKey) && session.expires > Date.now() / 1000 + 30;
  return {
    ...base,
    accts: accSnaps,
    walletUsdc: tok && tok.data.length >= 72 ? Buffer.from(tok.data).readBigUInt64LE(64) : 0n,
    orders,
    shield: sh ? L.decodeShield(sh.data) : undefined,
    copy: cp ? L.decodeCopy(cp.data) : undefined,
    stats: st ? L.decodeStats(Buffer.from(st.data)) : undefined,
    hasRecord: !!sn,
    record: sn ? L.recordWith(DEX, me, sn.data, accSnaps[0].portfolio?.legs.map(l => l.market) ?? []) : [],
    ticket: tk ? C.decodeTicket(tk.data) : undefined,
    myShares: shr && shr.data.length >= 72 ? Buffer.from(shr.data).readBigUInt64LE(64) : 0n,
    key: approved ? key : undefined,
    keyLamports: ka?.lamports ?? 0,
    sessionExpires: approved ? session!.expires : undefined,
  };
}

/** One position: size, entry, mark, open PnL and the estimated liquidation price (only this
 *  market's price moving, the account's other legs held still). */
type Pos = { acct: L.LeanAcct; market: PublicKey; sym: string; size: bigint; sizeN: number; mark: number; entry: number; pnl: number; liq?: number };
function legsOf(p: L.LeanPortfolio, markets: Map<string, L.LeanMarket>, acct: L.LeanAcct): Pos[] {
  let eq: number, mmAll: number;
  try { eq = Number(L.equity(p, markets)) / E6; mmAll = Number(L.maintenance(p, markets)) / E6; } catch { return []; }
  const out: Pos[] = [];
  for (const l of p.legs) {
    const m = markets.get(l.market.toBase58());
    if (!m) continue;
    const size = L.legSize(l, m);
    if (size === 0n) continue;
    const sizeN = Number(size) / E6, mark = Number(m.mark) / E6, pnl = Number(L.legPnl(l, m)) / E6;
    // eq + size (p − mark) = mm_other + |size| p mm.
    const mmr = Number(m.mmBps) / 10_000, den = sizeN - Math.abs(sizeN) * mmr;
    const liq = den !== 0 ? (mmAll - Math.abs(sizeN) * mark * mmr - eq + sizeN * mark) / den : undefined;
    out.push({ acct, market: l.market, sym: symbolOf(l.market), size, sizeN, mark, entry: mark - pnl / sizeN, pnl, liq: liq && liq > 0 ? liq : undefined });
  }
  return out;
}
const positionsOf = (snap: Snap) => snap.accts.flatMap(a => (a.portfolio ? legsOf(a.portfolio, snap.markets, a.acct) : []));
/** Free margin of an account: equity less what its positions need at the opening rate. */
function freeOf(p: L.LeanPortfolio | undefined, markets: Map<string, L.LeanMarket>) {
  if (!p) return 0;
  let eq: number;
  try { eq = Number(L.equity(p, markets)) / E6; } catch { return 0; }
  const used = p.legs.reduce((t, l) => { const m = markets.get(l.market.toBase58()); return m ? t + Math.abs(Number(L.legSize(l, m)) / E6) * Number(m.mark) / E6 * Number(m.imBps) / 10_000 : t; }, 0);
  return Math.max(0, eq - used);
}

/** Everybody's lean accounts on the dex (every 45 s): where each position on `market` would be
 *  liquidated (the chart's heat, the liquidation map and widgets) and the standing orders on its
 *  vault (the TWAP widget). */
function useLeanBoard(conn: Connection, k: L.LeanVaultKeys, markets: Map<string, L.LeanMarket> | undefined) {
  const [levels, setLevels] = useState<LiqLevel[]>();
  const [twaps, setTwaps] = useState<ReturnType<typeof L.decodeOrder>[]>();
  const mk = useRef(markets);
  mk.current = markets;
  useEffect(() => {
    let live = true;
    setLevels(undefined); setTwaps(undefined);
    const own = new Set(CFG.vaults.flatMap(v => { const kk = L.leanVaultKeys(DEX, v.feed, new PublicKey(v.market)); return [kk.lp.toBase58(), kk.liq.toBase58()]; }));
    const load = async () => {
      const ms = mk.current;
      if (!ms) return;
      try {
        const accs = await conn.getProgramAccounts(L.LEAN_PROGRAM, { filters: [{ dataSize: L.PORTFOLIO_LEN }, { memcmp: { offset: L.PORTFOLIO_DEX_AT, bytes: DEX.toBase58() } }] });
        const pfls = accs.filter(a => !own.has(a.pubkey.toBase58())).map(a => L.decodePortfolio(a.account.data)).filter(p => p.legs.some(l => l.market.equals(k.market)));
        // The portfolio's owner is the router account; its wallet is in that account (from byte 40).
        const owners = pfls.map(p => p.owner);
        const ta: (Uint8Array | undefined)[] = [];
        for (let i = 0; i < owners.length; i += 100) ta.push(...(await conn.getMultipleAccountsInfo(owners.slice(i, i + 100))).map(a => (a ? new Uint8Array(a.data) : undefined)));
        const m = ms.get(k.market.toBase58());
        const price = m ? Number(m.mark) / E6 : 0;
        const out: LiqLevel[] = [];
        pfls.forEach((p, i) => {
          const wallet = ta[i] && ta[i]!.length >= 72 ? new PublicKey(ta[i]!.slice(40, 72)).toBase58() : p.owner.toBase58();
          let eq = 0, mm = 0, notional = 0;
          try { eq = Number(L.equity(p, ms)) / E6; mm = Number(L.maintenance(p, ms)) / E6; } catch { return; }
          for (const l of p.legs) { const mm2 = ms.get(l.market.toBase58()); if (mm2) notional += Math.abs(Number(L.legSize(l, mm2)) / E6) * Number(mm2.mark) / E6; }
          const pos = legsOf(p, ms, L.mainAcct(DEX, PublicKey.default)).find(x => x.market.equals(k.market));
          if (!pos?.liq) return;
          out.push({ wallet, size: pos.sizeN, value: Math.abs(pos.sizeN) * price, liq: pos.liq, dist: pos.sizeN > 0 ? (price - pos.liq) / price : (pos.liq - price) / price,
            equity: eq, leverage: eq > 0 ? notional / eq : 0, now: eq < mm });
        });
        const ords = await conn.getProgramAccounts(L.ROUTER_PROGRAM, { filters: [{ memcmp: { offset: 0, bytes: bs58.encode(L.ORDER_MAGIC) } }, { memcmp: { offset: 8, bytes: k.vault.toBase58() } }] });
        if (live) { setLevels(out.sort((a, b) => a.dist - b.dist)); setTwaps(ords.map(o => L.decodeOrder(o.account.data)).filter(o => o.kind === L.ORDER_TWAP)); }
      } catch { /* a refused scan: keep what is shown */ }
    };
    const first = setTimeout(load, 300);
    const id = setInterval(() => document.hidden || load(), 45_000);
    return () => { live = false; clearTimeout(first); clearInterval(id); };
  }, [conn, k.market.toBase58(), !!markets]);
  return { levels, twaps };
}

export default function LeanDesk({ route, send, busy, tick, go }: { route: string[]; send: Send; busy?: string; tick: number; go: (to: string) => void }) {
  const { connection } = useConnection();
  const { publicKey: me } = useWallet();
  // #/lean/BTC, or the last one chosen, or the first.
  const want = route[0] === "lean" || route[0] === "trade" ? route[1]?.toUpperCase() : undefined;
  const saved = (() => { try { return localStorage.getItem("percolator-lean-symbol") ?? undefined; } catch { return undefined; } })();
  const entry = CFG.vaults.find(v => v.symbol === want) ?? CFG.vaults.find(v => v.symbol === saved) ?? CFG.vaults[0];
  useEffect(() => { if (entry) try { localStorage.setItem("percolator-lean-symbol", entry.symbol); } catch { /* storage unavailable */ } }, [entry?.symbol]);
  const k = useMemo(() => entry && L.leanVaultKeys(DEX, entry.feed, new PublicKey(entry.market)), [entry?.feed, entry?.market]);
  const [snap, setSnap] = useState<Snap>();
  const [err, setErr] = useState<string>();
  const [poll, setPoll] = useState(0);
  const [panel, setPanel] = useState<"trade" | "earn">("trade");
  // A stop the size calculator asked for with a queued trade: set once the trade fills.
  const [stopAfter, setStopAfter] = useState<{ market: string; trigger: bigint; until: number }>();
  const [wgHidden, setWgHidden] = useState(() => { try { return localStorage.getItem("pv:widgets-hidden") !== "0"; } catch { return true; } });
  const hideWidgets = (on: boolean) => { setWgHidden(on); try { localStorage.setItem("pv:widgets-hidden", on ? "1" : "0"); } catch { /* storage unavailable */ } };
  const [vol, setVol] = useState<Record<string, { volume: number; trades: number }>>();
  const symbols = useMemo(() => CFG.vaults.map(v => v.symbol), []);
  const day = useDayStats(symbols);
  const { board } = useBoard(tick, Object.values(PULSE).some(Boolean) ? PULSE_BOARD_MS : undefined);
  const meRow = useMe(board, tick);
  const pictures = usePictures();
  useEffect(() => { fetch(`/api/volume?network=${C.NETWORK}`).then(r => r.json()).then(j => setVol(j.lean)).catch(() => {}); }, []);
  useEffect(() => { const t = setInterval(() => document.hidden || setPoll(p => p + 1), 2_000); return () => clearInterval(t); }, []);
  useEffect(() => { setSnap(undefined); }, [k?.market.toBase58()]);
  useEffect(() => {
    if (!k) return;
    let live = true;
    readAll(connection, k, me ?? undefined).then(s => { if (live) { setSnap(s); setErr(undefined); } }).catch(e => live && setErr(String(e?.message ?? e)));
    return () => { live = false; };
  }, [connection, k, me?.toBase58(), tick, poll]);
  const { levels, twaps } = useLeanBoard(connection, k ?? L.leanVaultKeys(DEX, "00", PublicKey.default), snap?.markets);
  const asset = snap ? LEAN_ASSET_BASE + Number(snap.market.marketId) : -1;
  // Followed traders and the one copied (on this engine): their fills (and notes) on the chart;
  // the wallet's own notes too.
  const self = me?.toBase58();
  const copied = snap?.copy?.leader.toBase58();
  const leaders = useMemo(() => [...new Set([...meRow.following, ...(copied ? [copied] : [])])].sort(), [meRow, copied]);
  const noteWallets = useMemo(() => (self && !leaders.includes(self) ? [...leaders, self] : leaders), [leaders.join(","), self]);
  const notes = useNotes(noteWallets, tick);
  const marks = useMemo(() => [...marksFor(board, leaders, asset, notes, copied), ...(self && !leaders.includes(self) ? marksFor(board, [self], asset, notes).filter(m => m.note) : [])].sort((a, b) => a.time - b.time),
    [board, leaders.join(","), asset, pictures, notes, copied, self]);
  const chainFills = useLeanFills();
  const symNow = entry?.symbol;
  // The tape: fills read from the chain (everybody's); the track records' fills until they load.
  const tape = useMemo((): Whale[] => !chainFills ? marketFills(board, asset)
    : chainFills.filter(f => f.symbol === symNow).map(f => {
      const profile = board?.profiles.get(f.wallet);
      return { key: f.sig + f.size, wallet: f.wallet, time: f.time, price: f.price, size: f.size, value: Math.abs(f.size * f.price), name: nameOf(f.wallet, profile), bot: false };
    }), [chainFills, board, asset, symNow]);
  const mine = useMemo((): Trade[] => {
    if (!self) return [];
    if (chainFills) return chainFills.filter(f => f.symbol === symNow && f.wallet === self).map(f => ({ key: f.sig + f.size, time: f.time, price: f.price, size: f.size }));
    return (board?.rows.find(r => r.wallet === self)?.stats?.fills ?? []).filter(f => f.asset === asset).map(f => ({ key: `r:${f.time}:${f.size}`, time: f.time, price: f.price, size: f.size }));
  }, [board, self, asset, chainFills, symNow]);

  useEffect(() => {
    if (!stopAfter || !snap || !me || !k || busy) return;
    if (Date.now() > stopAfter.until) { setStopAfter(undefined); return; }
    const main = mainOf(snap), mk = snap.markets.get(stopAfter.market);
    const leg = main.portfolio?.legs.find(l => l.market.toBase58() === stopAfter.market);
    if (main.pending || !leg || !mk || L.legSize(leg, mk) === 0n || stopAfter.market !== k.market.toBase58()) return;
    const slot = [...Array(ORDER_SLOTS).keys()].find(i => !snap.orders.some(o => o.acct.sub === 0 && o.index === i));
    const t = stopAfter.trigger;
    setStopAfter(undefined);
    if (slot !== undefined) send(`Stop loss at $${fmt(Number(t) / E6, priceDp(Number(t) / E6))}`, [L.placeOrder(me, k, slot, L.ORDER_STOP, 0n, t)]);
  }, [stopAfter, snap, busy]);

  if (!LEAN || !entry || !k) return <div className="desk-msg">No lean markets on this network yet: switch the network at the top right.</div>;
  if (!snap) return <div className="desk-msg">{err ? `Could not read the market: ${err}` : "Loading market…"}</div>;

  const sym = entry.symbol;
  const mark = Number(snap.market.mark) / E6;
  const positions = positionsOf(snap);
  const legMarkets = mainOf(snap).portfolio?.legs.map(l => l.market) ?? [];
  const record = snap.record;
  const priceOf = (s: string) => { const v = CFG.vaults.find(x => x.symbol === s); const m = v && snap.markets.get(v.market); return m ? Number(m.mark) / E6 : 0; };
  const posLine = (x: Pos) => ({ price: x.entry, title: `${x.pnl > 0 ? "▲" : x.pnl < 0 ? "▼" : "•"} ${x.sym}${x.acct.sub ? " ISO" : ""} ${x.size > 0n ? "LONG" : "SHORT"} ${qty(abs(x.size))} · ${signedMoney(x.pnl)}`, color: T.blue });
  const hereAll = positions.filter(x => x.market.equals(k.market));
  const lines = [
    ...hereAll.map(posLine),
    ...hereAll.flatMap(x => (x.liq ? [{ price: x.liq, title: x.acct.sub ? "Liq. (iso)" : "Liq.", color: T.orange }] : [])),
    ...snap.orders.filter(o => o.kind !== L.ORDER_TWAP && o.trigger > 0n).map(o => o.kind === L.ORDER_TRAIL
      ? { price: Number(o.peak) / E6 * (1 - o.side * Number(o.trigger) / 10_000), title: "Trail", color: T.purple }
      : { price: Number(o.trigger) / E6, title: o.kind === L.ORDER_STOP ? "SL" : o.kind === L.ORDER_TAKE ? "TP" : o.kind === L.ORDER_GRID ? "Grid" : o.size > 0n ? "Buy" : "Sell",
          color: o.kind === L.ORDER_STOP ? T.red : o.kind === L.ORDER_TAKE ? T.green : T.textSecondary }),
  ];
  const linesOf = (s: string) => positions.filter(x => x.sym === s).map(posLine);
  const heat = levels?.map(x => ({ price: x.liq, value: x.value }));
  // The chart windows' "Trade" buttons and the market picker lead to this desk.
  const goLean = (to: string) => go(to.replace(/^\/trade\//, "/lean/"));

  const widgets: ColumnWidget[] = [
    { id: "crowd", accent: "#2BD67B", title: "Long / short", about: "How traders lean on this market", render: () => <LeanCrowd levels={levels} /> },
    { id: "queue", accent: "#8B9BB4", title: "Queue", about: "Trades waiting a few seconds for their price", render: () => <LeanQueue snap={snap} sym={sym} board={board} go={goLean} filled={tape} /> },
    { id: "trades", accent: "#5AA9FF", title: "Trades", about: "Every fill on this market, newest first (read from the chain)", render: big => <Trades fills={tape} board={board} sym={sym} go={goLean} limit={big ? 300 : 40} /> },
    { id: "liqs", accent: "#FF8A1E", title: "Liquidations", about: "Where open positions would be liquidated, by price", render: big => (levels ? <LiquidationsView sym={sym} price={mark} levels={levels} board={board} big={big} /> : <div className="quiet">Loading…</div>) },
    { id: "positions", accent: "#F0B90B", title: "Open positions", about: "The largest positions on this market, with their liquidation prices", render: () => (!levels || !board ? <div className="quiet">Loading…</div> : !levels.length ? <div className="quiet">Nobody holds a position on {sym}.</div>
      : <LiqTable levels={[...levels].sort((a, b) => b.value - a.value)} board={board} dp={priceDp(mark)} sym={sym} />) },
    { id: "twaps", accent: "#B98CFF", title: "TWAPs", about: "Large orders being traded in slices, by anyone", render: () => <LeanTwaps twaps={twaps} sym={sym} board={board} go={goLean} /> },
    { id: "top", accent: "#FFD614", title: "Top traders", about: "Most profit across all markets", render: big => <TopTraders board={board} go={goLean} big={big} /> },
    { id: "chat", accent: "#4FD1C5", title: "Messages", about: "What traders post about this market (public, on chain)", render: big => <Messages sym={sym} board={board} send={send} busy={busy} big={big} /> },
    { id: "x", accent: "#E7E9EA", title: "X FEED", about: "Latest posts from big, reputable crypto accounts on X", render: big => <XFeed sym={sym} big={big} /> },
    { id: "calc", accent: "#FF6670", title: "Position size calculator", about: "How big a trade to make for the risk you choose", render: () => <LeanSizeCalc me={me ?? undefined} k={k} sym={sym} snap={snap} record={record} send={send} busy={busy} afterFill={t => setStopAfter({ market: k.market.toBase58(), trigger: t, until: Date.now() + 180_000 })} /> },
    { id: "vault", accent: "#7C8CF8", title: "Vault events", about: "Deposits, withdrawals and the vault's own trades", render: () => <VaultEvents vault={snap.vault} tick={tick} /> },
  ];

  return (
    <main className={`desk lean-engine${wgHidden ? " nowg" : ""}`}>
      <LeanBar sym={sym} snap={snap} day={day} vol={vol} go={goLean} showWidgets={wgHidden ? () => hideWidgets(false) : undefined} />
      <section className="desk-chart panel">
        <Charts sym={sym} price={mark} lines={lines} linesOf={linesOf} symbols={symbols} priceOf={priceOf} heat={heat} marks={marks} mine={mine} whales={PULSE.whales ? tape : undefined}
          compare={me ? positions.map(x => ({ sym: x.sym, long: x.size > 0n })) : undefined} go={goLean} />
      </section>
      {!wgHidden && <section className="desk-book panel"><WidgetColumn widgets={widgets} symbol={sym} onHide={() => hideWidgets(true)} storeKey="pv:lean-widgets" defaults={["crowd", "queue", "trades"]} /></section>}
      <section className="desk-ticket panel">
        <div className="ptabs">
          <button className={panel === "trade" ? "on" : ""} onClick={() => setPanel("trade")}>Trade</button>
          <button className={panel === "earn" ? "on" : ""} onClick={() => setPanel("earn")}>Earn</button>
        </div>
        {panel === "trade"
          ? <DeskTicket key={sym} me={me ?? undefined} k={k} sym={sym} snap={snap} positions={positions} record={record} send={send} busy={busy} />
          : <div className="earn lean-panels"><Liquidity me={me ?? undefined} symbol={sym} k={k} snap={snap} send={send} busy={busy} /></div>}
        <button className="portfolio-btn" onClick={() => go("/portfolio")} title="Your positions, results and trading statistics across every market">
          <span>Portfolio</span><b aria-hidden>→</b>
        </button>
        {me && mainOf(snap).exists && <div className="ticket-acct lean-panels"><Account me={me} snap={snap} record={record} send={send} busy={busy} /></div>}
      </section>
      <section className="desk-bottom panel">
        <Bottom me={me ?? undefined} k={k} sym={sym} snap={snap} positions={positions} record={record} send={send} busy={busy} go={goLean} />
      </section>
    </main>
  );
}

/** The market bar: the picker (every lean market), the price, the day's change, volume, open
 *  interest, the vault and the margin rules. */
function LeanBar({ sym, snap, day, vol, go, showWidgets }: { sym: string; snap: Snap; day: Record<string, { last: number; change: number; high: number; low: number }>; vol?: Record<string, { volume: number; trades: number }>; go: (to: string) => void; showWidgets?: () => void }) {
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
      {showWidgets && <button className="wg-show" onClick={showWidgets} title="Bring back the widgets column">
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden><path d="M6 1.5v9M1.5 6h9" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>Widgets
      </button>}
    </header>
  );
}

type Mode = "market" | "limit" | "protect" | "trail" | "twap" | "grid";
const MODES: [Mode, string][] = [["market", "Market"], ["limit", "Limit"], ["protect", "TP / SL"], ["trail", "Trail"], ["twap", "TWAP"], ["grid", "Grid"]];

/** The order ticket. Cross margin trades from the main account; isolated from this market's own
 *  account, which the order's margin moves into from the wallet (opened on the first trade). */
function DeskTicket({ me, k, sym, snap, positions, record, send, busy }: { me?: PublicKey; k: L.LeanVaultKeys; sym: string; snap: Snap; positions: Pos[]; record: PublicKey[]; send: Send; busy?: string }) {
  const m = snap.market, price = Number(m.mark) / E6, dp = priceDp(price);
  const [margin, setMarginState] = useState<"cross" | "isolated">(() => { try { return localStorage.getItem(MARGIN_KEY(sym)) === "isolated" ? "isolated" : "cross"; } catch { return "cross"; } });
  const setMargin = (x: "cross" | "isolated") => { setMarginState(x); try { localStorage.setItem(MARGIN_KEY(sym), x); } catch { /* storage unavailable */ } };
  const iso = margin === "isolated";
  const a = (iso ? snap.accts.find(z => z.acct.sub === isoSub(m)) : mainOf(snap)) ?? mainOf(snap);
  const [mode, setMode] = useState<Mode>("market");
  const [side, setSide] = useState<1n | -1n>(1n);
  const [text, setText] = useState("");
  const [unit, setUnit] = useState<"coin" | "usd">("coin");
  const [limit, setLimit] = useState("");
  const [tp, setTp] = useState("");
  const [sl, setSl] = useState("");
  const [trail, setTrail] = useState("2");
  const [slices, setSlices] = useState("10");
  const [every, setEvery] = useState("60");
  const [step, setStep] = useState("");
  const [turns, setTurns] = useState("0");
  const [note, setNote] = useState("");
  const [closePct, setClosePct] = useState(100);
  const here = positions.find(x => x.market.equals(k.market) && x.acct.sub === a.acct.sub);
  const held = here?.size ?? 0n, heldN = Number(held) / E6;
  const typed = Number(text) || 0;
  const coins = unit === "coin" ? typed : price > 0 ? typed / price : 0;
  const want = BigInt(Math.round(coins * E6));
  const atPrice = (mode === "limit" || mode === "grid") && Number(limit) > 0 ? Number(limit) : price;
  const notional = coins * atPrice;
  const im = Number(m.imBps) / 10_000, fee = Number(m.tradeFeeBps) / 10_000;
  const free = freeOf(a.portfolio, snap.markets);
  const walletN = Number(snap.walletUsdc) / E6;
  const after = heldN + Number(side) * coins;
  const reduces = held !== 0n && Math.sign(heldN) !== Number(side) && Math.abs(after) <= Math.abs(heldN) + 1e-12;
  const needs = reduces || mode === "protect" || mode === "trail" ? 0 : notional * (im + fee);
  // Isolated: what the order needs beyond what the account holds comes from the wallet with it.
  const topUp = iso && needs > free ? Math.ceil((needs - free) * 1.02 * 100) / 100 : 0;
  const maxCoins = price > 0 && im > 0 ? (iso ? free + walletN : free) / (price * (im + fee)) : 0;
  // What the vault takes on this side now: a queued trade over it is cut to it (a maker's quote
  // may still take the whole of it at once).
  const room = Number(L.vaultRoom(snap.vault, snap.vaultHeld, m.mark, snap.dial, side > 0n, reduces, snap.vaultEquity)) / E6;
  const best = Math.min(maxCoins, room);
  const each = mode === "twap" ? coins / Math.max(1, Math.round(Number(slices))) : coins;
  const over = mode !== "protect" && mode !== "trail" && want > 0n && each > room + 1e-9;
  const setShare = (f: number) => {
    const c = reduces ? Math.abs(heldN) * f : best * f;
    setText(c > 0 ? String(unit === "coin" ? +c.toFixed(6) : +(c * price).toFixed(2)) : "");
  };
  const others = (a.portfolio?.legs ?? []).map(l => l.market).filter(x => !x.equals(k.market));
  const noted = note.trim() && me ? [S.tradeNote(me, note)] : [];
  /** The isolated account opened and topped up, when this order needs it (signed by the wallet). */
  const prep = (): TransactionInstruction[] => !iso || !me ? [] : [
    ...(!a.exists ? [L.openAccount(me, DEX, a.acct.sub)] : []),
    ...(topUp > 0 ? [L.engineDeposit(DEX, MINT, a.acct.portfolio, me, getAssociatedTokenAddressSync(MINT, me), BigInt(Math.round(topUp * E6)))] : []),
  ];
  // A trade: a maker's quote first, on either account (filled at once at the quoted price), else
  // the queue (filled at the next median, a few seconds). The browser's trading key signs when it
  // can (nothing for the wallet to add: no note, no isolated top-up).
  const req = async (s: bigint, reduce: boolean, label: string) => {
    if (!me) return;
    const pre = prep();
    const byKey = !!snap.key && !pre.length && !noted.length;
    const done = (sig: unknown) => { if (sig) setNote(""); return sig; };
    // (A queued trade puts down a deposit, 0.1% of its value in coin: when the trading key cannot
    // cover it, the wallet signs that one trade.)
    const queueCoins = Number(C.expiryDeposit(s, BigInt(Math.round(price * E6)))) + C.ROUTER_BOND_LAMPORTS + 0.03 * LAMPORTS_PER_SOL;
    const queue = async () => done(byKey && snap.keyLamports >= queueCoins
      ? await send(label, [L.requestAs(snap.key!.publicKey, me, k, s, reduce, others, a.acct)], { key: snap.key })
      : await send(label, [...pre, L.request(me, k, s, reduce, others, a.acct), ...noted])) as string | undefined;
    // (An old price takes no quote; the queue brings a new one itself. A quote that runs out
    // before the trade arrives goes to the queue too: it fills at the next price.)
    if (pricesCurrent(snap, [k.market, ...others])) {
      const q = await fetch(`/api/quote?network=${C.NETWORK}&lean=${k.market.toBase58()}&trader=${a.acct.trader.toBase58()}&size=${s}&life=${byKey ? 10 : 40}`)
        .then(r => (r.ok ? r.json() : undefined)).catch(() => undefined) as L.LeanQuote | undefined;
      if (q?.signature) return done(await send(`${label} at $${fmt(Number(q.price) / E6, 2)} (instant)`, [...pre, ...L.takeQuote(byKey ? snap.key!.publicKey : me, me, DEX, q, others, a.acct.sub ? [] : record, a.acct), ...noted], { key: byKey ? snap.key : undefined, expired: queue }));
    }
    return queue();
  };
  const slotsFree = (n = 1) => [...Array(ORDER_SLOTS).keys()].filter(i => !snap.orders.some(o => o.acct.sub === a.acct.sub && o.index === i)).slice(0, n);
  const place = (label: string, list: { kind: number; size: bigint; trigger: bigint; o?: Parameters<typeof L.placeOrder>[6] }[]) => {
    if (!me) return;
    const idx = slotsFree(list.length);
    if (idx.length < list.length) return;
    return send(label, [...prep(), ...list.map((x, i) => L.placeOrder(me, k, idx[i], x.kind, x.size, x.trigger, x.o ?? {}, a.acct))]);
  };
  const tw = { n: Math.round(Number(slices)), secs: Math.round(Number(every)) };
  const blocker = !me || !mainOf(snap).exists ? "" : a.pending ? "Waiting for your request to fill" : slotsFree().length === 0 && mode !== "market" ? "Every order slot of this account is in use: cancel one first"
    : mode === "protect" ? (held === 0n ? "No position to protect" : !(Number(tp) > 0) && !(Number(sl) > 0) ? "Enter a price" : "")
    : mode === "trail" ? (held === 0n ? "No position to protect" : !(Number(trail) > 0 && Number(trail) <= 50) ? "Enter a distance between 0 and 50%" : "")
    : want === 0n ? "Enter a size"
    : (mode === "limit" || mode === "grid") && !(Number(limit) > 0) ? "Enter a price"
    : mode === "twap" && !(tw.n >= 2 && tw.n <= 500 && tw.secs >= 10) ? "TWAP: 2 to 500 slices, at least 10 s apart"
    : mode === "grid" && !(Number(step) > 0 && Number(step) < Number(limit)) ? "Enter a step below the first level"
    : iso ? (topUp > walletN + 1e-9 ? `Needs ${money(topUp)} from your wallet; it holds ${money(walletN)}` : "")
    : !reduces && needs > free + 1e-9 ? `Needs ${money(needs)} free margin; you have ${money(free)}` : "";
  const submit = () => {
    if (!me || blocker) return;
    const s = side * want, word = side > 0n ? "buy" : "sell";
    const tag = iso ? " (isolated)" : "";
    switch (mode) {
      case "market": return req(s, reduces, `${side > 0n ? "Long" : "Short"} ${qty(want)} ${sym}${tag}`);
      case "limit": return place(`Limit ${word} ${qty(want)} ${sym} at $${limit}${tag}`, [{ kind: L.ORDER_LIMIT, size: s, trigger: toE6(limit) }]);
      case "protect": return place([Number(tp) > 0 ? `TP $${tp}` : "", Number(sl) > 0 ? `SL $${sl}` : ""].filter(Boolean).join(", "), [
        ...(Number(tp) > 0 ? [{ kind: L.ORDER_TAKE, size: 0n, trigger: toE6(tp), o: { reduceOnly: true } }] : []),
        ...(Number(sl) > 0 ? [{ kind: L.ORDER_STOP, size: 0n, trigger: toE6(sl), o: { reduceOnly: true } }] : [])]);
      case "trail": return place(`Trailing stop ${trail}%`, [{ kind: L.ORDER_TRAIL, size: 0n, trigger: BigInt(Math.round(Number(trail) * 100)), o: { reduceOnly: true } }]);
      case "twap": return place(`TWAP ${word} ${qty(want)} ${sym} in ${tw.n} slices${tag}`, [{ kind: L.ORDER_TWAP, size: s, trigger: 0n, o: { interval: BigInt(tw.secs), slices: tw.n } }]);
      case "grid": return place(`Grid ${word} ${qty(want)} ${sym} from $${limit}, step $${step}${tag}`, [{ kind: L.ORDER_GRID, size: s, trigger: toE6(limit), o: { interval: toE6(step), slices: Math.max(0, Math.round(Number(turns))) } }]);
    }
  };
  const closeNow = () => {
    if (!me || held === 0n) return;
    const part = closePct >= 100 ? -held : -(held * BigInt(closePct)) / 100n;
    if (part !== 0n) req(part, true, closePct >= 100 ? `Close ${sym} position` : `Close ${closePct}% of ${sym}`);
  };
  const sizeInput = (
    <>
      <label className="inp">
        <span>{mode === "grid" ? "Size per level" : mode === "twap" ? "Total size" : "Size"}</span>
        <input value={text} onChange={e => setText(e.target.value.replace(/[^0-9.]/g, ""))} placeholder="0.00" inputMode="decimal" />
        <button className="unit" onClick={() => { setText(typed > 0 && price > 0 ? String(unit === "coin" ? +(typed * price).toFixed(2) : +(typed / price).toFixed(6)) : ""); setUnit(unit === "coin" ? "usd" : "coin"); }} title="Switch between coins and dollars">{unit === "coin" ? sym : "USD"}</button>
      </label>
      <div className="quick">
        {[0.25, 0.5, 0.75, 1].map(f => <button key={f} disabled={reduces ? held === 0n : best === 0} onClick={() => setShare(f)} title={reduces ? `${f * 100}% of your position` : `${f * 100}% of the largest order now`}>{f * 100}%</button>)}
      </div>
    </>
  );
  const num = (label: string, v: string, set: (s: string) => void, ph: string, title?: string) => (
    <label className="inp" title={title}><span>{label}</span><input value={v} onChange={e => set(e.target.value.replace(/[^0-9.]/g, ""))} placeholder={ph} inputMode="decimal" /></label>
  );
  return (
    <div className="ticket">
      <div className="mmode" role="group" aria-label="Margin mode">
        <button className={!iso ? "on" : ""} onClick={() => setMargin("cross")} title="Cross margin: your main account. All of its money stands behind every position you hold in it, on every market.">Cross</button>
        <button className={iso ? "on" : ""} onClick={() => setMargin("isolated")} title={`Isolated margin: a separate account for ${sym} alone, holding only the margin you move into it. If this position goes wrong it can lose only that.`}>Isolated</button>
      </div>
      <div className="otabs">
        {MODES.map(([md, label]) => <button key={md} className={mode === md ? "on" : ""} onClick={() => setMode(md)}>{label}</button>)}
      </div>
      {mode !== "protect" && mode !== "trail" && (
        <div className="side">
          <button className={side > 0n ? "on up" : ""} onClick={() => setSide(1n)}>{mode === "market" ? "Long" : "Buy"}</button>
          <button className={side < 0n ? "on down" : ""} onClick={() => setSide(-1n)}>{mode === "market" ? "Short" : "Sell"}</button>
        </div>
      )}
      <div className="curpos"><span>{iso ? "Isolated position" : "Position"}</span><b className={`mono ${held > 0n ? "up" : held < 0n ? "down" : ""}`}>{held === 0n ? `0 ${sym}` : `${held > 0n ? "Long" : "Short"} ${qty(abs(held))} ${sym}`}</b>
        {here && <em className={`mono ${here.pnl >= 0 ? "up" : "down"}`}>{signedMoney(here.pnl)}</em>}</div>
      {mode === "protect" ? (<>
        {num("Take profit", tp, setTp, held >= 0n ? `above ${fmt(price, dp)}` : `below ${fmt(price, dp)}`)}
        {num("Stop loss", sl, setSl, held >= 0n ? `below ${fmt(price, dp)}` : `above ${fmt(price, dp)}`)}
        <p className="fine">Each closes the whole position when the price crosses it (the keeper queues the close; it fills at the next median).</p>
      </>) : mode === "trail" ? (<>
        {num("Distance %", trail, setTrail, "2", "How far the price may fall back from its best since you set it (for a short: rise from its lowest)")}
        <p className="fine">Follows the price: closes the whole position once the price moves back {Number(trail) || 0}% from the best it reached{held !== 0n ? ` (now about ${fmt(price * (1 - Math.sign(heldN) * (Number(trail) || 0) / 100), dp)})` : ""}.</p>
      </>) : (<>
        {(mode === "limit" || mode === "grid") && num(mode === "grid" ? "First level" : "Price", limit, setLimit, fmt(price, dp))}
        {mode === "grid" && num("Step", step, setStep, fmt(price * 0.01, dp), "The distance between levels: after each fill the order waits one step further on, the other way")}
        {mode === "grid" && num("Turns (0 = no limit)", turns, setTurns, "0")}
        {mode === "twap" && num("Slices", slices, setSlices, "10", "2 to 500")}
        {mode === "twap" && num("Seconds between", every, setEvery, "60", "At least 10")}
        {sizeInput}
        <div className="sum">
          <div><span>{mode === "twap" ? "Total value" : "Order value"}</span><b className="mono">{money(notional)}</b></div>
          {mode === "twap" && tw.n >= 2 && <div><span>Each slice</span><b className="mono">{qtyN(coins / tw.n)} {sym} every {tw.secs}s · {fmt(tw.n * tw.secs / 60, 1)} min</b></div>}
          {!reduces && <div title={`${Number(m.imBps) / 100}% of the order's value plus the fee`}><span>Margin needed</span><b className="mono">{money(needs)}</b></div>}
          {iso ? <div title="Moved from your wallet into this market's isolated account with the order"><span>From wallet</span><b className="mono">{money(topUp)}</b></div>
            : <div><span>Free margin</span><b className="mono">{money(free)}</b></div>}
          <div><span>Fee ({Number(m.tradeFeeBps) / 100}%)</span><b className="mono">{money(notional * fee)}</b></div>
          {mode === "market" && <div><span>Position after</span><b className="mono">{Math.abs(after) < 1e-12 ? "flat" : `${after > 0 ? "long" : "short"} ${qtyN(after)} ${sym}`}</b></div>}
          {here?.liq && <div><span>Liquidation price now</span><b className="mono">{fmt(here.liq, dp)}</b></div>}
          <div><span>Largest order now</span><b className="mono">{me && mainOf(snap).exists ? `${qtyN(best)} ${sym}` : "—"}</b></div>
          <div title="How much the vault takes on this side in one order. It takes less when its position on that side is already large."><span>Vault room to {side > 0n ? "buy" : "sell"}</span><b className="mono">{qtyN(room)} {sym}</b></div>
        </div>
      </>)}
      {me && mainOf(snap).exists && mode === "market" && (
        <label className="ticket-note" title="Sent with this trade and signed by your wallet. People who follow you see it when they point at this trade on their chart. It is public: anyone can read it on chain.">
          <input value={note} onChange={e => setNote(e.target.value.slice(0, S.NOTE_MAX))} maxLength={S.NOTE_MAX} placeholder="Note to your followers (optional)" />
          {note && <em>{S.NOTE_MAX - [...note].length}</em>}
        </label>
      )}
      {over && (
        <div className="copy-warn">
          <b>{room > 0 ? `The vault has room for ${qtyN(room)} ${sym} now` : "The vault has no room on this side now"}</b>
          <span>{mode === "market" ? `${C.X1 ? "A maker may still take the whole order at once. If none does, " : ""}${room > 0 ? "only that much fills and the rest is dropped" : "nothing is traded"}.`
            : mode === "twap" ? "Slices larger than this are only partly filled." : "Larger orders fill in parts, as room comes free."}</span>
          {room > 0 && mode !== "twap" && <button onClick={() => setText(String(unit === "coin" ? Math.floor(room * E6) / E6 : Math.floor(room * price * 100) / 100))}>Use {qtyN(room)} {sym}</button>}
        </div>
      )}
      {me && snap.copy && !iso && (
        <div className="copy-warn">
          <b>You are copying {short(snap.copy.leader.toBase58())}</b>
          <span>Copying keeps your main account in line with theirs, so a trade you make in it is undone within seconds. Stop copying to trade on your own, or trade isolated.</span>
          <button disabled={!!busy} onClick={() => send("Stop copying", [L.stopCopy(me, DEX)])}>Stop copying</button>
        </div>
      )}
      <div className="ticket-go">
        {!me ? <div className="connect"><WalletMultiButton /></div>
          : !mainOf(snap).exists ? (
            <div className="lean-setup">
              <p className="fine">One trading account per wallet on this engine, shared by all its markets (cross margin). Rent is about 0.01 {C.COIN}.</p>
              <button className="submit neutral" disabled={!!busy} onClick={() => send("Open trading account", [L.openAccount(me, DEX)])}>Open trading account</button>
            </div>
          )
          : <button className={`submit ${mode === "protect" || mode === "trail" ? "neutral" : side > 0n ? "up" : "down"}`} disabled={!!blocker || !!busy} onClick={submit}>
              {busy ? `${busy}…` : mode === "protect" ? "Set TP / SL" : mode === "trail" ? "Set trailing stop"
                : `${mode === "market" ? (side > 0n ? "Long" : "Short") : `${MODES.find(x => x[0] === mode)![1]} ${side > 0n ? "buy" : "sell"}`} ${want > 0n ? `${qty(want)} ` : ""}${sym}`}
            </button>}
        {me && mainOf(snap).exists && held !== 0n && mode === "market" && (<>
          <div className="closeparts">
            <button className="closepos" disabled={!!a.pending || !!busy} onClick={closeNow}>
              Close {closePct < 100 ? `${closePct}% of ` : ""}{held > 0n ? "long" : "short"} {qty(closePct >= 100 ? abs(held) : abs(held) * BigInt(closePct) / 100n)} {sym}
            </button>
          </div>
          <CloseSlider pct={closePct} onChange={setClosePct} disabled={!!a.pending || !!busy} />
        </>)}
        {blocker && me && mainOf(snap).exists && !/^Enter a (size|price)$/.test(blocker) && <div className="why">{blocker}</div>}
        {me && mainOf(snap).exists && <OneClick me={me} snap={snap} send={send} busy={busy} />}
      </div>
      {a.pending && (
        <div className="outcome">Waiting for the keeper: {a.pending.size > 0n ? "buy" : "sell"} {qty(abs(a.pending.size))}
          {a.pending.kind === 2 ? " (a standing order)" : a.pending.kind === 3 ? " (copy)" : ""}… usually a few seconds.</div>
      )}
      {mode === "market" && want > 0n && <p className="fine">Fills at the reporters' median a moment after you ask (nobody can trade ahead of you){iso ? "" : ", or at once on a maker's quote when one is offered"}. A small refundable {C.COIN} deposit goes with each request.</p>}
    </div>
  );
}

/** What a standing order does, in words. */
function orderText(o: OrderRow, dp: number) {
  const usd = (x: bigint) => `$${fmt(Number(x) / E6, dp)}`;
  switch (o.kind) {
    case L.ORDER_STOP: return `closes at ${usd(o.trigger)}`;
    case L.ORDER_TAKE: return `closes at ${usd(o.trigger)}`;
    case L.ORDER_TRAIL: return `${Number(o.trigger) / 100}% from the best (${usd(o.peak)})`;
    case L.ORDER_LIMIT: return `${o.size > 0n ? "buy" : "sell"} ${qty(abs(o.size))} at ${usd(o.trigger)} or better`;
    case L.ORDER_TWAP: return `${o.size > 0n ? "buy" : "sell"} ${qty(abs(o.size))} left, in slices`;
    case L.ORDER_GRID: return `${o.size > 0n ? "buy" : "sell"} ${qty(abs(o.size))} at ${usd(o.trigger)}, then the other way`;
    default: return `kind ${o.kind}`;
  }
}

/** The tabs under the chart: positions in every account, open orders, the shield, copying, the
 *  track record and the market's rules. */
function Bottom({ me, k, sym, snap, positions, record, send, busy, go }: { me?: PublicKey; k: L.LeanVaultKeys; sym: string; snap: Snap; positions: Pos[]; record: PublicKey[]; send: Send; busy?: string; go: (to: string) => void }) {
  type Tab = "positions" | "orders" | "shield" | "copy" | "record" | "market";
  const [tab, setTab] = useState<Tab>("positions");
  const tabs: [Tab, string, number?][] = [["positions", "Positions", positions.length], ["orders", "Open orders", snap.orders.length], ["shield", "Shield"], ["copy", "Copy trading"], ["record", "Track record"], ["market", "Market details"]];
  const m = snap.market;
  const funding8h = L.fundingBps8h(m, BigInt(snap.slot));
  const ata = me ? getAssociatedTokenAddressSync(MINT, me) : undefined;
  const closeOn = (x: Pos) => {
    const kk = keysOf(x.market);
    if (!me || !kk) return;
    const a = snap.accts.find(z => z.acct.sub === x.acct.sub);
    const others = (a?.portfolio?.legs ?? []).map(l => l.market).filter(z => !z.equals(x.market));
    const byKey = !!snap.key && !x.acct.sub;
    send(`Close ${x.sym}${x.acct.sub ? " isolated" : ""} position`, byKey ? [L.requestAs(snap.key!.publicKey, me, kk, -x.size, true, others, x.acct)] : [L.request(me, kk, -x.size, true, others, x.acct)], byKey ? { key: snap.key } : undefined);
  };
  // Isolated accounts with no position but money left in them: one click brings it back.
  const idle = snap.accts.filter(a => a.acct.sub && a.portfolio && a.portfolio.capital > 10_000n && !positions.some(x => x.acct.sub === a.acct.sub));
  const needAcct = !me ? <div className="quiet">Connect a wallet.</div> : !mainOf(snap).exists ? <div className="quiet">Open a trading account first (in the ticket).</div> : null;
  return (
    <>
      <div className="ptabs wide">
        {tabs.map(([t, label, n]) => <button key={t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>{label}{n ? <em>{n}</em> : null}</button>)}
      </div>
      <select className="ptabs-pick" value={tab} aria-label="Show" onChange={e => setTab(e.target.value as Tab)}>
        {tabs.map(([t, label, n]) => <option key={t} value={t}>{label}{n ? ` (${n})` : ""}</option>)}
      </select>
      <div className="bottom-body lean-panels">
        {tab === "positions" && (needAcct ?? (<>
          {positions.length === 0 ? <div className="quiet">No open positions.</div> : (
            <table className="tbl lefts">
              <thead><tr><th>Market</th><th>Margin</th><th>Size</th><th>Value</th><th>Entry</th><th>Mark</th><th>PnL</th><th title="If only this market's price moves">Liq. price</th><th /></tr></thead>
              <tbody>
                {positions.map(x => (
                  <tr key={`${x.acct.sub}:${x.market.toBase58()}`}>
                    <td><button className="link" onClick={() => go(`/lean/${x.sym}`)}><Icon symbol={x.sym} />{x.sym}</button></td>
                    <td className="muted">{x.acct.sub ? "Isolated" : "Cross"}</td>
                    <td className={`mono ${x.size > 0n ? "up" : "down"}`}>{x.size > 0n ? "" : "−"}{qty(abs(x.size))}</td>
                    <td className="mono">{money(Math.abs(x.sizeN) * x.mark)}</td>
                    <td className="mono">{fmt(x.entry, priceDp(x.entry))}</td>
                    <td className="mono">{fmt(x.mark, priceDp(x.mark))}</td>
                    <td className={`mono ${x.pnl >= 0 ? "up" : "down"}`}>{signedMoney(x.pnl)}</td>
                    <td className="mono">{x.liq ? fmt(x.liq, priceDp(x.liq)) : "—"}</td>
                    <td className="r"><button className="btn tiny" disabled={!!busy || !!snap.accts.find(a => a.acct.sub === x.acct.sub)?.pending} onClick={() => closeOn(x)}>Close</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {me && idle.length > 0 && (
            <div className="elsewhere">
              <span>Margin left in closed isolated accounts:</span>
              {idle.map(a => <button key={a.acct.sub} className="link" disabled={!!busy || !!a.pending}
                onClick={() => send(`Return ${usd6(a.portfolio!.capital)} to wallet`, withdrawIxs(me, snap, ata!, a.portfolio!.capital, a.portfolio, [], a.acct))}>
                {symbolOf(CFG.vaults.map(v => new PublicKey(v.market)).find(mk => isoSub(snap.markets.get(mk.toBase58())!) === a.acct.sub) ?? PublicKey.default)}: return {usd6(a.portfolio!.capital)}</button>)}
            </div>
          )}
        </>))}
        {tab === "orders" && (needAcct ?? (snap.orders.length === 0 ? <div className="quiet">No standing orders on {sym}. Place them in the ticket (Limit, TP / SL, Trail, TWAP, Grid).</div> : (
          <table className="tbl lefts">
            <thead><tr><th>Order</th><th>Margin</th><th>What it does</th><th>Status</th><th /></tr></thead>
            <tbody>
              {snap.orders.map(o => (
                <tr key={o.address.toBase58()}>
                  <td>{ORDER_NAMES[o.kind] ?? `kind ${o.kind}`}</td>
                  <td className="muted">{o.acct.sub ? "Isolated" : "Cross"}</td>
                  <td className="mono">{orderText(o, priceDp(Number(m.mark) / E6))}</td>
                  <td className="muted small">{o.queuedId ? "triggered, filling" : "waiting"}</td>
                  <td className="r"><button className="btn tiny" disabled={!!busy || !!o.queuedId} onClick={() => send(`Cancel ${ORDER_NAMES[o.kind] ?? "order"}`, [L.cancelOrder(me!, o.address)])}>Cancel</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )))}
        {tab === "shield" && (needAcct ?? <Shield me={me!} snap={snap} send={send} busy={busy} />)}
        {tab === "copy" && (needAcct ?? <Copy me={me!} snap={snap} send={send} busy={busy} />)}
        {tab === "record" && (needAcct ?? <Record me={me!} snap={snap} legMarkets={mainOf(snap).portfolio?.legs.map(l => l.market) ?? []} send={send} busy={busy} />)}
        {tab === "market" && (
          <div className="lean-stats">
            <Stat label="Market" value={`${sym} perpetual`} sub={`engine market ${m.marketId}`} />
            <Stat label="Margin" value={`${Number(m.imBps) / 100}% to open`} sub={`${Number(m.mmBps) / 100}% to keep`} />
            <Stat label="Trade fee" value={`${Number(m.tradeFeeBps) / 100}%`} sub={`liquidation fee ${Number(m.liqFeeBps) / 100}%`} />
            <Stat label="Open interest" value={`${qty(m.oiLong)} long`} sub={`${qty(m.oiShort)} short, at most ${qty(m.maxOi)}`} />
            <Stat label="Bad-debt buffer" value={usd6(m.buffer)} sub={m.status === 0 ? "pays losses beyond a trader's margin" : "market winding down"} />
            <Stat label="Funding now" value={funding8h === 0 ? "none" : `${fmt(Math.abs(funding8h) / 100, 4)}% per 8 h`} sub={funding8h === 0 ? "trades are at the index price" : funding8h > 0 ? "longs pay shorts" : "shorts pay longs"} />
            <Stat label="Largest price step" value={`${Number(m.maxMoveBps) / 100}%`} sub="per oracle update" />
          </div>
        )}
      </div>
    </>
  );
}

/** Every lean fill on this network, read from the chain by /api/fills?lean=1 (queued fills and
 *  maker quotes, anyone's, track record or not), every 15 s. */
type ChainFill = { sig: string; time: number; symbol: string; wallet: string; size: number; price: number; quote: boolean };
function useLeanFills(): ChainFill[] | undefined {
  const [rows, setRows] = useState<ChainFill[]>();
  useEffect(() => {
    let live = true;
    const read = () => fetch(`/api/fills?network=${C.NETWORK}&lean=1`).then(r => (r.ok ? r.json() : undefined)).then(j => { if (live && j?.fills) setRows(j.fills); }).catch(() => {});
    read();
    const t = setInterval(read, 15_000);
    return () => { live = false; clearInterval(t); };
  }, []);
  return rows;
}

/** How big a position to open so that, if the stop-loss is hit, the loss is the share of the
 *  account chosen: size = risk ÷ (|entry − stop| + the fee each way). Trades from the main
 *  (cross) account: at a maker's quote with the stop in the same transaction, else through the
 *  queue, with the stop set once the trade fills (`afterFill`). */
function LeanSizeCalc({ me, k, sym, snap, record, send, busy, afterFill }: { me?: PublicKey; k: L.LeanVaultKeys; sym: string; snap: Snap; record: PublicKey[]; send: Send; busy?: string; afterFill: (trigger: bigint) => void }) {
  const m = snap.market, mark = Number(m.mark) / E6, dp = priceDp(mark);
  const main = mainOf(snap), pf = main.portfolio;
  const equity = pf ? Number(L.equity(pf, snap.markets)) / E6 : 0;
  const [account, setAccount] = useState(() => (equity > 0 ? equity.toFixed(2) : "1000"));
  const [risk, setRisk] = useState("1");
  const [entry, setEntry] = useState(mark.toFixed(dp));
  const [stop, setStop] = useState((mark * 0.98).toFixed(dp));
  const [withStop, setWithStop] = useState(true);
  const A = Number(account), R = Number(risk) / 100, E = Number(entry), Sl = Number(stop);
  const fee = Number(m.tradeFeeBps) / 10_000, mmr = Number(m.mmBps) / 10_000;
  const ok = A > 0 && R > 0 && E > 0 && Sl > 0 && Sl !== E;
  const long = Sl < E, atRisk = A * R;
  const size = ok ? atRisk / (Math.abs(E - Sl) + fee * (E + Sl)) : 0;
  const value = size * E, lev = A > 0 ? value / A : 0, maxLev = Number(m.imBps) > 0 ? 10_000 / Number(m.imBps) : 0;
  // An account holding only this position is liquidated where its equity falls to the maintenance margin.
  const liqRaw = ok && size > 0 ? (long ? (size * E - A) / (size * (1 - mmr)) : (A + size * E) / (size * (1 + mmr))) : undefined;
  const liq = liqRaw !== undefined && liqRaw > 0 ? liqRaw : undefined;
  const liqFirst = liq !== undefined && (long ? liq >= Sl : liq <= Sl);
  const units = BigInt(Math.floor(size * E6)), s = long ? units : -units;
  const held = pf ? pf.legs.find(l => l.market.equals(k.market)) : undefined;
  const heldSize = held ? L.legSize(held, m) : 0n;
  const slot = [...Array(ORDER_SLOTS).keys()].find(i => !snap.orders.some(o => o.acct.sub === 0 && o.index === i));
  const free = freeOf(pf, snap.markets);
  const why = !me ? "Connect a wallet to send it" : !main.exists ? "Open your trading account in the Trade panel first" : main.pending ? "A request of yours is still waiting to fill"
    : units <= 0n ? "The size rounds to nothing" : lev > maxLev ? `Too much leverage for ${sym}` : liqFirst ? "It would be liquidated before the stop"
    : heldSize !== 0n ? `Close your ${sym} position first (the stop would cover all of it)` : value * (1 / Math.max(maxLev, 1) + fee) > free ? "Not enough free collateral: deposit first"
    : withStop && slot === undefined ? "No free order slot for the stop: cancel an order first" : undefined;
  const go = async () => {
    if (!me || why) return;
    const trigger = BigInt(Math.round(Sl * E6));
    const others = (pf?.legs ?? []).map(l => l.market).filter(x => !x.equals(k.market));
    const label = `${long ? "Long" : "Short"} ${fmt(size, 4)} ${sym}${withStop ? ` with stop at ${fmt(Sl, dp)}` : ""}`;
    const q = !pricesCurrent(snap, [k.market, ...others]) ? undefined : await fetch(`/api/quote?network=${C.NETWORK}&lean=${k.market.toBase58()}&trader=${main.acct.trader.toBase58()}&size=${s}&life=40`)
      .then(r => (r.ok ? r.json() : undefined)).catch(() => undefined) as L.LeanQuote | undefined;
    const stopIx = withStop && slot !== undefined ? [L.placeOrder(me, k, slot, L.ORDER_STOP, 0n, trigger)] : [];
    const queue = async () => {
      const sig = await send(label, [L.request(me, k, s, false, others)]);
      if (sig && withStop) afterFill(trigger);
      return sig;
    };
    if (q?.signature) return send(`${label} (instant)`, [...L.takeQuote(me, me, DEX, q, others, record), ...stopIx], { expired: queue });
    return queue();
  };
  return (
    <div className="calc">
      <div className="calc-in">
        <label><span>Account size, $</span><input inputMode="decimal" value={account} onChange={e => setAccount(e.target.value)} /></label>
        <label><span>Risk, %</span><input inputMode="decimal" value={risk} onChange={e => setRisk(e.target.value)} /></label>
        <label><span>Entry price<button type="button" onClick={() => setEntry(mark.toFixed(dp))}>now</button></span><input inputMode="decimal" value={entry} onChange={e => setEntry(e.target.value)} /></label>
        <label><span>Stop-loss price</span><input inputMode="decimal" value={stop} onChange={e => setStop(e.target.value)} /></label>
      </div>
      {ok ? (
        <div className="calc-out">
          <div><span>Direction</span><b className={long ? "up" : "down"}>{long ? "Long" : "Short"} (stop {long ? "below" : "above"} entry)</b></div>
          <div><span>Money at risk</span><b className="mono">{money(atRisk, 2)}</b></div>
          <div><span>Stop distance</span><b className="mono">{fmt(Math.abs(E - Sl) / E * 100, 2)}%</b></div>
          <div><span>Position size</span><b className="mono">{fmt(size, 4)} {sym}</b></div>
          <div><span>Position value</span><b className="mono">{money(value, 2)}</b></div>
          <div><span>Leverage</span><b className={`mono ${lev > maxLev ? "down" : ""}`}>{fmt(lev, 2)}×{lev > maxLev ? ` (max ${fmt(maxLev, 0)}×)` : ""}</b></div>
          <div><span>Liquidation, about</span><b className={`mono ${liqFirst ? "down" : ""}`}>{liq !== undefined ? fmt(liq, dp) : "none (under 1×)"}</b></div>
          {liqFirst && <p className="calc-warn">The position would be liquidated before the stop is reached. Use a closer stop or a smaller risk.</p>}
          <p className="muted small">Includes the {fmt(fee * 100, 2)}% fee each way. The liquidation price assumes this is the account's only position.</p>
          <div className="calc-send">
            <label className="check"><input type="checkbox" checked={withStop} onChange={e => setWithStop(e.target.checked)} />Also set the stop loss at {fmt(Sl, dp)}</label>
            <button className={`submit ${long ? "up" : "down"}`} disabled={!!why || !!busy} onClick={go}>{busy ? `${busy}…` : `${long ? "Long" : "Short"} ${fmt(size, 4)} ${sym} now`}</button>
            {why && <div className="why">{why}</div>}
            {snap.copy && <p className="calc-warn">You are copying a trader: copying keeps your account in line with theirs, so this trade would be undone within seconds.</p>}
          </div>
        </div>
      ) : <div className="quiet">Enter an account size, a risk, and a stop that differs from the entry.</div>}
    </div>
  );
}

// ---------------------------------------------------------------- lean widgets

/** Long against short on this market: the value of every trader's longs and shorts (the vault,
 *  which takes the other side of all of them, left out). */
function LeanCrowd({ levels }: { levels?: LiqLevel[] }) {
  if (!levels) return <div className="quiet">Loading…</div>;
  const longs = levels.filter(x => x.size > 0), shorts = levels.filter(x => x.size < 0);
  const Lv = longs.reduce((t, x) => t + x.value, 0), Sv = shorts.reduce((t, x) => t + x.value, 0), total = Lv + Sv;
  const longPct = total > 0 ? (Lv / total) * 100 : 50;
  return (
    <div className="crowd">
      <div className="crowd-l"><span>Long / short</span><b className="mono"><span className="up">{fmt(longPct, 0)}% long</span> · <span className="down">{fmt(100 - longPct, 0)}% short</span></b></div>
      <div className="crowd-bar"><i className="crowd-long" style={{ width: `${longPct}%` }} /><i className="crowd-short" style={{ width: `${100 - longPct}%` }} /></div>
      <div className="crowd-ends mono"><span>{money(Lv, 0)} · {longs.length} trader{longs.length === 1 ? "" : "s"}</span><span>{shorts.length} trader{shorts.length === 1 ? "" : "s"} · {money(Sv, 0)}</span></div>
    </div>
  );
}

/** The trades waiting in this market's book for their price (filled at the next median). */
function LeanQueue({ snap, sym, board, go, filled }: { snap: Snap; sym: string; board?: ReturnType<typeof useBoard>["board"]; go: (to: string) => void; filled: Whale[] }) {
  const price = Number(snap.market.mark) / E6;
  const recent = filled.slice(0, 8);
  return (
    <div className="tape">
      {!snap.queue.length && <div className="quiet">Nothing waiting now: a trade fills a few seconds after it is asked for.</div>}
      {snap.queue.map(({ address, r }) => (
        <div key={address.toBase58()} className="tape-row">
          <Who wallet={r.wallet.toBase58()} board={board} go={go} />
          <span className={`mono ${r.size > 0n ? "up" : "down"}`}>{r.size > 0n ? "buy" : "sell"} {qty(abs(r.size))} {sym}</span>
          <span className="mono muted">{money(Math.abs(Number(r.size)) / E6 * price, 0)}{r.kind === 2 ? " · order" : r.kind === 3 ? " · copy" : ""}</span>
        </div>
      ))}
      {recent.length > 0 && <div className="tape-sub muted small">Just filled</div>}
      {recent.map(f => (
        <div key={f.key} className="tape-row">
          <Who wallet={f.wallet} board={board} go={go} />
          <span className={`mono ${f.size > 0 ? "up" : "down"}`}>{f.size > 0 ? "bought" : "sold"} {qty(BigInt(Math.round(Math.abs(f.size) * E6)))} {sym}</span>
          <span className="mono muted">{ago(Date.now() / 1000 - f.time)}</span>
        </div>
      ))}
    </div>
  );
}

/** TWAP orders on this market, by anyone: what is left and how it is sliced. */
function LeanTwaps({ twaps, sym, board, go }: { twaps?: ReturnType<typeof L.decodeOrder>[]; sym: string; board?: ReturnType<typeof useBoard>["board"]; go: (to: string) => void }) {
  if (!twaps) return <div className="quiet">Loading…</div>;
  if (!twaps.length) return <div className="quiet">No TWAP running on {sym}.</div>;
  return (
    <div className="tape">
      {twaps.map(o => (
        <div key={`${o.wallet.toBase58()}:${o.index}`} className="tape-row">
          <Who wallet={o.wallet.toBase58()} board={board} go={go} />
          <span className={`mono ${o.size > 0n ? "up" : "down"}`}>{o.size > 0n ? "buying" : "selling"} {qty(abs(o.size))} {sym}</span>
          <span className="mono muted">{o.queuedId ? "slice filling" : "between slices"}</span>
        </div>
      ))}
    </div>
  );
}

type P = { me: PublicKey; snap: Snap; send: Send; busy?: string };

const VAULT_KEYS = CFG.vaults.map(v => L.leanVaultKeys(DEX, v.feed, new PublicKey(v.market)));
/** A withdrawal with what it needs first (a current price, the vault settled). */
const withdrawIxs = (me: PublicKey, snap: Snap, to: PublicKey, amount: bigint, p: L.LeanPortfolio | undefined, record: PublicKey[], acct?: L.LeanAcct) => [
  ...L.withdrawSteps(p, snap.markets, BigInt(snap.slot), VAULT_KEYS, feed => C.aggregatePrice(me, feed)),
  L.withdraw(me, DEX, MINT, to, amount, p ? L.legMarkets(p) : [], record, acct),
];

function Account({ me, snap, record, send, busy }: P & { record: PublicKey[] }) {
  const [amt, setAmt] = useState("");
  const pf = mainOf(snap).portfolio;
  const eq = pf ? L.equity(pf, snap.markets) : 0n;
  const mm = pf ? L.maintenance(pf, snap.markets) : 0n;
  const ata = getAssociatedTokenAddressSync(MINT, me);
  const free = pf ? L.withdrawable(pf, snap.markets) : 0n;
  const health = mm > 0n ? Number(eq) / Number(mm) : Infinity;
  return (
    <section className="card">
      <h2>Account</h2>
      <div className="lean-stats">
        <Stat label="Equity" value={usd6(eq)} sub={mm > 0n ? `keep above ${usd6(mm)} (${health === Infinity ? "" : `${fmt(health, 1)}×`})` : "no position"} />
        <Stat label="Can withdraw" value={usd6(free)} />
        <Stat label="Wallet USDC" value={usd6(snap.walletUsdc)} />
      </div>
      <div className="lean-row">
        <input className="mono" inputMode="decimal" placeholder="USDC" value={amt} onChange={e => setAmt(e.target.value)} />
        <button className="btn primary" disabled={!!busy || !(Number(amt) > 0)} onClick={() => send(`Deposit ${amt} USDC`, [L.engineDeposit(DEX, MINT, L.traderPortfolio(DEX, me), me, ata, toE6(amt))])}>Deposit</button>
        <button className="btn" disabled={!!busy || !(Number(amt) > 0) || !!mainOf(snap).pending} title={mainOf(snap).pending ? "Wait for your request to fill" : ""}
          onClick={() => send(`Withdraw ${amt} USDC`, withdrawIxs(me, snap, ata, toE6(amt), pf, record))}>Withdraw</button>
        <button className="btn quiet" disabled={!!busy || free === 0n} onClick={() => setAmt(String(Number(free) / E6))}>max</button>
      </div>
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
          <button className="btn primary" disabled={!!busy || !!mainOf(snap).pending} onClick={() => send("Open track record", [L.openStats(me, DEX, me, legMarkets)])}>Start my record</button>
        </>
      )}
    </section>
  );
}

/** One-click trading on the lean dex: a key kept in this browser (it cannot be exported) that the
 *  router lets queue trades for the wallet: at most $5,000 a trade, 200 trades a day, for a day.
 *  Closing is never limited; deposits, withdrawals and orders still need the wallet. The key pays
 *  each request's refundable deposit, so it holds a little XNT: KEY_COINS, less than the faucet
 *  gives a new wallet (2), which has to keep some for its own fees. */
const KEY_COINS = 1;
function OneClick({ me, snap, send, busy }: P) {
  const XNT = LAMPORTS_PER_SOL;
  const on = async () => {
    // (A key kept from before, its approval ended, is approved again: what it holds stays usable.)
    const old = await loadTradingKey(C.NETWORK, DEX, me);
    const key = old ?? await createTradingKey(C.NETWORK, DEX, me);
    const top = Math.max(0, KEY_COINS * XNT - (old ? snap.keyLamports : 0));
    await send("Turn on one-click trading", [
      ...(top > 0 ? [SystemProgram.transfer({ fromPubkey: me, toPubkey: key.publicKey, lamports: top })] : []),
      C.openSession(me, key.publicKey, Math.floor(Date.now() / 1000) + 86_400 - 60, 5_000n * 1_000_000n, 200, DEX, 100_000n * 1_000_000n, 50),
    ]);
  };
  const off = async () => {
    // The key ends its own approval (no popup) and gives what it holds back to the wallet; it is
    // forgotten only once that is confirmed, since nobody can move its coin afterwards.
    const key = snap.key;
    if (!key) return;
    const sig = snap.keyLamports > 0.02 * XNT
      ? await send("Turn off one-click trading", async conn => {
          const back = await conn.getBalance(key.publicKey, "confirmed") - 0.01 * XNT;
          return [C.closeSession(key.publicKey, me, DEX), ...(back > 0 ? [SystemProgram.transfer({ fromPubkey: key.publicKey, toPubkey: me, lamports: Math.floor(back) })] : [])];
        }, { key })
      : await send("Turn off one-click trading", [C.closeSession(me, me, DEX)]);
    if (sig) await forgetTradingKey(C.NETWORK, DEX, me);
  };
  return snap.key ? (
    <p className="small lean-oneclick">
      One-click on until {new Date(snap.sessionExpires! * 1000).toLocaleTimeString()} · key holds {fmt(snap.keyLamports / XNT, 2)} {C.COIN}
      {snap.keyLamports < 0.5 * XNT && <> <button className="btn quiet" disabled={!!busy} onClick={() => send("Top up trading key", [SystemProgram.transfer({ fromPubkey: me, toPubkey: snap.key!.publicKey, lamports: KEY_COINS * XNT - snap.keyLamports })])}>top up</button></>}
      {" "}<button className="btn quiet" disabled={!!busy} onClick={off}>turn off</button>
    </p>
  ) : (
    <p className="small lean-oneclick muted">
      <button className="btn quiet" disabled={!!busy} onClick={on}>Turn on one-click trading</button> trades without a wallet popup for a day ($5,000 a trade at most; sends {KEY_COINS} {C.COIN} to the key for fees and deposits; what is left comes back when you turn it off).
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
