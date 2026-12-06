// The lean desk (#/lean, X1 testnet): trading on the lean v2 engine through the router, with
// everything ported to it so far: account, money in/out, buy/sell (delayed price, filled by the
// public keeper), standing orders, liquidation shield, copy trading and the track record.
// It reads the chain directly (the lean accounts are not in /api/state's copy).
import { useEffect, useMemo, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { Connection, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { createApproveInstruction, createAssociatedTokenAccountIdempotentInstruction, createRevokeInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as C from "./chain";
import * as L from "./lean";
import Chart from "./Chart";
import { Send, Stat, fmt, short } from "./shared";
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
const ORDER_NAMES = ["Stop", "Take-profit", "Trailing stop", "Limit", "TWAP", "Grid"];

type Snap = {
  market: L.LeanMarket;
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
  const keys = [k.market, k.vault, k.shareMint];
  if (me) {
    keys.push(L.traderAddress(DEX, me), L.traderPortfolio(DEX, me), getAssociatedTokenAddressSync(MINT, me), L.requestAddress(k.vault, me, false),
      L.shieldAddress(DEX, me), L.copyAddress(DEX, me), L.statsAddress(DEX, me), L.snapAddress(DEX, me));
    keys.push(L.ticketAddress(k.vault, me), getAssociatedTokenAddressSync(k.shareMint, me));
    for (let i = 0; i < ORDER_SLOTS; i++) keys.push(L.orderAddress(k.vault, me, i));
  }
  const res = await conn.getMultipleAccountsInfoAndContext(keys, "confirmed");
  const all = res.value;
  const market = L.decodeMarket(all[0]!.data);
  const vault = C.decodeVault(k.vault, all[1]!.data);
  const shareSupply = Buffer.from(all[2]!.data).readBigUInt64LE(36);
  const markets = new Map([[k.market.toBase58(), market]]);
  const base = { market, markets, vault, shareSupply, myShares: 0n, slot: res.context.slot };
  if (!me) return { ...base, hasTrader: false, walletUsdc: 0n, orders: [], hasRecord: false, keyLamports: 0 };
  const a = [all[0], ...all.slice(3)];
  const tk = a[9], sh = a[10]?.data;
  const key = (await loadTradingKey(C.NETWORK, DEX, me)) ?? undefined;
  const [sa, ka] = await conn.getMultipleAccountsInfo([L.sessionAddress(DEX, me), ...(key ? [key.publicKey] : [])], "confirmed");
  const session = C.decodeSession(sa ? new Uint8Array(sa.data) : null);
  const approved = !!key && !!session && session.key.equals(key.publicKey) && session.expires > Date.now() / 1000 + 30;
  const portfolio = a[2] ? L.decodePortfolio(a[2].data) : undefined;
  // Markets of other legs (one market on this desk today; read any others so equity is whole).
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

export default function LeanDesk({ send, busy, tick }: { send: Send; busy?: string; tick: number }) {
  const { connection } = useConnection();
  const { publicKey: me } = useWallet();
  const [sym, setSym] = useState(() => localStorage.getItem("percolator-lean-symbol") ?? CFG.vaults[0].symbol);
  const entry = CFG.vaults.find(v => v.symbol === sym) ?? CFG.vaults[0];
  const pick = (s: string) => { localStorage.setItem("percolator-lean-symbol", s); setSnap(undefined); setSym(s); };
  const k = useMemo(() => L.leanVaultKeys(DEX, entry.feed, new PublicKey(entry.market)), [entry.feed, entry.market]);
  const [snap, setSnap] = useState<Snap>();
  const [err, setErr] = useState<string>();
  const [poll, setPoll] = useState(0);
  const [vol, setVol] = useState<Record<string, { volume: number; trades: number }>>();
  useEffect(() => { fetch(`/api/volume?network=${C.NETWORK}`).then(r => r.json()).then(j => setVol(j.lean)).catch(() => {}); }, []);
  useEffect(() => { const t = setInterval(() => document.hidden || setPoll(p => p + 1), 2_000); return () => clearInterval(t); }, []);
  useEffect(() => {
    let live = true;
    readAll(connection, k, me ?? undefined).then(s => { if (live) { setSnap(s); setErr(undefined); } }).catch(e => live && setErr(String(e?.message ?? e)));
    return () => { live = false; };
  }, [connection, k, me?.toBase58(), tick, poll]);

  if (!LEAN) return <div className="desk-msg">No lean markets on this network yet: switch the network at the top right.</div>;
  if (!snap) return <div className="desk-msg">{err ? `Could not read the lean market: ${err}` : "Loading the lean market…"}</div>;

  const m = snap.market;
  const mark = Number(m.mark) / E6;
  const leg = snap.portfolio?.legs.find(l => l.market.equals(k.market));
  const size = leg ? L.legSize(leg, m) : 0n;
  const eq = snap.portfolio ? L.equity(snap.portfolio, snap.markets) : 0n;
  const mm = snap.portfolio ? L.maintenance(snap.portfolio, snap.markets) : 0n;
  const open = leg ? L.legPnl(leg, m) : 0n;
  const legMarkets = snap.portfolio?.legs.map(l => l.market) ?? [];
  const record = snap.hasRecord && me ? L.recordAccounts(DEX, me) : [];

  return (
    <main className="page wide lean-desk">
      <div className="lean-markets">
        {CFG.vaults.map(v => <button key={v.symbol} className={`btn ${v.symbol === entry.symbol ? "primary" : "quiet"}`} onClick={() => pick(v.symbol)}>{v.symbol}</button>)}
      </div>
      <h1>{entry.symbol} perpetual <span className="muted small">lean v2 engine · X1 testnet</span></h1>
      <p className="muted small">
        Orders here settle on the lean v2 engine. A trade is filled at the reporters' median a moment after you ask (no one can trade ahead of you), by the
        public keeper — anyone may run one (<code>scripts/lean-keeper.ts</code>). Each request carries a refundable deposit in XNT (0.1% of its size, at most 5).
      </p>
      <div className="lean-grid">
        <section className="card lean-chart">
          <Chart symbol={entry.symbol} price={mark} lines={[
            ...snap.orders.map(o => ({ price: Number(o.trigger) / E6, title: ORDER_NAMES[o.kind] ?? "order", color: "#8a8f98" })).filter(l => l.price > 0 && snap.orders.length < 6),
          ]} />
          <div className="lean-stats">
            <Stat label="Mark" value={`$${fmt(mark, 2)}`} />
            <Stat label="Open interest" value={`${qty(m.oiLong)} long / ${qty(m.oiShort)} short`} />
            <Stat label="Margin" value={`${Number(m.imBps) / 100}% to open, ${Number(m.mmBps) / 100}% to keep`} />
            <Stat label="Trade fee" value={`${Number(m.tradeFeeBps) / 100}%`} />
            {vol?.[entry.symbol] && <Stat label="24h volume" value={`$${fmt(vol[entry.symbol].volume, 0)}`} sub={`${vol[entry.symbol].trades} trades`} />}
          </div>
        </section>
        {!me ? (
          <section className="card"><p>Connect a wallet to trade.</p><div className="connect"><WalletMultiButton /></div></section>
        ) : !snap.hasTrader ? (
          <section className="card">
            <h2>Open a lean trading account</h2>
            <p className="muted small">One account per wallet on this engine, shared by all its markets (cross margin). Rent is about 0.01 XNT.</p>
            <button className="btn primary" disabled={!!busy} onClick={() => send("Open lean account", [L.openAccount(me, DEX)])}>Open account</button>
          </section>
        ) : (
          <div className="lean-side">
            <Account me={me} snap={snap} eq={eq} mm={mm} legMarkets={legMarkets} record={record} send={send} busy={busy} />
            <Ticket me={me} k={k} snap={snap} size={size} open={open} legMarkets={legMarkets} record={record} send={send} busy={busy} />
          </div>
        )}
      </div>
      {me && snap.hasTrader && (
        <div className="lean-grid lower">
          <Orders me={me} k={k} snap={snap} size={size} send={send} busy={busy} />
          <Shield me={me} snap={snap} send={send} busy={busy} />
          <Copy me={me} snap={snap} send={send} busy={busy} />
          <Record me={me} snap={snap} legMarkets={legMarkets} send={send} busy={busy} />
        </div>
      )}
      <div className="lean-grid lower">
        <Liquidity me={me ?? undefined} symbol={entry.symbol} k={k} snap={snap} send={send} busy={busy} />
      </div>
    </main>
  );
}

type P = { me: PublicKey; snap: Snap; send: Send; busy?: string };

function Account({ me, snap, eq, mm, legMarkets, record, send, busy }: P & { eq: bigint; mm: bigint; legMarkets: PublicKey[]; record: PublicKey[] }) {
  const [amt, setAmt] = useState("");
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

function Ticket({ me, k, snap, size, open, legMarkets, record, send, busy }: P & { k: L.LeanVaultKeys; size: bigint; open: bigint; legMarkets: PublicKey[]; record: PublicKey[] }) {
  const [amt, setAmt] = useState("0.001");
  const others = legMarkets.filter(x => !x.equals(k.market));
  // With one-click on, the browser's trading key signs (no wallet popup); else the wallet.
  const queue = (s: bigint, reduce: boolean, label: string) => snap.key
    ? send(label, [L.requestAs(snap.key.publicKey, me, k, s, reduce, others)], { key: snap.key })
    : send(label, [L.request(me, k, s, reduce, others)]);
  // First a maker's quote (the instant lane: filled in the slot it lands in, at the quoted price);
  // when none is offered, the queue (filled at the next median, a few seconds).
  const req = async (s: bigint, reduce: boolean, label: string) => {
    const q = await fetch(`/api/quote?network=${C.NETWORK}&lean=${k.market.toBase58()}&trader=${L.traderAddress(DEX, me).toBase58()}&size=${s}&life=${snap.key ? 6 : 20}`)
      .then(r => (r.ok ? r.json() : undefined)).catch(() => undefined) as L.LeanQuote | undefined;
    if (!q?.signature) return queue(s, reduce, label);
    const actor = snap.key?.publicKey ?? me;
    return send(`${label} at $${fmt(Number(q.price) / E6, 2)} (instant)`, L.takeQuote(actor, me, DEX, q, others, record), snap.key ? { key: snap.key } : undefined);
  };
  return (
    <section className="card">
      <h2>Trade</h2>
      <div className="lean-stats">
        <Stat label="Position" value={size === 0n ? "flat" : `${size > 0n ? "long" : "short"} ${qty(size < 0n ? -size : size)}`} sub={size === 0n ? undefined : `open PnL ${usd6(open)}`} />
      </div>
      {snap.pending ? (
        <p className="small">Waiting for the keeper: {snap.pending.size > 0n ? "buy" : "sell"} {qty(snap.pending.size < 0n ? -snap.pending.size : snap.pending.size)}
          {snap.pending.kind === 2 ? " (a standing order)" : snap.pending.kind === 3 ? " (copy)" : ""}… usually a few seconds.</p>
      ) : (
        <>
          <div className="lean-row">
            <input className="mono" inputMode="decimal" value={amt} onChange={e => setAmt(e.target.value)} aria-label="Size" />
            <button className="btn primary up" disabled={!!busy || !(Number(amt) > 0)} onClick={() => req(toE6(amt), false, `Buy ${amt}`)}>Buy</button>
            <button className="btn primary down" disabled={!!busy || !(Number(amt) > 0)} onClick={() => req(-toE6(amt), false, `Sell ${amt}`)}>Sell</button>
          </div>
          {size !== 0n && <button className="btn" disabled={!!busy} onClick={() => req(-size, true, "Close position")}>Close position</button>}
        </>
      )}
      <OneClick me={me} snap={snap} send={send} busy={busy} />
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
