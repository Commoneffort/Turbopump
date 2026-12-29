// Our maker's quotes (router `quote`, vault program `maker`): a price for one trading account,
// signed with the maker's key, good for a few slots. The taker's transaction carries it and fills
// in the slot it lands in. Used by GET /api/quote and by scripts/maker.ts (serve, for drills).
//
// The asset is read from the vault on chain (never taken from the caller), the price from the
// exchange-median service, refused when older than PRICE_MAX_AGE_MS (on lean it is also never better for the taker
// than the reporters' own median); the spread grows with the
// size and leans against the maker's position; no quote above MAX_NOTIONAL, or one that would take
// the maker's position on the asset past MAX_POSITION. The maker's margin is Percolator's: a quote
// the maker cannot afford fails on chain and the trade goes through the vault queue instead.
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import L from "./_layout.js";
import { FEED_SYMBOLS, PERCOLATOR, ROUTER, VAULT_PROGRAM } from "./_config.js";

const env = (k: string, d: number) => Number((globalThis as any).process?.env?.[k] ?? d);
export const SPREAD_BPS = () => env("MAKER_SPREAD_BPS", 2);
/** Extra bps for each $10,000 of the trade. */
export const IMPACT_BPS = () => env("MAKER_IMPACT_BPS", 1);
/** Extra bps for each $10,000 the maker already holds on the side the trade adds to. */
export const SKEW_BPS = () => env("MAKER_SKEW_BPS", 1);
export const MAX_NOTIONAL = () => env("MAKER_MAX_NOTIONAL", 20_000);
export const MAX_POSITION = () => env("MAKER_MAX_POSITION", 100_000);
/** How many slots a quote stays good for (X1 slots are ~0.36 s). */
export const QUOTE_SLOTS = () => env("MAKER_QUOTE_SLOTS", 6);
/** A taker may ask for a longer life (a wallet that asks its user first): up to MAX_LIFE slots,
 *  at LIFE_BPS_PER_SEC more spread for each second beyond QUOTE_SLOTS, since the taker holds the
 *  quote as an option for that long. */
export const MAX_LIFE = () => env("MAKER_MAX_LIFE", 40);
export const LIFE_BPS_PER_SEC = () => env("MAKER_LIFE_BPS_PER_SEC", 0.5);
const PRICE_MAX_AGE_MS = 2_000;
/** No quote while the exchanges' price is further than this (bps) from the market's mark: a
 *  trading key's quote must be within its band (0.5% by default) of Percolator's price, so such a
 *  quote would fail; the order then queues and fills at the oracle price instead. */
export const MAX_DRIFT_BPS = () => env("MAKER_MAX_DRIFT_BPS", 40);
const PRICE_URL = () => (globalThis as any).process?.env?.MAKER_PRICES ?? "http://jack0.x1.xyz:8090";
const JACK_SYMBOL: Record<string, string> = { XAU: "GOLD", XAG: "SILVER" };

/** A maker on a market; `asset` set: it quotes only that asset (a portfolio holding one asset is
 *  cheaper to bring current in TakeQuote than one holding them all). */
export type Maker = { kp: Keypair; portfolio: PublicKey; market: PublicKey; asset?: number };
const u16 = (d: Uint8Array, o: number) => d[o] | (d[o + 1] << 8);
const u32 = (d: Uint8Array, o: number) => (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16)) + d[o + 3] * 2 ** 24;
const u64 = (d: Uint8Array, o: number) => new DataView(d.buffer, d.byteOffset).getBigUint64(o, true);
const i128 = (d: Uint8Array, o: number) => BigInt.asIntN(128, u64(d, o) + (u64(d, o + 8) << 64n));

export const makerAccount = (wallet: PublicKey, market: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("maker"), market.toBuffer(), wallet.toBuffer()], new PublicKey(VAULT_PROGRAM))[0];
export const makerDelegate = (m: Maker) => PublicKey.findProgramAddressSync(
  [Buffer.from("matcher"), m.market.toBuffer(), m.portfolio.toBuffer(), m.kp.publicKey.toBuffer(), new PublicKey(VAULT_PROGRAM).toBuffer(), makerAccount(m.kp.publicKey, m.market).toBuffer()],
  new PublicKey(PERCOLATOR),
)[0];

export function quoteMessage(maker: PublicKey, trader: PublicKey, asset: number, size: bigint, price: bigint, expiry: bigint, id: bigint) {
  const m = new Uint8Array(114);
  const dv = new DataView(m.buffer);
  m.set(Buffer.from("TPQUOTE1"), 0);
  m.set(maker.toBuffer(), 8);
  m.set(trader.toBuffer(), 40);
  dv.setUint16(72, asset, true);
  const s = BigInt.asUintN(128, size);
  dv.setBigUint64(74, s & ((1n << 64n) - 1n), true);
  dv.setBigUint64(82, s >> 64n, true);
  dv.setBigUint64(90, price, true);
  dv.setBigUint64(98, expiry, true);
  dv.setBigUint64(106, id, true);
  return m;
}

/** The maker's position on each asset it holds (stored sizes, + = long), from its portfolio. */
function makerPositions(d: Uint8Array): Map<number, bigint> {
  const P = (L as any).portfolio, G = (L as any).leg;
  const out = new Map<number, bigint>();
  for (let i = 0; i < 16; i++) {
    const base = P.legs + i * P.leg_len;
    if (d[base + G.active] !== 1) continue;
    const q = i128(d, base + G.basis_pos_q);
    const abs = q < 0n ? -q : q;
    out.set(u32(d, base + G.asset_index), d[base + G.side] === 0 ? abs : -abs);
  }
  return out;
}

let nextId = Math.floor(Math.random() * 256);
const prices = new Map<string, { price: number; at: number }>();
/** The longest a quote waits for the price service: under one X1 slot (~0.34 s). */
const PRICE_WAIT_MS = 300;
/** Until when the price service is not asked again after it failed to answer (a warm process). */
let priceDownUntil = 0;
async function priceOf(symbol: string): Promise<number> {
  const sym = JACK_SYMBOL[symbol] ?? symbol;
  const cached = prices.get(sym);
  if (cached && Date.now() - cached.at < 300) return cached.price;
  if (Date.now() < priceDownUntil) throw new Error("the price service does not answer");
  const r = await fetch(`${PRICE_URL()}/v1/prices?symbols=${sym.toLowerCase()}`, { signal: AbortSignal.timeout(PRICE_WAIT_MS) })
    .catch(e => { priceDownUntil = Date.now() + 15_000; throw e; });
  const j: any = await r.json();
  const p = (j.prices ?? j.data ?? []).find((x: any) => String(x.symbol).toUpperCase() === sym);
  if (!p || p.status !== "ok" || !(p.price > 0)) throw new Error(`no price for ${symbol}`);
  if (Date.now() - new Date(p.updatedAt).getTime() > PRICE_MAX_AGE_MS) throw new Error(`price for ${symbol} is stale`);
  prices.set(sym, { price: p.price, at: Date.now() });
  return p.price;
}

export type QuoteOut = { maker: string; wallet: string; portfolio: string; delegate: string; makerAssets: number[]; vault: string; trader: string; asset: number; size: string; price: string; expiry: string; id: string; signature: string; symbol: string; spreadBps: number };

/** A signed quote for `trader` (a router trading account) to trade `size` (e6 units, + = buy) on
 *  `vault`'s market. Throws when no quote is offered. */
/** `makers`: our maker on each market (one key, a portfolio per market); the vault's market picks
 *  which one quotes. The vault and every portfolio are read at once. */
export async function makeQuote(conn: Connection, makers: Maker | Maker[], vault: PublicKey, trader: PublicKey, size: bigint, life = QUOTE_SLOTS()): Promise<QuoteOut> {
  life = Math.max(3, Math.min(MAX_LIFE(), Math.round(life)));
  if (size === 0n) throw new Error("no size");
  const all = Array.isArray(makers) ? makers : [makers];
  const V = (L as any).vault;
  const book = PublicKey.findProgramAddressSync([Buffer.from("book"), vault.toBuffer()], new PublicKey(ROUTER))[0];
  const [accs, slot] = await Promise.all([conn.getMultipleAccountsInfo([vault, book, ...all.map(x => x.portfolio)], "processed"), conn.getSlot("processed")]);
  const va = accs[0];
  if (!va || !va.owner.equals(new PublicKey(VAULT_PROGRAM))) throw new Error("unknown vault");
  const vd = new Uint8Array(va.data);
  const vm = new PublicKey(vd.slice(V.market, V.market + 32));
  const asset = u16(vd, V.asset_index);
  // The asset's own maker on this market if there is one, else the market's.
  let at = all.findIndex((x, i) => x.market.equals(vm) && x.asset === asset && !!accs[2 + i]);
  if (at < 0) at = all.findIndex((x, i) => x.market.equals(vm) && x.asset === undefined && !!accs[2 + i]);
  if (at < 0) throw new Error("no maker on this vault's market");
  const m = all[at], pd = new Uint8Array(accs[2 + at]!.data);
  const symbol = FEED_SYMBOLS[Buffer.from(vd.slice(V.oracle_feeds, V.oracle_feeds + 32)).toString("hex")];
  if (!symbol) throw new Error("unknown feed");
  const ref = await priceOf(symbol);
  const bd = accs[1] ? new Uint8Array(accs[1].data) : undefined;
  const mark = bd ? Number(u64(bd, (L as any).router.book.mark_price)) / 1e6 : 0;
  if (mark > 0 && Math.abs(ref - mark) / mark * 10_000 > MAX_DRIFT_BPS()) throw new Error("the market's price is too far from the exchanges' for a quote");
  const notional = (Math.abs(Number(size)) / 1e6) * ref;
  if (notional > MAX_NOTIONAL()) throw new Error("too large for a quote");
  const held = makerPositions(pd).get(asset) ?? 0n;
  // The maker takes the other side: a taker buy moves it short.
  const after = Number(held - size) / 1e6;
  if (Math.abs(after) * ref > MAX_POSITION()) throw new Error("maker position limit");
  const adds = Math.sign(after) === Math.sign(Number(held)) || held === 0n;
  const skew = adds ? (Math.abs(Number(held)) / 1e6 * ref / 10_000) * SKEW_BPS() : 0;
  const longer = Math.max(0, life - QUOTE_SLOTS()) * 0.36 * LIFE_BPS_PER_SEC();
  const spreadBps = SPREAD_BPS() + (notional / 10_000) * IMPACT_BPS() + skew + longer;
  const px = ref * (1 + (size > 0n ? 1 : -1) * spreadBps / 10_000);
  const price = BigInt(Math.round(px * 1e6));
  const expiry = BigInt(slot + life);
  // Ids rise with the slot (the maker's window of 4,096 used ids follows them), 256 a slot: one
  // after the other within a process, from a random start in a fresh one (a serverless function).
  const id = BigInt(slot) * 256n + BigInt(nextId++ % 256);
  const maker = makerAccount(m.kp.publicKey, m.market);
  const msg = quoteMessage(maker, trader, asset, size, price, expiry, id);
  const signature = ed25519.sign(msg, m.kp.secretKey.slice(0, 32));
  return {
    maker: maker.toBase58(), wallet: m.kp.publicKey.toBase58(), portfolio: m.portfolio.toBase58(), delegate: makerDelegate(m).toBase58(),
    makerAssets: [...makerPositions(pd).keys()], vault: vault.toBase58(), trader: trader.toBase58(), asset,
    size: size.toString(), price: price.toString(), expiry: expiry.toString(), id: id.toString(), signature: Buffer.from(signature).toString("base64"), symbol, spreadBps: Math.round(spreadBps * 100) / 100,
  };
}

// ---- lean v2 (2026-12-06): the same maker key quotes on the lean markets (api/_lean.ts LEAN_X1),
// against its lean portfolio there (vault program `lean_maker`: ["lean_mkr_pfl", maker account]).
// The router checks the quoted price within 1% of the lean market's mark.
export const leanMakerPortfolio = (makerAcc: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("lean_mkr_pfl"), makerAcc.toBuffer()], new PublicKey(VAULT_PROGRAM))[0];
export const leanMakerOwner = (makerAcc: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("lean_mkr"), makerAcc.toBuffer()], new PublicKey(VAULT_PROGRAM))[0];
/** Lean marks can trail the exchanges by a heartbeat (the router's band is 1% of the mark). */
export const LEAN_MAX_DRIFT_BPS = () => env("MAKER_LEAN_MAX_DRIFT_BPS", 60);
/** The most the exchanges' price and the reporters' median may differ for a quote (bps). */
const LEAN_MAX_APART_BPS = () => env("MAKER_LEAN_MAX_APART_BPS", 30);
/** Quote ids on lean: 64 a slot, so the vault program's window of 4,096 ids holds 64 slots of
 *  quotes, more than the longest life (MAX_LIFE). At 256 a slot it held 16: a newer quote taken
 *  first made an older, still good one useless. The first part keeps ids above every one already used
 *  on either network (devnet was at slot 538 million on 2026-12-29), since a window never moves back. */
const LEAN_ID_FROM = 540_000_000n * 192n;
/** Quotes signed and still good, by trading account: at most two of the largest at once. */
const outstanding = new Map<string, { until: number; notional: number }[]>();
export type LeanQuoteOut = { lean: true; maker: string; wallet: string; portfolio: string; owner: string; market: string; trader: string; asset: number; size: string; price: string; expiry: string; id: string; signature: string; symbol: string; spreadBps: number };

/** A quote on the lean `market` (one of `markets`) for the trading account `trader`. */
export async function makeLeanQuote(conn: Connection, kp: Keypair, markets: { symbol: string; market: string; feed: string }[], market: PublicKey, trader: PublicKey, size: bigint, life = QUOTE_SLOTS()): Promise<LeanQuoteOut> {
  life = Math.max(3, Math.min(MAX_LIFE(), Math.round(life)));
  if (size === 0n) throw new Error("no size");
  const entry = markets.find(x => x.market === market.toBase58());
  if (!entry) throw new Error("not a lean market");
  const maker = makerAccount(kp.publicKey, market);
  const pf = leanMakerPortfolio(maker);
  // The reporters' own latest posts (one submission account per seat, ["submission", feed, seat]).
  const feedBuf = Buffer.from(entry.feed, "hex");
  const subs = [0, 1, 2, 3, 4].map(i => PublicKey.findProgramAddressSync([Buffer.from("submission"), feedBuf, Buffer.from([i])], new PublicKey(ROUTER))[0]);
  // Asked while the chain is read, and not waited for long: the quote's life runs from `slot`, and
  // the reporters' posts are there when the service is down (2026-12-28: a dead service used up
  // 1.5 s of a 2 s quote, and takes failed with QuoteExpired).
  const asked = priceOf(entry.symbol);
  asked.catch(() => {});
  const [[ma, pa, ta, ...sa], slot] = await Promise.all([conn.getMultipleAccountsInfo([market, pf, trader, ...subs], "processed"), conn.getSlot("processed")]);
  if (!ma || !pa || pa.data.length < 904) throw new Error("no maker on this lean market");
  if (!ta || !ta.owner.equals(new PublicKey(ROUTER))) throw new Error("no such trading account");
  const md = new Uint8Array(ma.data), pd = new Uint8Array(pa.data);
  const asset = Number(u64(md, 8)), mark = Number(u64(md, 280)) / 1e6;
  // The median of the reporters' posts (price at 40, posted slot at 72) from the last 6 slots,
  // when at least two reporters posted.
  const median = (() => {
    const fresh = sa.map(a => (a ? new Uint8Array(a.data) : undefined))
      .filter((d): d is Uint8Array => !!d && d.length >= 88 && slot - Number(u64(d, 72)) <= 6)
      .map(d => Number(u64(d, 40)) / 1e6).filter(x => x > 0).sort((a, b) => a - b);
    if (fresh.length < 2) return undefined;
    const h = fresh.length >> 1;
    return fresh.length % 2 ? fresh[h] : (fresh[h - 1] + fresh[h]) / 2;
  })();
  // The exchanges' price and that median: the one that is worse for the taker, so that neither
  // being behind for a moment gives a price away; the median alone when the service fails.
  const seen = await asked.catch(e => { if (median === undefined) throw e; return median; });
  if (median !== undefined && Math.abs(seen / median - 1) * 10_000 > LEAN_MAX_APART_BPS()) throw new Error("the exchanges' price and the reporters' differ too much for a quote");
  const ref = median === undefined ? seen : size > 0n ? Math.max(seen, median) : Math.min(seen, median);
  if (mark > 0 && Math.abs(ref - mark) / mark * 10_000 > LEAN_MAX_DRIFT_BPS()) throw new Error("the lean mark is too far from the exchanges' price for a quote");
  const notional = (Math.abs(Number(size)) / 1e6) * ref;
  if (notional > MAX_NOTIONAL()) throw new Error("too large for a quote");
  // The maker's position on this market (its portfolio trades only here): legs at 136 + 96 i,
  // side at +1 (1 long, 2 short), market at +16, raw size at +48.
  let held = 0n;
  for (let i = 0; i < 8; i++) {
    const b = 136 + i * 96;
    if (pd[b] === 0 || !new PublicKey(pd.slice(b + 16, b + 48)).equals(market)) continue;
    const q = u64(pd, b + 48);
    held = pd[b + 1] === 2 ? -q : q;
  }
  const after = Number(held - size) / 1e6;
  if (Math.abs(after) * ref > MAX_POSITION()) throw new Error("maker position limit");
  // What the maker can carry: its money (collateral and locked margin; an open loss taken off, a
  // gain not counted) has to cover the initial margin of the position it would hold, and a little.
  let money = Number(u64(pd, 104)) + Number(u64(pd, 112));
  for (let i = 0; i < 8; i++) {
    const b = 136 + i * 96, side = pd[b + 1];
    if (pd[b] === 0) continue;
    const k = Number(u64(md, side === 1 ? 304 : 312)) - Number(u64(pd, b + 56));
    money += Number(u64(pd, b + 64)) + Math.min(0, Number(u64(pd, b + 48)) * k / (1e6 * 10_000));
  }
  if (Math.abs(after) > Math.abs(Number(held)) / 1e6 && Math.abs(after) * ref * Number(u64(md, 208)) / 10_000 * 1.05 > money / 1e6) throw new Error("the maker has too little margin for this size");
  const mine = (outstanding.get(trader.toBase58()) ?? []).filter(x => x.until >= slot);
  if (mine.reduce((t, x) => t + x.notional, notional) > 2 * MAX_NOTIONAL()) throw new Error("this account holds quotes it has not used yet");
  mine.push({ until: slot + life, notional });
  outstanding.set(trader.toBase58(), mine);
  if (outstanding.size > 1_000) for (const [t, xs] of outstanding) if (!xs.some(x => x.until >= slot)) outstanding.delete(t);
  const adds = Math.sign(after) === Math.sign(Number(held)) || held === 0n;
  const skew = adds ? (Math.abs(Number(held)) / 1e6 * ref / 10_000) * SKEW_BPS() : 0;
  const longer = Math.max(0, life - QUOTE_SLOTS()) * 0.36 * LIFE_BPS_PER_SEC();
  const spreadBps = SPREAD_BPS() + (notional / 10_000) * IMPACT_BPS() + skew + longer;
  const price = BigInt(Math.round(ref * (1 + (size > 0n ? 1 : -1) * spreadBps / 10_000) * 1e6));
  const expiry = BigInt(slot + life);
  const id = LEAN_ID_FROM + BigInt(slot) * 64n + BigInt(nextId++ % 64);
  const msg = quoteMessage(maker, trader, asset, size, price, expiry, id);
  const signature = ed25519.sign(msg, kp.secretKey.slice(0, 32));
  return {
    lean: true, maker: maker.toBase58(), wallet: kp.publicKey.toBase58(), portfolio: pf.toBase58(), owner: leanMakerOwner(maker).toBase58(), market: market.toBase58(),
    trader: trader.toBase58(), asset, size: size.toString(), price: price.toString(), expiry: expiry.toString(), id: id.toString(),
    signature: Buffer.from(signature).toString("base64"), symbol: entry.symbol, spreadBps: Math.round(spreadBps * 100) / 100,
  };
}
