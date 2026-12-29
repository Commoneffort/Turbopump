// The lean v2 engine path (Stage 1, 2026-12-05): account readers and instruction builders for
// lean vaults (vault program tags 50-58) and lean trading through the router (router tags 60-64,
// and Advance / RequestSettle / Settle, which branch on the vault's engine). Mirrors
// src/lean.rs, src/processor/lean_vault.rs and router/src/lean_core.rs; offsets are the
// engine's (pinned by the Rust tests in lean-tests/).
import { AccountMeta, Ed25519Program, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";

export const LEAN_PROGRAM = new PublicKey("E3ZM3KmZuW2s6fn4cp9mnv3vKdKxsK9RDYwV2Kmqvwze");
export const VAULT_PROGRAM = new PublicKey("BSync6F8gtJs3Wj4w8L6H3ZtS397w2XoCYGEAJGmeYX");
export const ROUTER_PROGRAM = new PublicKey("DkK9TSMpVXLq26HeqxTXLysXyRKDYHTKU94SLFDWgjw3");
export const BURN = new PublicKey("1nc1nerator11111111111111111111111111111111");

export const POS_SCALE = 1_000_000n;
/** Extra precision of the K indices (percolator-lean 1ca436a9): PnL = basis × ΔK / (POS_SCALE × K_SCALE). */
export const K_SCALE = 10_000n;
export const SIDE_LONG = 1;
export const SIDE_SHORT = 2;
export const MARKET_LEN = 456;
export const PORTFOLIO_LEN = 904;
export const DEX_LEN = 80;
/** Where a portfolio names its dex (for getProgramAccounts filters). */
export const PORTFOLIO_DEX_AT = 8;
/** The oldest price (slots) at which the router lets money out or a position grow (lean_vault.rs
 *  `PRICE_MAX_AGE_SLOTS`), and from when anyone may refresh one (`HEARTBEAT_AGE_SLOTS`). */
export const PRICE_MAX_AGE = 900n;
export const HEARTBEAT_AGE = 150n;
/** The stored premium of 0, and 1 bp of it. */
export const PREM_ZERO = 1n << 62n;
export const PREM_BP = 100_000_000n;
export const SLOTS_PER_8H = 72_000n;
/** `VaultState` account + `LeanExt` (state.rs `LEAN_VAULT_ACCOUNT_LEN`). */
export const LEAN_EXT_LEN = 152;

// ---- tags ----
export const V_OPEN_LEAN_VAULT = 50, V_PUSH = 51, V_HEARTBEAT = 52, V_TRADE = 53, V_ROLL = 54, V_HARVEST = 55,
  V_REQUIRE_FLAT = 56, V_TOP_UP = 57, V_LIQUIDATE = 58, V_OPEN_WORK_POOL = 47, V_REQUEST_DEPOSIT = 17,
  V_REQUEST_WITHDRAW = 18, V_CLAIM = 20;
export const R_OPEN_BOOK = 3, R_ADVANCE = 5, R_EXPIRE = 7, R_REQUEST_SETTLE = 9, R_SETTLE = 10,
  R_LEAN_OPEN_ACCOUNT = 60, R_LEAN_WITHDRAW = 61, R_LEAN_REQUEST = 62, R_LEAN_FILL = 64, R_LEAN_UNWIND = 66;
const OP_DEPOSIT = 6, OP_REFRESH = 10, OP_CLOSE_BROKE = 12, OP_CLEAR_DEAD_LEG = 13, OP_WIND_DOWN = 14, OP_RESOLVE = 16, OP_CLAIM_RESOLVED = 17, OP_DEPOSIT_BUFFER = 24;
export const STATUS_ACTIVE = 0, STATUS_WINDDOWN = 1, STATUS_RESOLVED = 2;

// ---- addresses ----
const pda = (seeds: (Buffer | Uint8Array)[], program: PublicKey) => PublicKey.findProgramAddressSync(seeds, program)[0];
const u64le = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; };
const i128le = (n: bigint) => { const b = Buffer.alloc(16); b.writeBigUInt64LE(BigInt.asUintN(64, n)); b.writeBigUInt64LE(BigInt.asUintN(64, n >> 64n), 8); return b; };

export const hexBytes = (hex: string) => Buffer.from(hex.replace(/^0x/, ""), "hex");
export const leanVaultAddress = (dex: PublicKey, feedHex: string) => pda([Buffer.from("canon"), dex.toBuffer(), hexBytes(feedHex), u64le(0n)], VAULT_PROGRAM);
export const vaultChild = (tag: string, vault: PublicKey) => pda([Buffer.from(tag), vault.toBuffer()], VAULT_PROGRAM);
export const dexVault = (dex: PublicKey) => pda([Buffer.from("dvlt"), dex.toBuffer()], LEAN_PROGRAM);
export const reportAddress = (feedHex: string) => pda([Buffer.from("report"), hexBytes(feedHex)], ROUTER_PROGRAM);
export const tallyAddress = (feedHex: string) => pda([Buffer.from("tally"), hexBytes(feedHex)], ROUTER_PROGRAM);
export const routerAuthority = () => pda([Buffer.from("authority")], ROUTER_PROGRAM);
export const bookAddress = (vault: PublicKey) => pda([Buffer.from("book"), vault.toBuffer()], ROUTER_PROGRAM);
export const requestAddress = (vault: PublicKey, owner: PublicKey, settlement: boolean) =>
  pda([Buffer.from("request"), vault.toBuffer(), owner.toBuffer(), Buffer.from([settlement ? 1 : 0])], ROUTER_PROGRAM);
export const traderAddress = (dex: PublicKey, wallet: PublicKey) => pda([Buffer.from("trader"), dex.toBuffer(), wallet.toBuffer()], ROUTER_PROGRAM);
export const traderPortfolio = (dex: PublicKey, wallet: PublicKey) => pda([Buffer.from("portfolio"), dex.toBuffer(), wallet.toBuffer()], ROUTER_PROGRAM);
/** A wallet's isolated account `sub` (1..255) on a lean dex (its own margin, one market at a time). */
export const isolatedAddress = (dex: PublicKey, wallet: PublicKey, sub: number) => pda([Buffer.from("isolated"), dex.toBuffer(), wallet.toBuffer(), Buffer.from([sub])], ROUTER_PROGRAM);
export const isolatedPortfolio = (trader: PublicKey) => pda([Buffer.from("portfolio"), trader.toBuffer()], ROUTER_PROGRAM);
/** One of a wallet's trading accounts on a lean dex: its main account (`sub` 0) or an isolated one.
 *  `owner` is whose address its requests and orders live at (the wallet's, or the isolated
 *  account's own: router `TraderState::owner`). */
export type LeanAcct = { wallet: PublicKey; sub: number; trader: PublicKey; portfolio: PublicKey; owner: PublicKey };
export const mainAcct = (dex: PublicKey, wallet: PublicKey): LeanAcct =>
  ({ wallet, sub: 0, trader: traderAddress(dex, wallet), portfolio: traderPortfolio(dex, wallet), owner: wallet });
export function isoAcct(dex: PublicKey, wallet: PublicKey, sub: number): LeanAcct {
  const trader = isolatedAddress(dex, wallet, sub);
  return { wallet, sub, trader, portfolio: isolatedPortfolio(trader), owner: trader };
}
export const acctOf = (dex: PublicKey, wallet: PublicKey, sub = 0) => (sub ? isoAcct(dex, wallet, sub) : mainAcct(dex, wallet));
/** Which of `wallet`'s accounts a request (`kind` "request") or order ("order", index `index`) at
 *  `address` on `vault` belongs to: the main one, else the isolated one whose address matches. */
export function acctAt(dex: PublicKey, wallet: PublicKey, vault: PublicKey, address: PublicKey, kind: "request" | "order", index = 0): LeanAcct | undefined {
  const at = (owner: PublicKey) => (kind === "request" ? requestAddress(vault, owner, false) : orderAddress(vault, owner, index));
  if (at(wallet).equals(address)) return mainAcct(dex, wallet);
  for (let sub = 1; sub <= 255; sub++) { const a = isoAcct(dex, wallet, sub); if (at(a.owner).equals(address)) return a; }
  return undefined;
}
export const epochAddress = (vault: PublicKey, epoch: bigint) => pda([Buffer.from("epoch"), vault.toBuffer(), u64le(epoch)], VAULT_PROGRAM);
export const ticketAddress = (vault: PublicKey, user: PublicKey) => pda([Buffer.from("ticket"), vault.toBuffer(), user.toBuffer()], VAULT_PROGRAM);

/** Every address of a lean vault (all derived; `market` is read from the vault). */
export function leanVaultKeys(dex: PublicKey, feedHex: string, market: PublicKey) {
  const vault = leanVaultAddress(dex, feedHex);
  return {
    dex, feedHex, vault, market,
    lp: vaultChild("lean_pfl", vault), lpOwner: vaultChild("lean_lp", vault), oracle: vaultChild("lean_oracle", vault),
    liq: vaultChild("lean_liqp", vault), liqOwner: vaultChild("lean_liq", vault),
    shareMint: vaultChild("shares", vault), buffer: vaultChild("buffer", vault), escrow: vaultChild("escrow", vault),
    pool: vaultChild("work_pool", vault), book: bookAddress(vault), report: reportAddress(feedHex), dexVault: dexVault(dex),
  };
}
export type LeanVaultKeys = ReturnType<typeof leanVaultKeys>;

// ---- readers ----
/** An account as read, or undefined when nobody has made it. Anyone can send coins to an address our
 *  programs have not used yet: it then exists, owned by the system program and empty, and is no more
 *  ours than before. Every read of a derived address goes through this. */
export const made = <T extends { owner: PublicKey; data: { length: number } }>(a: T | null | undefined): T | undefined =>
  a && a.data.length > 0 && !a.owner.equals(SystemProgram.programId) ? a : undefined;
const u8 = (d: Uint8Array, o: number) => d[o];
const u64 = (d: Uint8Array, o: number) => Buffer.from(d.buffer, d.byteOffset, d.byteLength).readBigUInt64LE(o);
const key = (d: Uint8Array, o: number) => new PublicKey(d.slice(o, o + 32));

export type LeanMarket = {
  status: number; marketId: bigint; dex: PublicKey; oracleAuth: PublicKey; mark: bigint; lastOracleSlot: bigint; maxStaleness: bigint;
  imBps: bigint; mmBps: bigint; liqFeeBps: bigint; tradeFeeBps: bigint; maxMoveBps: bigint; maxOi: bigint; insurance: bigint;
  oiLong: bigint; oiShort: bigint; rawLong: bigint; rawShort: bigint; kLong: bigint; kShort: bigint;
  minMm: bigint; rewardAccrued: bigint; buffer: bigint; fundingCfg: bigint; premium: bigint; premiumSlot: bigint; pool: bigint; owed: bigint;
};
export function decodeMarket(d: Uint8Array): LeanMarket {
  if (d.length !== MARKET_LEN) throw new Error("not a lean market");
  return {
    status: u8(d, 4), marketId: u64(d, 8), dex: key(d, 16), oracleAuth: key(d, 48), mark: u64(d, 280), lastOracleSlot: u64(d, 288),
    maxStaleness: u64(d, 264), imBps: u64(d, 208), mmBps: u64(d, 216), liqFeeBps: u64(d, 224), tradeFeeBps: u64(d, 232),
    maxMoveBps: u64(d, 240), maxOi: u64(d, 248), insurance: u64(d, 368), oiLong: u64(d, 320), oiShort: u64(d, 328),
    rawLong: u64(d, 336), rawShort: u64(d, 344), kLong: u64(d, 304), kShort: u64(d, 312),
    minMm: u64(d, 256), rewardAccrued: u64(d, 400), buffer: u64(d, 392), fundingCfg: u64(d, 272), premium: u64(d, 296), premiumSlot: u64(d, 440),
    pool: u64(d, 360), owed: u64(d, 376),
  };
}

/** The price is at most `maxAge` slots old (a market that winds down keeps its last one). */
export const priceCurrent = (m: LeanMarket, slot: bigint, maxAge = PRICE_MAX_AGE) =>
  m.status !== STATUS_ACTIVE || (m.mark !== 0n && slot - m.lastOracleSlot <= (maxAge < m.maxStaleness ? maxAge : m.maxStaleness));
/** The funding the engine charges now, in bps of the position per 8 hours: + = longs pay shorts.
 *  The premium of recent trade prices over the mark, fading since the last trade, up to the cap. */
export function fundingBps8h(m: LeanMarket, slot: bigint): number {
  const cap = Number((m.fundingCfg >> 32n) & 0xffffn), fade = m.fundingCfg >> 48n;
  if (cap === 0 || m.status !== STATUS_ACTIVE) return 0;
  const age = slot > m.premiumSlot ? slot - m.premiumSlot : 0n;
  // (A premium shrinks by the same amount every slot: a full one is gone after `fade` slots.)
  const top = Math.min(cap, Number(m.maxMoveBps)), size = Number(m.premium - PREM_ZERO) / Number(PREM_BP);
  const gone = fade === 0n ? 0 : top * Number(age) / Number(fade);
  return Math.sign(size) * Math.max(0, Math.abs(size) - gone);
}

export type LeanLeg = { slot: number; side: number; marketId: bigint; market: PublicKey; rawBasis: bigint; entryK: bigint; posPnl: bigint; lockedMm: bigint };
export type LeanPortfolio = { dex: PublicKey; owner: PublicKey; capital: bigint; totalLockedMm: bigint; totalMm: bigint; totalIm: bigint; legs: LeanLeg[] };
export function decodePortfolio(d: Uint8Array): LeanPortfolio {
  if (d.length !== PORTFOLIO_LEN) throw new Error("not a lean portfolio");
  const legs: LeanLeg[] = [];
  for (let i = 0; i < 8; i++) {
    const b = 136 + i * 96;
    if (u8(d, b) === 0) continue;
    legs.push({ slot: i, side: u8(d, b + 1), marketId: u64(d, b + 8), market: key(d, b + 16), rawBasis: u64(d, b + 48), entryK: u64(d, b + 56), posPnl: u64(d, b + 64), lockedMm: u64(d, b + 88) });
  }
  return { dex: key(d, 8), owner: key(d, 40), capital: u64(d, 104), totalLockedMm: u64(d, 112), totalMm: u64(d, 120), totalIm: u64(d, 128), legs };
}
/** The markets of an account's legs, ascending by number: what the engine wants from every call on
 *  the whole account (a flat leg whose gain is not paid yet included). */
export const legMarkets = (...portfolios: LeanPortfolio[]): PublicKey[] => {
  const by = new Map(portfolios.flatMap((p) => p.legs.map((l) => [l.marketId, l.market] as const)));
  return [...by.keys()].sort((a, b) => (a < b ? -1 : 1)).map((id) => by.get(id)!);
};

/** A leg's signed size (E6 units of the asset) (less than traded once its side was cut): basis × side OI / side basis (lean.rs `leg_size`). */
export function legSize(l: LeanLeg, m: LeanMarket): bigint {
  if (l.rawBasis === 0n || (l.side !== SIDE_LONG && l.side !== SIDE_SHORT)) return 0n;
  const [oi, raw] = l.side === SIDE_LONG ? [m.oiLong, m.rawLong] : [m.oiShort, m.rawShort];
  const q = raw === 0n ? 0n : oi >= raw ? l.rawBasis : (l.rawBasis * oi) / raw;
  return l.side === SIDE_LONG ? q : -q;
}
/** The share of its value a vault keeps as cash (the program's DEPLOYED_RESERVE_BPS). */
const RESERVE_BPS = 3_000;
/** The most of a trade on one side the vault takes right now, in position units: a mirror of its
 *  matcher (`lean_trade` in src/processor/lean_vault.rs, `fill_caps` in src/math.rs). A queued trade
 *  over this is cut to it, and one with no room at all fills with nothing traded.
 *  `held` = the vault's own position, `buys` = the trader buys, `closing` = the trade only shrinks
 *  the trader's position (it may use the whole position limit), `equity` = the vault's money on the
 *  engine now (its limits follow its value when that is less than at the last roll). */
export function vaultRoom(v: { lastNav: bigint; positionNavBps: number; fillNavBps: number; needsFlat: boolean; lpAtRoll: bigint }, held: bigint, mark: bigint, dial: number, buys: boolean, closing = false, equity?: bigint): bigint {
  if (mark === 0n) return 0n;
  const eq = equity === undefined ? v.lpAtRoll : equity > 0n ? equity : 0n;
  const live = v.lpAtRoll ? v.lastNav - (v.lpAtRoll > eq ? v.lpAtRoll - eq : 0n) : equity === undefined ? v.lastNav : eq * 10_000n / BigInt(10_000 - RESERVE_BPS);
  const nav = live < 0n ? 0n : live < v.lastNav ? live : v.lastNav;
  const abs = held < 0n ? -held : held;
  const shrink = held !== 0n && held > 0n === buys ? abs : 0n; // (a buy takes from a long vault)
  if (v.needsFlat) return shrink;
  const cap = (bps: number) => ((nav * BigInt(dial > 1 ? Math.floor(bps / Math.min(dial, 4)) : bps)) / 10_000n) * POS_SCALE / mark;
  const full = cap(v.positionNavBps), limit = closing ? full : full * 8_000n / 10_000n;
  let fill = cap(v.fillNavBps);
  if (!shrink && full > 0n) {
    const left = (full > abs ? full - abs : 0n) * 10_000n / full;
    fill = fill * (left > 1_000n ? left : 1_000n) / 10_000n;
  }
  const left = shrink ? limit : limit > abs ? limit - abs : 0n;
  // (A trade that shrinks the vault's position, or turns it over to at most the same size, has no cap.)
  const open = shrink + (fill < left ? fill : left), free = shrink * 2n;
  return open > free ? open : free;
}
/** A leg's PnL not yet settled (gain floored, loss rounded up, as the engine does). */
export function legPnl(l: LeanLeg, m: LeanMarket): bigint {
  let p = l.posPnl;
  if (l.rawBasis > 0n && (l.side === SIDE_LONG || l.side === SIDE_SHORT)) {
    const k = l.side === SIDE_LONG ? m.kLong : m.kShort;
    const sc = POS_SCALE * K_SCALE;
    if (k > l.entryK) p += (l.rawBasis * (k - l.entryK)) / sc;
    else if (l.entryK > k) p -= (l.rawBasis * (l.entryK - k) + sc - 1n) / sc;
  }
  return p;
}
/** Equity = collateral + every leg's open PnL (every leg's market must be in `markets`). */
export function equity(p: LeanPortfolio, markets: Map<string, LeanMarket>): bigint {
  let e = p.capital + p.totalLockedMm;
  for (const l of p.legs) {
    const m = markets.get(l.market.toBase58());
    if (!m) throw new Error(`market ${l.market.toBase58()} missing`);
    e += legPnl(l, m);
  }
  return e;
}
/** Maintenance margin of every leg (at least each market's dust floor). */
export function maintenance(p: LeanPortfolio, markets: Map<string, LeanMarket>): bigint {
  let mm = 0n;
  for (const l of p.legs) {
    const m = markets.get(l.market.toBase58())!;
    const size = legSize(l, m);
    if (size === 0n) continue;
    const need = ((size < 0n ? -size : size) * m.mark / POS_SCALE) * m.mmBps / 10_000n;
    mm += need > m.minMm ? need : m.minMm;
  }
  return mm;
}
/** The price one oracle step at `slot` can set on the way to `target` (lean.rs `next_step`). */
export function nextStep(m: LeanMarket, slot: bigint, target: bigint): bigint {
  if (m.oiLong === 0n && m.oiShort === 0n && m.rawLong === 0n && m.rawShort === 0n) return target;
  const bps = slot === m.lastOracleSlot + 1n && m.maxMoveBps > 1n ? m.maxMoveBps / 2n : m.maxMoveBps;
  let step = (m.mark * bps) / 10_000n;
  if (step < 1n) step = 1n;
  return target > m.mark ? (m.mark + step < target ? m.mark + step : target) : (m.mark - step > target ? m.mark - step : target);
}

/** The lean vault's extension (after the `VaultState` account). */
export function decodeLeanExt(d: Uint8Array) {
  const o = d.length - LEAN_EXT_LEN;
  if (Buffer.from(d.slice(o, o + 8)).toString() !== "PLLEAN01") throw new Error("not a lean vault");
  return { market: key(d, o + 8), tier: u8(d, o + 72), marketId: u64(d, o + 80) };
}

// ---- router book (router/src/state.rs) ----
export const MAX_PENDING = 128;
const BOOK_LEN = 120;
export type BookEntry = { id: bigint; target: bigint; request: PublicKey };
export function decodeBook(d: Uint8Array) {
  const b = Buffer.from(d.buffer, d.byteOffset, d.byteLength);
  const len = d[73];
  const entries: BookEntry[] = [];
  for (let i = 0; i < len; i++) {
    entries.push({
      id: b.readBigUInt64LE(BOOK_LEN + 8 * i),
      target: b.readBigInt64LE(BOOK_LEN + 8 * MAX_PENDING + 8 * i),
      request: new PublicKey(d.slice(BOOK_LEN + 16 * MAX_PENDING + 32 * i, BOOK_LEN + 16 * MAX_PENDING + 32 * i + 32)),
    });
  }
  return { len, markPublish: b.readBigInt64LE(80), markPrevPublish: b.readBigInt64LE(88), markPrice: b.readBigUInt64LE(96), entries };
}
export const markAtTarget = (book: ReturnType<typeof decodeBook>, target: bigint) => book.markPrevPublish < target && target <= book.markPublish;
/** A router request (`Request`). */
export function decodeRequest(d: Uint8Array) {
  const b = Buffer.from(d.buffer, d.byteOffset, d.byteLength);
  const lo = b.readBigUInt64LE(80), hi = b.readBigInt64LE(88);
  return { vault: key(d, 8), wallet: key(d, 40), id: b.readBigUInt64LE(72), size: (hi << 64n) | lo, target: b.readBigInt64LE(96), kind: d[113], orderIndex: d[114], reduceOnly: d[116] };
}

// ---- instructions ----
const w = (k: PublicKey): AccountMeta => ({ pubkey: k, isSigner: false, isWritable: true });
const r = (k: PublicKey): AccountMeta => ({ pubkey: k, isSigner: false, isWritable: false });
const s = (k: PublicKey): AccountMeta => ({ pubkey: k, isSigner: true, isWritable: true });
const vix = (keys: AccountMeta[], data: Buffer) => new TransactionInstruction({ programId: VAULT_PROGRAM, keys, data });
const rix = (keys: AccountMeta[], data: Buffer) => new TransactionInstruction({ programId: ROUTER_PROGRAM, keys, data });

/** OpenLeanVault: `market` is a fresh engine-owned account of `MARKET_LEN` (create it first); its
 *  key signs too. The market gets its first price from the first `heartbeat`, a slot later. */
export function openLeanVault(payer: PublicKey, k: LeanVaultKeys, mint: PublicKey) {
  return vix([s(payer), w(k.vault), w(k.dex), r(mint), w(k.shareMint), w(k.buffer), w(k.escrow), s(k.market), w(k.lp), r(k.lpOwner),
    r(k.oracle), r(k.report), r(LEAN_PROGRAM), r(VAULT_PROGRAM), r(TOKEN_PROGRAM_ID), r(SystemProgram.programId), w(BURN), w(k.liq), r(k.liqOwner)],
    Buffer.concat([Buffer.from([V_OPEN_LEAN_VAULT]), hexBytes(k.feedHex)]));
}
export const openWorkPool = (payer: PublicKey, k: LeanVaultKeys) =>
  vix([s(payer), r(k.vault), w(k.pool), r(SystemProgram.programId), r(tallyAddress(k.feedHex))], Buffer.from([V_OPEN_WORK_POOL]));
export const openBook = (payer: PublicKey, k: LeanVaultKeys) =>
  rix([s(payer), r(k.vault), w(k.book), r(SystemProgram.programId)], Buffer.from([R_OPEN_BOOK]));
export const heartbeat = (k: LeanVaultKeys) =>
  vix([r(k.vault), w(k.market), r(k.oracle), r(k.report), r(LEAN_PROGRAM)], Buffer.from([V_HEARTBEAT]));
export function rollFlat(cranker: PublicKey, k: LeanVaultKeys, mint: PublicKey, epoch: bigint) {
  return vix(rollAccounts(cranker, k, mint, epoch), Buffer.from([V_ROLL]));
}
function rollAccounts(cranker: PublicKey, k: LeanVaultKeys, mint: PublicKey, epoch: bigint): AccountMeta[] {
  return [s(cranker), w(k.vault), r(k.dex), w(k.market), w(k.lp), r(k.lpOwner), w(k.buffer), w(k.dexVault), r(mint), w(k.shareMint), w(k.escrow),
    w(epochAddress(k.vault, epoch)), r(LEAN_PROGRAM), r(TOKEN_PROGRAM_ID), r(SystemProgram.programId)];
}
export const harvest = (k: LeanVaultKeys, mint: PublicKey) =>
  vix([w(k.vault), r(k.dex), w(k.market), w(k.buffer), w(k.dexVault), r(mint), r(LEAN_PROGRAM), r(TOKEN_PROGRAM_ID), w(k.pool)], Buffer.from([V_HARVEST]));
export const requireFlat = (k: LeanVaultKeys) =>
  vix([w(k.vault), w(k.market), w(k.lp), r(k.buffer), r(k.shareMint), r(k.dex), r(LEAN_PROGRAM)], Buffer.from([V_REQUIRE_FLAT]));
export const topUp = (k: LeanVaultKeys, mint: PublicKey) =>
  vix([w(k.vault), r(k.dex), r(k.market), w(k.lp), w(k.buffer), w(k.dexVault), r(mint), r(LEAN_PROGRAM), r(TOKEN_PROGRAM_ID)], Buffer.from([V_TOP_UP]));
/** LeanLiquidate: `feeTo` is the caller's collateral token account; `others` = the markets of the
 *  victim's other legs; qty 0 = what makes its margin whole again. The vault takes on a position it
 *  does not hold the other side of only with the mark at the current median (the report). */
export const liquidate = (k: LeanVaultKeys, mint: PublicKey, victim: PublicKey, feeTo: PublicKey, others: PublicKey[] = [], qty = 0n) =>
  vix([w(feeTo), w(k.vault), r(k.dex), w(k.market), w(victim), w(k.lp), r(k.lpOwner), w(k.liq), r(k.liqOwner), w(k.buffer), r(mint),
    w(k.dexVault), r(LEAN_PROGRAM), r(TOKEN_PROGRAM_ID), r(k.report), ...others.map(w)], Buffer.concat([Buffer.from([V_LIQUIDATE]), u64le(qty)]));

/** Engine DepositCollateral: `owner` signs for `from`, into any portfolio. */
export const engineDeposit = (dex: PublicKey, mint: PublicKey, portfolio: PublicKey, owner: PublicKey, from: PublicKey, amount: bigint) =>
  new TransactionInstruction({ programId: LEAN_PROGRAM, keys: [r(dex), w(portfolio), s(owner), w(from), r(mint), w(dexVault(dex)), r(TOKEN_PROGRAM_ID)],
    data: Buffer.concat([Buffer.from([OP_DEPOSIT]), u64le(amount)]) });

/** Engine DepositBuffer: anyone adds to a market's bad-debt buffer (`owner` signs for `from`).
 *  Our markets' buffers have no withdraw authority: a gift that only ever pays bad debt. */
export const engineDepositBuffer = (dex: PublicKey, mint: PublicKey, market: PublicKey, owner: PublicKey, from: PublicKey, amount: bigint) =>
  new TransactionInstruction({ programId: LEAN_PROGRAM, keys: [r(dex), w(market), s(owner), w(from), r(mint), w(dexVault(dex)), r(TOKEN_PROGRAM_ID)],
    data: Buffer.concat([Buffer.from([OP_DEPOSIT_BUFFER]), u64le(amount)]) });

const eix = (keys: AccountMeta[], data: number[]) => new TransactionInstruction({ programId: LEAN_PROGRAM, keys, data: Buffer.from(data) });
/** Engine calls anyone may send. `markets` = `legMarkets` of the account.
 *  Refresh: settles an account at its markets' prices (refused when a position is broke). */
export const engineRefresh = (dex: PublicKey, portfolio: PublicKey, markets: PublicKey[]) => eix([r(dex), w(portfolio), ...markets.map(w)], [OP_REFRESH]);
/** Closes the positions whose loss the account cannot pay; the market's buffer pays the rest. */
export const engineCloseBroke = (dex: PublicKey, portfolio: PublicKey, markets: PublicKey[]) => eix([r(dex), w(portfolio), ...markets.map(w)], [OP_CLOSE_BROKE]);
/** On a market that winds down: closes a portfolio's position at the last price (after a refresh),
 *  so the market can resolve and the vault can pay its depositors out. */
export const clearDeadLeg = (market: PublicKey, portfolio: PublicKey) => eix([w(market), w(portfolio)], [OP_CLEAR_DEAD_LEG]);
export const startWindDown = (market: PublicKey) => eix([w(market)], [OP_WIND_DOWN]);
export const resolveMarket = (market: PublicKey) => eix([w(market)], [OP_RESOLVE]);
/** Pays the gain waiting in leg `slot` from its resolved market. */
export const claimResolved = (market: PublicKey, portfolio: PublicKey, slot: number) => eix([w(market), w(portfolio)], [OP_CLAIM_RESOLVED, slot]);

/** LeanOpenAccount: the wallet's main account, or with `sub` (1..255) one of its isolated accounts. */
export const openAccount = (wallet: PublicKey, dex: PublicKey, sub = 0) => {
  const a = acctOf(dex, wallet, sub);
  return rix([s(wallet), w(a.trader), w(a.portfolio), r(dex), r(LEAN_PROGRAM), r(SystemProgram.programId)], Buffer.from(sub ? [R_LEAN_OPEN_ACCOUNT, sub] : [R_LEAN_OPEN_ACCOUNT]));
};
/** What an account could take out now: free money, as far as money without open gains stays over its
 *  initial margin (open gains count only once settled and paid: `withdrawSteps` does that first). */
export function withdrawable(p: LeanPortfolio, markets: Map<string, LeanMarket>): bigint {
  let money = p.capital + p.totalLockedMm, im = 0n;
  for (const l of p.legs) {
    const m = markets.get(l.market.toBase58());
    if (!m) return 0n;
    const loss = legPnl(l, m) - l.posPnl;
    if (loss < 0n) money += loss;
    const q = legSize(l, m), value = ((q < 0n ? -q : q) * m.mark + POS_SCALE - 1n) / POS_SCALE;
    const need = (value * m.imBps + 9_999n) / 10_000n + 2n;
    if (q !== 0n) im += need > m.minMm ? need : m.minMm;
  }
  const over = money - im;
  return over <= 0n ? 0n : over < p.capital ? over : p.capital;
}
/** What to send before a withdrawal from an account with positions, all of it open to anyone: a
 *  price over a few minutes old is brought up to date (`median` sets the reporters' median), and
 *  the vault settled, so what it lost to the account is there to pay. */
export function withdrawSteps(p: LeanPortfolio | undefined, markets: Map<string, LeanMarket>, slot: bigint, vaults: LeanVaultKeys[], median: (feedHex: string) => TransactionInstruction): TransactionInstruction[] {
  return (p?.legs ?? []).flatMap((l) => {
    const m = markets.get(l.market.toBase58()), k = vaults.find((v) => v.market.equals(l.market));
    if (!m || !k) return [];
    return [...(priceCurrent(m, slot, PRICE_MAX_AGE / 2n) ? [] : [median(k.feedHex), heartbeat(k)]), engineRefresh(k.dex, k.lp, [k.market])];
  });
}
/** LeanWithdraw to the wallet's own token account; `legMarkets` = every market the account holds. */
/** `record`: the wallet's track record (`recordAccounts`), required once it has one. */
export const withdraw = (wallet: PublicKey, dex: PublicKey, mint: PublicKey, to: PublicKey, amount: bigint, legMarkets: PublicKey[], record: PublicKey[] = [], a = mainAcct(dex, wallet)) =>
  rix([s(wallet), w(a.trader), w(a.portfolio), r(dex), w(to), r(mint), w(dexVault(dex)), r(TOKEN_PROGRAM_ID), r(LEAN_PROGRAM),
    ...legMarkets.map(w), ...record.map(w)], Buffer.concat([Buffer.from([R_LEAN_WITHDRAW]), u64le(amount)]));
/** LeanRequest (`size` + buys); `others` = the markets of the account's other legs. */
export const request = (wallet: PublicKey, k: LeanVaultKeys, size: bigint, reduceOnly: boolean, others: PublicKey[], a = mainAcct(k.dex, wallet)) =>
  rix([s(wallet), w(a.trader), r(k.vault), w(k.book), w(requestAddress(k.vault, a.owner, false)), r(k.market),
    r(a.portfolio), r(SystemProgram.programId), ...others.map(r)],
    Buffer.concat([Buffer.from([R_LEAN_REQUEST]), i128le(size), Buffer.from([reduceOnly ? 1 : 0])]));
/** LeanRequest signed by `actor`: the wallet's approved trading key (router session on the dex,
 *  `sessionAddress(dex, wallet)`), which pays the request's deposit and bond. */
export const requestAs = (actor: PublicKey, wallet: PublicKey, k: LeanVaultKeys, size: bigint, reduceOnly: boolean, others: PublicKey[], a = mainAcct(k.dex, wallet)) =>
  rix([s(actor), w(a.trader), r(k.vault), w(k.book), w(requestAddress(k.vault, a.owner, false)), r(k.market),
    r(a.portfolio), r(SystemProgram.programId), ...others.map(r), w(sessionAddress(k.dex, wallet))],
    Buffer.concat([Buffer.from([R_LEAN_REQUEST]), i128le(size), Buffer.from([reduceOnly ? 1 : 0])]));
export const sessionAddress = (dex: PublicKey, wallet: PublicKey) => pda([Buffer.from("session"), dex.toBuffer(), wallet.toBuffer()], ROUTER_PROGRAM);
/** Advance a lean vault's book to the reporters' latest median. */
export const advance = (k: LeanVaultKeys) =>
  rix([r(routerAuthority()), r(k.vault), w(k.book), w(k.market), r(k.report), r(VAULT_PROGRAM), r(LEAN_PROGRAM), r(k.oracle)],
    Buffer.concat([Buffer.from([R_ADVANCE]), Buffer.alloc(16)]));
/** LeanFill of `wallet`'s request; `others` = the markets of its other legs; `order` = the
 *  standing order that queued it (a request of kind 2); `record` = the wallet's track record
 *  (`recordAccounts`), required once it has one. */
export const fill = (executor: PublicKey, k: LeanVaultKeys, wallet: PublicKey, others: PublicKey[], order?: PublicKey, record: PublicKey[] = [], a = mainAcct(k.dex, wallet)) =>
  rix([s(executor), w(requestAddress(k.vault, a.owner, false)), w(a.trader), w(wallet), w(k.book), w(k.vault), r(k.dex), w(k.market),
    w(a.portfolio), w(k.lp), r(k.lpOwner), r(k.oracle), r(routerAuthority()), r(VAULT_PROGRAM), r(LEAN_PROGRAM),
    ...(order ? [w(order)] : []), ...others.map(w), ...record.map(w)],
    Buffer.from([R_LEAN_FILL]));
/** LeanUnwind: closes a trader against a vault that has waited `UNWIND_GRACE_EPOCHS` to pay its
 *  leavers, at the current price. Open to anyone; the median and `advance` go before it. */
export const unwind = (caller: PublicKey, k: LeanVaultKeys, wallet: PublicKey, others: PublicKey[], record: PublicKey[] = [], a = mainAcct(k.dex, wallet)) =>
  rix([s(caller), r(k.report), r(a.trader), r(wallet), r(k.book), w(k.vault), r(k.dex), w(k.market), w(a.portfolio), w(k.lp), r(k.lpOwner), r(k.oracle),
    r(routerAuthority()), r(VAULT_PROGRAM), r(LEAN_PROGRAM), ...others.map(w), ...record.map(w)], Buffer.from([R_LEAN_UNWIND]));
/** The vault program's UNWIND_GRACE_EPOCHS and `unwind_allowed_slot`. */
export const UNWIND_GRACE_EPOCHS = 6n;
export const unwindFrom = (v: { epochStart: bigint; epochLen: bigint; flatRequired: bigint }) => {
  const end = v.epochStart + v.epochLen;
  return (end > v.flatRequired ? end : v.flatRequired) + v.epochLen * UNWIND_GRACE_EPOCHS;
};
export const requestSettle = (payer: PublicKey, k: LeanVaultKeys) =>
  rix([s(payer), w(k.vault), w(k.book), w(requestAddress(k.vault, payer, true)), r(SystemProgram.programId), r(routerAuthority()), r(VAULT_PROGRAM)],
    Buffer.from([R_REQUEST_SETTLE]));
/** Settle a lean vault's queued epoch settlement (queued by `payer`). */
export function settle(executor: PublicKey, payer: PublicKey, k: LeanVaultKeys, mint: PublicKey, epoch: bigint) {
  const roll = rollAccounts(executor, k, mint, epoch).slice(1);
  return rix([s(executor), w(requestAddress(k.vault, payer, true)), w(payer), w(k.book), r(routerAuthority()), ...roll, r(VAULT_PROGRAM), r(k.oracle)],
    Buffer.concat([Buffer.from([R_SETTLE]), u64le(0n)]));
}
/** Expires a request past its grace time. One a standing order queued must name that order
 *  (`order`: the router clears its queued slice there), else the router refuses it. */
export const expire = (caller: PublicKey, request: PublicKey, trader: PublicKey, wallet: PublicKey, book: PublicKey, order?: PublicKey, vault?: PublicKey) =>
  rix([s(caller), w(request), w(trader), w(wallet), w(book), ...(order ? [w(order)] : vault ? [r(vault)] : [])], Buffer.from([R_EXPIRE]));

// ---- standing orders (router place / cancel / trigger, tags 12-14) ----
export const R_PLACE_ORDER = 12, R_CANCEL_ORDER = 13, R_TRIGGER_ORDER = 14;
/** Order kinds on a lean vault (cross, ratio and liquidation orders are v16-only). */
export const ORDER_STOP = 0, ORDER_TAKE = 1, ORDER_TRAIL = 2, ORDER_LIMIT = 3, ORDER_TWAP = 4, ORDER_GRID = 5;
export const ORDER_MAGIC = Buffer.from("PRORDER1");
export const orderAddress = (vault: PublicKey, wallet: PublicKey, index: number) =>
  pda([Buffer.from("order"), vault.toBuffer(), wallet.toBuffer(), Buffer.from([index])], ROUTER_PROGRAM);
export function decodeOrder(d: Uint8Array) {
  const b = Buffer.from(d.buffer, d.byteOffset, d.byteLength);
  const lo = b.readBigUInt64LE(80), hi = b.readBigInt64LE(88);
  return {
    vault: key(d, 8), wallet: key(d, 40), index: d[72], kind: d[73], reduceOnly: d[74], side: b.readInt8(76), size: (hi << 64n) | lo,
    trigger: b.readBigUInt64LE(96), peak: b.readBigUInt64LE(104), nextTime: Number(b.readBigInt64LE(128)), expiry: Number(b.readBigInt64LE(136)), queuedId: b.readBigUInt64LE(144),
  };
}
/** PlaceOrder. Stop / take-profit / trail: size 0 = the whole position (trail: trigger = distance
 *  in bps). Limit: size and limit price. TWAP: size, `interval` seconds, `slices`. Grid: size,
 *  first level, `interval` = step, `slices` = turns (0 = until expiry). `budget`: lamports the order
 *  keeps to pay whoever triggers it. */
export function placeOrder(wallet: PublicKey, k: LeanVaultKeys, index: number, kind: number, size: bigint, trigger: bigint,
  o: { reduceOnly?: boolean; interval?: bigint; slices?: number; expiry?: bigint; budget?: bigint } = {}, a = mainAcct(k.dex, wallet)) {
  const d = Buffer.alloc(o.budget ? 56 : 48);
  d.writeUInt8(R_PLACE_ORDER, 0);
  d.writeUInt8(index, 1);
  d.writeUInt8(kind, 2);
  d.writeUInt8(o.reduceOnly ? 1 : 0, 3);
  i128le(size).copy(d, 4);
  d.writeBigUInt64LE(trigger, 20);
  d.writeBigInt64LE(o.interval ?? 0n, 28);
  d.writeUInt32LE(o.slices ?? 0, 36);
  d.writeBigInt64LE(o.expiry ?? 0n, 40);
  if (o.budget) d.writeBigUInt64LE(o.budget, 48);
  return rix([s(wallet), w(a.trader), r(k.vault), r(k.book), w(orderAddress(k.vault, a.owner, index)), r(k.market),
    r(a.portfolio), r(SystemProgram.programId)], d);
}
export const cancelOrder = (wallet: PublicKey, order: PublicKey) => rix([s(wallet), w(order)], Buffer.from([R_CANCEL_ORDER]));
/** TriggerOrder (anyone): `others` = the markets of the account's other legs. */
export const triggerOrder = (payer: PublicKey, k: LeanVaultKeys, wallet: PublicKey, index: number, others: PublicKey[] = [], a = mainAcct(k.dex, wallet)) =>
  rix([s(payer), w(orderAddress(k.vault, a.owner, index)), w(a.trader), w(wallet), r(k.vault), w(k.book),
    w(requestAddress(k.vault, a.owner, false)), r(k.market), r(a.portfolio), r(SystemProgram.programId), ...others.map(r)],
    Buffer.from([R_TRIGGER_ORDER]));

// ---- copy trading (router SetCopy 19, StopCopy 20, TriggerCopy 21) ----
export const R_SET_COPY = 19, R_STOP_COPY = 20, R_TRIGGER_COPY = 21;
export const COPY_MAGIC = Buffer.from("PRCOPY01");
/** A follower's copy on a lean dex (keyed by the dex, as a v16 copy is by its market). */
export const copyAddress = (dex: PublicKey, follower: PublicKey) => pda([Buffer.from("copy"), dex.toBuffer(), follower.toBuffer()], ROUTER_PROGRAM);
export const decodeCopy = (d: Uint8Array) => ({ market: key(d, 8), follower: key(d, 40), leader: key(d, 72), ratioBps: Buffer.from(d).readUInt32LE(104) });
/** SetCopy: follow `leader` at `ratioBps` of its leverage (10 XNT burned + 10 XNT to the leader on
 *  X1 when the leader changes); `maxNotional` 0 = no limit. */
export function setCopy(follower: PublicKey, dex: PublicKey, leader: PublicKey, ratioBps: number, maxNotional = 0n) {
  const d = Buffer.alloc(13);
  d.writeUInt8(R_SET_COPY, 0);
  d.writeUInt32LE(ratioBps, 1);
  d.writeBigUInt64LE(maxNotional, 5);
  return rix([s(follower), w(copyAddress(dex, follower)), w(traderAddress(dex, follower)), w(leader), r(traderAddress(dex, leader)),
    r(SystemProgram.programId), w(BURN)], d);
}
export const stopCopy = (follower: PublicKey, dex: PublicKey) => rix([s(follower), w(copyAddress(dex, follower))], Buffer.from([R_STOP_COPY]));
/** TriggerCopy (anyone) on one lean vault; `others` = the markets of either account's other legs. */
export const triggerCopy = (payer: PublicKey, k: LeanVaultKeys, follower: PublicKey, leader: PublicKey, others: PublicKey[] = [], size = 0n) =>
  rix([s(payer), w(copyAddress(k.dex, follower)), w(traderAddress(k.dex, follower)), r(follower), r(k.vault), w(k.book),
    w(requestAddress(k.vault, follower, false)), r(k.market), r(traderPortfolio(k.dex, follower)), r(traderAddress(k.dex, leader)),
    r(traderPortfolio(k.dex, leader)), r(SystemProgram.programId), ...others.map(r)],
    Buffer.concat([Buffer.from([R_TRIGGER_COPY]), i128le(size)]));

// ---- liquidation shield (router SetShield 41, TriggerShield 42, RemoveShield 43) ----
export const R_SET_SHIELD = 41, R_TRIGGER_SHIELD = 42, R_REMOVE_SHIELD = 43;
export const SHIELD_MAGIC = Buffer.from("PRSHIELD");
/** A wallet's shield on a lean dex. The wallet approves this address as delegate of its USDC
 *  account (an SPL approval, for at most the total) in the same transaction as `setShield`. */
export const shieldAddress = (dex: PublicKey, wallet: PublicKey) => pda([Buffer.from("shield"), dex.toBuffer(), wallet.toBuffer()], ROUTER_PROGRAM);
export const decodeShield = (d: Uint8Array) => {
  const b = Buffer.from(d.buffer, d.byteOffset, d.byteLength);
  return { market: key(d, 8), wallet: key(d, 40), step: b.readBigUInt64LE(72), maxTotal: b.readBigUInt64LE(80), used: b.readBigUInt64LE(88), triggerBps: b.readUInt16LE(96) };
};
/** SetShield: steps of `step`, at most `maxTotal`, acting within `triggerBps` (50-5,000) of the
 *  maintenance floor. */
export function setShield(wallet: PublicKey, dex: PublicKey, step: bigint, maxTotal: bigint, triggerBps: number) {
  const d = Buffer.alloc(19);
  d.writeUInt8(R_SET_SHIELD, 0);
  d.writeBigUInt64LE(step, 1);
  d.writeBigUInt64LE(maxTotal, 9);
  d.writeUInt16LE(triggerBps, 17);
  return rix([s(wallet), w(shieldAddress(dex, wallet)), r(dex), r(SystemProgram.programId)], d);
}
export const removeShield = (wallet: PublicKey, dex: PublicKey) => rix([s(wallet), w(shieldAddress(dex, wallet))], Buffer.from([R_REMOVE_SHIELD]));
/** TriggerShield on a lean dex (anyone): `source` = the wallet's approved token account,
 *  `legMarkets` = the market of every leg of its account. */
export const triggerShield = (payer: PublicKey, dex: PublicKey, mint: PublicKey, wallet: PublicKey, source: PublicKey, legMarkets: PublicKey[]) =>
  rix([s(payer), w(shieldAddress(dex, wallet)), r(traderAddress(dex, wallet)), w(source), r(dex), w(traderPortfolio(dex, wallet)), r(mint),
    w(dexVault(dex)), r(TOKEN_PROGRAM_ID), r(LEAN_PROGRAM), ...legMarkets.map(r)], Buffer.from([R_TRIGGER_SHIELD]));

// ---- track records (router OpenStats 15 / RefreshRecord 35, lean branch) ----
// A lean record counts profit from trading only: money put in through the engine (past the
// router) is found against the router's snapshot of the account and booked as deposited.
// ---- maker quotes (router LeanTakeQuote 65; vault LeanOpenMaker 59 / LeanMakerWithdraw 60) ----
export const R_LEAN_TAKE_QUOTE = 65, V_LEAN_OPEN_MAKER = 59, V_LEAN_MAKER_WITHDRAW = 60;
export const INSTRUCTIONS_SYSVAR = new PublicKey("Sysvar1nstructions1111111111111111111111111");
export const leanMakerAccount = (market: PublicKey, wallet: PublicKey) => pda([Buffer.from("maker"), market.toBuffer(), wallet.toBuffer()], VAULT_PROGRAM);
export const leanMakerOwner = (maker: PublicKey) => pda([Buffer.from("lean_mkr"), maker.toBuffer()], VAULT_PROGRAM);
export const leanMakerPortfolio = (maker: PublicKey) => pda([Buffer.from("lean_mkr_pfl"), maker.toBuffer()], VAULT_PROGRAM);
export function openLeanMaker(wallet: PublicKey, dex: PublicKey, market: PublicKey) {
  const maker = leanMakerAccount(market, wallet);
  return new TransactionInstruction({ programId: VAULT_PROGRAM, data: Buffer.from([V_LEAN_OPEN_MAKER]),
    keys: [s(wallet), w(maker), r(dex), r(market), w(leanMakerPortfolio(maker)), r(leanMakerOwner(maker)), r(LEAN_PROGRAM), r(SystemProgram.programId)] });
}
export function leanMakerWithdraw(wallet: PublicKey, dex: PublicKey, mint: PublicKey, market: PublicKey, to: PublicKey, amount: bigint) {
  const maker = leanMakerAccount(market, wallet);
  return new TransactionInstruction({ programId: VAULT_PROGRAM, data: Buffer.concat([Buffer.from([V_LEAN_MAKER_WITHDRAW]), u64le(amount)]),
    keys: [s(wallet), r(maker), r(dex), r(mint), w(leanMakerPortfolio(maker)), r(leanMakerOwner(maker)), w(to), w(dexVault(dex)), r(TOKEN_PROGRAM_ID), r(LEAN_PROGRAM), w(market)] });
}
/** A quote as /api/quote?lean= returns it. */
export type LeanQuote = { maker: string; wallet: string; portfolio: string; owner: string; market: string; asset: number; size: string; price: string; expiry: string; id: string; signature: string };
/** The Ed25519 check of the maker's signature, then LeanTakeQuote, for `actor` (the wallet or its
 *  trading key) on the account of `wallet` (main account). */
export function takeQuote(actor: PublicKey, wallet: PublicKey, dex: PublicKey, q: LeanQuote, others: PublicKey[], record: PublicKey[] = [], a: LeanAcct = mainAcct(dex, wallet)) {
  const maker = new PublicKey(q.maker), market = new PublicKey(q.market), trader = a.trader;
  const size = BigInt(q.size), price = BigInt(q.price), expiry = BigInt(q.expiry), id = BigInt(q.id);
  const msg = Buffer.alloc(114);
  msg.write("TPQUOTE1", 0, "ascii");
  maker.toBuffer().copy(msg, 8);
  trader.toBuffer().copy(msg, 40);
  msg.writeUInt16LE(q.asset, 72);
  const u = BigInt.asUintN(128, size);
  msg.writeBigUInt64LE(u & ((1n << 64n) - 1n), 74);
  msg.writeBigUInt64LE(u >> 64n, 82);
  msg.writeBigUInt64LE(price, 90);
  msg.writeBigUInt64LE(expiry, 98);
  msg.writeBigUInt64LE(id, 106);
  const verify = Ed25519Program.createInstructionWithPublicKey({ publicKey: new PublicKey(q.wallet).toBytes(), message: msg, signature: Buffer.from(q.signature, "base64") });
  const data = Buffer.alloc(41);
  data[0] = R_LEAN_TAKE_QUOTE;
  data.writeBigUInt64LE(u & ((1n << 64n) - 1n), 1);
  data.writeBigUInt64LE(u >> 64n, 9);
  data.writeBigUInt64LE(price, 17);
  data.writeBigUInt64LE(expiry, 25);
  data.writeBigUInt64LE(id, 33);
  const session = actor.equals(wallet) ? [] : [w(sessionAddress(dex, wallet))];
  const take = new TransactionInstruction({ programId: ROUTER_PROGRAM, data,
    keys: [s(actor), w(trader), w(a.portfolio), r(dex), w(market), w(maker), w(new PublicKey(q.portfolio)), r(new PublicKey(q.owner)),
      r(routerAuthority()), r(VAULT_PROGRAM), r(LEAN_PROGRAM), r(INSTRUCTIONS_SYSVAR), ...others.map(w), ...record.map(w), ...session] });
  return [verify, take];
}

export const R_OPEN_STATS = 15, R_REFRESH_RECORD = 35;
export const statsAddress = (dex: PublicKey, wallet: PublicKey) => pda([Buffer.from("stats"), dex.toBuffer(), wallet.toBuffer()], ROUTER_PROGRAM);
export const snapAddress = (dex: PublicKey, wallet: PublicKey) => pda([Buffer.from("lean_snap"), dex.toBuffer(), wallet.toBuffer()], ROUTER_PROGRAM);
/** What a fill or withdrawal of a wallet with a track record must name. */
export const recordAccounts = (dex: PublicKey, wallet: PublicKey) => [statsAddress(dex, wallet), snapAddress(dex, wallet)];
/** The markets of a record's last snapshot: a fill or withdrawal names them too (a position may have
 *  been liquidated away since). Record accounts and these, in one list. */
export const recordWith = (dex: PublicKey, wallet: PublicKey, snap: Uint8Array, legs: PublicKey[]) => {
  const d = Buffer.from(snap), more: PublicKey[] = [];
  for (let i = 0; i < d[80]; i++) {
    const at = 88 + 56 * i, m = key(d, at);
    if (d.readBigUInt64LE(at + 32) > 0n && !legs.some(x => x.equals(m)) && !more.some(x => x.equals(m))) more.push(m);
  }
  return [...recordAccounts(dex, wallet), ...more];
};
/** Opens `wallet`'s track record (anyone pays); `legMarkets` = every market it holds. */
export const openStats = (payer: PublicKey, dex: PublicKey, wallet: PublicKey, legMarkets: PublicKey[]) =>
  rix([s(payer), w(traderAddress(dex, wallet)), r(wallet), w(statsAddress(dex, wallet)), r(dex), r(traderPortfolio(dex, wallet)), r(SystemProgram.programId),
    w(snapAddress(dex, wallet)), ...legMarkets.map(r)], Buffer.from([R_OPEN_STATS]));
/** Brings a record to the account's value now (anyone); `legMarkets` = the markets of its legs
 *  now and at its last snapshot. */
export const refreshRecord = (dex: PublicKey, wallet: PublicKey, legMarkets: PublicKey[]) =>
  rix([r(traderAddress(dex, wallet)), r(traderPortfolio(dex, wallet)), r(dex), r(SystemProgram.programId), w(statsAddress(dex, wallet)), w(snapAddress(dex, wallet)),
    ...legMarkets.map(r)], Buffer.from([R_REFRESH_RECORD]));
export function decodeStats(d: Buffer) {
  const i = (o: number) => d.readBigInt64LE(o), u = (o: number) => d.readBigUInt64LE(o);
  return { startTime: Number(i(80)), startEquity: i(88), deposited: u(96), withdrawn: u(104), volume: u(112) + (u(120) << 64n),
    trades: d.readUInt32LE(128), daysUp: d.readUInt16LE(132), daysDown: d.readUInt16LE(134), lastTime: Number(i(136)), pnl: i(144),
    peakPnl: i(160), maxDrawdown: u(168) };
}
