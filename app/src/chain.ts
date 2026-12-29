// Account decoding and instruction building for the vault program and Percolator. Offsets come
// from layout.json, which a Rust test exports from the program and engine types.
import { Ed25519Program, AddressLookupTableAccount, Transaction,
  AccountMeta,
  Commitment,
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import L from "./layout.json";
/** The programs' layout and constants, as the tests export them (app/src/layout.json). */
export const LAYOUT = L;
import D from "./devnet.json";
import X from "./x1-testnet.json";

/** Which deployment this build (VITE_NETWORK) or process (NETWORK) talks to: Solana devnet, or
 *  X1 testnet. The programs and their addresses are the same on both; the market, the test
 *  USDC and the price source differ. X1 has no Pyth: prices there are posted by the router's
 *  reporter key (see `reportAddress`). */
const NETWORK_KEY = "percolator-vaults:network";
function chosenNetwork(): string | undefined {
  // In the browser the visitor chooses (the switch in the header, or a link: ?network=x1 for X1
  // testnet, ?network=solana for Solana devnet; the longer x1-testnet and devnet work too), and
  // the choice is remembered.
  if (typeof window !== "undefined") {
    try {
      const q = new URLSearchParams(window.location.search).get("network");
      if (q) localStorage.setItem(NETWORK_KEY, q);
      const saved = localStorage.getItem(NETWORK_KEY);
      if (saved) return saved;
    } catch { /* no storage: the build's default */ }
  }
  return (import.meta as any).env?.VITE_NETWORK ?? (globalThis as any).process?.env?.NETWORK;
}
export const NETWORK: "devnet" | "x1-testnet" = /^x1/.test(chosenNetwork() ?? "") ? "x1-testnet" : "devnet";
/** The network as the address bar names it: `?network=x1` or `?network=solana`. */
export const NETWORK_PARAM = NETWORK === "x1-testnet" ? "x1" : "solana";
// The address always says which network the page shows, so a link copied from it opens the same
// network for whoever receives it (without this a link made on X1 opened Solana devnet, the
// default, for a new visitor: other names, other records, no pictures). Whatever else the
// address holds (the page after the #) stays as it is.
if (typeof window !== "undefined" && typeof history !== "undefined") {
  try {
    const u = new URL(window.location.href);
    if (u.searchParams.get("network") !== NETWORK_PARAM) {
      u.searchParams.set("network", NETWORK_PARAM);
      history.replaceState(history.state, "", u.pathname + u.search + u.hash);
    }
  } catch { /* an address the browser will not rewrite: the page works as before */ }
}
/** Switches the page to the other deployment (everything is re-read, so the page reloads). */
export function setNetwork(n: "devnet" | "x1-testnet") {
  try { localStorage.setItem(NETWORK_KEY, n); } catch { /* ignore */ }
  window.location.href = `${window.location.pathname}?network=${n === "x1-testnet" ? "x1" : "solana"}`;
}
/** The coin that pays fees and rent. */
export const COIN = NETWORK === "x1-testnet" ? "XNT" : "SOL";
export const NETWORK_NAME = NETWORK === "x1-testnet" ? "X1 testnet" : "Solana devnet";
export const X1 = NETWORK === "x1-testnet";
// A script can be pointed at another deployment of the same programs (a local rehearsal) by
// passing its manifest in MANIFEST_JSON.
const override = (globalThis as any).process?.env?.MANIFEST_JSON as string | undefined;
const M: typeof D = override ? JSON.parse(override) : X1 ? X : D;
if (!M.market) throw new Error(`no market for ${NETWORK} yet (src/${NETWORK}.json is filled in when the market is set up)`);
export const MANIFEST = M;

/** The RPC: the page's build setting, or (services on our server) `RPC`, which deploy/x1-services.sh
 *  points at the local relay (scripts/rpc-relay.ts) so that every service shares its connection. */
export const RPC_URL: string = (import.meta as any).env?.VITE_RPC_URL ?? (globalThis as any).process?.env?.RPC ?? (X1 ? "https://rpc.testnet.x1.xyz" : "https://api.devnet.solana.com");
export const VAULT_PROGRAM = new PublicKey(M.vault_program);
export const PERCOLATOR = new PublicKey(M.percolator_program);
export const MARKET = new PublicKey(M.market);
export const MINT = new PublicKey(M.collateral_mint);
export const PERC_VAULT = new PublicKey(M.percolator_vault);
export const PERC_VAULT_AUTH = new PublicKey(M.percolator_vault_authority);
/** Every Percolator market this site trades on. The first is the network's original market
 *  (`market` in the manifest: every account opened before the split lives there, all assets
 *  on it); `markets` adds more, each with its own collateral account, so that trades on
 *  different markets do not wait on one another (a chain limits the compute that may write one
 *  account in a block). A market's assets are listed by its vaults. */
export type MarketInfo = { key: PublicKey; percVault: PublicKey; percVaultAuth: PublicKey };
export const MARKETS: MarketInfo[] = [
  { key: MARKET, percVault: PERC_VAULT, percVaultAuth: PERC_VAULT_AUTH },
  ...(((M as any).markets ?? []) as { market: string; percolator_vault: string; percolator_vault_authority: string }[])
    .filter(x => x.market !== M.market)
    .map(x => ({ key: new PublicKey(x.market), percVault: new PublicKey(x.percolator_vault), percVaultAuth: new PublicKey(x.percolator_vault_authority) })),
];
export const isOurMarket = (m: PublicKey) => MARKETS.some(x => x.key.equals(m));
/** The market of the wallet the page serves (`setActiveMarket`): addresses and listings default
 *  to it. Services that serve every market name the market (or the vault) instead. Each wallet
 *  lives on one market with all its accounts, so its margin is shared across assets as before. */
let ACTIVE = MARKET;
export const activeMarket = () => ACTIVE;
export const setActiveMarket = (m: PublicKey) => { ACTIVE = isOurMarket(m) ? m : MARKET; };
/** The markets added by the split: a new wallet is placed on one of them by its address, the
 *  same one every time (a wallet with an account on the original market stays there). Closed
 *  since 2026-11-07 (`split_open` in the network's file): X1 trades on the original market only,
 *  as keeping five markets current cost ~10 XNT an hour. The four stay in MARKETS, so what is
 *  held there can still be read; nothing places a wallet or a deposit there. */
export const SPLIT_OPEN = !!(M as any).split_open;
export const NEW_MARKETS = SPLIT_OPEN ? MARKETS.slice(1) : [];
/** The market `wallet` lives on: the first market where it has a main trading account (the
 *  original market first), else the one it is placed on. One read. */
export async function homeMarket(conn: Connection, wallet: PublicKey): Promise<PublicKey> {
  if (!NEW_MARKETS.length) return MARKET;
  const accs = await conn.getMultipleAccountsInfo(MARKETS.map(m => traderAddress(wallet, 0, m.key)), "confirmed");
  const i = accs.findIndex(a => !!a);
  return i >= 0 ? MARKETS[i].key : placedMarket(wallet);
}
export const placedMarket = (wallet: PublicKey) => (NEW_MARKETS.length ? NEW_MARKETS[new DataView(wallet.toBytes().buffer).getUint32(0, true) % NEW_MARKETS.length].key : MARKET);
export const marketInfo = (m: PublicKey) => MARKETS.find(x => x.key.equals(m)) ?? MARKETS[0];
/** Which market each vault read so far belongs to (`decodeVault` notes it), so that what is built
 *  for a vault names that market's accounts. */
const vaultMarkets = new Map<string, PublicKey>();
export const marketOfVault = (vault: PublicKey) => vaultMarkets.get(vault.toBase58()) ?? ACTIVE;
/** Which market a copy of a market account's data came from (noted where it is read). */
const marketOfData = new WeakMap<Uint8Array, string>();
/** The market a copy of market data was read from (the original market when not noted). */
export const marketKeyOf = (d: Uint8Array) => { const k = marketOfData.get(d); return k ? new PublicKey(k) : ACTIVE; };
export const noteMarketData = (d: Uint8Array, market: PublicKey) => { marketOfData.set(d, market.toBase58()); return d; };
/** Percolator's engine c030aa4 added 64 bytes to every asset slot: two raw-basis sums inside the
 *  asset state (fields from `stored_pos_count_long` on moved 32 bytes, as did everything after the
 *  asset state) and the provider principal at the slot's end. A market account keeps the older
 *  layout until its one-shot migration (Percolator tag 73), so both are read: `L.market` is the
 *  current layout, `MARKET_V1` the older one. Slot- and sequence-relative keys do not move. */
type MarketLayout = typeof L.market;
const MARKET_FIXED_KEYS = new Set(["slots", "slot_len", "engine", "control_sequences", "oracle_observation", "authority_epoch"]);
const MARKET_V1: MarketLayout = Object.fromEntries(Object.entries(L.market).map(([k, v]) => [k,
  k === "slot_len" ? (v as number) - 64
  : !MARKET_FIXED_KEYS.has(k) && (v as number) >= L.market.stored_pos_count_long ? (v as number) - 32 : v])) as MarketLayout;
/** The layout of a market account's data (`L.market` once migrated, else `MARKET_V1`). */
export const marketLayout = (d: Uint8Array): MarketLayout => ((d.length - L.market.slots) % L.market.slot_len === 0 ? L.market : MARKET_V1);
export const PUSH_ORACLE = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
export const USDC = 1_000_000;
/** Epoch length of every canonical vault on devnet (the program's CANON_EPOCH_LEN_SLOTS). */
export const CANON_EPOCH_LEN_SLOTS = 1_500;
export const UNIT = 1_000_000n; // Percolator POS_SCALE: 1 unit = 1 whole token
export const SHARE_DECIMALS = 9;
export const VAULT_LEN = L.vault_len;

/** The feeds on Pyth's free plan (the executor fetches their updates from Hermes), which have
 *  shared devnet accounts and fit a 6-decimal price. */
const PYTH_FEEDS = [
  { symbol: "SOL", name: "Solana", id: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d" },
  { symbol: "BTC", name: "Bitcoin", id: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43" },
  { symbol: "ETH", name: "Ethereum", id: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace" },
  { symbol: "PYTH", name: "Pyth Network", id: "0bbf28e9a841a1cc788f6a361b17ca072d0ea3098a1e5df1c3922d06719579ff" },
  { symbol: "DOGE", name: "Dogecoin", id: "dcef50dd0a4cd2dcc17e45df1676dcb336a11a61c69df7a0299b0150c672d25c" },
  { symbol: "HYPE", name: "Hyperliquid", id: "4279e31cc369bbcc2faf022b382b080e32a8e689ff20fbc530d2a603eb6cd98b" },
  { symbol: "XAU", name: "Gold", id: "765d2ba906dbc32ca17cc11f5310a89e9ee1f6420508c63861f2f8ba4ee34bb2" },
  { symbol: "EUR", name: "Euro", id: "a995d00bb36a63cef7fd2c287dc105fc8f3d93779f062f09551b0af3e81ec30b" },
];
/** On X1 a feed id is only a market's name: prices come from the exchange-median price service,
 *  and these are the markets it serves. The ones Pyth also has keep their Pyth id; the others
 *  have sha256("x1:" + symbol). Stocks and the ETF only have a price while their exchanges are
 *  open; outside those hours their marks stand still and requests on them expire. */
const X1_FEEDS = [
  ...PYTH_FEEDS.filter(f => ["SOL", "BTC", "ETH", "HYPE", "XAU"].includes(f.symbol)),
  { symbol: "ZEC", name: "Zcash", id: "18ef2a004058135517c775c4e45e8c6ae6b6583336c70902329127f87a6d7d81" },
  { symbol: "FARTCOIN", name: "Fartcoin", id: "c7263494c2cf4f1f14575d26864d06f9d9718ebc7c1af2fc28506ef19415b392" },
  { symbol: "TSLA", name: "Tesla", id: "6d1cb9acc057a81bbf43ce459ce7bdfc3db1a040b25718158bf6d9936025838f" },
  { symbol: "NVDA", name: "NVIDIA", id: "d0316d5ef0f1e4bbcf08c8ec72444bf005412a87c5368e130feac8afd862d6c8" },
  { symbol: "MSTR", name: "Strategy", id: "2a4b5bcc3a1a7b6633350fb2f75cc514c57a19071277b992cf4eef17bc20b69e" },
  { symbol: "AAPL", name: "Apple", id: "c98e089b103f2766952e1490d902cb3a811c700e0064d4cee7c2ba6abef37ce6" },
  { symbol: "GOOGL", name: "Alphabet", id: "55fe35fea9478cdac31cff1c57883213faab338a84d1dca3d3b9ca8b91fe7e70" },
  { symbol: "META", name: "Meta Platforms", id: "fb1093c2bfb0c40661d0d6b7731d08cab10bf111a77103e05ff3567ad18d969a" },
  { symbol: "AMD", name: "AMD", id: "665db1539de0d2082e2c2aa72f62317b6f9a2e3d72fe7f9b041b93e31d7ac2f4" },
  { symbol: "COIN", name: "Coinbase", id: "7e2e57832cf14dd0ac3bc79fd2560cfe86f388ade5d9a4d00d1528b75456abec" },
  { symbol: "PLTR", name: "Palantir", id: "66020da42582157facbf93cc3d944e51c4f15c8a4effec7edf4a18b72c846a71" },
  { symbol: "SPCX", name: "SpaceX", id: "38853158dfc20e282627dbc05fc728756ba7e9d5f1d483a8aeccf0123e072372" },
  { symbol: "SPY", name: "S&P 500 ETF", id: "2f9cfc1fca7825bbffe689fcbadd465aecbf42be88e090f0acd23ed427d57dfd" },
  { symbol: "XAG", name: "Silver", id: "e8ecabe1b6c5da82b3a4d5139699da03fb89342705688370b5ac124d91124bb7" },
];
/** The markets kept open on X1 testnet. Every listed market has to be cranked every few seconds
 *  whether or not anyone trades it, which costs the keeper test XNT, so only these are offered
 *  and kept priced. The others can be opened again by adding them here. */
export const X1_ACTIVE = ["SOL", "BTC", "ETH"];
/** The feeds a market can be opened for, and whose prices the executor keeps posted. */
export const FEEDS = X1 ? X1_FEEDS.filter(f => X1_ACTIVE.includes(f.symbol)) : PYTH_FEEDS;
/** Every feed of either network, for tools that read both. */
export const KNOWN_FEEDS = [...PYTH_FEEDS, ...X1_FEEDS.filter(f => !PYTH_FEEDS.includes(f))];
export type Feed = (typeof PYTH_FEEDS)[number];
const hexBytes = (h: string) => Uint8Array.from(h.match(/../g)!.map(b => parseInt(b, 16)));
const toHex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
/** Any feed of this network, offered or not (a market opened earlier still has to be read). */
export const feedById = (hex: string): Feed | undefined => (X1 ? X1_FEEDS : PYTH_FEEDS).find(f => f.id === hex);
export const feedAccount = (hex: string) =>
  PublicKey.findProgramAddressSync([new Uint8Array([0, 0]), hexBytes(hex)], PUSH_ORACLE)[0];
/** The account a feed's current price is read from, and a market is listed at: Pyth's sponsored
 *  feed account, or on X1 the router's reported-price account. */
export const priceAccount = (hex: string) => (X1 ? reportAddress(hex) : feedAccount(hex));

// ---- little-endian readers ----
const dv = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength);
const u64 = (d: Uint8Array, o: number) => dv(d).getBigUint64(o, true);
const u32 = (d: Uint8Array, o: number) => dv(d).getUint32(o, true);
const u16 = (d: Uint8Array, o: number) => dv(d).getUint16(o, true);
const i64 = (d: Uint8Array, o: number) => dv(d).getBigInt64(o, true);
const u128 = (d: Uint8Array, o: number) => u64(d, o) + (u64(d, o + 8) << 64n);
const i128 = (d: Uint8Array, o: number) => {
  const v = u128(d, o);
  return v >= 1n << 127n ? v - (1n << 128n) : v;
};
const key = (d: Uint8Array, o: number) => new PublicKey(d.slice(o, o + 32));

export type Vault = {
  key: PublicKey;
  status: number;
  market: PublicKey;
  creator: PublicKey;
  seed: bigint;
  shareMint: PublicKey;
  buffer: PublicKey;
  escrow: PublicKey;
  lpPortfolio: PublicKey;
  delegate: PublicKey;
  assetIndex: number;
  feedHex: string;
  feed?: Feed;
  oracle: PublicKey;
  epoch: bigint;
  epochStart: bigint;
  epochLen: bigint;
  inventory: bigint;
  pendingDeposit: bigint;
  pendingWithdraw: bigint;
  reserved: bigint;
  lastNav: bigint;
  totalFills: bigint;
  feesHarvested: bigint;
  maxFill: bigint;
  maxInventory: bigint;
  insuranceFloor: bigint;
  createdSlot: bigint;
  canonical: boolean;
  positionNavBps: number;
  fillNavBps: number;
  openerFeesOwed: bigint;
  openerFeesTotal: bigint;
  /** The epoch is overdue and its withdrawals exceed the vault's cash: closing-only until flat. */
  needsFlat: boolean;
  /** The slot it was told to get flat (0 = never). */
  flatRequired: bigint;
  /** A lean vault's equity on the engine at its last roll (`LeanExt::lp_at_roll`; 0 = not recorded). */
  lpAtRoll: bigint;
  /** Unix time until which the vault takes no deposit or withdrawal requests (its epoch's
   *  settlement is queued and its price fixed); 0 when it takes them. */
  frozenUntil: number;
};

export function decodeVault(k: PublicKey, d: Uint8Array): Vault {
  const v = L.vault;
  vaultMarkets.set(k.toBase58(), key(d, v.market));
  const feedHex = toHex(d.slice(v.oracle_feeds, v.oracle_feeds + 32));
  return {
    key: k,
    status: d[v.status],
    market: key(d, v.market),
    creator: key(d, v.creator),
    seed: u64(d, v.seed),
    shareMint: key(d, v.share_mint),
    buffer: key(d, v.buffer),
    escrow: key(d, v.share_escrow),
    lpPortfolio: key(d, v.lp_portfolio),
    delegate: key(d, v.matcher_delegate),
    assetIndex: u16(d, v.asset_index),
    feedHex,
    feed: feedById(feedHex),
    oracle: priceAccount(feedHex),
    epoch: u64(d, v.epoch),
    epochStart: u64(d, v.epoch_start_slot),
    epochLen: u64(d, v.epoch_len_slots),
    inventory: i128(d, v.inventory),
    pendingDeposit: u64(d, v.pending_deposit_assets),
    pendingWithdraw: u64(d, v.pending_withdraw_shares),
    reserved: u64(d, v.reserved_assets),
    lastNav: u64(d, v.last_nav),
    totalFills: u64(d, v.total_fills),
    feesHarvested: u64(d, v.total_fees_harvested),
    maxFill: u128(d, v.max_fill_abs),
    maxInventory: u128(d, v.max_inventory_abs),
    // What the vault keeps as insurance before harvesting: its floor or its tier's share of its
    // value, 3% on majors and 8% on the rest (the program's insurance_kept, feeds::insurance_nav_bps).
    insuranceFloor: (() => { const f = u64(d, v.insurance_floor), n = u64(d, v.last_nav) * BigInt(tierInsuranceBps(tierOfFeed(feedHex))) / 10_000n; return f > n ? f : n; })(),
    createdSlot: u64(d, v.created_slot),
    canonical: d[v.vault_kind] === 1,
    positionNavBps: u16(d, v.position_nav_bps),
    fillNavBps: u16(d, v.fill_nav_bps),
    openerFeesOwed: u64(d, v.opener_fees_owed),
    openerFeesTotal: u64(d, v.opener_fees_total),
    needsFlat: d[v.needs_flat] === 1,
    flatRequired: u64(d, v.flat_required_slot),
    // (A lean vault's extension is the account's last 152 bytes.)
    lpAtRoll: d.length > 152 ? u64(d, d.length - 64) : 0n,
    frozenUntil: u32(d, v.requests_frozen_until),
  };
}

export type Portfolio = { capital: bigint; pnl: bigint; id: bigint; sequence: bigint; positionEpoch: bigint; position: bigint };

/** A leg's position as Percolator counts it. The stored size is scaled by how much the side has
 *  been deleveraged since the leg was opened (after another position on the asset was reduced
 *  unilaterally), and is zero once the side has been emptied and reset. */
export function legPosition(market: Uint8Array, d: Uint8Array, base: number): bigint {
  const q = i128(d, base + L.leg.basis_pos_q);
  let abs = q < 0n ? -q : q;
  const long = d[base + L.leg.side] === 0;
  const a = marketLayout(market).slots + u32(d, base + L.leg.asset_index) * marketLayout(market).slot_len + marketLayout(market).engine;
  if (u64(d, base + L.leg.epoch_snap) !== u64(market, a + (long ? marketLayout(market).epoch_long : marketLayout(market).epoch_short))) abs = 0n;
  else {
    const now = u128(market, a + (long ? marketLayout(market).a_long : marketLayout(market).a_short)), then = u128(d, base + L.leg.a_basis);
    if (then > 0n && now !== then) abs = (abs * now + then - 1n) / then;
  }
  return long ? abs : -abs;
}

/** `market` gives the position as Percolator counts it (see `legPosition`); without it, the
 *  stored size. */
export function decodePortfolio(d: Uint8Array, asset: number, market?: Uint8Array): Portfolio {
  const p = L.portfolio;
  const control = u64(d, p.control);
  let position = 0n;
  for (let i = 0; i < 16; i++) {
    const base = p.legs + i * p.leg_len;
    if (d[base + L.leg.active] !== 1 || u32(d, base + L.leg.asset_index) !== asset) continue;
    if (market) { position = legPosition(market, d, base); continue; }
    const q = i128(d, base + L.leg.basis_pos_q);
    const abs = q < 0n ? -q : q;
    position = d[base + L.leg.side] === 0 ? abs : -abs;
  }
  return {
    capital: u128(d, p.capital),
    pnl: i128(d, p.pnl),
    id: u64(d, p.id),
    sequence: u64(d, p.sequence),
    positionEpoch: (control >> 1n) & ((1n << 49n) - 1n),
    position,
  };
}

export type Asset = { marketId: bigint; price: bigint; slotLast: bigint; oiLong: bigint; oiShort: bigint; insurance: bigint };

export function decodeAsset(market: Uint8Array, index: number): Asset {
  const m = marketLayout(market);
  const e = m.slots + index * m.slot_len + m.engine;
  if (e + m.ins_spent_short + 16 > market.length) return { marketId: 0n, price: 0n, slotLast: 0n, oiLong: 0n, oiShort: 0n, insurance: 0n };
  return {
    marketId: u64(market, e + m.market_id),
    price: u64(market, e + m.effective_price),
    slotLast: u64(market, e + m.slot_last),
    oiLong: u128(market, e + m.oi_long),
    oiShort: u128(market, e + m.oi_short),
    insurance:
      u128(market, e + m.ins_budget_long) + u128(market, e + m.ins_budget_short) -
      u128(market, e + m.ins_spent_long) - u128(market, e + m.ins_spent_short),
  };
}

const LIFECYCLE_RETIRED = 4;

export const marketHeader = (d: Uint8Array) => {
  const slots = u32(d, L.market_header.max_market_slots);
  // Percolator refuses to append a slot while a retired one is free, so a listing reuses the
  // first retired slot and only appends when none is.
  let listSlot = slots;
  for (let i = 1; i < slots; i++) {
    if (d[marketLayout(d).slots + i * marketLayout(d).slot_len + marketLayout(d).engine + marketLayout(d).lifecycle] === LIFECYCLE_RETIRED) {
      listSlot = i;
      break;
    }
  }
  return { nextMarketId: u64(d, L.market_header.next_market_id), slots, listSlot };
};

let slotSecs = 0.4;
/** Seconds per slot, as measured by `measureSlotSeconds` (0.4 until then). */
export const slotSeconds = () => slotSecs;
/** Measures the cluster's recent slot time; epochs and approvals are counted in slots. */
export async function measureSlotSeconds(conn: Connection) {
  try {
    const samples = await conn.getRecentPerformanceSamples(5);
    const slots = samples.reduce((a, s) => a + s.numSlots, 0);
    if (slots > 0) slotSecs = samples.reduce((a, s) => a + s.samplePeriodSecs, 0) / slots;
  } catch {
    // keep the previous estimate
  }
  return slotSecs;
}

/** Pyth price (e6 atoms per whole token) and publish time from a sponsored price account. */
export function decodePyth(d: Uint8Array) {
  let off = 8 + 32;
  off += d[off] === 1 ? 1 : 2;
  off += 32;
  const price = dv(d).getBigInt64(off, true);
  const expo = dv(d).getInt32(off + 16, true);
  const publish = Number(dv(d).getBigInt64(off + 20, true));
  const prev = Number(dv(d).getBigInt64(off + 28, true));
  const e6 = expo <= -6 ? price / 10n ** BigInt(-6 - expo) : price * 10n ** BigInt(expo + 6);
  return { e6, publish, prev };
}

/** The same from the router's reported-price account (X1). */
export function decodeReport(d: Uint8Array) {
  // (Since 2026-11-05 the account also holds the slot of the post and of the post before it.)
  const slots = d.length >= 88 ? { slot: Number(u64(d, 72)), prevSlot: Number(u64(d, 80)) } : { slot: 0, prevSlot: 0 };
  // A median (report account): how many reporters agreed and how far apart they were (bps); a
  // submission: its reporter slot. (0 in accounts written before the median.)
  const median = { index: d[65], spreadBps: d[66] | (d[67] << 8), agreed: d[68] };
  return { e6: u64(d, 40), publish: Number(i64(d, 48)), prev: Number(i64(d, 56)), ...slots, ...median };
}
/** Price and publish time from a feed's price account on this network (see `priceAccount`). */
export const decodePrice = (d: Uint8Array) => (X1 ? decodeReport(d) : decodePyth(d));

export type Ticket = { epoch: bigint; deposit: bigint; withdraw: bigint };
export const decodeTicket = (d: Uint8Array): Ticket => ({
  epoch: u64(d, L.ticket.epoch),
  deposit: u64(d, L.ticket.deposit_assets),
  withdraw: u64(d, L.ticket.withdraw_shares),
});

// ---- PDAs ----
const le8 = (n: bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
};
const enc = (s: string) => new TextEncoder().encode(s);
export const vaultAddress = (creator: PublicKey, seed: bigint, market = activeMarket()) =>
  PublicKey.findProgramAddressSync([enc("vault"), market.toBytes(), creator.toBytes(), le8(seed)], VAULT_PROGRAM)[0];
/** The one vault (and so the one market) the program allows for a feed. */
export const canonicalVaultAddress = (feedHex: string, market = activeMarket()) =>
  PublicKey.findProgramAddressSync([enc("canon"), market.toBytes(), hexBytes(feedHex), le8(0n)], VAULT_PROGRAM)[0];
export const childAddress = (tag: string, vault: PublicKey) =>
  PublicKey.findProgramAddressSync([enc(tag), vault.toBytes()], VAULT_PROGRAM)[0];
export const ticketAddress = (v: PublicKey, user: PublicKey) =>
  PublicKey.findProgramAddressSync([enc("ticket"), v.toBytes(), user.toBytes()], VAULT_PROGRAM)[0];
export const epochAddress = (v: PublicKey, epoch: bigint) =>
  PublicKey.findProgramAddressSync([enc("epoch"), v.toBytes(), le8(epoch)], VAULT_PROGRAM)[0];
export const matcherDelegate = (portfolio: PublicKey, vault: PublicKey, market = marketOfVault(vault)) =>
  PublicKey.findProgramAddressSync(
    [enc("matcher"), market.toBytes(), portfolio.toBytes(), vault.toBytes(), VAULT_PROGRAM.toBytes(), vault.toBytes()],
    PERCOLATOR,
  )[0];
export const ata = (owner: PublicKey, mint: PublicKey) => getAssociatedTokenAddressSync(mint, owner);
/** Each wallet has one trading portfolio per market, at a deterministic address. */
export const PORTFOLIO_LEN = L.portfolio.len;

// ---- instruction data ----
class W {
  b: number[] = [];
  u8(v: number) { this.b.push(v & 0xff); return this; }
  u16(v: number) { this.b.push(v & 0xff, (v >> 8) & 0xff); return this; }
  u32(v: number) { for (let i = 0; i < 4; i++) this.b.push((v >>> (8 * i)) & 0xff); return this; }
  u64(v: bigint) { for (let i = 0n; i < 8n; i++) this.b.push(Number((v >> (8n * i)) & 0xffn)); return this; }
  i64(v: bigint) { return this.u64(v < 0n ? (1n << 64n) + v : v); }
  i128(v: bigint) { const x = v < 0n ? (1n << 128n) + v : v; for (let i = 0n; i < 16n; i++) this.b.push(Number((x >> (8n * i)) & 0xffn)); return this; }
  bytes(b: Uint8Array) { this.b.push(...b); return this; }
  done() { return Buffer.from(this.b); }
}
const ro = (pubkey: PublicKey, isSigner = false): AccountMeta => ({ pubkey, isSigner, isWritable: false });
const rw = (pubkey: PublicKey, isSigner = false): AccountMeta => ({ pubkey, isSigner, isWritable: true });

/** What opening a market costs, once, burned (sent to the incinerator, nobody receives it) by
 *  whoever creates its vault (vault program `OPEN_MARKET_FEE_LAMPORTS`): 10 XNT on X1, 0.02 SOL on devnet. */
export const OPEN_MARKET_FEE = NETWORK === "x1-testnet" ? 10_000_000_000n : 20_000_000n;
export const OPEN_MARKET_FEE_TEXT = NETWORK === "x1-testnet" ? "10 XNT" : "0.02 SOL";
/** InitVault in operate mode. The program replaces every parameter with its canonical template;
 *  only the feed and the listing-fee budget matter. */
export function initVault(payer: PublicKey, feedHex: string, frontier: bigint, market = activeMarket()) {
  const vault = canonicalVaultAddress(feedHex, market);
  vaultMarkets.set(vault.toBase58(), market);
  const portfolio = childAddress("portfolio", vault);
  const data = new W()
    .u8(16).u64(0n).u16(0).u16(10).u16(0).u16(10_000).u16(0)
    .i128(1n).i128(1n)
    .u64(1_500n).u64(216_000n).u64(frontier)
    .u8(1).u64(0n).u64(2n * BigInt(USDC))
    .u8(1).u8(0).u8(0).u32(0).u16(0)
    .u64(300n).u64(200n).u64(1n).u64(0n)
    .bytes(hexBytes(feedHex)).bytes(new Uint8Array(64))
    .u16(0).u16(0)
    .done();
  return {
    vault,
    ix: new TransactionInstruction({
      programId: VAULT_PROGRAM,
      keys: [
        rw(payer, true), ro(payer, true), rw(vault), rw(market), ro(MINT),
        rw(childAddress("shares", vault)), rw(childAddress("buffer", vault)), rw(childAddress("escrow", vault)),
        rw(portfolio), ro(matcherDelegate(portfolio, vault, market)), ro(PERCOLATOR), ro(VAULT_PROGRAM), ro(TOKEN_PROGRAM_ID), ro(SystemProgram.programId),
        rw(BURN), // the opening fee (`OPEN_MARKET_FEE`), burned
      ],
      data,
    }),
  };
}

/** ListAsset: the vault activates its own asset and configures its Pyth feed. */
export function listAsset(payer: PublicKey, vault: PublicKey, feedHex: string, assetIndex: number, marketId: bigint, initialPrice: bigint, market = marketOfVault(vault)) {
  return new TransactionInstruction({
    programId: VAULT_PROGRAM,
    keys: [
      rw(payer, true), rw(ata(payer, MINT)), rw(vault), rw(market), rw(childAddress("buffer", vault)), rw(marketInfo(market).percVault),
      ro(TOKEN_PROGRAM_ID), ro(SystemProgram.programId), ro(PERCOLATOR), ro(priceAccount(feedHex)),
    ],
    data: new W().u8(26).u16(assetIndex).u64(marketId).u64(0n).u64(initialPrice).u64(1n).u64(0n).done(),
  });
}

export function requestDeposit(v: Vault, user: PublicKey, amount: bigint) {
  return new TransactionInstruction({
    programId: VAULT_PROGRAM,
    keys: [rw(user, true), rw(v.key), rw(ticketAddress(v.key, user)), rw(ata(user, MINT)), rw(v.buffer), ro(TOKEN_PROGRAM_ID), ro(SystemProgram.programId)],
    data: new W().u8(17).u64(amount).done(),
  });
}

export function requestWithdraw(v: Vault, user: PublicKey, shares: bigint) {
  return new TransactionInstruction({
    programId: VAULT_PROGRAM,
    keys: [rw(user, true), rw(v.key), rw(ticketAddress(v.key, user)), rw(ata(user, v.shareMint)), rw(v.escrow), ro(TOKEN_PROGRAM_ID), ro(SystemProgram.programId)],
    data: new W().u8(18).u64(shares).done(),
  });
}

export function claim(v: Vault, user: PublicKey, epoch: bigint) {
  return new TransactionInstruction({
    programId: VAULT_PROGRAM,
    keys: [ro(user, true), rw(v.key), rw(ticketAddress(v.key, user)), ro(epochAddress(v.key, epoch)), rw(ata(user, MINT)), rw(ata(user, v.shareMint)), rw(v.buffer), rw(v.escrow), ro(TOKEN_PROGRAM_ID)],
    data: new W().u8(20).done(),
  });
}

export const OPENER_FEE_BPS = 500;
/** The fee each side of a trade pays, fixed by the vault program (CANON_TRADE_FEE_BPS). */
export const TRADE_FEE_BPS = 5;
/** Markets whose fee changed while they were live: [from slot, bps], oldest first. Older fills in
 *  a history are shown at the fee of their time; any other market has always charged TRADE_FEE_BPS. */
/** Slot at which the devnet market of 2026-10-17 went from 10 to 5 bps (set when it was changed). */
const DEVNET_FEE_CUT_SLOT = 512_877_475;
const FEE_HISTORY: Record<string, [number, number][]> = {
  EmNL4qAvngUBAga4Wv3DWkQbtRAJfXq61NhdpzeGWaoJ: [[0, 5], [194_112_461, 10], [196_635_129, 5]], // X1 market of 2026-10-01
  "35XfkPtqC3jL2hQEMakwoi6TqtCVnLAkHTghfcz64tb7": [[0, 10], [DEVNET_FEE_CUT_SLOT, 5]], // devnet market of 2026-10-17
};
export const feeBpsAt = (slot: number) => {
  const h = FEE_HISTORY[MARKET.toBase58()];
  if (!h) return TRADE_FEE_BPS;
  let bps = h[0][1];
  for (const [from, b] of h) if (slot >= from) bps = b;
  return bps;
};
export const TRADE_FEE_PCT = `${(TRADE_FEE_BPS / 100).toFixed(2)}%`;

export function claimOpenerFees(v: Vault, opener: PublicKey) {
  return new TransactionInstruction({
    programId: VAULT_PROGRAM,
    keys: [ro(opener, true), rw(v.key), rw(ata(opener, MINT)), rw(v.buffer), ro(TOKEN_PROGRAM_ID)],
    data: new W().u8(29).done(),
  });
}

/** The largest fill the vault would take right now in each direction (mirrors the matcher).
 *  `held` is the taker's own position: closing it is taken even while the vault is reduce-only. */
// ---- funding (router/src/funding.rs, Percolator PushAuthFunding) ----
/** An asset's funding as Percolator holds it: the market's cap (0 = no funding on this market),
 *  the rate (e9 per slot, positive = longs pay shorts), and the slot it was set at. The rate is
 *  in the asset's control sequences (a lane each for rate, generation and slot), valid only for
 *  the asset's current generation. */
export function fundingOf(market: Uint8Array, asset: number): { capE9: bigint; rateE9: bigint; setSlot: bigint } {
  const RR = L.router as any;
  const capE9 = RR.funding_cap_off ? u64(market, RR.funding_cap_off) : 0n;
  if (asset === 0 || RR.funding_seq_off_in_slot === undefined) return { capE9, rateE9: 0n, setSlot: 0n };
  const slot = marketLayout(market).slots + asset * marketLayout(market).slot_len;
  const base = slot + RR.funding_seq_off_in_slot;
  const generation = u64(market, slot + marketLayout(market).engine + marketLayout(market).market_id);
  if (base + 48 > market.length || u64(market, base + 32) !== generation || generation === 0n) return { capE9, rateE9: 0n, setSlot: 0n };
  return { capE9, rateE9: i64(market, base + 24), setSlot: u64(market, base + 40) };
}
/** A rate (e9 per slot) as a share per hour, at the measured slot time. */
export const fundingPerHour = (rateE9: bigint) => Number(rateE9) / 1e9 * 3600 / slotSeconds();
/** What a position of `size` (units, + = long) worth `notional` dollars pays (+) or receives (-)
 *  per hour at `rateE9`: longs pay when the rate is positive, shorts when it is negative. */
export const fundingCostPerHour = (rateE9: bigint, size: number, notional: number) => (size === 0 ? 0 : Math.sign(size) * fundingPerHour(rateE9) * Math.abs(notional));
/** Where the router's rate is heading for a vault holding `inventory` against its position limit
 *  (a mirror of `funding::target_rate`): nothing under a fifth of the limit, then in a line to the
 *  maximum at the whole limit, paid by the side the vault is not on. */
export function fundingTarget(inventory: bigint, limit: bigint): bigint {
  const RR = L.router as any;
  const max = BigInt(RR.funding_max_e9 ?? 30), free = BigInt(RR.funding_free_bps ?? 2000);
  if (inventory === 0n || limit === 0n) return 0n;
  const abs = inventory < 0n ? -inventory : inventory;
  let used = abs * 10_000n / limit; if (used > 10_000n) used = 10_000n;
  if (used <= free) return 0n;
  const rate = max * (used - free) / (10_000n - free);
  return inventory > 0n ? -rate : rate;
}

/** The vault's value now, as the router hands it to the vault when it arms a fill (the vault's
 *  `live_nav`): its equity in Percolator scaled up by the cash share it keeps, never above the
 *  value at the last roll. */
export function liveNav(s: State): bigint {
  const equity = s.lp.capital + s.lp.pnl;
  const reserve = BigInt((L.router as any).reserve_bps ?? 3000);
  const live = (equity > 0n ? equity : 0n) * 10_000n / (10_000n - reserve);
  return live > 0n && live < s.vault.lastNav ? live : s.vault.lastNav;
}

/** The largest buy and sell the vault takes right now: a mirror of its matcher (`fill_caps` and
 *  `allowed_fill`). Its limits come from its value now and its feed's tier; ordinary trades use
 *  80% of the position limit (the rest is kept for closes and liquidations), and a trade that
 *  adds to the vault's position gets less the fuller the vault is. `closing` = the trade only
 *  shrinks the trader's own position (it may use the whole limit). */
export function depth(s: State, held = 0n, closing = false): { long: bigint; short: bigint } {
  const v = s.vault;
  const price = s.asset.price;
  const RR = L.router as any;
  let maxFill = v.maxFill, maxInv = v.maxInventory;
  const inv = v.inventory;
  const abs = inv < 0n ? -inv : inv;
  const caps = (lpSign: 1n | -1n) => {
    let f = maxFill, i = maxInv;
    if (v.positionNavBps && price > 0n) {
      const tier = tierOfFeed(v.feedHex);
      const pos = Math.min(v.positionNavBps, tierPositionBps(tier)), fill = Math.min(v.fillNavBps, tierFillBps(tier));
      const nav = liveNav(s);
      const cap = (bps: number) => (nav * BigInt(bps) / 10_000n) * UNIT / price;
      const full = cap(pos);
      const limit = closing ? full : full * BigInt(RR.trade_room_bps ?? 8000) / 10_000n;
      let fc = cap(fill);
      const grows = inv === 0n || (inv > 0n) === (lpSign > 0n);
      if (grows && full > 0n) {
        let left = (full > abs ? full - abs : 0n) * 10_000n / full;
        const min = BigInt(RR.min_fill_bps ?? 1000);
        if (left < min) left = min;
        fc = fc * left / 10_000n;
      }
      if (limit < i) i = limit;
      if (fc < f) f = fc;
    }
    return { f, i };
  };
  // Closing the vault's position is never capped; only new exposure is (per fill, and in total).
  const room = (lpSign: 1n | -1n) => {
    const { f, i } = caps(lpSign);
    const reducing = inv !== 0n && (inv > 0n) !== (lpSign > 0n);
    const open = reducing ? i : i > abs ? i - abs : 0n;
    return (reducing ? abs : 0n) + (open < f ? open : f);
  };
  const epochOver = s.slot >= v.epochStart + v.epochLen && v.needsFlat;
  if (epochOver) {
    // Reduce-only: a taker long is only filled if the vault is long (and vice versa), or as far
    // as it closes the taker's own short (within the vault's usual room).
    const heldAbs = held < 0n ? -held : held;
    const closingPart = (lpSign: 1n | -1n) => (heldAbs < room(lpSign) ? heldAbs : room(lpSign));
    const most = (a: bigint, b: bigint) => (a > b ? a : b);
    return { long: most(inv > 0n ? abs : 0n, held < 0n ? closingPart(-1n) : 0n), short: most(inv < 0n ? abs : 0n, held > 0n ? closingPart(1n) : 0n) };
  }
  // A taker long moves the vault short (lpSign -1).
  return { long: room(-1n), short: room(1n) };
}

/** What the vault would gain or lose if the price moved by `move` (e.g. -0.2 = a 20% fall),
 *  with its position as it is now, and what it has to absorb that with: its value now, of which
 *  its insurance covers traders' bad debt first. */
export function stress(s: State, move: number): number {
  const price = Number(s.asset.price) / 1e6;
  return Number(s.vault.inventory) / Number(UNIT) * price * move;
}

// ---- cranks ----

/** A `fetch` for the public RPC, which rate-limits per address: requests go out one at a time, at
 *  least `gapMs` apart, and a 429 is retried after a pause instead of failing the caller. A request
 *  the server never answers is given up after `timeoutMs`: every request waits for the one before
 *  it, so without that one hung connection stops its caller for good. */
export function politeFetch(gapMs = 120, retries = 4, timeoutMs = 20_000): typeof fetch {
  const MAX_IN_FLIGHT = 6;
  let inFlight = 0;
  const waiting: ((v: unknown) => void)[] = [];
  let queue: Promise<unknown> = Promise.resolve();
  let last = 0;
  const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
  return (input, init) => {
    // `gapMs` 0: an RPC that does not throttle (X1's). Requests then go out as they come, side
    // by side, keeping only the time limit and the retry.
    // (X1's public RPC now refuses bursts too, at about 10 a second: at most `MAX_IN_FLIGHT` go
    // at once, and a refused one waits and tries again a few more times.)
    if (gapMs <= 0) return (async () => {
      while (inFlight >= MAX_IN_FLIGHT) await new Promise(r => waiting.push(r));
      inFlight++;
      try {
        for (let i = 0; ; i++) {
          const limit = AbortSignal.timeout(timeoutMs);
          const res = await fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, limit]) : limit });
          if (res.status !== 429 || i >= retries + 2) return res;
          await pause(500 * (i + 1) + Math.random() * 400);
        }
      } finally {
        inFlight--;
        waiting.shift()?.(undefined);
      }
    })();
    const run = async () => {
      for (let i = 0; ; i++) {
        const wait = last + gapMs - Date.now();
        if (wait > 0) await pause(wait);
        last = Date.now();
        const limit = AbortSignal.timeout(timeoutMs);
        const res = await fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, limit]) : limit });
        if (res.status !== 429 || i >= retries) return res;
        await pause(700 * (i + 1));
      }
    };
    const p = queue.then(run, run);
    queue = p.catch(() => undefined);
    return p;
  };
}

/** What `crankPlan` reads: the market account, the slot it was read at, and every portfolio. */
export type MarketSnapshot = { market: Uint8Array; slot: number; portfolios: { pubkey: PublicKey; data: Uint8Array }[] };

export async function marketSnapshot(conn: Connection, commitment: Commitment = "confirmed", market = activeMarket()): Promise<MarketSnapshot> {
  const [m, slot, accs] = await Promise.all([
    conn.getAccountInfo(market, commitment),
    conn.getSlot(commitment),
    conn.getProgramAccounts(PERCOLATOR, { commitment, filters: [{ dataSize: PORTFOLIO_LEN }, { memcmp: { offset: 16, bytes: market.toBase58() } }] }),
  ]);
  await fetchTiers(conn, market).catch(() => {}); // the margins and liquidation levels below depend on it
  return { market: noteMarketData(new Uint8Array(m!.data), market), slot, portfolios: accs.map(a => ({ pubkey: a.pubkey, data: new Uint8Array(a.account.data) })) };
}

/** The compute a transaction asks for. On Solana that is the maximum: Percolator instructions
 *  can use several hundred thousand units, and the fee does not depend on the request. On X1 a
 *  transaction pays 10 lamports for every unit it asks for, used or not (0.014 XNT at the
 *  maximum), so it asks for what a simulation says it uses, plus `spare`. */
/** Asks the fee sponsor (api/relay) to top up `key`, `wallet`'s approved trading key, when it has
 *  run out of XNT for its fees: 0.1 XNT, up to 3 times a day per key. Resolves once it landed. */
export async function sponsorTopUp(conn: Connection, wallet: PublicKey, key: PublicKey): Promise<void> {
  const r = await fetch(`/api/relay?network=${NETWORK}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet: wallet.toBase58(), key: key.toBase58() }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.sig) throw new Error(`the one-click trading key has no ${COIN} left for fees (${j.error ?? "the fee sponsor did not top it up"}): add ${COIN} to it, below the ticket`);
  await confirmFast(conn, j.sig);
}

/** Waits until `sig` is confirmed (up to 60 s); throws if it failed. The RPC pushes the result
 *  over its websocket the moment the transaction is confirmed (a signature subscription); its
 *  status is also asked for every 0.25 s, since this RPC's push has at times come seconds late. */
export async function confirmFast(conn: Connection, sig: string, timeoutMs = 60_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  const failed = (err: unknown) => {
    // (In the form the page's error list reads: "custom program error: 0x...".)
    const custom = (err as any)?.InstructionError?.[1]?.Custom;
    return new Error(typeof custom === "number" ? `custom program error: 0x${custom.toString(16)}` : `transaction failed: ${JSON.stringify(err)}`);
  };
  let sub: number | undefined, done = false;
  const pushed = new Promise<void>((ok, fail) => {
    // (In the browser only: each visitor has their own connections, while a websocket per service
    // process on our server would count against the RPC's cap on connections from one address.)
    if (typeof window === "undefined") return;
    try {
      sub = conn.onSignature(sig, r => { done = true; sub = undefined; r.err ? fail(failed(r.err)) : ok(); }, "confirmed");
    } catch { /* no websocket here: polling only */ }
  });
  const polled = (async () => {
    while (!done && Date.now() < end) {
      const st = (await conn.getSignatureStatuses([sig]).catch(() => null))?.value[0];
      if (st?.err) throw failed(st.err);
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return;
      await new Promise(r => setTimeout(r, 250));
    }
    if (!done) throw new Error(`not confirmed within ${timeoutMs / 1000} s: ${sig}`);
  })();
  // (The loser of the race may still settle later: nothing waits for it.)
  pushed.catch(() => {}); polled.catch(() => {});
  try {
    await Promise.race([pushed, polled]);
  } finally {
    done = true;
    if (sub !== undefined) conn.removeSignatureListener(sub).catch(() => {});
  }
}

export async function computeLimit(conn: Connection, payer: PublicKey, ixs: TransactionInstruction[], spare = 1.2, alts: AddressLookupTableAccount[] = []): Promise<TransactionInstruction> {
  const max = ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });
  if (!X1) return max;
  try {
    const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: PublicKey.default.toBase58(), instructions: [max, ...ixs] }).compileToV0Message(alts);
    const r = await conn.simulateTransaction(new VersionedTransaction(msg), { sigVerify: false, replaceRecentBlockhash: true });
    const used = r.value.unitsConsumed;
    if (used) return ComputeBudgetProgram.setComputeUnitLimit({ units: Math.min(1_400_000, Math.ceil(used * spare) + 10_000) });
  } catch { /* fall through: ask for the maximum */ }
  return max;
}

const IDLE_JUMP = (globalThis as any).process?.env?.IDLE_JUMP === "1";

/** The most assets one crank can name (Percolator's V16_MAX_PORTFOLIO_ASSETS_N). */
export const MAX_CRANK_ASSETS = 16;

/** Percolator's permissionless crank on `portfolio`, naming the assets it may accrue (each by at
 *  most 10 slots a call, up to the current slot). It fails (NonProgress) when it finds nothing to do. */
export const crank = (payer: PublicKey, portfolio: PublicKey, assets: number[], market = activeMarket()) => {
  const w = new W().u8(5).u64(0n).u8(assets.length);
  for (const a of assets) w.u16(a).u8(0);
  return new TransactionInstruction({ programId: PERCOLATOR, keys: [rw(payer, true), rw(market), rw(portfolio)], data: w.done() });
};

/** Slots one crank accrues an asset by, at most (the markets' `max_accrual_dt_slots`). */
export const ACCRUAL_WINDOW = 10;
/** Most catch-up cranks sent in front of a price in its own transaction. */
export const MAX_PUSH_CRANKS = 4;
/** How many catch-up cranks have to go in front of a price push, in the same transaction, for an
 *  asset last accrued at `slotLast`. Percolator refuses a new price (EngineStale) for an asset with
 *  open positions that is more than one window behind, so that a price never applies to the idle
 *  slots before it. Each crank returned has work whatever slot the transaction lands in (the gap
 *  only grows), and nearly a whole window is left for it to land. `null`: too far behind for one
 *  transaction, catch up first. */
export function pushCranks(slot: number, slotLast: number): number | null {
  const lag = slot - slotLast;
  if (lag <= 3) return 0;
  const k = Math.ceil((lag - 1) / ACCRUAL_WINDOW);
  return k > MAX_PUSH_CRANKS ? null : k;
}

/** The cranks Percolator needs before it accepts new risk on asset `focus`, as it works on chain:
 *   - an asset with positions must be accrued to the current slot, and one crank accrues every
 *     asset it names by at most 10 slots, so `ceil(lag / 10)` copies of `lagCrank` are needed,
 *     counted at the slot the transaction lands in: one too few leaves an asset out of date
 *     (the trade fails with LockActive), one too many has nothing to do (NonProgress);
 *   - every price move marks all positions on the asset out of date, and a portfolio is settled
 *     as a whole by one crank, which only works once every asset it holds is current. So the lag
 *     cranks cover `focus` and every asset held by anyone with a position on it (and by the
 *     trader), and `settle` has one crank for each of those portfolios that is, or is about to
 *     be, out of date. They end on `focus`, whose state decides whether the trade is accepted.
 *  With `focus` omitted the plan covers `assets` and every portfolio (routine upkeep). */
/** `settleAlone`: the same accounts as `settle`, each crank naming every asset its account holds
 *  (the one in focus last). Such a crank brings those assets to the current slot itself (up to
 *  10 slots) before it settles the account, so it needs no lag crank in front and transactions
 *  of them can be sent side by side. */
export type CrankPlan = { lag: number; lagCrank: TransactionInstruction; settle: TransactionInstruction[]; settleAlone: TransactionInstruction[]; resets: TransactionInstruction[] };

/** Offsets of a leg's B fields (PortfolioLegV16Account, packed): b_snap u128, b_epoch_snap u64,
 *  b_stale u8. */
const LEG_B = { b_snap: (L.leg as any).b_snap ?? 110, b_epoch_snap: (L.leg as any).b_epoch_snap ?? 142, b_stale: (L.leg as any).b_stale ?? 150 };
/** Whether the leg at `leg` in portfolio `d` has a B loss to settle: flagged b-stale, or its side's
 *  B index (same B epoch) is past the leg's snapshot. `e`: the asset's engine offset in `market`. */
export function legBPending(market: Uint8Array, e: number, d: Uint8Array, leg: number, long: boolean): boolean {
  if (d[leg + LEG_B.b_stale] === 1) return true;
  const M = marketLayout(market);
  if (u64(d, leg + LEG_B.b_epoch_snap) !== u64(market, e + (long ? M.epoch_long : M.epoch_short))) return false;
  return u128(market, e + (long ? M.b_long : M.b_short)) > u128(d, leg + LEG_B.b_snap);
}

/** `trader`, `sub`: the account a fill is for (its wallet, and which of its accounts). */
export function crankPlan(s: MarketSnapshot, payer: PublicKey, vehicle: PublicKey, focus: number | undefined, trader?: PublicKey, assets: number[] = [], sub = 0): CrankPlan {
  const at = (a: number) => marketLayout(s.market).slots + a * marketLayout(s.market).slot_len + marketLayout(s.market).engine;
  const legs = (d: Uint8Array) => {
    const out: { asset: number; stale: boolean; losing: boolean }[] = [];
    for (let i = 0; i < 16; i++) {
      const leg = L.portfolio.legs + i * L.portfolio.leg_len;
      if (d[leg + L.leg.active] !== 1) continue;
      const asset = u32(d, leg + L.leg.asset_index);
      const long = d[leg + L.leg.side] === 0;
      // Out of date after a price move, or left over from a side that was emptied and reset.
      const stale = u64(d, leg + L.leg.kf_epoch_snap) < u64(s.market, at(asset) + (long ? marketLayout(s.market).kf_epoch_long : marketLayout(s.market).kf_epoch_short))
        || u64(d, leg + L.leg.epoch_snap) !== u64(s.market, at(asset) + (long ? marketLayout(s.market).epoch_long : marketLayout(s.market).epoch_short));
      // Whether settling this position books a loss: its side's price index is below the one
      // the position was last settled at.
      const losing = i128(s.market, at(asset) + (long ? marketLayout(s.market).k_long : marketLayout(s.market).k_short)) < i128(d, leg + L.leg.k_snap);
      // A social (B) loss booked on its side that this account has not settled yet. Percolator
      // refuses every trade of such an account (EngineBStale, #277) until a crank books it.
      const bPending = legBPending(s.market, at(asset), d, leg, long);
      out.push({ asset, stale: stale || bPending, losing: losing || bPending });
    }
    return out;
  };
  const mine = trader && routerPortfolio(trader, sub, marketKeyOf(s.market));
  const held = s.portfolios.map(p => ({ key: p.pubkey, legs: legs(p.data) })).filter(p => p.legs.length);
  // Percolator refuses a trade while any asset the trader holds has an out-of-date account
  // (loss-stale: `account_has_loss_stale_live_leg`), not only the asset traded. So a fill on
  // `focus` also settles the holders of the trader's other assets. (Without this, a settle that
  // missed one SOL account blocked every BTC fill of a trader who also held SOL until it expired.)
  const scope = new Set<number>(focus === undefined ? [] : [focus]);
  for (const l of (mine && held.find(p => p.key.equals(mine))?.legs) || []) scope.add(l.asset);
  let holders = held.filter(p => focus === undefined || p.legs.some(l => scope.has(l.asset)) || (mine && p.key.equals(mine)));
  // A crank names at most `MAX_CRANK_ASSETS`. Routine upkeep on a market with more assets than
  // that works on the ones it was given (the caller rotates through them) and settles only the
  // portfolios whose every position is among them.
  if (focus === undefined && new Set([...assets, ...holders.flatMap(p => p.legs.map(l => l.asset))]).size > MAX_CRANK_ASSETS) {
    holders = holders.filter(p => p.legs.every(l => assets.includes(l.asset)));
  }
  // The trader first, holders of `focus` last, so the last asset touched is `focus`.
  holders.sort((x, y) => Number(mine ? y.key.equals(mine) : 0) - Number(mine ? x.key.equals(mine) : 0));
  // Settlement order: accounts with a loss to book before accounts with a gain. Percolator counts
  // a gain only as far as the losses behind it have been booked, and what it counts at the moment
  // a later loss arrives is final: a winner settled while a loser on the same market was not can
  // lose part of that gain for good if the price turns (tests/reversal.rs). Settling losers
  // first, and all of a market's holders together, never leaves that state behind.
  const settleOrder = [...holders].sort((x, y) => Number(y.legs.some(l => l.stale && l.losing)) - Number(x.legs.some(l => l.stale && l.losing)));
  const set = new Set<number>([...assets, ...holders.flatMap(p => p.legs.map(l => l.asset))]);
  if (focus !== undefined) { set.delete(focus); set.add(focus); }
  const all = [...set];
  const moving = (a: number) => u64(s.market, at(a) + marketLayout(s.market).effective_price) !== u64(s.market, at(a) + marketLayout(s.market).raw_oracle_target_price);
  // (Prototype, IDLE_JUMP=1: a market with no positions catches up in one crank, so only the
  // markets with positions decide how many cranks are needed.)
  const counts = (a: number) => !IDLE_JUMP || u128(s.market, at(a) + marketLayout(s.market).oi_long) !== 0n || u128(s.market, at(a) + marketLayout(s.market).oi_short) !== 0n;
  const oldest = all.filter(counts).reduce((m, a) => { const t = u64(s.market, at(a) + marketLayout(s.market).slot_last); return t < m ? t : m; }, BigInt(s.slot));
  const due = settleOrder.filter(p => p.legs.some(l => l.stale || moving(l.asset)));
  const own = (p: { legs: { asset: number }[] }) => {
    const as = [...new Set(p.legs.map(l => l.asset))];
    return focus !== undefined && as.includes(focus) ? [...as.filter(a => a !== focus), focus] : as;
  };
  return {
    lag: s.slot - Number(oldest),
    lagCrank: crank(payer, vehicle, all, marketKeyOf(s.market)),
    settle: due.map(p => crank(payer, p.key, [focus !== undefined && p.legs.some(l => l.asset === focus) ? focus : p.legs[0].asset], marketKeyOf(s.market))),
    settleAlone: due.map(p => crank(payer, p.key, own(p), marketKeyOf(s.market))),
    resets: focus === undefined ? all.flatMap(a => finalizeResets(s.market, a)) : finalizeResets(s.market, focus),
  };
}

/** When the last position on one side of an asset closes, Percolator parks that side ("reset
 *  pending") and refuses new positions on the asset until anyone finalizes the reset. Returns
 *  that instruction for each parked side that is ready (no stored or out-of-date positions). */
export function finalizeResets(market: Uint8Array, assetIndex: number): TransactionInstruction[] {
  const a = marketLayout(market).slots + assetIndex * marketLayout(market).slot_len + marketLayout(market).engine;
  const sides = [
    [marketLayout(market).mode_long, marketLayout(market).stored_pos_count_long, marketLayout(market).stale_account_count_long],
    [marketLayout(market).mode_short, marketLayout(market).stored_pos_count_short, marketLayout(market).stale_account_count_short],
  ];
  return sides.flatMap(([mode, stored, stale], side) =>
    market[a + mode] === 2 && u64(market, a + stored) === 0n && u64(market, a + stale) === 0n
      ? [new TransactionInstruction({ programId: PERCOLATOR, keys: [rw(marketKeyOf(market))], data: new W().u8(45).u16(assetIndex).u8(side).done() })]
      : []);
}

/** The trader takes `sizeQ` (positive = long) against the vault through Percolator's TradeCpi. */
/** The vaults on the active market (`all`: on every market of the site). */
export async function listVaults(conn: Connection, all = false): Promise<Vault[]> {
  const accs = await conn.getProgramAccounts(VAULT_PROGRAM, { commitment: "confirmed", filters: [{ dataSize: VAULT_LEN }] });
  return accs
    .map(a => decodeVault(a.pubkey, new Uint8Array(a.account.data)))
    .filter(v => (all ? isOurMarket(v.market) : v.market.equals(ACTIVE)) && v.feed && (v.status !== 0 || v.canonical))
    .sort((a, b) => Number(b.createdSlot - a.createdSlot));
}

/** `sub`: which of the user's trading accounts to read (0 main, else an isolated one). */
export async function fetchVault(conn: Connection, vaultKey: PublicKey, user?: PublicKey, sub = 0) {
  const va = await conn.getAccountInfo(vaultKey, "confirmed");
  if (!va) throw new Error("vault not found");
  const v = decodeVault(vaultKey, new Uint8Array(va.data));
  // Traders trade through the router: their portfolio belongs to the router's address for them.
  const mkt = v.market;
  const pf = user ? routerPortfolio(user, sub, mkt) : undefined;
  const keys = [mkt, v.lpPortfolio, v.buffer, v.shareMint, v.oracle, bookAddress(v.key)];
  if (user) keys.push(ticketAddress(v.key, user), ata(user, MINT), ata(user, v.shareMint), pf!, traderAddress(user, sub, mkt));
  const firstOrder = keys.length;
  if (user) for (let i = 0; i < MAX_ORDERS; i++) keys.push(orderAddress(v.key, accountOwner(user, sub, mkt), i));
  // The vault's holding-fee meter, and the account's fee ledger (router `carry`).
  const carryAt = keys.length;
  keys.push(carryAddress(v.key));
  if (user) keys.push(ledgerAddress(user, sub, mkt));
  keys.push(tiersAddress(mkt)); // last: the market's tier record (margins depend on it)
  const [accs, slot] = await Promise.all([conn.getMultipleAccountsInfo(keys, "confirmed"), conn.getSlot("confirmed")]);
  noteSlot(slot);
  // (The market's data is one copy, noted as this market's: margins are looked up by it.)
  const marketData = accs[0] ? noteMarketData(new Uint8Array(accs[0]!.data), mkt) : undefined;
  const data = (i: number) => (i === 0 ? marketData : accs[i] ? new Uint8Array(accs[i]!.data) : undefined);
  setTiers(data(keys.length - 1));
  const tokenAmount = (d?: Uint8Array) => (d ? u64(d, 64) : 0n);
  const book = data(5) ? decodeBook(data(5)!) : undefined;
  const trader = user && data(10) ? decodeTrader(data(10)!) : undefined;
  let pending: RouterRequest | undefined;
  if (trader?.hasPending && trader.pendingVault.equals(v.key)) {
    const k = requestAddress(v.key, accountOwner(user!, sub, mkt));
    const ra = await conn.getAccountInfo(k, "confirmed");
    if (ra) pending = decodeRequest(k, new Uint8Array(ra.data), sub);
  }
  return {
    /** Which of the user's trading accounts this is (0 main, else isolated). */
    sub,
    slot: BigInt(slot),
    vault: v,
    asset: decodeAsset(data(0)!, v.assetIndex),
    lp: decodePortfolio(data(1)!, v.assetIndex, data(0)!),
    closeOnly: closeOnly(data(0)!, v.assetIndex),
    /** This asset's margins (bps): to open, below which it is liquidated, Percolator's own; and its tier. */
    levels: levels(data(0)!, v.assetIndex),
    /** The router's risk dial now (see `riskDial`): opening needs this many times the margin. */
    risk: riskDial(book?.priceDial ?? 1, tierOfFeed(v.feedHex), Math.floor(Date.now() / 1000)),
    /** The market account as read (every asset's margins and prices: see `levels`). */
    marketData: data(0)!,
    /** The market's funding: its cap, and the rate the router last set for this asset. */
    funding: fundingOf(data(0)!, v.assetIndex),
    buffer: tokenAmount(data(2)),
    shareSupply: data(3) ? u64(data(3)!, 36) : 0n,
    pyth: data(4) ? decodePrice(data(4)!) : undefined,
    book,
    ticket: user && data(6) ? decodeTicket(data(6)!) : undefined,
    userCollateral: user ? tokenAmount(data(7)) : 0n,
    userShares: user ? tokenAmount(data(8)) : 0n,
    portfolioKey: pf,
    portfolio: user && data(9) ? decodePortfolio(data(9)!, v.assetIndex, data(0)!) : undefined,
    margin: user && data(9) ? marginRoom(data(0)!, data(9)!, v.assetIndex) : undefined,
    openPositions: user && data(9) ? openPositions(data(9)!) : 0,
    health: user && data(9) ? accountHealth(data(0)!, data(9)!, totalOwed(decodeLedger(data(carryAt + 1)))) : undefined,
    trader,
    /** The vault's holding fee: the rate the crowded side owes now (+ longs, - shorts), if it has a meter. */
    carry: decodeCarry(data(carryAt)),
    /** What the wallet owes the vaults, per asset (paid before any withdrawal). */
    owed: user ? decodeLedger(data(carryAt + 1)) : [],
    pending,
    /** The wallet's standing orders on this market. */
    orders: user ? Array.from({ length: MAX_ORDERS }, (_, i) => (accs[firstOrder + i]?.data.length === ORDER_LEN ? [decodeOrder(keys[firstOrder + i], new Uint8Array(accs[firstOrder + i]!.data))] : [])).flat() : [],
  };
}
export type State = Awaited<ReturnType<typeof fetchVault>>;

/** The router liquidates an account whose equity is below this share (bps) of its notional. */
export const LIQUIDATION_BPS = BigInt(L.router.liquidation_bps);

/** An account's margin position across all markets: equity (capital + PnL), each position as
 *  Percolator counts it with its notional at the current price, and whether every position is
 *  settled at that price (until it is, capital and PnL do not reflect the latest move). */
export function accountHealth(market: Uint8Array, portfolio: Uint8Array, debt = 0n) {
  const P = L.portfolio;
  const at = (a: number) => marketLayout(market).slots + a * marketLayout(market).slot_len + marketLayout(market).engine;
  const positions: { asset: number; size: bigint; price: bigint; notional: bigint }[] = [];
  let settled = true, notional = 0n, unbooked = 0n;
  for (let i = 0; i < 16; i++) {
    const leg = P.legs + i * P.leg_len;
    if (portfolio[leg + L.leg.active] !== 1) continue;
    const asset = u32(portfolio, leg + L.leg.asset_index);
    const size = legPosition(market, portfolio, leg);
    const price = u64(market, at(asset) + marketLayout(market).effective_price);
    const n = (size < 0n ? -size : size) * price / UNIT;
    const long = portfolio[leg + L.leg.side] === 0;
    if (u64(portfolio, leg + L.leg.kf_epoch_snap) < u64(market, at(asset) + (long ? marketLayout(market).kf_epoch_long : marketLayout(market).kf_epoch_short))) settled = false;
    // The profit or loss the price has made since the account was last re-valued, which its
    // capital and PnL do not show yet: |basis| x (K now - K then) / (A at the basis x POS_SCALE),
    // as Percolator books it when the account is next touched (funding is off, so F is left out).
    const sameEpoch = u64(portfolio, leg + L.leg.epoch_snap) === u64(market, at(asset) + (long ? marketLayout(market).epoch_long : marketLayout(market).epoch_short));
    const aBasis = u128(portfolio, leg + L.leg.a_basis);
    if (sameEpoch && aBasis > 0n) {
      const q = i128(portfolio, leg + L.leg.basis_pos_q);
      const kNow = i128(market, at(asset) + (long ? marketLayout(market).k_long : marketLayout(market).k_short));
      const dk = kNow - i128(portfolio, leg + L.leg.k_snap);
      unbooked += ((q < 0n ? -q : q) * dk) / (aBasis * UNIT);
    }
    notional += n;
    if (size !== 0n) positions.push({ asset, size, price, notional: n });
  }
  // What the account owes the vaults counts against it (router `carry`).
  const equity = u128(portfolio, P.capital) + i128(portfolio, P.pnl) - debt;
  // Below the sum of each position's notional times its tier's liquidation level (router `liquidatable`).
  const floor = positions.reduce((t, p) => t + p.notional * levels(market, p.asset).liq, 0n);
  // `estimate`: the equity at today's price, booked or not. `near`: re-valued now, it would be
  // below its liquidation level, or within 25% of it, so it should be re-valued before the next
  // move rather than whenever its turn comes.
  const estimate = equity + unbooked;
  const near = notional > 0n && (estimate <= 0n || estimate * 10_000n * 4n < floor * 5n);
  return { equity, estimate, near, notional, settled, positions, floor: floor / 10_000n, liquidatable: settled && notional > 0n && (equity <= 0n || equity * 10_000n < floor) };
}

// ---- tiers (the vault's `feeds` and the router's `levels`): majors open at 20x, stocks at 5x,
// the rest at 10x; the vault holds up to 3x its value on majors and 1x on the rest ----
export const TIER_DEFAULT = 0, TIER_MAJOR = 1, TIER_STOCK = 2;
export const MAJOR_FEEDS: string[] = (L.router as any).major_feeds ?? [];
export const STOCK_FEEDS: string[] = (L.router as any).stock_feeds ?? [];
export const tierOfFeed = (hex: string) => (MAJOR_FEEDS.includes(hex) ? TIER_MAJOR : STOCK_FEEDS.includes(hex) ? TIER_STOCK : TIER_DEFAULT);
export const TIER_NAME = ["standard", "major", "stock"];
const tierRow = (key: string, tier: number, fallback: number) => Number(((L.router as any)[key] as number[] | undefined)?.[tier] ?? fallback);
export const tierInsuranceBps = (tier: number) => tierRow("insurance_nav_bps", tier, tier === TIER_MAJOR ? 300 : 800);
export const tierPositionBps = (tier: number) => tierRow("tier_position_nav_bps", tier, tier === TIER_MAJOR ? 20_000 : 10_000);
export const tierFillBps = (tier: number) => tierRow("tier_fill_nav_bps", tier, tier === TIER_MAJOR ? 5_000 : 2_500);
export const tiersAddress = (market = activeMarket()) => cached(`tiers${mk(market)}`, () => rpda(Buffer.from("tiers"), market.toBuffer()));
/** Each market's tier record as last read (fetchVault, marketSnapshot, fetchTiers); it names its
 *  market (offset 8). */
const TIERS_OF = new Map<string, Uint8Array>();
export const setTiers = (d?: Uint8Array | null) => { if (d && d.length === (L.router as any).tiers_len) TIERS_OF.set(new PublicKey(d.slice(8, 40)).toBase58(), d); };
/** The tier record of the market `market` (data) was read from, else of the original market. */
const tiersFor = (market?: Uint8Array) => TIERS_OF.get((market && marketOfData.get(market)) ?? ACTIVE.toBase58()) ?? null;
export async function fetchTiers(conn: Connection, market = activeMarket()) { const a = await conn.getAccountInfo(tiersAddress(market), "confirmed"); setTiers(a ? new Uint8Array(a.data) : null); return TIERS_OF.get(market.toBase58()) ?? null; }
/** bps to open, bps below which it is liquidated, and Percolator's own maintenance margin, for
 *  `asset`: a mirror of the router's `levels` (never below what Percolator requires; without the
 *  asset's tier recorded, open as the strictest tier and, with no record at all, liquidate as a major). */
export function levels(market: Uint8Array, asset: number, tiers: Uint8Array | null = tiersFor(market)) {
  const RR = L.router as any;
  const im = u64(market, RR.im_bps_off), mm = u64(market, RR.mm_bps_off);
  const generation = u64(market, marketLayout(market).slots + asset * marketLayout(market).slot_len + marketLayout(market).engine + marketLayout(market).market_id);
  const known = tiers && asset < RR.tier_slots && u64(tiers, RR.tiers.generation + asset * 8) === generation ? tiers[RR.tiers.tier + asset] : undefined;
  const openTier = known ?? TIER_STOCK, liqTier = known ?? (tiers ? TIER_DEFAULT : TIER_MAJOR);
  const lv = (t: number) => ((RR.tier_levels[t] ?? RR.tier_levels[0]) as number[]).map(BigInt);
  const liqOf = (t: number) => { const a = lv(t)[1], b = mm + BigInt(RR.liq_above_engine_bps); return a > b ? a : b; };
  const ol = liqOf(openTier) + BigInt(RR.open_above_liq_bps);
  let open = lv(openTier)[0]; if (im > open) open = im; if (ol > open) open = ol;
  return { open, liq: liqOf(liqTier), mm, tier: known ?? TIER_DEFAULT };
}
/** The most leverage a position on `asset` opens at (10_000 / its opening margin). */
export const maxLeverage = (market: Uint8Array, asset: number) => Number(10_000n * 10n / levels(market, asset).open) / 10;

/** True while a market is close-only: a position on it was reduced unilaterally (the vault's
 *  Unwind, a liquidation), which deleverages the other side, and Percolator then refuses every
 *  risk-increasing trade on it until all positions on it are closed and its sides reset. */
export const closeOnly = (market: Uint8Array, asset: number) => {
  const a = marketLayout(market).slots + asset * marketLayout(market).slot_len + marketLayout(market).engine;
  return u128(market, a + marketLayout(market).a_long) !== ADL_ONE || u128(market, a + marketLayout(market).a_short) !== ADL_ONE;
};
const ADL_ONE = 1_000_000_000_000_000n;

/** How many markets a portfolio holds a position on. Percolator only pays margin out of a
 *  portfolio with none. */
export function openPositions(portfolio: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < 16; i++) if (portfolio[L.portfolio.legs + i * L.portfolio.leg_len + L.leg.active] === 1) n++;
  return n;
}

/** The largest position (absolute, in position units) on `asset` that the router's margin check
 *  at request time accepts for this portfolio: equity must cover every position's opening margin
 *  (its tier's, see `levels`) and fees, after a further `stress_bps` price move, plus that move
 *  as a loss (the router's `margin_covers`). A trade that only shrinks a position is always accepted. */
export function marginRoom(market: Uint8Array, portfolio: Uint8Array, asset: number, owed = 0n): bigint {
  const R = L.router, P = L.portfolio;
  const price = (a: number) => u64(market, marketLayout(market).slots + a * marketLayout(market).slot_len + marketLayout(market).engine + marketLayout(market).effective_price);
  const stress = BigInt(R.stress_bps), fee = marketRates(market).feeBps;
  // A position's need per unit of notional, scaled by 1e8.
  const perUnit = (a: number) => (10_000n + stress) * (levels(market, a).open + fee) + stress * 10_000n;
  let otherNeed = 0n;
  for (let i = 0; i < 16; i++) {
    const leg = P.legs + i * P.leg_len;
    if (portfolio[leg + L.leg.active] !== 1) continue;
    const a = u32(portfolio, leg + L.leg.asset_index);
    const q = legPosition(market, portfolio, leg);
    if (a !== asset) otherNeed += (q < 0n ? -q : q) * price(a) / UNIT * perUnit(a);
  }
  // (Fees owed to the vaults count against equity, as the router counts them at a fill.)
  const equity = u128(portfolio, P.capital) + i128(portfolio, P.pnl) - owed;
  const total = ((equity - u128(market, R.min_im_off)) * 100_000_000n - otherNeed) / perUnit(asset);
  const p = price(asset);
  return total > 0n && p > 0n ? total * UNIT * 999n / (p * 1000n) : 0n;
}

/** What an isolated account holding only `size` of `asset` needs as equity for the router to
 *  take it (its opening margin and the fee on the notional, plus Percolator's minimum). */
export function isolatedNeed(market: Uint8Array, asset: number, size: bigint): bigint {
  const q = size < 0n ? -size : size;
  if (q === 0n) return 0n;
  const p = u64(market, marketLayout(market).slots + asset * marketLayout(market).slot_len + marketLayout(market).engine + marketLayout(market).effective_price);
  const stress = BigInt(L.router.stress_bps), fee = marketRates(market).feeBps;
  const perUnit = (10_000n + stress) * (levels(market, asset).open + fee) + stress * 10_000n;
  return u128(market, L.router.min_im_off) + q * p / UNIT * perUnit / 100_000_000n;
}

/** The market's trading fee and Percolator's own initial margin, in basis points of notional
 *  (what a position needs is per asset: `levels`). */
export const marketRates = (market: Uint8Array) => ({ feeBps: u64(market, L.router.fee_bps_off), marginBps: u64(market, L.router.im_bps_off) });

export const navOf = (s: State) =>
  s.lp.capital + (s.lp.pnl > 0n ? s.lp.pnl : 0n) + s.buffer - s.vault.reserved - s.vault.pendingDeposit;

export async function fetchMarket(conn: Connection, market = activeMarket()) {
  const d = noteMarketData(new Uint8Array((await conn.getAccountInfo(market, "confirmed"))!.data), market);
  return { data: d, ...marketHeader(d) };
}

// ---- router: the only way to trade. A request fills at the first Pyth price published at or
// after its target time (landing time + a fixed delay), so nobody can trade at a price they know.

const R = L.router;
export const ROUTER = new PublicKey(R.program);
export const ROUTER_DELAY_SECS = R.delay_secs;
export const ROUTER_BATCH_SECS: number = (R as any).batch_secs ?? 1;
export const ROUTER_GRACE_SECS = R.grace_secs;
/** Slot time (the router's X1 build since 2026-11-05, docs/SPEED-FORK.md): a request's target
 *  and the mark's price time (`Book.markPublish`/`markPrev`, `RouterRequest.target`) are slots,
 *  not unix seconds. The delay is `ROUTER_DELAY_SLOTS` at risk dial 1, doubled per dial step,
 *  rounded up to a multiple of `ROUTER_BATCH_SLOTS`. */
export const SLOT_TIME = X1;
export const ROUTER_DELAY_SLOTS: number = (R as any).delay_slots ?? 3;
export const ROUTER_BATCH_SLOTS: number = (R as any).batch_slots ?? 4;
export const ROUTER_GRACE_SLOTS: number = (R as any).grace_slots ?? 250;
/** Router times above this, in slot time, were written in unix seconds before slot time. */
export const LEGACY_TIME = 1_000_000_000;
/** The grace period in router time (slots or seconds). */
export const ROUTER_GRACE = SLOT_TIME ? ROUTER_GRACE_SLOTS : ROUTER_GRACE_SECS;
/** Roughly how long an X1 slot takes (measured 2026-11: 0.35-0.36 s). For display only. */
export const SLOT_SECS = 0.36;
/** Typical seconds from a request landing to its price, at dial 1 (for display). */
export const ROUTER_WAIT_SECS = SLOT_TIME ? Math.round((ROUTER_DELAY_SLOTS + ROUTER_BATCH_SLOTS / 2) * SLOT_SECS * 10) / 10 : ROUTER_DELAY_SECS + ROUTER_BATCH_SECS / 2;
let slotRef = { slot: 0, unix: 0 };
/** Tells `routerUnix` the chain's current slot (call it with each slot read). */
export function noteSlot(slot: number | bigint, unixSec = Date.now() / 1000) {
  if (Number(slot) >= slotRef.slot) slotRef = { slot: Number(slot), unix: unixSec };
}
/** A router time as unix seconds: as it is in second time (and for a value written before slot
 *  time); in slot time estimated from the last slot seen (`noteSlot`), 0 when none was. */
export function routerUnix(t: number): number {
  if (t > LEGACY_TIME || t === 0) return t;
  return slotRef.slot ? slotRef.unix + (t - slotRef.slot) * slotSecs : 0;
}
/** Whether router time `t` is still ahead, counted in its own unit (slots or unix seconds). */
export const routerAhead = (t: number, slot: number | bigint, unixSec: number) => (t > LEGACY_TIME ? unixSec < t : Number(slot) < t);
/** What a request posts and its executor earns. Larger on X1 (the router's X1 build), where a
 *  fill costs its sender about that much in fees. */
export const ROUTER_BOND_LAMPORTS = X1 ? 20_000_000 : R.bond_lamports;
/** Executor rewards (router, 2026-10-31): a standing order carries a keeper budget that pays
 *  whoever carries it out (`KEEPER_FEE` and the request's rent and bond back); a trading account
 *  keeps a keeper deposit that pays whoever liquidates it. Switched on per network once the
 *  router with them is deployed there (an older router refuses an order with a budget). */
export const KEEPER_REWARDS_LIVE: Record<"devnet" | "x1-testnet", boolean> = { devnet: true, "x1-testnet": true };
export const KEEPER_REWARDS = KEEPER_REWARDS_LIVE[NETWORK];
export const KEEPER_FEE = X1 ? 2_000_000 : 100_000;
/** Rent of a request account (120 bytes): (128 + 120) x 3,480 x 2 lamports. */
export const REQUEST_RENT = 1_726_080;
/** What a trading account keeps for whoever liquidates it: a request's rent and bond, and the
 *  liquidator's reward (half a bond). Topped up by a trade request; back with a flat withdrawal. */
export const KEEPER_DEPOSIT = REQUEST_RENT + ROUTER_BOND_LAMPORTS + ROUTER_BOND_LAMPORTS / 2;
/** The keeper budget an order is placed with: one execution for a stop, take-profit, trail or
 *  limit, one a slice for a TWAP, and one request's rent (each fill returns it to the order).
 *  What is not used goes back to the wallet with the order's rent. */
/** A limit or TWAP order can open a position, so it also carries a keeper deposit: its first
 *  execution moves it into the trading account if that has none (router `TriggerOrder`). */
/** A grid level is carried out once per turn: its budget covers `slices` turns (10 when unlimited). */
export const keeperBudget = (kind: number, slices = 0) => (kind === ORDER.TWAP ? Math.max(1, slices) : kind === ORDER.GRID ? (slices || 10) : 1) * (ROUTER_BOND_LAMPORTS + KEEPER_FEE) + REQUEST_RENT + (kind === ORDER.LIMIT || kind === ORDER.TWAP || kind === ORDER.GRID || kind === ORDER.CROSS || kind === ORDER.RATIO || kind === ORDER.LIQ ? KEEPER_DEPOSIT : 0);
/** The deposit (lamports) a trader's own request carries on top of the bond: a share of its
 *  notional, in the chain's coin at a fixed rate. It comes back when the request fills, and is
 *  kept only if the request expires after its price had arrived. */
export const EXPIRY_DEPOSIT_BPS: number = R.expiry_deposit_bps;
export const LAMPORTS_PER_ATOM = X1 ? 5_000 : R.lamports_per_atom;
/** The most a request's deposit can be (router `EXPIRY_DEPOSIT_CAP`): 5 XNT on X1, 0.01 SOL on Solana. */
export const EXPIRY_DEPOSIT_CAP = X1 ? 5_000_000_000n : 10_000_000n;
export const expiryDeposit = (size: bigint, priceE6: bigint) => { const d = (size < 0n ? -size : size) * priceE6 / UNIT * BigInt(EXPIRY_DEPOSIT_BPS) / 10_000n * BigInt(LAMPORTS_PER_ATOM); return d < EXPIRY_DEPOSIT_CAP ? d : EXPIRY_DEPOSIT_CAP; };
export const TRADER_LEN = R.trader_len;
const rpda = (...seeds: (Uint8Array | Buffer)[]) => PublicKey.findProgramAddressSync(seeds, ROUTER)[0];
export const routerAuthority = () => rpda(Buffer.from("authority"));
// A wallet has one main trading account on the market (`sub` 0: cross margin, every position
// shares its money) and may open isolated ones (`sub` 1..255): each its own money and margin,
// one asset at a time (router `OpenAccount` with a number). The site gives each asset slot its
// own isolated account (`isolatedSub`). Addresses are cached: they are derived on every render.
const pdaCache = new Map<string, PublicKey>();
const cached = (k: string, f: () => PublicKey) => { let v = pdaCache.get(k); if (!v) { v = f(); pdaCache.set(k, v); } return v; };
// (`market`: which market the account is on; every one before the split is on MARKET.)
const mk = (m: PublicKey) => (m.equals(MARKET) ? "" : `@${m.toBase58()}`);
export const isolatedAddress = (wallet: PublicKey, sub: number, market = activeMarket()) => cached(`i${wallet.toBase58()}:${sub}${mk(market)}`, () => rpda(Buffer.from("isolated"), market.toBuffer(), wallet.toBuffer(), Buffer.from([sub])));
export const traderAddress = (wallet: PublicKey, sub = 0, market = activeMarket()) => sub ? isolatedAddress(wallet, sub, market) : cached(`t${wallet.toBase58()}${mk(market)}`, () => rpda(Buffer.from("trader"), market.toBuffer(), wallet.toBuffer()));
export const routerPortfolio = (wallet: PublicKey, sub = 0, market = activeMarket()) => sub
  ? cached(`p${wallet.toBase58()}:${sub}${mk(market)}`, () => rpda(Buffer.from("portfolio"), isolatedAddress(wallet, sub, market).toBuffer()))
  : cached(`p${wallet.toBase58()}${mk(market)}`, () => rpda(Buffer.from("portfolio"), market.toBuffer(), wallet.toBuffer()));
export const routerCollateral = (wallet: PublicKey, sub = 0, market = activeMarket()) => sub
  ? cached(`c${wallet.toBase58()}:${sub}${mk(market)}`, () => rpda(Buffer.from("collateral"), isolatedAddress(wallet, sub, market).toBuffer()))
  : cached(`c${wallet.toBase58()}${mk(market)}`, () => rpda(Buffer.from("collateral"), market.toBuffer(), wallet.toBuffer()));
/** The wallet's record of every one of its accounts' values on the market (router `Equities`):
 *  its track record counts its isolated accounts through it. Instructions name it whether or not
 *  it exists (the router requires it once it does). */
export const equitiesAddress = (wallet: PublicKey, market = activeMarket()) => cached(`e${wallet.toBase58()}${mk(market)}`, () => rpda(Buffer.from("equities"), market.toBuffer(), wallet.toBuffer()));
/** What a trading account's request and order addresses are derived from: the wallet for its
 *  main account, the isolated account itself otherwise (router `TraderState::owner`). */
export const accountOwner = (wallet: PublicKey, sub = 0, market = activeMarket()) => (sub ? isolatedAddress(wallet, sub, market) : wallet);
/** The isolated account the site uses for an asset slot. */
export const isolatedSub = (assetIndex: number) => (assetIndex % 255) + 1;
/** Which of `wallet`'s accounts a request or order at `key` belongs to: the main one (0) when
 *  `derive(wallet)` is `key`, else the isolated number whose `derive` gives it (-1: none). */
const subCache = new Map<string, number>();
export function subOf(key: PublicKey, wallet: PublicKey, derive: (owner: PublicKey) => PublicKey, hint?: number, market = activeMarket()): number {
  const k = key.toBase58();
  const known = subCache.get(k);
  if (known !== undefined) return known;
  let found = -1;
  if (derive(wallet).equals(key)) found = 0;
  else for (const n of [...(hint ? [hint] : []), ...Array.from({ length: 255 }, (_, i) => i + 1)]) if (derive(isolatedAddress(wallet, n, market)).equals(key)) { found = n; break; }
  if (found >= 0) subCache.set(k, found);
  return Math.max(found, 0);
}
export const bookAddress = (vault: PublicKey) => rpda(Buffer.from("book"), vault.toBuffer());
/** A trading account's track record (see social.ts). Deposits, withdrawals and fills name it. */
export const statsAddress = (wallet: PublicKey, market = activeMarket()) => cached(`s${wallet.toBase58()}${mk(market)}`, () => rpda(Buffer.from("stats"), market.toBuffer(), wallet.toBuffer()));
/** A pending request lives at its owner's address: the trader's wallet (one request at a time),
 *  or for an epoch settlement whoever queued it. */
export const requestAddress = (vault: PublicKey, owner: PublicKey, settlement = false) =>
  rpda(Buffer.from("request"), vault.toBuffer(), owner.toBuffer(), Buffer.from([settlement ? 1 : 0]));

/** `markSet`: chain time at which the mark was last moved (0 if not recorded). */
/** `slotTime`: the router writing this book counts in slots (an X1 router since 2026-11-05: its
 *  pending targets or its mark are slots). Detected from the values, so services keep working
 *  with the router before and after its upgrade. */
export type Book = { vault: PublicKey; len: number; hasCarry: boolean; markSet: number; markPublish: number; markPrev: number; markPrice: bigint; nextId: bigint; pending: { id: bigint; target: number; key?: PublicKey }[]; priceDial: number; slotTime: boolean };
export function decodeBook(d: Uint8Array): Book {
  const b = R.book;
  const len = d[b.len];
  // (128 places since 2026-11-05, then each request's address; 32 places and no addresses in a
  // book not grown yet, see `growBook`. An address is zeros for a request queued before.)
  const RA = R as any;
  const grown = d.length === RA.book_account_len;
  const places = grown ? R.max_pending : RA.max_pending_old ?? 32;
  const targets = b.pending_id + 8 * places;
  const keyAt = (i: number) => { if (!grown) return undefined; const k = new PublicKey(d.slice(RA.book_keys_off + 32 * i, RA.book_keys_off + 32 * i + 32)); return k.equals(PublicKey.default) ? undefined : k; };
  const pending = Array.from({ length: len }, (_, i) => ({ id: u64(d, b.pending_id + 8 * i), target: Number(i64(d, targets + 8 * i)), key: keyAt(i) }));
  let markPublish = Number(i64(d, b.mark_publish_time)), markPrev = Number(i64(d, b.mark_prev_publish_time));
  const isSlot = (t: number) => t > 0 && t <= LEGACY_TIME;
  const slotTime = X1 && (isSlot(markPublish) || pending.some(p => isSlot(p.target)));
  // (In slot time a mark set before it holds unix seconds, which the router counts as long ago.)
  if (slotTime && markPublish > LEGACY_TIME) markPublish = markPrev = 0;
  return { vault: key(d, b.vault), len, hasCarry: d[(b as any).has_carry ?? 78] === 1, markSet: u32(d, b.mark_set_time), markPublish, markPrev, markPrice: u64(d, b.mark_price), nextId: u64(d, b.next_id), pending, priceDial: d[(b as any).price_dial ?? 79], slotTime };
}

/** The router's risk dial (`router/src/risk.rs`), 1 = normal: a trade that opens or grows a
 *  position needs `dial` times the usual margin, and the vault gives it `dial` times less room.
 *  The higher of: how far the price sources disagreed on the mark's price (`priceDial`), and, on
 *  stocks, 2 outside US regular hours (13:30-19:00 UTC) and 3 from Friday 19:00 to Monday 13:30 UTC. */
export function riskDial(priceDial: number, tier: number, nowSec: number): { dial: number; why: string } {
  let hours = 1;
  if (tier === TIER_STOCK) {
    const secs = ((nowSec % 86_400) + 86_400) % 86_400, weekday = (Math.floor(nowSec / 86_400) + 3) % 7;
    const open = 13 * 3600 + 1800, calm = 19 * 3600;
    const weekend = weekday === 4 ? secs >= calm : weekday === 5 || weekday === 6 ? true : weekday === 0 ? secs < open : false;
    hours = weekend ? 3 : secs >= open && secs < calm ? 1 : 2;
  }
  const p = Math.max(1, priceDial || 1);
  const dial = Math.min(4, Math.max(p, hours));
  const why = dial <= 1 ? "" : hours >= p ? (hours === 3 ? "the stock market is closed for the weekend" : "the stock market is closing or closed") : "price sources disagree right now";
  return { dial, why };
}
/** `settle`: an epoch settlement of the vault (then `wallet` is whoever queued it), not a trade.
 *  `order`: the index of the standing order that queued it, if one did. */
/** `sub`: which of the wallet's trading accounts it is for (0 main, else isolated: see
 *  `traderAddress`). `closeOnly`: it may only shrink the position (never open, grow or flip one). */
export type RouterRequest = { key: PublicKey; vault: PublicKey; wallet: PublicKey; id: bigint; size: bigint; target: number; settle: boolean; order?: number; sub: number; closeOnly: boolean };
export const decodeRequest = (k: PublicKey, d: Uint8Array, hint?: number): RouterRequest => {
  const vault = key(d, R.request.vault), wallet = key(d, R.request.wallet), settle = d[R.request.kind] === 1;
  const RQ = R.request as any;
  return {
    key: k, vault, wallet, id: u64(d, R.request.id), size: i128(d, R.request.size), target: Number(i64(d, R.request.target_time)),
    settle, order: d[R.request.kind] === 2 ? d[R.request.order_index] : undefined,
    sub: settle ? 0 : subOf(k, wallet, o => requestAddress(vault, o), hint, marketOfVault(vault)),
    closeOnly: d[RQ.reduce_only ?? 116] === 1,
  };
};

/** Every request waiting in a vault's queue (one read of the router's request accounts). */
export async function pendingRequests(conn: Connection, vault: PublicKey): Promise<RouterRequest[]> {
  const accs = await conn.getProgramAccounts(ROUTER, { commitment: "confirmed", filters: [{ dataSize: R.request_len }, { memcmp: { offset: R.request.vault, bytes: vault.toBase58() } }] });
  return accs.map(a => decodeRequest(a.pubkey, new Uint8Array(a.account.data)));
}
/** How long a request whose price the mark holds may stay unfilled before anyone may expire it. */
export const ROUTER_STALL_SECS = R.stall_secs;
export const REQUEST_LEN: number = R.request_len;

// ---- standing orders: stop, take-profit, trailing stop, limit, TWAP ----
// The wallet signs an order once. Anyone (an executor) may carry it out when its condition
// holds against the vault's mark; that queues an ordinary request, which fills like any trade
// at the first oracle price at or after its target time.
/** Router order kinds; GRID, CROSS and RATIO are the strategy orders (2026-11-07): a grid level
 *  that turns around after each fill, a trigger on another asset's price, and one on the ratio of
 *  this asset's price to another's (see the router's `state.rs`). */
export const ORDER = { STOP: 0, TAKE: 1, TRAIL: 2, LIMIT: 3, TWAP: 4, GRID: 5, CROSS: 6, RATIO: 7, LIQ: 8 } as const;
/** A vault's liquidation tape (router `liqtape`): its last 32 liquidations, written at the fills
 *  that liquidate; liquidation-triggered orders (ORDER.LIQ) read it. */
export const liqTapeAddress = (vault: PublicKey) => rpda(Buffer.from("liqtape"), vault.toBuffer());
export const openLiqTape = (payer: PublicKey, vault: PublicKey) => new TransactionInstruction({
  programId: ROUTER, keys: [rw(payer, true), ro(vault), rw(liqTapeAddress(vault)), ro(SystemProgram.programId)], data: new W().u8(44).done(),
});
export type TapeEntry = { time: number; notional: bigint; side: number };
/** The tape's entries, oldest first (header 48 bytes, then 32 of 24). */
export function decodeTape(d: Uint8Array): TapeEntry[] {
  const head = d[40], out: TapeEntry[] = [];
  for (let k = 0; k < 32; k++) {
    const i = (head + k) % 32, o = 48 + i * 24;
    const time = Number(i64(d, o));
    if (time) out.push({ time, notional: u64(d, o + 8), side: d[o + 16] === 1 ? 1 : -1 });
  }
  return out;
}
/** What was liquidated on `side` (+1 longs, -1 shorts) since `since` (unix seconds), collateral atoms. */
export const liquidatedSince = (tape: TapeEntry[], side: number, since: number) => tape.filter(e => e.side === side && e.time >= since).reduce((t, e) => t + e.notional, 0n);
export const ORDER_LEN: number = R.order_len;
export const MAX_ORDERS: number = R.max_orders;
export const orderAddress = (vault: PublicKey, wallet: PublicKey, index: number) => rpda(Buffer.from("order"), vault.toBuffer(), wallet.toBuffer(), Buffer.from([index]));
export type StandingOrder = {
  key: PublicKey; vault: PublicKey; wallet: PublicKey; index: number; kind: number; reduceOnly: boolean;
  /** Which of the wallet's trading accounts it belongs to (0 main, else isolated). */
  sub: number;
  /** Stop, take-profit, trail: the side of the position it protects (1 long, -1 short). */
  side: number;
  /** Limit, TWAP: what is left to trade (+ = buy). Stop, take-profit, trail: how much to close (0 = all). */
  size: bigint;
  /** A price (e6), or a trail's distance in basis points. */
  trigger: bigint;
  peak: bigint; slice: bigint; interval: number; nextTime: number; expiry: number;
  /** A request it queued is waiting to fill. */
  queued: boolean;
};
export const decodeOrder = (k: PublicKey, d: Uint8Array): StandingOrder => {
  const o = R.order;
  return {
    key: k, vault: key(d, o.vault), wallet: key(d, o.wallet), index: d[o.index], kind: d[o.kind], reduceOnly: d[o.reduce_only] === 1,
    sub: subOf(k, key(d, o.wallet), w => orderAddress(key(d, o.vault), w, d[o.index]), undefined, marketOfVault(key(d, o.vault))),
    side: d[o.side] === 1 ? 1 : d[o.side] === 255 ? -1 : 0, size: i128(d, o.size), trigger: u64(d, o.trigger), peak: u64(d, o.peak), slice: u64(d, o.slice),
    interval: Number(i64(d, o.interval)), nextTime: Number(i64(d, o.next_time)), expiry: Number(i64(d, o.expiry)), queued: u64(d, o.queued_id) !== 0n,
  };
};
export type OrderParams = { index: number; kind: number; reduceOnly?: boolean; size: bigint; trigger: bigint; interval?: number; slices?: number; expiry?: number };
export const placeOrder = (wallet: PublicKey, vault: PublicKey, o: OrderParams, sub = 0) => new TransactionInstruction({
  programId: ROUTER,
  keys: [rw(wallet, true), ro(traderAddress(wallet, sub, marketOfVault(vault))), ro(vault), ro(bookAddress(vault)), rw(orderAddress(vault, accountOwner(wallet, sub, marketOfVault(vault)), o.index)), ro(marketOfVault(vault)), ro(routerPortfolio(wallet, sub, marketOfVault(vault))), ro(SystemProgram.programId)],
  data: KEEPER_REWARDS
    ? new W().u8(12).u8(o.index).u8(o.kind).u8(o.reduceOnly ? 1 : 0).i128(o.size).u64(o.trigger).i64(BigInt(o.interval ?? 0)).u32(o.slices ?? 0).i64(BigInt(o.expiry ?? 0)).u64(BigInt(keeperBudget(o.kind, o.slices))).done()
    : new W().u8(12).u8(o.index).u8(o.kind).u8(o.reduceOnly ? 1 : 0).i128(o.size).u64(o.trigger).i64(BigInt(o.interval ?? 0)).u32(o.slices ?? 0).i64(BigInt(o.expiry ?? 0)).done(),
});
export const cancelOrder = (wallet: PublicKey, vault: PublicKey, index: number, sub = 0) => new TransactionInstruction({
  programId: ROUTER,
  keys: [rw(wallet, true), rw(orderAddress(vault, accountOwner(wallet, sub, marketOfVault(vault)), index))],
  data: new W().u8(13).done(),
});
/** Cancels a standing order of `wallet`'s, signed by its trading key `actor` (router 2026-11-07): the rent goes to the wallet. */
export const cancelOrderByKey = (actor: PublicKey, wallet: PublicKey, vault: PublicKey, index: number, sub = 0) => new TransactionInstruction({
  programId: ROUTER,
  keys: [rw(actor, true), rw(orderAddress(vault, accountOwner(wallet, sub, marketOfVault(vault)), index)), rw(wallet), ro(vault), rw(sessionAddress(wallet, marketOfVault(vault)))],
  data: new W().u8(13).done(),
});
/** Carries a standing order out (anyone may). */
export const triggerOrder = (payer: PublicKey, o: StandingOrder) => new TransactionInstruction({
  programId: ROUTER,
  keys: [rw(payer, true), rw(o.key), rw(traderAddress(o.wallet, o.sub, marketOfVault(o.vault))), rw(o.wallet), ro(o.vault), rw(bookAddress(o.vault)), rw(requestAddress(o.vault, accountOwner(o.wallet, o.sub, marketOfVault(o.vault)))), ro(marketOfVault(o.vault)), ro(routerPortfolio(o.wallet, o.sub, marketOfVault(o.vault))), ro(SystemProgram.programId),
    ...(o.kind === ORDER.LIQ ? [rw(liqTapeAddress(o.vault))] : []), ro(tiersAddress(marketOfVault(o.vault)))],
  data: new W().u8(14).done(),
});
/** What an order would do at mark price `mark` with the wallet's position `held`, as the router
 *  decides it: "fire" (queue its trade), "record" (a trail noting a better mark), "void" (it can
 *  do nothing any more and is removed), or "wait". */
/** `market` (its account data): needed for a cross or ratio order, which watch another asset. */
export function orderAction(o: StandingOrder, mark: bigint, held: bigint, now: number, market?: Uint8Array, ownAsset?: number, tape?: TapeEntry[]): "fire" | "record" | "void" | "wait" {
  if (o.queued) return "wait";
  const protective = o.kind <= ORDER.TRAIL;
  if ((o.expiry !== 0 && now > o.expiry) || (protective && (held === 0n || (held > 0n) !== (o.side > 0)))) return "void";
  if (mark === 0n) return "wait";
  const long = held > 0n;
  if (o.kind === ORDER.STOP || o.kind === ORDER.TAKE) {
    const below = (o.kind === ORDER.STOP) === long;
    return (below ? mark <= o.trigger : mark >= o.trigger) ? "fire" : "wait";
  }
  if (o.kind === ORDER.TRAIL) {
    if (long ? mark > o.peak : mark < o.peak) return "record";
    return (long ? mark * 10_000n <= o.peak * (10_000n - o.trigger) : mark * 10_000n >= o.peak * (10_000n + o.trigger)) ? "fire" : "wait";
  }
  if (!protective && o.reduceOnly && (held === 0n || (held > 0n) === (o.size > 0n))) return "void";
  if (o.kind === ORDER.LIMIT || o.kind === ORDER.GRID) return (o.size > 0n ? mark <= o.trigger : mark >= o.trigger) ? "fire" : "wait";
  if (o.kind === ORDER.LIQ) return tape && liquidatedSince(tape, o.side, now - Number(o.slice)) >= o.trigger ? "fire" : "wait";
  if (o.kind === ORDER.CROSS || o.kind === ORDER.RATIO) {
    if (!market) return "wait";
    // (The router reads Percolator's own prices of the two assets, as here.)
    const other = decodeAsset(market, Number(o.slice)).price;
    const value = o.kind === ORDER.CROSS ? other : other > 0n && ownAsset !== undefined ? decodeAsset(market, ownAsset).price * 1_000_000n / other : 0n;
    if (value === 0n) return "wait";
    return (o.side > 0 ? value >= o.trigger : value <= o.trigger) ? "fire" : "wait";
  }
  return now >= o.nextTime ? "fire" : "wait";
}
/** `sub`: 0 for the wallet's main account, 1..255 for an isolated one. */
export type Trader = { market: PublicKey; wallet: PublicKey; portfolio: PublicKey; collateral: PublicKey; hasPending: boolean; hasStats: boolean; hasLedger: boolean; sub: number; pendingVault: PublicKey; pendingId: bigint };
export const decodeTrader = (d: Uint8Array): Trader => ({
  market: key(d, 8),
  wallet: key(d, R.trader.wallet), portfolio: key(d, R.trader.portfolio), collateral: key(d, R.trader.collateral),
  hasPending: d[R.trader.has_pending] === 1, hasStats: d[R.trader.has_pending + 1] === 1, hasLedger: d[R.trader.has_pending + 2] === 1, sub: d[R.trader.has_pending + 3],
  pendingVault: key(d, R.trader.pending_vault), pendingId: u64(d, R.trader.pending_id),
});

// ---- fees owed to the vaults (router `carry`) ----
// The side of the market the vault is against (traders' crowded side) owes a holding fee while the
// vault holds more than HOLD_FREE_BPS of its limit, rising to HOLD_MAX at the limit; a trade that
// grows the vault's position owes SIDE_FEE_BPS of what it grew; a liquidation owes LIQ_FEE_BPS of
// what it closes. It is booked in the account's ledger, counts against its equity, and is paid into
// the vault (`payFees`, anyone, only while the account holds no position) before any withdrawal.
const RC = R as any;
export const CARRY = {
  holdMaxE12: BigInt(RC.hold_max_e12 ?? 27_778), holdFreeBps: BigInt(RC.hold_free_bps ?? 1_000),
  sideFeeBps: Number(RC.side_fee_bps ?? 5), liqFeeBps: Number(RC.liq_fee_bps ?? 50),
  ledgerLen: Number(RC.ledger_len ?? 1_072), carryLen: Number(RC.carry_len ?? 88), slots: Number(RC.ledger_slots ?? 32),
};
export const carryAddress = (vault: PublicKey) => rpda(Buffer.from("carry"), vault.toBuffer());
/** Lazy settlement (router `lazy`, engine fork; docs/SPEED-FORK.md): a vault's price range since
 *  every account on its asset was last up to date. While it is narrow, a fill re-values only the
 *  trader and the vault, not every holder. On where the deployed Percolator has the fork. */
export const LAZY_FILLS = X1 && (typeof process === "undefined" || process.env?.LAZY !== "0");
export const rangeAddress = (vault: PublicKey) => rpda(Buffer.from("range"), vault.toBuffer());
export const RANGE_LEN = 8 + 32 + 8 + 8 + 8 + 64 + 1 + 1 + 6;
/** A vault's book made when books held 32 requests is grown to 128 (router tag 37; anyone may). */
export const BOOK_LEN: number = (L.router as any).book_account_len;
export const growBook = (payer: PublicKey, vault: PublicKey) => new TransactionInstruction({
  programId: ROUTER,
  keys: [rw(payer, true), rw(bookAddress(vault)), ro(SystemProgram.programId)],
  data: new W().u8(37).done(),
});
export const openRange = (payer: PublicKey, vault: PublicKey) => new TransactionInstruction({
  programId: ROUTER,
  keys: [rw(payer, true), ro(vault), ro(bookAddress(vault)), rw(rangeAddress(vault)), ro(SystemProgram.programId)],
  data: new W().u8(36).done(),
});
export type PriceRange = { low: bigint; high: bigint; markAt: number; indices: bigint[]; valid: boolean };
export const decodeRange = (d: Uint8Array): PriceRange => ({
  low: u64(d, 40), high: u64(d, 48), markAt: Number(i64(d, 56)),
  indices: [0, 1, 2, 3].map(i => u128(d, 64 + 16 * i)), valid: d[128] === 1,
});
/** The assets a portfolio has a position (an active leg) on. */
export function portfolioAssets(d: Uint8Array): number[] {
  const out: number[] = [];
  for (let i = 0; i < 16; i++) {
    const base = L.portfolio.legs + i * L.portfolio.leg_len;
    if (d[base + L.leg.active] === 1) out.push(u32(d, base + L.leg.asset_index));
  }
  return [...new Set(out)];
}
/** How many positions are open on an asset (both sides). */
export function assetPositionCount(market: Uint8Array, asset: number): number {
  const e = marketLayout(market).slots + asset * marketLayout(market).slot_len + marketLayout(market).engine;
  const M = marketLayout(market);
  return Number(u64(market, e + M.stored_pos_count_long) + u64(market, e + M.stored_pos_count_short));
}
/** The router's `lazy::tolerant`: whether a fill now skips re-valuing the asset's other accounts
 *  (true only while some are out of date and the range allows it). */
export function lazyReady(market: Uint8Array, asset: number, b: Book, r: PriceRange | null, requireStale = true): boolean {
  if (!r || !r.valid || r.low === 0n) return false;
  const e = marketLayout(market).slots + asset * marketLayout(market).slot_len + marketLayout(market).engine;
  const M = marketLayout(market);
  const stale = u64(market, e + M.stale_account_count_long) + u64(market, e + M.stale_account_count_short);
  const indices = [M.f_long, M.f_short, M.b_long, M.b_short].map(o => u128(market, e + o));
  // (Without `requireStale`: before the fill's own crank has accrued the asset to the new mark,
  // nobody is out of date yet.)
  if ((requireStale && stale === 0n) || r.markAt !== b.markPublish || indices.some((x, i) => x !== r.indices[i])) return false;
  const mm = u64(market, (L.router as any).mm_bps_off ?? 550);
  return (r.high - r.low) * 10_000n <= r.low * (mm / 4n);
}
export const ledgerAddress = (wallet: PublicKey, sub = 0, market = activeMarket()) => cached(`l${wallet.toBase58()}:${sub}${mk(market)}`, () => rpda(Buffer.from("ledger"), traderAddress(wallet, sub, market).toBuffer()));
/** Starts a vault's holding-fee meter (anyone may, and pays its rent). */
export const openCarry = (payer: PublicKey, vault: PublicKey) => new TransactionInstruction({
  programId: ROUTER,
  keys: [rw(payer, true), rw(carryAddress(vault)), ro(vault), rw(bookAddress(vault)), ro(SystemProgram.programId)],
  data: new W().u8(32).done(),
});
/** Starts a trading account's fee ledger (anyone may, and pays its rent). Without one an account
 *  can only reduce its positions. */
export const openLedger = (payer: PublicKey, wallet: PublicKey, sub = 0, market = activeMarket()) => new TransactionInstruction({
  programId: ROUTER,
  keys: [rw(payer, true), rw(traderAddress(wallet, sub, market)), rw(ledgerAddress(wallet, sub, market)), ro(SystemProgram.programId)],
  data: new W().u8(33).done(),
});
/** Pays what `wallet` owes vault `v` out of its capital into the vault (anyone may; the account
 *  must hold no position). */
export const payFees = (v: Vault, wallet: PublicKey, sub = 0) => new TransactionInstruction({
  programId: ROUTER,
  keys: [ro(traderAddress(wallet, sub, v.market)), rw(ledgerAddress(wallet, sub, v.market)), rw(v.market), rw(routerPortfolio(wallet, sub, v.market)), rw(routerCollateral(wallet, sub, v.market)), rw(marketInfo(v.market).percVault), ro(marketInfo(v.market).percVaultAuth), ro(v.key), rw(v.buffer), ro(TOKEN_PROGRAM_ID), ro(PERCOLATOR)],
  data: new W().u8(34).done(),
});
export type Owed = { asset: number; owed: bigint };
/** What a ledger says is owed, per asset (entries in use only). */
export function decodeLedger(d?: Uint8Array | null): Owed[] {
  if (!d || d.length !== CARRY.ledgerLen) return [];
  const out: Owed[] = [];
  for (let i = 0; i < CARRY.slots; i++) {
    const at = 48 + 32 * i;
    const asset = d[at] | (d[at + 1] << 8);
    if (asset !== 0xffff) out.push({ asset, owed: u64(d, at + 8) });
  }
  return out;
}
export const totalOwed = (o: Owed[]) => o.reduce((t, x) => t + x.owed, 0n);
/** A vault's meter: the rate (e12 of the position's value per second; + longs owe, - shorts owe). */
export const decodeCarry = (d?: Uint8Array | null) => (d && d.length === CARRY.carryLen ? { rateE12: i64(d, 72), updated: Number(i64(d, 80)) } : null);
/** A rate as percent of the position's value per hour (and per year). */
export const holdPctHour = (rateE12: bigint) => Number(rateE12 < 0n ? -rateE12 : rateE12) * 3_600 / 1e10;
export const holdPctYear = (rateE12: bigint) => holdPctHour(rateE12) * 24 * 365;

/** An asset's next oracle observation sequence and its authority epoch (Percolator checks both). */
export function controlSequences(market: Uint8Array, asset: number) {
  const base = marketLayout(market).slots + asset * marketLayout(market).slot_len + marketLayout(market).control_sequences;
  return { nextObservation: u64(market, base + marketLayout(market).oracle_observation) + 1n, authorityEpoch: u64(market, base + marketLayout(market).authority_epoch) };
}

/** Opens the wallet's main trading account (`sub` 0) or one of its isolated ones. */
export const openTradingAccount = (wallet: PublicKey, sub = 0, market = activeMarket()) => new TransactionInstruction({
  programId: ROUTER,
  keys: [rw(wallet, true), rw(traderAddress(wallet, sub, market)), rw(routerPortfolio(wallet, sub, market)), rw(routerCollateral(wallet, sub, market)), rw(market), ro(MINT), ro(PERCOLATOR), ro(SystemProgram.programId), ro(TOKEN_PROGRAM_ID),
    // The wallet's record of values, its main trader account and main portfolio (an isolated
    // account creates the record and marks the main account; a main account only looks).
    rw(equitiesAddress(wallet, market)), ...(sub ? [rw(traderAddress(wallet, 0, market)), ro(routerPortfolio(wallet, 0, market))] : [])],
  data: sub ? new W().u8(0).u8(sub).done() : new W().u8(0).done(),
});
export const routerDeposit = (wallet: PublicKey, amount: bigint, sub = 0, market = activeMarket()) => new TransactionInstruction({
  programId: ROUTER,
  keys: [ro(wallet, true), ro(traderAddress(wallet, sub, market)), rw(ata(wallet, MINT)), rw(routerCollateral(wallet, sub, market)), rw(routerPortfolio(wallet, sub, market)), rw(market), rw(marketInfo(market).percVault), ro(TOKEN_PROGRAM_ID), ro(PERCOLATOR), rw(statsAddress(wallet, market)), rw(equitiesAddress(wallet, market))],
  data: new W().u8(1).u64(amount).done(),
});
export const routerWithdraw = (wallet: PublicKey, amount: bigint, sub = 0, market = activeMarket()) => new TransactionInstruction({
  programId: ROUTER,
  // Last: the fee ledger (what is owed to the vaults must be paid before a withdrawal). The
  // wallet and trader account writable: a withdrawal with no position left returns the keeper
  // deposit (see `KEEPER_DEPOSIT`).
  keys: [rw(wallet, true), rw(traderAddress(wallet, sub, market)), rw(routerPortfolio(wallet, sub, market)), rw(market), rw(routerCollateral(wallet, sub, market)), rw(ata(wallet, MINT)), rw(marketInfo(market).percVault), ro(marketInfo(market).percVaultAuth), ro(TOKEN_PROGRAM_ID), ro(PERCOLATOR), rw(statsAddress(wallet, market)), ro(ledgerAddress(wallet, sub, market)),
    // The copy address: only while it is empty (no copy running) does a flat withdrawal return the keeper deposit.
    ro(rpda(Buffer.from("copy"), market.toBuffer(), wallet.toBuffer())), rw(equitiesAddress(wallet, market))],
  data: new W().u8(2).u64(amount).done(),
});
/** Turns a trading account's released profit into capital (what a withdrawal pays out). Anyone
 *  may send it; it fails when there is nothing to convert. */
export const routerConvertPnl = (wallet: PublicKey, sub = 0, market = activeMarket()) => new TransactionInstruction({
  programId: ROUTER,
  keys: [ro(traderAddress(wallet, sub, market)), rw(market), rw(routerPortfolio(wallet, sub, market)), ro(PERCOLATOR)],
  data: new W().u8(22).done(),
});
export const openBook = (payer: PublicKey, vault: PublicKey) => new TransactionInstruction({
  programId: ROUTER,
  keys: [rw(payer, true), ro(vault), rw(bookAddress(vault)), ro(SystemProgram.programId)],
  data: new W().u8(3).done(),
});
/** Queues a trade; `id` is the book's next id. It cannot be cancelled. `closeOnly`: the router
 *  lets it only shrink the position held when it lands and again when it fills (a close never
 *  opens the other side, whatever the page showed). `sub`: which of the wallet's accounts. */
export const requestTrade = (wallet: PublicKey, vault: PublicKey, size: bigint, opts: { sub?: number; closeOnly?: boolean; actor?: PublicKey } = {}) => {
  const sub = opts.sub ?? 0;
  const ix = new TransactionInstruction({
    programId: ROUTER,
    keys: [rw(wallet, true), rw(traderAddress(wallet, sub, marketOfVault(vault))), ro(vault), rw(bookAddress(vault)), rw(requestAddress(vault, accountOwner(wallet, sub, marketOfVault(vault)))), ro(marketOfVault(vault)), ro(routerPortfolio(wallet, sub, marketOfVault(vault))), ro(SystemProgram.programId), ro(tiersAddress(marketOfVault(vault)))],
    data: opts.closeOnly ? new W().u8(4).i128(size).u8(1).done() : new W().u8(4).i128(size).done(),
  });
  return opts.actor ? byKey(ix, opts.actor, wallet, marketOfVault(vault)) : ix;
};
/** The router's price account for a feed: the median of the reporters' fresh prices, written by
 *  `AggregatePrice` (anyone may send it). A reported price is not verifiable on chain; it needs a
 *  quorum of reporters to agree. On Solana the router accepts it only for a queued request that
 *  Pyth has not served for `REPORT_FALLBACK_SECS`; in an X1 build it is the source. */
export const reportAddress = (feedHex: string) => rpda(Buffer.from("report"), Buffer.from(feedHex, "hex"));
export const REPORT_FALLBACK_SECS = R.fallback_secs;
/** The reporter set (router `reporters`): who may post prices and how many must agree. The
 *  reporters govern it themselves (proposals, votes, a 7-day timelock). Read from chain by
 *  `loadReporterSet`; until then, the deployment build's starting list. */
export const reporterSetAddress = () => rpda(Buffer.from("reporter_set"));
export type ReporterSet = { keys: PublicKey[]; quorum: number; version: bigint; seated: bigint[]; onChain: boolean };
const START_SET: ReporterSet = {
  keys: ["9KhhASTNPmDGy1M2TeLRhEEbFUzy8wgTz9g4cijViXuk", "DQA2FE6ZSPHCRxLVgi4G4fb5X61D9s2phbF589TDdvvZ",
    ...(X1 ? ["ARa4WwYdVf5QZwqji4A3NV1jruYL8aaLYsrNWt2T6YfY", "5TCbhBPcANKJ87UXMJ3Em5MGG3t3xHxQeRr4F9tLVqpx", "QuuQtnf7qjZawq8voLgX2UQArxaTU2pLF9qNQ7iyKsa"] : [])]
    .map(k => new PublicKey(k)),
  quorum: X1 ? 3 : 1, version: 0n, seated: Array(8).fill(0n), onChain: false,
};
while (START_SET.keys.length < 8) START_SET.keys.push(PublicKey.default);
let reporterSetNow: ReporterSet = START_SET;
let reporterSetAt = 0;
/** ReporterSet account: magic 8, keys 8x32, seated 8xu64, version u64, quorum u8, bump u8. */
export function decodeReporterSet(d: Uint8Array): ReporterSet {
  const keys = Array.from({ length: 8 }, (_, i) => new PublicKey(d.slice(8 + 32 * i, 40 + 32 * i)));
  const seated = Array.from({ length: 8 }, (_, i) => u64(d, 264 + 8 * i));
  return { keys, seated, version: u64(d, 328), quorum: d[336], onChain: true };
}
/** Refreshes the cached reporter set from chain (at most every `maxAgeMs`). */
export async function loadReporterSet(conn: Connection, maxAgeMs = 60_000): Promise<ReporterSet> {
  if (Date.now() - reporterSetAt < maxAgeMs) return reporterSetNow;
  const a = await conn.getAccountInfo(reporterSetAddress());
  if (a) reporterSetNow = decodeReporterSet(new Uint8Array(a.data));
  reporterSetAt = Date.now();
  return reporterSetNow;
}
export const reporterSet = () => reporterSetNow;
/** How many reporters must agree now. */
export const reportQuorum = () => reporterSetNow.quorum;
/** `key`'s seat, or -1. */
export const reporterIndex = (key: PublicKey) => (key.equals(PublicKey.default) ? -1 : reporterSetNow.keys.findIndex(k => k.equals(key)));
/** The seated reporters' seats, in order. */
export const reporterSlots = () => reporterSetNow.keys.flatMap((k, i) => (k.equals(PublicKey.default) ? [] : [i]));
/** A reporter's price counts in the median only if posted in the last this many slots. */
export const REPORT_FRESH_SLOTS = 2;
/** Most a reporter's price may be from the median and still count, in bps. */
export const REPORT_AGREE_BPS = 150;
/** Reporter `index`'s own price account for a feed (same layout as the report account). */
export const submissionAddress = (feedHex: string, index: number) => rpda(Buffer.from("submission"), Buffer.from(feedHex, "hex"), Buffer.from([index]));
/** One reporter's price for a feed, into its own submission account (signed by that reporter). */
export const postPrice = (reporter: PublicKey, feedHex: string, priceE6: bigint, publish: number, prev: number) => {
  const index = reporterIndex(reporter);
  if (index < 0) throw new Error(`${reporter.toBase58()} holds no reporter slot`);
  return new TransactionInstruction({
    programId: ROUTER,
    keys: [rw(reporter, true), rw(submissionAddress(feedHex, index)), ro(SystemProgram.programId), ro(reporterSetAddress())],
    data: Buffer.concat([new W().u8(11).done(), Buffer.from(feedHex, "hex"), new W().u64(priceE6).u64(BigInt(publish)).u64(BigInt(prev)).done()]),
  });
};
/** A feed's tally (router): how often each seat's price was in an accepted median, at most once a minute. */
export const tallyAddress = (feedHex: string) => rpda(Buffer.from("tally"), Buffer.from(feedHex, "hex"));
/** Tally: magic 8, feed 32, last credit slot 8, keys 8x32 (from 48), counts 8xu64 (from 304). */
export function decodeTally(d: Uint8Array) {
  return {
    lastCreditSlot: Number(u64(d, 40)),
    keys: Array.from({ length: 8 }, (_, i) => new PublicKey(d.slice(48 + 32 * i, 80 + 32 * i))),
    counts: Array.from({ length: 8 }, (_, i) => u64(d, 304 + 8 * i)),
  };
}
/** Sets a feed's report to the median of its reporters' fresh prices (router `AggregatePrice`). */
export const aggregatePrice = (payer: PublicKey, feedHex: string) => new TransactionInstruction({
  programId: ROUTER,
  // (Last, the feed's tally: credits the agreeing reporters for pay from the vaults' work pools.)
  keys: [rw(payer, true), rw(reportAddress(feedHex)), ro(SystemProgram.programId), ro(reporterSetAddress()), ...reporterSlots().map(i => ro(submissionAddress(feedHex, i))), rw(tallyAddress(feedHex))],
  data: Buffer.concat([new W().u8(45).done(), Buffer.from(feedHex, "hex")]),
});
/** Reporter-set governance (router tags 46-51). Kinds: 1 seat a key, 2 remove a seat, 3 set the quorum. */
export const REPORTER_TIMELOCK_SECS = 7 * 86_400;
export const reporterProposalAddress = (nonce: bigint) => rpda(Buffer.from("reporter_proposal"), new W().u64(nonce).done());
export const initReporterSet = (payer: PublicKey) => new TransactionInstruction({
  programId: ROUTER, keys: [rw(payer, true), rw(reporterSetAddress()), ro(SystemProgram.programId)], data: new W().u8(46).done(),
});
export const proposeReporterChange = (reporter: PublicKey, nonce: bigint, kind: 1 | 2 | 3, seat: number, quorum: number, key: PublicKey = PublicKey.default) => new TransactionInstruction({
  programId: ROUTER,
  keys: [rw(reporter, true), ro(reporterSetAddress()), rw(reporterProposalAddress(nonce)), ro(SystemProgram.programId)],
  data: Buffer.concat([new W().u8(47).u64(nonce).u8(kind).u8(seat).u8(quorum).done(), key.toBuffer()]),
});
export const voteReporterChange = (reporter: PublicKey, nonce: bigint) => new TransactionInstruction({
  programId: ROUTER, keys: [ro(reporter, true), ro(reporterSetAddress()), rw(reporterProposalAddress(nonce))], data: new W().u8(48).done(),
});
export const executeReporterChange = (caller: PublicKey, nonce: bigint, proposer: PublicKey) => new TransactionInstruction({
  programId: ROUTER, keys: [ro(caller, true), rw(reporterSetAddress()), rw(reporterProposalAddress(nonce)), rw(proposer)], data: new W().u8(49).done(),
});
export const closeReporterProposal = (caller: PublicKey, nonce: bigint, proposer: PublicKey) => new TransactionInstruction({
  programId: ROUTER, keys: [ro(caller, true), ro(reporterSetAddress()), rw(reporterProposalAddress(nonce)), rw(proposer)], data: new W().u8(50).done(),
});
export const removeSilentReporter = (caller: PublicKey, seat: number) => new TransactionInstruction({
  programId: ROUTER,
  keys: [ro(caller, true), rw(reporterSetAddress()), ro(submissionAddress(FEEDS.find(f => f.symbol === "BTC")!.id, seat))],
  data: new W().u8(51).u8(seat).done(),
});
/** A reporter-set proposal: magic 8, key 32, proposer 32, version, nonce, created, approved (8 each), kind, seat, quorum, votes. */
export function decodeReporterProposal(d: Uint8Array) {
  return {
    key: new PublicKey(d.slice(8, 40)), proposer: new PublicKey(d.slice(40, 72)), version: u64(d, 72), nonce: u64(d, 80),
    created: Number(i64(d, 88)), approved: Number(i64(d, 96)), kind: d[104], seat: d[105], quorum: d[106], votes: d[107],
  };
}
/** A reporter's price and the median right after it, in one go (what the executor sends). */
export const reportedPrice = (reporter: PublicKey, payer: PublicKey, feedHex: string, priceE6: bigint, publish: number, prev: number) =>
  [postPrice(reporter, feedHex, priceE6, publish, prev), aggregatePrice(payer, feedHex)];
/** Queues the settlement of a vault's epoch at the first Pyth price after its target time. */
export const requestSettle = (payer: PublicKey, vault: PublicKey) => new TransactionInstruction({
  programId: ROUTER,
  keys: [rw(payer, true), rw(vault), rw(bookAddress(vault)), rw(requestAddress(vault, payer, true)), ro(SystemProgram.programId), ro(routerAuthority()), ro(VAULT_PROGRAM)],
  data: new W().u8(9).done(),
});
/** Executes a queued settlement: rolls the vault's epoch through the router at the mark. */
export const settleEpoch = (executor: PublicKey, v: Vault, r: RouterRequest, frontier: bigint) => new TransactionInstruction({
  programId: ROUTER,
  keys: [
    rw(executor, true), rw(r.key), rw(r.wallet), rw(bookAddress(v.key)), ro(routerAuthority()),
    rw(v.key), rw(v.market), rw(v.lpPortfolio), rw(v.buffer), rw(marketInfo(v.market).percVault), ro(marketInfo(v.market).percVaultAuth), rw(v.shareMint), rw(v.escrow),
    rw(epochAddress(v.key, v.epoch)), ro(v.delegate), ro(PERCOLATOR), ro(VAULT_PROGRAM), ro(TOKEN_PROGRAM_ID), ro(SystemProgram.programId),
  ],
  data: new W().u8(10).u64(frontier).done(),
});
/** Switches a vault to closing-only when its overdue epoch's withdrawals exceed its cash. */
export const requireFlat = (v: Vault) => new TransactionInstruction({
  programId: VAULT_PROGRAM,
  keys: [rw(v.key), ro(v.market), ro(v.lpPortfolio), ro(v.buffer), ro(v.shareMint)],
  data: new W().u8(35).done(),
});
/** Whether an epoch's withdrawals fit in the vault's cash, so it can settle with the vault's
 *  position open (the vault program's own test in `RequireFlat` and `RollEpoch`). */
export function canSettleOpen(s: State): boolean {
  const v = s.vault;
  const cash = s.buffer - v.reserved - v.pendingDeposit;
  const navLow = cash + s.lp.capital - (s.lp.pnl < 0n ? -s.lp.pnl : 0n);
  // assets_for_shares with the program's virtual offsets rounds down; this is within an atom.
  const owed = s.shareSupply > 0n ? v.pendingWithdraw * navLow / s.shareSupply : 0n;
  return owed <= cash + v.pendingDeposit;
}
/** Moves the vault's cash reserve into its Percolator margin when that runs thin (equity there
 *  under TOPUP_BELOW_BPS of the vault's value; vault program TopUpMargin, tag 38). Anyone may. */
export const TOPUP_BELOW_BPS = 4_000n;
export const topUpMargin = (v: Vault) => new TransactionInstruction({
  programId: VAULT_PROGRAM,
  keys: [ro(v.key), rw(v.market), rw(v.lpPortfolio), rw(v.buffer), rw(marketInfo(v.market).percVault), ro(TOKEN_PROGRAM_ID), ro(PERCOLATOR)],
  data: new W().u8(38).done(),
});
/** Whether `TopUpMargin` would be accepted now. */
export const marginThin = (s: State) => s.lp.position !== 0n && (s.lp.capital + s.lp.pnl) * 10_000n < s.vault.lastNav * TOPUP_BELOW_BPS && s.buffer - s.vault.reserved - s.vault.pendingDeposit > 0n;

/** A vault's loss cover: money anyone may put in (it can never be taken back out) that pays back a
 *  fall of the share price below its highest, once after each roll (vault program InitCover 39 /
 *  CoverLoss 40; WithdrawCover 41 was removed 2026-12-05). */
export const coverAddress = (vault: PublicKey) => childAddress("cover", vault);
export const coverTokensAddress = (vault: PublicKey) => childAddress("cover_tokens", vault);
export type Cover = { highPrice: bigint; coveredEpoch: bigint; totalCovered: bigint };
/** magic 8 (0), vault 32 (8), high_price u128 (40), covered_epoch u64 (56), total_covered u64 (64), bumps. */
export const decodeCover = (d: Uint8Array): Cover => ({ highPrice: u64(d, 40) + (u64(d, 48) << 64n), coveredEpoch: u64(d, 56), totalCovered: u64(d, 64) });
export const initCover = (v: Vault, payer: PublicKey) => new TransactionInstruction({
  programId: VAULT_PROGRAM,
  keys: [rw(payer, true), ro(v.key), rw(coverAddress(v.key)), rw(coverTokensAddress(v.key)), ro(MINT), ro(v.shareMint), ro(TOKEN_PROGRAM_ID), ro(SystemProgram.programId)],
  data: new W().u8(39).done(),
});
/** A vault's work pool (vault program `workpool`): up to 10% of its harvested fees, until it holds
 *  200 USDC, paying its reporters (per tally credit) and keepers (per roll, top-up or cover). */
export const workPoolAddress = (vault: PublicKey) => childAddress("work_pool", vault);
/** WorkPool: magic 8, vault 32, balance u64 (at 40), total in, total paid, ... */
export const decodePoolBalance = (d: Uint8Array) => u64(d, 40);
/** Keeper pay for the vault work just before it in the same transaction (vault ClaimKeeperPay 49). */
export const claimKeeperPay = (v: Vault, dest: PublicKey) => new TransactionInstruction({
  programId: VAULT_PROGRAM,
  keys: [rw(v.key), rw(workPoolAddress(v.key)), rw(v.buffer), rw(dest), ro(TOKEN_PROGRAM_ID), ro(SYSVAR_INSTRUCTIONS_PUBKEY)],
  data: new W().u8(49).done(),
});
export const coverLoss = (v: Vault) => new TransactionInstruction({
  programId: VAULT_PROGRAM,
  keys: [ro(v.key), rw(coverAddress(v.key)), rw(coverTokensAddress(v.key)), rw(v.buffer), ro(v.shareMint), ro(TOKEN_PROGRAM_ID)],
  data: new W().u8(40).done(),
});

/** Sets a vault's tracked position to what its portfolio holds (after Percolator changed it
 *  outside a fill: a liquidation or a close-out on the other side). Anyone can send it. */
export const syncInventory = (v: Vault) => new TransactionInstruction({
  programId: VAULT_PROGRAM,
  keys: [rw(v.key), ro(v.market), ro(v.lpPortfolio)],
  data: new W().u8(34).done(),
});
/** Queues the forced close of `wallet`'s position on a vault's market (`payer` may be anyone):
 *  a close-out on a close-only market, or a liquidation of an account below the router's level. */
export const requestClose = (payer: PublicKey, wallet: PublicKey, vault: PublicKey, sub = 0) => new TransactionInstruction({
  programId: ROUTER,
  // (The fee ledger: what the account owes the vaults counts toward its liquidation.)
  keys: [rw(payer, true), rw(traderAddress(wallet, sub, marketOfVault(vault))), ro(wallet), ro(vault), rw(bookAddress(vault)), rw(requestAddress(vault, accountOwner(wallet, sub, marketOfVault(vault)))), ro(marketOfVault(vault)), ro(SystemProgram.programId), ro(routerPortfolio(wallet, sub, marketOfVault(vault))), ro(tiersAddress(marketOfVault(vault))), ro(ledgerAddress(wallet, sub, marketOfVault(vault)))],
  data: new W().u8(8).done(),
});
/** Moves a vault's mark to a verified Pyth update (a PriceUpdateV2 account). */
export const advanceMark = (v: Vault, pyth: PublicKey, market: Uint8Array) => {
  const s = controlSequences(market, v.assetIndex);
  return new TransactionInstruction({
    programId: ROUTER,
    keys: [ro(routerAuthority()), ro(v.key), rw(bookAddress(v.key)), rw(v.market), ro(pyth), ro(VAULT_PROGRAM), ro(PERCOLATOR),
      // The vault's price range takes the new mark in (lazy settlement; ignored if not open).
      ...(LAZY_FILLS ? [rw(rangeAddress(v.key))] : [])],
    data: new W().u8(5).u64(s.nextObservation).u64(s.authorityEpoch).done(),
  });
};
/** Records `vault`'s asset tier for the market (anyone may; the router decides it from the feed). */
export const setTier = (payer: PublicKey, vault: PublicKey) => new TransactionInstruction({
  programId: ROUTER,
  keys: [rw(payer, true), rw(tiersAddress(marketOfVault(vault))), ro(vault), ro(marketOfVault(vault)), ro(SystemProgram.programId)],
  data: new W().u8(29).done(),
});
/** Turns funding on for the market: its cap set to the vault program's constant (vault
 *  `SetFundingCap`, anyone; the program's governor address signs, as for the trade fee). */
export const setFundingCap = (market = activeMarket()) => new TransactionInstruction({
  programId: VAULT_PROGRAM,
  keys: [ro(PublicKey.findProgramAddressSync([Buffer.from("governor"), market.toBuffer()], VAULT_PROGRAM)[0]), rw(market), ro(PERCOLATOR)],
  data: Buffer.from([43]),
});
/** One-shot (vault `MigrateMarketLayout`, anyone): moves a governed market to Percolator's current
 *  account layout (engine c030aa4: 64 bytes more per asset slot); `payer` adds the rent for it.
 *  Percolator refuses it on a market that is already current or cannot be moved exactly. */
export const migrateMarketLayout = (payer: PublicKey, market: PublicKey) => new TransactionInstruction({
  programId: VAULT_PROGRAM,
  keys: [ro(PublicKey.findProgramAddressSync([Buffer.from("governor"), market.toBuffer()], VAULT_PROGRAM)[0]), rw(market), ro(PERCOLATOR), rw(payer, true), ro(SystemProgram.programId)],
  data: Buffer.from([46]),
});
/** One step of a market's funding rate toward its target (router `RefreshFunding`, anyone). It
 *  only acts when the asset is accrued to the current slot, so it goes right behind the cranks
 *  that bring it there, in the same transaction; otherwise it does nothing (and fails nothing). */
export const refreshFunding = (v: Vault) => new TransactionInstruction({
  programId: ROUTER,
  keys: [ro(v.key), rw(v.market), ro(routerAuthority()), ro(VAULT_PROGRAM), ro(PERCOLATOR)],
  data: Buffer.from([31]),
});
/** Fills a request whose target the mark is at. Anyone can; the executor earns the bond. */
export const fillRequest = (executor: PublicKey, v: Vault, r: RouterRequest, lazy = false) => new TransactionInstruction({
  programId: ROUTER,
  keys: [
    rw(executor, true), rw(r.key), rw(traderAddress(r.wallet, r.sub, v.market)), rw(r.wallet), rw(bookAddress(v.key)), rw(v.key), rw(v.market),
    rw(routerPortfolio(r.wallet, r.sub, v.market)), rw(v.lpPortfolio), ro(v.delegate), ro(routerAuthority()), ro(VAULT_PROGRAM), ro(PERCOLATOR),
    // A request queued by a standing order comes with that order.
    ...(r.order !== undefined ? [rw(orderAddress(r.vault, accountOwner(r.wallet, r.sub, v.market), r.order))] : []),
    // The vault's holding-fee meter and the trader's fee ledger (router `carry`), the market's
    // leverage-tier record, then last the trader's track record (ignored when the trader has none,
    // as an isolated account always does).
    rw(carryAddress(v.key)), rw(ledgerAddress(r.wallet, r.sub, v.market)),
    ro(tiersAddress(v.market)),
    rw(equitiesAddress(r.wallet, v.market)),
    // With the vault's price range the fill may skip re-valuing the other holders (lazy).
    ...(lazy ? [rw(rangeAddress(v.key))] : []),
    ...(X1 ? [rw(liqTapeAddress(v.key))] : []),
    rw(statsAddress(r.wallet, v.market)),
  ],
  data: new W().u8(6).done(),
});

/** What one share was worth at each of the vault's last `n` rolls, oldest first. A roll's record
 *  holds the vault's value and the shares outstanding at that moment. */
export async function vaultHistory(conn: Connection, v: Vault, n = 96): Promise<{ epoch: bigint; price: number; slot: bigint }[]> {
  const epochs: bigint[] = [];
  for (let e = v.epoch - 1n; e >= 0n && epochs.length < n; e--) epochs.push(e);
  const accs = await conn.getMultipleAccountsInfo(epochs.map(e => epochAddress(v.key, e)));
  const out: { epoch: bigint; price: number; slot: bigint }[] = [];
  for (const [i, a] of accs.entries()) {
    if (!a || a.data.length < 112) continue;
    const d = new Uint8Array(a.data);
    const nav = u64(d, 80), supply = u64(d, 96);
    if (supply > 0n) out.push({ epoch: epochs[i], price: Number(nav) / USDC / (Number(supply) / 10 ** SHARE_DECIMALS), slot: u64(d, 104) });
  }
  return out.reverse();
}

/** The incinerator (vault program `BURN`): the runtime destroys its lamports every block. Every
 *  fee that is not owed to a market's own providers is burned here; there is no treasury
 *  (removed 2026-12-05) and no key receives anything from the programs. */
export const BURN = new PublicKey("1nc1nerator11111111111111111111111111111111");
/** Burns what expired requests left in a vault's book (anyone may). */
export const sweepBook = (vault: PublicKey) => new TransactionInstruction({
  programId: ROUTER,
  keys: [rw(bookAddress(vault)), rw(BURN)],
  data: new W().u8(23).done(),
});
export const expireRequest = (caller: PublicKey, r: RouterRequest) => new TransactionInstruction({
  programId: ROUTER,
  // (A settlement names its vault: it can then go as soon as its epoch has rolled. A trader's own
  // request names its vault and the market: if the market was behind, its deposit goes back.)
  // (The caller writable: the router pays whoever expires a request a quarter of its bond.)
  keys: [rw(caller, true), rw(r.key), rw(traderAddress(r.wallet, r.sub, marketOfVault(r.vault))), rw(r.wallet), rw(bookAddress(r.vault)), ...(r.order !== undefined ? [rw(orderAddress(r.vault, accountOwner(r.wallet, r.sub, marketOfVault(r.vault)), r.order))] : r.settle ? [ro(r.vault)] : [ro(r.vault), ro(marketOfVault(r.vault))])],
  data: new W().u8(7).done(),
});

// ---- maker quotes (router `quote`, vault program `maker`, 2026-11-06) ----
// A maker signs a price for one trading account; the taker's transaction carries the signature
// (an Ed25519 verification) and the router's TakeQuote fills it in the same slot at that price.
// Without a quote (none offered, expired, too large) a trade goes through the queue as before.

/** Makers are on where the deployed programs have them (X1 first; QUOTES=0 turns them off). */
export const QUOTES_ON = X1 && (typeof process === "undefined" || process.env?.QUOTES !== "0");
// ---- trading keys (router `session`, 2026-11-06): one-click trading ----
// A wallet approves a random key of the page's (never one derived from a signature) to sign its
// trades through the router: queued trades and maker quotes on one market, for a limited time, at
// most `maxNotional` a trade and `maxTrades` a day (closing is never limited). It cannot withdraw,
// deposit, copy or change anything else; a new key replaces the old one at once.
/** Router `session::SESSION_LEN` (176 since 2026-11-07; sessions approved before have 152 bytes and no day cap or band of their own). */
export const SESSION_LEN = 176, LEGACY_SESSION_LEN = 152;
/** The band a key's quotes must be within when the wallet set none (router `DEFAULT_SLIPPAGE_BPS`). */
export const DEFAULT_SLIPPAGE_BPS = 50;
export const sessionAddress = (wallet: PublicKey, market = activeMarket()) => cached(`ss${wallet.toBase58()}${mk(market)}`, () => rpda(Buffer.from("session"), market.toBuffer(), wallet.toBuffer()));
export type Session = { market: PublicKey; wallet: PublicKey; key: PublicKey; expires: number; maxNotional: bigint; maxTrades: number; trades: number; windowStart: number;
  /** Most notional the key may open in a day (0: no cap), and what it opened in the current window. */
  maxDayNotional: bigint; dayNotional: bigint; slippageBps: number };
export const decodeSession = (d?: Uint8Array | null): Session | null => (d && (d.length === SESSION_LEN || d.length === LEGACY_SESSION_LEN) ? {
  market: key(d, 8), wallet: key(d, 40), key: key(d, 72), expires: Number(i64(d, 104)), maxNotional: u64(d, 112),
  maxTrades: d[120] | (d[121] << 8) | (d[122] << 16) | (d[123] << 24), trades: d[124] | (d[125] << 8) | (d[126] << 16) | (d[127] << 24), windowStart: Number(i64(d, 128)),
  maxDayNotional: d.length === SESSION_LEN ? u64(d, 152) : 0n, dayNotional: d.length === SESSION_LEN ? u64(d, 160) : 0n,
  slippageBps: (d.length === SESSION_LEN ? d[168] | (d[169] << 8) : 0) || DEFAULT_SLIPPAGE_BPS,
} : null);
/** The wallet approves `sessionKey` until `expires` (unix seconds, at most 30 days ahead), up to
 *  `maxNotional` a trade, `maxTrades` and `maxDayNotional` (0: no cap) a day, taking quotes within
 *  `slippageBps` of Percolator's price (0: the router's default, 0.5%). */
export const openSession = (wallet: PublicKey, sessionKey: PublicKey, expires: number, maxNotional: bigint, maxTrades: number, market = activeMarket(), maxDayNotional = 0n, slippageBps = 0) => new TransactionInstruction({
  programId: ROUTER,
  keys: [rw(wallet, true), rw(sessionAddress(wallet, market)), ro(market), ro(SystemProgram.programId)],
  data: new W().u8(39).bytes(sessionKey.toBytes()).i64(BigInt(expires)).u64(maxNotional).u32(maxTrades).u64(maxDayNotional).u16(slippageBps).done(),
});
/** Ends the wallet's trading key; `signer` is the wallet or the key itself. */
export const closeSession = (signer: PublicKey, wallet: PublicKey, market = activeMarket()) => new TransactionInstruction({
  programId: ROUTER,
  keys: [rw(signer, true), rw(sessionAddress(wallet, market)), rw(wallet)],
  data: new W().u8(40).done(),
});
/** `ix` (a Request, TakeQuote or PlaceOrder of `wallet`'s) signed by its trading key `actor` instead. */
export function byKey(ix: TransactionInstruction, actor: PublicKey, wallet: PublicKey, market: PublicKey): TransactionInstruction {
  return new TransactionInstruction({ programId: ix.programId, data: ix.data, keys: [rw(actor, true), ...ix.keys.slice(1), rw(sessionAddress(wallet, market))] });
}

export const makerAddress = (wallet: PublicKey, market = activeMarket()) => PublicKey.findProgramAddressSync([Buffer.from("maker"), market.toBuffer(), wallet.toBuffer()], VAULT_PROGRAM)[0];
export const QUOTE_MSG_LEN = 114;
/** The bytes a maker signs (router `quote::quote_message`). */
export function quoteMessage(maker: PublicKey, trader: PublicKey, asset: number, size: bigint, price: bigint, expiry: bigint, id: bigint): Uint8Array {
  const m = new Uint8Array(QUOTE_MSG_LEN);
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
/** A signed quote as a maker's service returns it (amounts as decimal strings). */
export type Quote = { maker: string; wallet: string; portfolio: string; delegate: string; makerAssets: number[]; vault: string; trader: string; asset: number; size: string; price: string; expiry: string; id: string; signature: string };
/** TakeQuote (router tag 38): the Ed25519 verification goes just before it. */
export const takeQuote = (v: Vault, wallet: PublicKey, sub: number, q: Quote, actor?: PublicKey) => {
  const w = new W().u8(38);
  const size = BigInt.asUintN(128, BigInt(q.size));
  w.u64(size & ((1n << 64n) - 1n)).u64(size >> 64n).u64(BigInt(q.price)).u64(BigInt(q.expiry)).u64(BigInt(q.id));
  const ix = new TransactionInstruction({
    programId: ROUTER,
    keys: [rw(wallet, true), rw(traderAddress(wallet, sub, v.market)), rw(routerPortfolio(wallet, sub, v.market)), ro(v.key), ro(bookAddress(v.key)), rw(v.market),
      rw(new PublicKey(q.maker)), rw(new PublicKey(q.portfolio)), ro(new PublicKey(q.delegate)), ro(routerAuthority()), ro(VAULT_PROGRAM), ro(PERCOLATOR),
      ro(new PublicKey("Sysvar1nstructions1111111111111111111111111")),
      rw(carryAddress(v.key)), rw(ledgerAddress(wallet, sub, v.market)), ro(tiersAddress(v.market)), rw(rangeAddress(v.key)), rw(equitiesAddress(wallet, v.market)), rw(statsAddress(wallet, v.market))],
    data: w.done(),
  });
  return actor ? byKey(ix, actor, wallet, v.market) : ix;
};
/** The instructions that take quote `q`: its signature check, then TakeQuote. `cranks` (to bring
 *  the maker's and the trader's accounts and the asset to the current slot) go in front. */
export function takeQuoteIxs(v: Vault, wallet: PublicKey, sub: number, q: Quote, cranks: TransactionInstruction[] = [], actor?: PublicKey): TransactionInstruction[] {
  const msg = quoteMessage(new PublicKey(q.maker), traderAddress(wallet, sub, v.market), q.asset, BigInt(q.size), BigInt(q.price), BigInt(q.expiry), BigInt(q.id));
  const verify = Ed25519Program.createInstructionWithPublicKey({ publicKey: new PublicKey(q.wallet).toBytes(), message: msg, signature: Buffer.from(q.signature, "base64") });
  return [...cranks, verify, takeQuote(v, wallet, sub, q, actor)];
}

/** Where quotes come from: our maker's service on this site (api/quote), or QUOTE_URL. */
const QUOTE_URL = (typeof process !== "undefined" && process.env?.QUOTE_URL) || "/api/quote";
/** The instructions that trade `size` on `v` at a maker's quote now (its signature check, the
 *  account updates it needs, TakeQuote), or null: no quote offered, or it would not go through
 *  (the trade then goes through the queue). Each variant of the updates is simulated, side by
 *  side: an update with nothing to do fails its whole transaction. */
/** `life`: how many slots the quote should stay good for (a wallet that asks its user first
 *  needs longer; the maker charges a little more for it). The result has no compute budget
 *  instruction (`units` is what the simulation used). */
/** `actor`: the wallet's trading key, when it signs instead of the wallet (`openSession`). */
export async function quotedTrade(conn: Connection, v: Vault, wallet: PublicKey, sub: number, size: bigint, life = 6, timeoutMs = 700, useReady = true, actor?: PublicKey): Promise<{ ixs: TransactionInstruction[]; quote: Quote; units: number } | null> {
  if (!QUOTES_ON || size === 0n) return null;
  const trader = traderAddress(wallet, sub, v.market);
  // A quote fetched ahead (`prefetchQuote`) for exactly this trade, while it has life enough
  // left: used once.
  const k = readyKey(v, trader, size, life) + (actor ? `:${actor.toBase58()}` : "");
  const had = useReady ? ready.get(k) : undefined;
  if (had) {
    ready.delete(k);
    const got = await had;
    if (got && Number(got.quote.expiry) - slotEstimate() >= readyLeft(life)) return got;
  }
  // (A maker server run apart, QUOTE_URL=http://host:port, answers on /quote.)
  const base = QUOTE_URL.endsWith("/api/quote") ? QUOTE_URL : `${QUOTE_URL}/quote`;
  const url = `${base}?network=${NETWORK}&vault=${v.key.toBase58()}&trader=${trader.toBase58()}&size=${size}&life=${life}`;
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) }).catch(() => null);
  if (!r || !r.ok) return null;
  const q = (await r.json()) as Quote;
  noteSlot(Number(q.expiry) - life);
  // (TakeQuote brings the maker's and the taker's accounts and the asset to the current slot
  // itself, cranking only what needs it: the transaction is the signature check and the trade.)
  const ixs = takeQuoteIxs(v, wallet, sub, q, [], actor);
  // (The key pays, as it will: a second payer would make the transaction too large. A key with no
  // XNT is topped up by the fee sponsor first: Desk `trade`, `C.sponsorTopUp`.)
  const sim = await conn.simulateTransaction(new VersionedTransaction(new TransactionMessage({ payerKey: actor ?? wallet, recentBlockhash: PublicKey.default.toBase58(), instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ...ixs] }).compileToV0Message()), { sigVerify: false, replaceRecentBlockhash: true }).catch(() => null);
  if (!sim || sim.value.err) return null;
  // (More room than simulated: the transaction may land a slot later, with more to catch up.)
  const units = Math.min(1_400_000, Math.ceil((sim.value.unitsConsumed ?? 1_000_000) * 1.4) + 150_000);
  return { ixs, quote: q, units };
}

type Quoted = Awaited<ReturnType<typeof quotedTrade>>;
const ready = new Map<string, Promise<Quoted>>();
const readyKey = (v: Vault, trader: PublicKey, size: bigint, life: number) => `${v.key.toBase58()}:${trader.toBase58()}:${size}:${life}`;
/** How many slots a fetched-ahead quote must still have to be used: enough to sign and land
 *  (the burner wallet signs at once; a wallet that asks its user takes seconds). */
const readyLeft = (life: number) => (life <= 6 ? 3 : Math.ceil(life * 0.7));
/** The slot now, estimated from the last one seen (`noteSlot`). */
export const slotEstimate = () => (slotRef.slot ? slotRef.slot + Math.floor((Date.now() / 1000 - slotRef.unix) / slotSecs) : 0);
/** Fetches (and simulates) the quote for a trade before it is made, replacing the one kept for
 *  it: `quotedTrade` for the same trade then takes it at once. Call it again every second or two
 *  while the trade may come (a quote lives `life` slots). A bot can keep one ready for each size
 *  and side it may trade. */
export function prefetchQuote(conn: Connection, v: Vault, wallet: PublicKey, sub: number, size: bigint, life = 6, timeoutMs = 1_500, actor?: PublicKey): void {
  if (!QUOTES_ON || size === 0n) return;
  const k = readyKey(v, traderAddress(wallet, sub, v.market), size, life) + (actor ? `:${actor.toBase58()}` : "");
  const p = quotedTrade(conn, v, wallet, sub, size, life, timeoutMs, false, actor).catch(() => null);
  // (Kept while it is fetched, so a click meanwhile waits for it instead of asking again.)
  ready.set(k, p);
  p.then(got => { if (!got && ready.get(k) === p) ready.delete(k); });
}

/** A recent blockhash, kept for 10 s (one is good for ~150 slots): saves a round trip per send. */
let hashKept: { hash: string; at: number; conn: Connection } | undefined;
export async function recentBlockhash(conn: Connection): Promise<string> {
  if (hashKept && hashKept.conn === conn && Date.now() - hashKept.at < 10_000) return hashKept.hash;
  const hash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  hashKept = { hash, at: Date.now(), conn };
  return hash;
}

// ---- liquidation shield (router `shield`, 2026-11-07) ----
// The wallet approves the router's authority as delegate of its USDC account (up to a total) and
// opens a shield: when its main account gets within `triggerBps` of its liquidation floor, anyone
// (the executor) moves `step` from that USDC account into the account, until the total is used.
export const SHIELD_LEN = 120;
export const shieldAddress = (wallet: PublicKey, market = activeMarket()) => rpda(Buffer.from("shield"), market.toBuffer(), wallet.toBuffer());
export type Shield = { key: PublicKey; market: PublicKey; wallet: PublicKey; step: bigint; maxTotal: bigint; used: bigint; triggerBps: number; last: number };
export const decodeShield = (k: PublicKey, d: Uint8Array): Shield => ({
  key: k, market: key(d, 8), wallet: key(d, 40), step: u64(d, 72), maxTotal: u64(d, 80), used: u64(d, 88), triggerBps: d[96] | (d[97] << 8), last: Number(i64(d, 104)),
});
export const setShield = (wallet: PublicKey, step: bigint, maxTotal: bigint, triggerBps: number, market = activeMarket()) => new TransactionInstruction({
  programId: ROUTER,
  keys: [rw(wallet, true), rw(shieldAddress(wallet, market)), ro(market), ro(SystemProgram.programId)],
  data: new W().u8(41).u64(step).u64(maxTotal).u16(triggerBps).done(),
});
export const removeShield = (wallet: PublicKey, market = activeMarket()) => new TransactionInstruction({
  programId: ROUTER, keys: [rw(wallet, true), rw(shieldAddress(wallet, market))], data: new W().u8(43).done(),
});
export const triggerShield = (payer: PublicKey, wallet: PublicKey, market = activeMarket()) => new TransactionInstruction({
  programId: ROUTER,
  keys: [rw(payer, true), rw(shieldAddress(wallet, market)), ro(traderAddress(wallet, 0, market)), rw(ata(wallet, MINT)), rw(routerCollateral(wallet, 0, market)), rw(routerPortfolio(wallet, 0, market)), rw(market), rw(marketInfo(market).percVault), ro(routerAuthority()), ro(TOKEN_PROGRAM_ID), ro(PERCOLATOR),
    rw(ledgerAddress(wallet, 0, market)), ro(tiersAddress(market)), rw(statsAddress(wallet, market))],
  data: new W().u8(42).done(),
});
/** Whether the shield acts now: the account's equity (what it owes the vaults taken off) is under
 *  its liquidation floor plus `triggerBps` of it, as the router counts it. */
export function shieldDue(s: Shield, market: Uint8Array, portfolio: Uint8Array, owed = 0n): boolean {
  if (s.used >= s.maxTotal) return false;
  const h = accountHealth(market, portfolio, owed);
  if (h.notional === 0n || h.floor === 0n) return false;
  return h.equity * 10_000n < h.floor * BigInt(10_000 + s.triggerBps);
}
