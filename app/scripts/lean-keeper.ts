// Keeper and executor for the lean v2 vaults (Stage 1, 2026-12-05). Everything it does is
// permissionless; it only spends its own fees (and earns request bonds and liquidation fees):
//
// - Advance: a vault's book takes the reporters' latest median when a queued request needs it.
// - Fill / Settle: each request whose price the mark holds, one engine step a slot until the
//   lean market reaches it (a step is kept even when the fill has to wait for the next slot).
// - Expire: requests past their grace.
// - Epochs: a flat vault rolls directly; one holding a position queues a settlement at a delayed
//   price; when the leavers cannot be paid with the position open, RequireFlat.
// - Heartbeat: a new market's first price, and a quiet market's before anyone could wind it down.
// - TopUp: a thin LP gets the vault's cash reserve. Harvest: the fee rewards into the vault.
// - Liquidations: any portfolio on the dex under its maintenance margin on a vault's market is
//   taken over by that vault, as far as its margin needs (`LeanLiquidate`, paid the engine's fee);
//   one that cannot pay its loss is closed by the engine, the market's buffer paying the rest.
// - Settling: where winners wait for their gains, the losers' accounts are settled, so the money
//   is there. The end of a market: every account closed out of it, the market resolved, what it
//   still owes claimed into the accounts.
//
// Config: deploy/<network>.lean.json { dex, mint, vaults: [{ feed, market }] }.
// Run: NETWORK=x1-testnet RPC=... KEYPAIR=... npx tsx scripts/lean-keeper.ts
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as C from "../src/chain";
import * as L from "../src/lean";
import { medianMaker } from "./lean-post";
import bs58lib from "bs58";
const bs58 = (b: Uint8Array) => bs58lib.encode(b);

const NETWORK = process.env.NETWORK ?? "x1-testnet";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG = process.env.LEAN_CONFIG ?? `${HERE}/../../deploy/${NETWORK}.lean.json`;
const cfg = JSON.parse(fs.readFileSync(CONFIG, "utf8"));
const conn = new Connection(process.env.RPC ?? C.RPC_URL, { commitment: "confirmed", disableRetryOnRateLimit: true });
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(
  process.env.KEYPAIR ?? `${process.env.HOME}/.config/solana/percolator-x1/deployer.json`, "utf8"))));
const POLL_MS = Number(process.env.POLL_MS ?? 300);
const LIQ_SCAN_MS = Number(process.env.LIQ_SCAN_MS ?? 10_000);
const GRACE_SLOTS = 250n;
const SLOT_SECS = 0.4;
const ORDER_MARK_SECS = Number(process.env.ORDER_MARK_SECS ?? 15);
const HELD_MARK_SECS = Number(process.env.HELD_MARK_SECS ?? 60);
/** Vaults with standing orders or shields waiting (from the last scans): their mark is kept fresh. */
const watched = new Set<string>();
const HARVEST_MIN = 1_000_000n; // 1 USDC of accrued rewards
const TOPUP_BELOW_BPS = 4_000n;
const dex = new PublicKey(cfg.dex);
const mint = new PublicKey(cfg.mint);
const keys: L.LeanVaultKeys[] = cfg.vaults.map((v: any) => L.leanVaultKeys(dex, v.feed, new PublicKey(v.market)));
const feeTo = getAssociatedTokenAddressSync(mint, payer.publicKey);
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

// Where reporters post only now and then (Solana devnet), LEAN_POST_KEY makes the keeper post a
// seated key's price with each median it takes (scripts/lean-post.ts). Unset (X1): unchanged.
const { median, signersFor } = medianMaker(conn, payer, log);

/** Waits for a sent signature by polling its status, rebroadcasting the raw transaction every few
 *  tries. Returns the confirmed slot; throws `custom program error: 0x..` if it landed and failed,
 *  or if its blockhash expired without landing. Does not rely on websocket signature notifications,
 *  which this relay does not deliver. */
async function confirmBySig(sig: string, raw: Uint8Array | Buffer, lastValidBlockHeight: number): Promise<number> {
  for (let i = 0; i < 90; i++) {
    const st = (await conn.getSignatureStatus(sig, { searchTransactionHistory: false }).catch(() => null))?.value;
    if (st) {
      if (st.err) {
        const cu = (st.err as any)?.InstructionError?.[1]?.Custom;
        throw new Error(cu != null ? `custom program error: 0x${cu.toString(16)}` : JSON.stringify(st.err));
      }
      if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") return st.slot;
    }
    if (i % 8 === 7) await conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 2 }).catch(() => {});
    if (i % 4 === 3) {
      const h = await conn.getBlockHeight("confirmed").catch(() => 0);
      if (h > lastValidBlockHeight) throw new Error("block height exceeded (dropped)");
    }
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error("not confirmed after polling");
}

async function send(label: string, ixs: TransactionInstruction[], cu = 400_000): Promise<string | null> {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: cu }), ...ixs);
  tx.feePayer = payer.publicKey;
  try {
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    tx.recentBlockhash = blockhash;
    // Our reporter key signs when its post is in the transaction.
    tx.sign(payer, ...signersFor(ixs));
    const raw = tx.serialize();
    const sig = await conn.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 });
    // Confirm by polling the signature's status, not conn.confirmTransaction(sig): this relay
    // accepts a websocket handshake but does not deliver signature notifications, so the
    // subscription would block the full 30 s timeout even though the transaction lands in a few
    // slots. We poll getSignatureStatus (ws-independent), rebroadcasting now and then, until the
    // signature is confirmed or its blockhash's last valid height passes (truly dropped).
    const slot = await confirmBySig(sig, raw, lastValidBlockHeight);
    minSlot = Math.max(minSlot, slot);
    log(label, "ok", sig.slice(0, 12));
    return sig;
  } catch (e: any) {
    const m = String(e?.message ?? e);
    const code = m.match(/custom program error: (0x[0-9a-f]+)/)?.[1] ?? m.slice(0, 120);
    log(label, "failed", code);
    return null;
  }
}

/** The slot of the keeper's last confirmed transaction: reads see at least it, or the RPC (several
 *  nodes) can show a request already filled as still queued, and the keeper repeats work. */
let minSlot = 0;
async function read(keys: PublicKey[]) {
  for (let i = 0; ; i++) {
    try { return await conn.getMultipleAccountsInfo(keys, { commitment: "confirmed", minContextSlot: minSlot }); }
    catch (e: any) { if (i > 40 || !/Minimum context slot/.test(String(e?.message))) throw e; await new Promise(r => setTimeout(r, 200)); }
  }
}

/** Which of a wallet's accounts (main or isolated) a request or order address belongs to (cached:
 *  finding an isolated one derives up to 255 addresses). */
const owners = new Map<string, L.LeanAcct | undefined>();
function acctFor(wallet: PublicKey, vault: PublicKey, address: PublicKey, kind: "request" | "order", index = 0) {
  const key = address.toBase58();
  if (!owners.has(key)) owners.set(key, L.acctAt(dex, wallet, vault, address, kind, index));
  return owners.get(key);
}

/** Every market a portfolio's legs are on, fetched (with `known` reused). */
async function marketsFor(pfls: L.LeanPortfolio[], known: Map<string, L.LeanMarket>) {
  const want = [...new Set(pfls.flatMap(p => p.legs.map(l => l.market.toBase58())))].filter(k => !known.has(k));
  for (let i = 0; i < want.length; i += 100) {
    const infos = await conn.getMultipleAccountsInfo(want.slice(i, i + 100).map(k => new PublicKey(k)));
    infos.forEach((a, j) => a && known.set(want[i + j], L.decodeMarket(a.data)));
  }
  return known;
}

async function tickVault(k: L.LeanVaultKeys, slot: bigint) {
  const [va, ma, ba, la] = await read([k.vault, k.market, k.book, k.lp]);
  if (!va || !ma || !ba || !la) return;
  const v = C.decodeVault(k.vault, va.data);
  const m = L.decodeMarket(ma.data);
  const book = L.decodeBook(ba.data);
  const lp = L.decodePortfolio(la.data);
  const lpLeg = lp.legs.find(l => l.market.equals(k.market));
  const lpSize = lpLeg ? L.legSize(lpLeg, m) : 0n;

  // 1. Requests: advance to the median a waiting request needs, then fill / settle / expire.
  // The median is set only when someone aggregates the reporters' posts (anyone may): the
  // keeper does it in the advance's own transaction. The router takes a newer median while the
  // earliest target is still ahead of it, then only the first one at or after that target
  // (router `advance`); refused attempts fail in simulation and cost nothing.
  // (In slot time the fast lane below does this; here only what nobody filled is expired.)
  if (book.entries.length) {
    const earliest = book.entries.reduce((a, e) => (e.target < a ? e.target : a), book.entries[0].target);
    // (Without slot time a target is a unix time: a price for it exists only once it has passed.)
    const due = C.SLOT_TIME || BigInt(Math.floor(Date.now() / 1000)) >= BigInt(earliest);
    if (due && !C.SLOT_TIME && !L.markAtTarget(book, earliest) && BigInt(book.markPublish) < BigInt(earliest))
      await send(`advance ${k.feedHex.slice(0, 6)}`, [...(await median(k.feedHex)), L.advance(k)]);
    const reqs = await read(book.entries.map(e => e.request));
    for (let i = 0; i < book.entries.length; i++) {
      const e = book.entries[i], ra2 = reqs[i];
      if (!ra2) continue;
      const r = L.decodeRequest(ra2.data);
      if (L.markAtTarget(book, e.target) && !C.SLOT_TIME) {
        if (r.kind === 1) {
          await send(`settle ${k.feedHex.slice(0, 6)} epoch ${v.epoch}`, [L.settle(payer.publicKey, r.wallet, k, mint, v.epoch)]);
        } else if (r.kind === 0 || r.kind === 2 || r.kind === 3) {
          // A trader's own request, a standing order's (with the order), or a copy's; from its
          // main account or an isolated one (whose requests sit at the isolated account's address).
          const acct = acctFor(r.wallet, k.vault, e.request, "request");
          if (!acct) continue;
          const [pa, snap] = await read([acct.portfolio, L.snapAddress(dex, r.wallet)]);
          const others = pa ? L.decodePortfolio(pa.data).legs.map(l => l.market).filter(x => !x.equals(k.market)) : [];
          const order = r.kind === 2 ? L.orderAddress(k.vault, acct.owner, r.orderIndex) : undefined;
          // A wallet with a track record: the fill of its main account must name it (and books the
          // trade in it). An isolated account's trades are not in the record.
          const record = snap && !acct.sub ? L.recordAccounts(dex, r.wallet) : [];
          await send(`fill ${r.id} size ${r.size}${acct.sub ? ` (isolated ${acct.sub})` : ""}${order ? ` (order ${r.orderIndex})` : ""}${record.length ? " +record" : ""}`, [L.fill(payer.publicKey, k, r.wallet, others, order, record, acct)]);
        }
      } else if (C.SLOT_TIME ? slot > BigInt(e.target) + GRACE_SLOTS : BigInt(Math.floor(Date.now() / 1000)) > BigInt(e.target) + BigInt(C.ROUTER_GRACE_SECS)) {
        const acct = r.kind === 1 ? undefined : acctFor(r.wallet, k.vault, e.request, "request") ?? L.mainAcct(dex, r.wallet);
        const trader = acct ? acct.trader : k.book;
        // A standing order's request names its order (kind 2), as the fill does.
        const order = r.kind === 2 && acct ? L.orderAddress(k.vault, acct.owner, r.orderIndex) : undefined;
        await send(`expire ${r.id}${order ? ` (order ${r.orderIndex})` : ""}`, [L.expire(payer.publicKey, e.request, trader, r.wallet, k.book, order)]);
      }
    }
  }

  // 1b. The mark: standing orders and shields are judged at the book's mark, and the lean market
  // follows it, so with nothing queued it is refreshed (median aggregated + advance, one
  // transaction): every ORDER_MARK_SECS on a vault with orders or shields waiting, every
  // HELD_MARK_SECS on a market with positions (as the v16 executor does).
  if (!book.entries.length) {
    const age = C.SLOT_TIME ? Number(slot - BigInt(book.markPublish)) * SLOT_SECS : Date.now() / 1000 - Number(book.markPublish);
    const due = watched.has(k.vault.toBase58()) ? ORDER_MARK_SECS : m.oiLong + m.oiShort > 0n ? HELD_MARK_SECS : Infinity;
    if (age > due) await send(`refresh mark ${k.feedHex.slice(0, 6)} (${Math.round(age)} s old)`, [...(await median(k.feedHex)), L.advance(k)]);
  }

  // 2. The epoch.
  const over = slot >= v.epochStart + v.epochLen;
  if (over && (v.pendingDeposit > 0n || v.pendingWithdraw > 0n)) {
    if (lpSize === 0n) {
      const ok = await send(`roll ${k.feedHex.slice(0, 6)} epoch ${v.epoch}`, [L.rollFlat(payer.publicKey, k, mint, v.epoch)]);
      if (!ok && !v.needsFlat) await send("require-flat", [L.requireFlat(k)]);
    } else if (!book.entries.some(e => e.request.equals(L.requestAddress(k.vault, payer.publicKey, true))) && v.frozenUntil < Date.now() / 1000) {
      await send(`request-settle ${k.feedHex.slice(0, 6)}`, [L.requestSettle(payer.publicKey, k)]);
    }
  }

  // 3. Heartbeat (instant quotes and withdrawals need a price at most L.PRICE_MAX_AGE slots old),
  //    top-up, harvest.
  if (m.status === L.STATUS_ACTIVE && (m.mark === 0n || slot > m.lastOracleSlot + KEEP_FRESH_SLOTS)) await send(`heartbeat ${k.feedHex.slice(0, 6)}`, [...(await median(k.feedHex)), L.heartbeat(k)]);
  if (lpSize !== 0n && lpLeg) {
    const eq = lp.capital + lp.totalLockedMm + L.legPnl(lpLeg, m);
    if (eq * 10_000n < v.lastNav * TOPUP_BELOW_BPS) await send("top-up", [L.topUp(k, mint)]);
  }
  if (m.rewardAccrued >= HARVEST_MIN) await send(`harvest ${m.rewardAccrued}`, [L.harvest(k, mint)]);
}

/** Sends only what simulates cleanly (an order whose condition does not hold fails its simulation
 *  and costs nothing; nothing is logged for it). */
async function sendIfOk(label: string, ixs: TransactionInstruction[]) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ...ixs);
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  const sim = await conn.simulateTransaction(tx);
  if (sim.value.err) return null;
  return send(label, ixs);
}

/** Standing orders on the lean vaults: each one not waiting on a request it queued is triggered
 *  when its condition holds (stop, take-profit, trail, limit, grid, TWAP slice), or removed when
 *  it can do nothing more. The router checks the condition; the keeper is paid from the order's
 *  budget when it has one. */
/** An idle market's price is refreshed at this age (slots), well inside L.PRICE_MAX_AGE. */
const KEEP_FRESH_SLOTS = BigInt(process.env.KEEP_FRESH_SLOTS ?? 600);
let lastOrders = 0;
/** When a limit or grid order was last queued, and what was left of it: one that came back with
 *  nothing traded (the vault has no room, say) waits a little instead of paying for a try each scan. */
const queuedAs = new Map<string, { size: bigint; at: number }>();
const ORDER_RETRY_MS = 20_000;
const ORDER_SCAN_MS = Number(process.env.ORDER_SCAN_MS ?? 2_000);
async function scanOrders() {
  if (Date.now() - lastOrders < ORDER_SCAN_MS) return;
  lastOrders = Date.now();
  for (const k of keys) {
    const accts = await conn.getProgramAccounts(L.ROUTER_PROGRAM, { filters: [
      { memcmp: { offset: 0, bytes: bs58(L.ORDER_MAGIC) } }, { memcmp: { offset: 8, bytes: k.vault.toBase58() } }] });
    if (accts.length) watched.add(k.vault.toBase58()); else watched.delete(k.vault.toBase58());
    for (const a of accts) {
      const o = L.decodeOrder(a.account.data);
      if (o.queuedId !== 0n) continue;
      const acct = acctFor(o.wallet, k.vault, a.pubkey, "order", o.index);
      if (!acct) continue;
      const oid = a.pubkey.toBase58(), last = queuedAs.get(oid);
      if ((o.kind === L.ORDER_LIMIT || o.kind === L.ORDER_GRID) && last?.size === o.size && Date.now() - last.at < ORDER_RETRY_MS) continue;
      const [pa] = await read([acct.portfolio]);
      const others = pa ? L.decodePortfolio(pa.data).legs.map(l => l.market).filter(x => !x.equals(k.market)) : [];
      if (await sendIfOk(`trigger order ${o.index} of ${o.wallet.toBase58().slice(0, 6)}${acct.sub ? ` (isolated ${acct.sub})` : ""} (kind ${o.kind})`, [L.triggerOrder(payer.publicKey, k, o.wallet, o.index, others, acct)])) queuedAs.set(oid, { size: o.size, at: Date.now() });
    }
  }
}

/** Copies on the lean dex: each follower brought in line with its leader on every lean vault
 *  (sent only when the router finds the follower out of line: simulation first). */
let lastCopies = 0;
async function scanCopies() {
  if (Date.now() - lastCopies < ORDER_SCAN_MS) return;
  lastCopies = Date.now();
  const copies = await conn.getProgramAccounts(L.ROUTER_PROGRAM, { filters: [
    { memcmp: { offset: 0, bytes: bs58(L.COPY_MAGIC) } }, { memcmp: { offset: 8, bytes: dex.toBase58() } }] });
  for (const a of copies) {
    const c = L.decodeCopy(a.account.data);
    const [fp, lp] = await read([L.traderPortfolio(dex, c.follower), L.traderPortfolio(dex, c.leader)]);
    const legs = [fp, lp].flatMap(p => (p ? L.decodePortfolio(p.data).legs.map(l => l.market.toBase58()) : []));
    for (const k of keys) {
      const others = [...new Set(legs)].filter(m => m !== k.market.toBase58()).map(m => new PublicKey(m));
      await sendIfOk(`copy ${c.leader.toBase58().slice(0, 6)} -> ${c.follower.toBase58().slice(0, 6)}`, [L.triggerCopy(payer.publicKey, k, c.follower, c.leader, others)]);
    }
  }
}

/** Shields on the lean dex: each one asked to add a step when its account is near the
 *  maintenance floor (the router decides; sent only when the simulation passes). The approved
 *  token account is taken to be the wallet's associated one (what the page approves). Runs before
 *  the liquidation scan so a shielded account gets its margin first. */
let lastShields = 0;
async function scanShields() {
  if (Date.now() - lastShields < ORDER_SCAN_MS) return;
  lastShields = Date.now();
  const shields = await conn.getProgramAccounts(L.ROUTER_PROGRAM, { filters: [
    { memcmp: { offset: 0, bytes: bs58(L.SHIELD_MAGIC) } }, { memcmp: { offset: 8, bytes: dex.toBase58() } }] });
  for (const a of shields) {
    const sh = L.decodeShield(a.account.data);
    if (sh.used >= sh.maxTotal) continue;
    // A shield watches every market its account holds: their marks are kept fresh.
    for (const kk of keys) watched.add(kk.vault.toBase58());
    const [pa] = await read([L.traderPortfolio(dex, sh.wallet)]);
    if (!pa) continue;
    const legs = L.decodePortfolio(pa.data).legs.map(l => l.market);
    if (!legs.length) continue;
    await sendIfOk(`shield ${sh.wallet.toBase58().slice(0, 6)}`, [L.triggerShield(payer.publicKey, dex, mint, sh.wallet, getAssociatedTokenAddressSync(mint, sh.wallet), legs)]);
  }
}

/** Every account of the dex with a leg, our vaults' own two each left out unless `all`. */
async function holders(all = false) {
  const accts = await conn.getProgramAccounts(L.LEAN_PROGRAM, { filters: [{ dataSize: L.PORTFOLIO_LEN }, { memcmp: { offset: L.PORTFOLIO_DEX_AT, bytes: dex.toBase58() } }] });
  const own = new Set(all ? [] : keys.flatMap(k => [k.lp.toBase58(), k.liq.toBase58()]));
  return accts.filter(a => !own.has(a.pubkey.toBase58())).map(a => ({ key: a.pubkey, p: L.decodePortfolio(a.account.data) })).filter(x => x.p.legs.length);
}
/** What an account has lost since it was last settled (every market of its legs known). */
const unsettledLoss = (p: L.LeanPortfolio, markets: Map<string, L.LeanMarket>) =>
  p.legs.reduce((t, l) => { const d = L.legPnl(l, markets.get(l.market.toBase58())!) - l.posPnl; return d < 0n ? t - d : t; }, 0n);
/** The markets of an account's legs other than `k`'s. */
const othersOf = (p: L.LeanPortfolio, k: L.LeanVaultKeys) => L.legMarkets(p).filter(m => !m.equals(k.market));

let lastScan = 0;
const SETTLE_MIN = 1_000_000n; // 1 USDC of a loss not yet settled
async function scanLiquidations() {
  if (Date.now() - lastScan < LIQ_SCAN_MS) return;
  lastScan = Date.now();
  const pfls = await holders(true);
  const own = new Set(keys.flatMap(k => [k.lp.toBase58(), k.liq.toBase58()]));
  const markets = await marketsFor(pfls.map(x => x.p), new Map());
  for (const { key, p } of pfls) {
    let eq: bigint, mm: bigint;
    try { eq = L.equity(p, markets); mm = L.maintenance(p, markets); } catch { continue; }
    if (eq >= mm) {
      // A loser whose market owes winners more than it holds: settled, its loss pays them.
      const wanted = p.legs.some(l => { const m = markets.get(l.market.toBase58())!; return m.owed > m.pool + SETTLE_MIN; });
      if (wanted && unsettledLoss(p, markets) >= SETTLE_MIN) await sendIfOk(`settle account ${key.toBase58().slice(0, 8)}`, [L.engineRefresh(dex, key, L.legMarkets(p))]);
      continue;
    }
    const name = key.toBase58().slice(0, 8);
    if (eq < 0n && await sendIfOk(`close broke ${name} eq ${eq}`, [L.engineCloseBroke(dex, key, L.legMarkets(p))])) continue;
    if (own.has(key.toBase58())) continue; // a thin LP is topped up, not liquidated by itself
    // Its largest position on one of our markets first; the next scan takes the next one.
    const value = (l: L.LeanLeg) => { const m = markets.get(l.market.toBase58())!, q = L.legSize(l, m); return (q < 0n ? -q : q) * m.mark; };
    const legs = p.legs.filter(l => value(l) > 0n && keys.some(k => k.market.equals(l.market))).sort((a, b) => (value(a) > value(b) ? -1 : 1));
    for (const leg of legs) {
      const k = keys.find(k => k.market.equals(leg.market))!;
      if (await send(`liquidate ${name} eq ${eq} < mm ${mm}`, [L.liquidate(k, mint, key, feeTo, othersOf(p, k))], 600_000)) break;
    }
  }
}

// A wound-down market (its price went older than max_staleness and anyone called StartWindDown, or
// a loss emptied its buffer) keeps its last price. Every account in it is settled and closed there,
// losers first; then the market resolves, and what it still owes is paid into the accounts. All of
// it permissionless. Checked each liq scan.
let lastDead = 0;
async function clearDeadLegs() {
  if (Date.now() - lastDead < LIQ_SCAN_MS) return;
  lastDead = Date.now();
  const ms = await read(keys.map(k => k.market));
  const ending = keys.map((k, i) => ({ k, m: ms[i] ? L.decodeMarket(ms[i]!.data) : undefined })).filter(x => x.m && (x.m.status === L.STATUS_WINDDOWN || x.m.status === L.STATUS_RESOLVED));
  if (!ending.length) return;
  const all = await holders(true);
  const markets = await marketsFor(all.map(x => x.p), new Map());
  for (const { k, m } of ending) {
    const name = k.market.toBase58().slice(0, 6);
    const here = all.filter(x => x.p.legs.some(l => l.market.equals(k.market)));
    if (m!.status === L.STATUS_RESOLVED) {
      for (const { key, p } of here) await sendIfOk(`claim ${key.toBase58().slice(0, 8)} on ${name}`, [L.claimResolved(k.market, key, p.legs.find(l => l.market.equals(k.market))!.slot)]);
      continue;
    }
    const open = here.filter(x => x.p.legs.some(l => l.market.equals(k.market) && l.rawBasis > 0n));
    open.sort((a, b) => (unsettledLoss(a.p, markets) > unsettledLoss(b.p, markets) ? -1 : 1));
    for (const { key, p } of open) {
      const at = L.legMarkets(p), who = key.toBase58().slice(0, 8);
      if (!await sendIfOk(`close ${who} on ${name}`, [L.engineRefresh(dex, key, at), L.clearDeadLeg(k.market, key)]))
        await sendIfOk(`close broke ${who} on ${name}`, [L.engineCloseBroke(dex, key, at)]);
    }
    if (!open.length) await sendIfOk(`resolve ${name}`, [L.resolveMarket(k.market)]);
  }
}

// ---- the fast lane (slot time): the median, the mark and the fill in one transaction, sent so that
// it lands in the slot a request's price is due. It watches the books at `processed` and never
// waits for a confirmation: what the next read of the book shows decides what is sent next. A try
// that lands too early, or after someone else's, fails as a whole and changes nothing.
const WATCH_MS = Number(process.env.WATCH_MS ?? 250), BUSY_MS = Number(process.env.BUSY_MS ?? 130);
/** What a transaction asks for (X1 charges for it): measured, a fill with the price takes 105k to 190k. */
const FILL_CU = Number(process.env.FILL_CU ?? 260_000);
const TX_MAX = 1232;
let recentHash: { hash: string; at: number } | undefined;
async function blockhash() {
  if (!recentHash || Date.now() - recentHash.at > 5_000) recentHash = { hash: (await conn.getLatestBlockhash("confirmed")).blockhash, at: Date.now() };
  return recentHash.hash;
}
let nonce = 0;
/** Signs and sends without simulating or waiting. The compute limit differs a little every time, so
 *  a repeat is a new transaction. False when it does not fit in one. */
async function fire(ixs: TransactionInstruction[]): Promise<boolean> {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: FILL_CU + (nonce++ % 500) }), ...ixs);
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = await blockhash();
  if (tx.compileMessage().serialize().length + 65 > TX_MAX) return false;
  tx.sign(payer, ...signersFor(ixs));
  await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 0 });
  return true;
}
type Job = { fill?: TransactionInstruction; settle?: PublicKey; label: string; first: number; tries: number; sentAt: number; checked?: boolean };
/** Requests seen waiting, by address and id. */
const jobs = new Map<string, Job>();
async function jobFor(k: L.LeanVaultKeys, e: L.BookEntry, slot: number): Promise<Job | undefined> {
  const id = `${e.request.toBase58()}:${e.id}`;
  const had = jobs.get(id);
  // (Its accounts are read again after a few tries: the wallet may have opened a record meanwhile.)
  if (had && had.tries % 6 !== 5) return had;
  const ra = await conn.getAccountInfo(e.request, "processed");
  if (!ra) return had;
  const r = L.decodeRequest(ra.data);
  const job: Job = { label: `${r.id} size ${r.size}`, first: had?.first ?? slot, tries: had?.tries ?? 0, sentAt: had?.sentAt ?? 0 };
  if (r.kind === 1) Object.assign(job, { settle: r.wallet, label: "settlement" });
  else {
    const acct = acctFor(r.wallet, k.vault, e.request, "request");
    if (!acct) return undefined;
    const [pa, snap] = await conn.getMultipleAccountsInfo([acct.portfolio, L.snapAddress(dex, r.wallet)], "processed");
    const others = pa ? L.decodePortfolio(pa.data).legs.map(l => l.market).filter(x => !x.equals(k.market)) : [];
    const order = r.kind === 2 ? L.orderAddress(k.vault, acct.owner, r.orderIndex) : undefined;
    job.fill = L.fill(payer.publicKey, k, r.wallet, others, order, snap && !acct.sub ? L.recordAccounts(dex, r.wallet) : [], acct);
  }
  jobs.set(id, job);
  return job;
}
/** A settlement's instruction: it names the vault's epoch, read when it is due. */
async function settleIx(k: L.LeanVaultKeys, wallet: PublicKey) {
  const va = await conn.getAccountInfo(k.vault, "processed");
  return va ? L.settle(payer.publicKey, wallet, k, mint, C.decodeVault(k.vault, va.data).epoch) : undefined;
}
async function serve(k: L.LeanVaultKeys, book: ReturnType<typeof L.decodeBook>, slot: number) {
  const earliest = book.entries.reduce((a, e) => (e.target < a ? e.target : a), book.entries[0].target);
  const ready = L.markAtTarget(book, earliest);
  const list = book.entries.filter(e => (ready ? L.markAtTarget(book, e.target) : e.target === earliest)).slice(0, 6);
  await Promise.all(list.map(async (e, i) => {
    const job = await jobFor(k, e, slot);
    // A read is a slot or so behind, and what is sent now lands one or two slots later. The price
    // is taken by the first request's transaction; the others follow once the mark holds it.
    if (!job || slot < Number(earliest) - 1 || (!ready && i > 0)) return;
    if (slot - job.sentAt < (ready ? 2 : 1) || (job.tries > 12 && slot - job.sentAt < 10)) return;
    job.sentAt = slot;
    const n = job.tries++;
    if (ready) {
      const ix = job.settle ? await settleIx(k, job.settle) : job.fill;
      if (ix) await fire([ix]);
      return;
    }
    // Every fourth try takes the median as it stands: one somebody else set may be the price
    // this request is due, and setting a newer one over it would lose it.
    const price = [...(n % 4 === 3 ? [] : await median(k.feedHex)), L.advance(k)];
    if (job.settle || !await fire([...price, job.fill!])) await fire(price);
  }));
}
async function fastLane() {
  const busy = new Set<number>();
  for (;;) {
    let waiting = false;
    try {
      const res = await conn.getMultipleAccountsInfoAndContext(keys.map(k => k.book), "processed");
      const open = new Set<string>();
      res.value.forEach((a, i) => {
        if (!a) return;
        const book = L.decodeBook(a.data);
        book.entries.forEach(e => open.add(`${e.request.toBase58()}:${e.id}`));
        if (!book.entries.length) return;
        waiting = true;
        if (busy.has(i)) return;
        busy.add(i);
        serve(keys[i], book, res.context.slot).catch(e => log("fast lane", String(e?.message ?? e).slice(0, 120))).finally(() => busy.delete(i));
      });
      for (const [id, j] of jobs) if (!open.has(id)) { if (j.tries) log(`done ${j.label} in ${res.context.slot - j.first} slots, ${j.tries} tries`); jobs.delete(id); }
    } catch (e: any) { log("fast lane", String(e?.message ?? e).slice(0, 120)); }
    await new Promise(r => setTimeout(r, waiting ? BUSY_MS : WATCH_MS));
  }
}

// A rate-limited RPC can reject a request nobody awaits any more (a confirmation's subscription):
// logged, not fatal.
process.on("unhandledRejection", e => log("unhandled:", String((e as any)?.message ?? e).slice(0, 160)));

async function main() {
  log(`lean keeper on ${NETWORK}: ${keys.length} vault(s) on dex ${dex.toBase58()}, key ${payer.publicKey.toBase58()}`);
  // Each part fails on its own (a rate-limited scan must not stop fills); a repeated error is
  // logged at most once a minute.
  const said = new Map<string, number>();
  const step = async (label: string, f: () => Promise<unknown>) => {
    try { await f(); } catch (e: any) {
      const m = String(e?.message ?? e).slice(0, 200);
      const key = `${label} ${m.slice(0, 40)}`;
      if (Date.now() - (said.get(key) ?? 0) > 60_000) { said.set(key, Date.now()); log(`${label} error`, m); }
    }
  };
  if (C.SLOT_TIME) void fastLane();
  for (;;) {
    let slot = 0n;
    await step("slot", async () => { slot = BigInt(await conn.getSlot("confirmed")); });
    if (slot > 0n) for (const k of keys) await step(`vault ${k.feedHex.slice(0, 6)}`, () => tickVault(k, slot));
    await step("orders", scanOrders);
    await step("copies", scanCopies);
    await step("shields", scanShields);
    await step("liquidations", scanLiquidations);
    await step("dead legs", clearDeadLegs);
    await new Promise(r => setTimeout(r, POLL_MS));
  }
}
main();
