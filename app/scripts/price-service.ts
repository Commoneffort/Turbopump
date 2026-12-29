// Our own exchange-median price service: a stand-in for jack0.x1.xyz:8090, the X1 price service
// the executor reads on X1 (where there is no Pyth). It speaks the same stream format, so the
// executor can switch to it when that one stops answering (as it did for two days in October 2026).
//
//   GET /v1/stream/prices?symbols=eth,btc   server-sent events, one message a second:
//       {"type":"prices","timestamp":..,"data":[{"symbol":"ETH","price":..,"status":"ok",
//        "sourcesUsed":n,"sourcesTotal":m,"updatedAt":..}]}
//   GET /v1/prices?symbols=eth,btc           the same message, once
//   GET /                                    status per symbol and per exchange
//
// Prices are polled from public exchange APIs (no keys). Quotes in USDT are turned into USD with
// the USDT/USD price (USDT trades ~0.1% above USD, which would otherwise bias the median). A quote
// counts when it is under 5 s old and within 1% of the median of all fresh quotes; a price is "ok"
// with at least 3 such quotes.
// Run: PORT=8091 npx tsx scripts/price-service.ts   (listens on 127.0.0.1 only)
// EXCHANGES=coinbase,kraken,... keeps only those exchanges. deploy/x1-services.sh runs two copies
// on separate exchanges: one for the executor's reporter key (8091), one for the witness (8092),
// so the two keys never read the same prices (each still needs 3 exchanges to agree).
//
// Six of the exchanges are also read live (a stream each, `STREAMS`): their price is the middle of the
// best bid and offer, a fraction of a second old; the poll fills in while a stream is silent. A
// polled last trade was 1 to 3 s old by the time it was on chain (2026-12-29), long enough for a
// fast trader to know the price a queued trade would get.
import * as http from "http";
import WebSocket from "ws";

const PORT = Number(process.env.PORT ?? 8091);
const FRESH_MS = 5_000, OUTLIER = 0.01, MIN_SOURCES = 3;
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

type Quote = { price: number; at: number };
const quotes = new Map<string, Map<string, Quote>>(); // symbol -> exchange -> last quote
const errors = new Map<string, { at: number; what: string }>();
// The symbols polled (SYMBOLS=BTC,ETH,SOL by default).
const wanted = new Set((process.env.SYMBOLS ?? "BTC,ETH,SOL").split(",").map(s => s.toUpperCase()));
let usdt = { price: 1, at: 0 }; // USDT in USD

const get = async (url: string) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(4000), headers: { "user-agent": "percolator-price-service" } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json() as Promise<any>;
};
const put = (ex: string, symbol: string, price: number, inUsdt: boolean, live = false) => {
  if (!(price > 0) || !Number.isFinite(price)) return;
  if (inUsdt) { if (Date.now() - usdt.at > 60_000) return; price *= usdt.price; }
  // (A poll does not replace what the exchange's stream said a moment ago.)
  if (!live && Date.now() - (streamedAt.get(`${ex}:${symbol}`) ?? 0) < 2_000) return;
  if (live) streamedAt.set(`${ex}:${symbol}`, Date.now());
  (quotes.get(symbol) ?? quotes.set(symbol, new Map()).get(symbol)!).set(ex, { price, at: Date.now() });
};
const streamedAt = new Map<string, number>();

// Each source: how often, and how to read every wanted symbol from it.
type Source = { name: string; every: number; poll: (symbols: string[]) => Promise<void> };
const each = (f: (s: string) => Promise<void>) => async (symbols: string[]) => { await Promise.all(symbols.map(s => f(s).catch(() => {}))); };
const ALL_SOURCES: Source[] = [
  { name: "coinbase", every: 1000, poll: each(async s => put("coinbase", s, Number((await get(`https://api.exchange.coinbase.com/products/${s}-USD/ticker`)).price), false)) },
  // (one pair per request: Kraken fails a whole list for one unknown pair)
  { name: "kraken", every: 2000, poll: each(async s => put("kraken", s, Number((Object.values<any>((await get(`https://api.kraken.com/0/public/Ticker?pair=${s === "BTC" ? "XBT" : s}USD`)).result ?? {})[0])?.c?.[0]), false)) },
  { name: "bitstamp", every: 1500, poll: each(async s => put("bitstamp", s, Number((await get(`https://www.bitstamp.net/api/v2/ticker/${s.toLowerCase()}usd/`)).last), false)) },
  { name: "gemini", every: 3000, poll: each(async s => put("gemini", s, Number((await get(`https://api.gemini.com/v1/pubticker/${s.toLowerCase()}usd`)).last), false)) },
  { name: "bitfinex", every: 2000, poll: async symbols => {
    const j = await get(`https://api-pub.bitfinex.com/v2/tickers?symbols=${symbols.map(s => `t${s}USD`).join(",")}`);
    for (const row of j) { const s = symbols.find(x => row[0] === `t${x}USD`); if (s) put("bitfinex", s, (Number(row[1]) + Number(row[3])) / 2, false); }
  } },
  { name: "okx", every: 1000, poll: each(async s => put("okx", s, Number((await get(`https://www.okx.com/api/v5/market/ticker?instId=${s}-USDT`)).data?.[0]?.last), true)) },
  { name: "bybit", every: 1000, poll: each(async s => put("bybit", s, Number((await get(`https://api.bybit.com/v5/market/tickers?category=spot&symbol=${s}USDT`)).result?.list?.[0]?.lastPrice), true)) },
  { name: "kucoin", every: 1000, poll: each(async s => put("kucoin", s, Number((await get(`https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=${s}-USDT`)).data?.price), true)) },
  { name: "mexc", every: 1000, poll: each(async s => put("mexc", s, Number((await get(`https://api.mexc.com/api/v3/ticker/price?symbol=${s}USDT`)).price), true)) },
];
const only = (process.env.EXCHANGES ?? "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
const SOURCES = only.length ? ALL_SOURCES.filter(s => only.includes(s.name)) : ALL_SOURCES;
if (only.length && SOURCES.length < MIN_SOURCES) throw new Error(`EXCHANGES names ${SOURCES.length} known exchanges; a price needs ${MIN_SOURCES}`);

/** USDT/USD from two USD venues (median of what answered). */
async function pollUsdt() {
  const got = (await Promise.all([
    get("https://api.exchange.coinbase.com/products/USDT-USD/ticker").then(j => Number(j.price)).catch(() => 0),
    get("https://api.kraken.com/0/public/Ticker?pair=USDTZUSD").then(j => Number((Object.values<any>(j.result ?? {})[0])?.c?.[0])).catch(() => 0),
    get("https://www.bitstamp.net/api/v2/ticker/usdtusd/").then(j => Number(j.last)).catch(() => 0),
  ])).filter(x => x > 0.9 && x < 1.1);
  if (got.length) usdt = { price: median(got), at: Date.now() };
}

function median(xs: number[]) { const s = [...xs].sort((a, b) => a - b); const n = s.length; return n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2; }

/** The service's view of one symbol, in jack0's format. */
function priceOf(symbol: string) {
  const now = Date.now();
  const all = [...(quotes.get(symbol) ?? new Map<string, Quote>()).values()];
  const fresh = all.filter(q => now - q.at < FRESH_MS);
  if (!fresh.length) return { symbol, price: 0, status: "no-data", sourcesUsed: 0, sourcesTotal: all.length, updatedAt: new Date(now).toISOString() };
  const m0 = median(fresh.map(q => q.price));
  const kept = fresh.filter(q => Math.abs(q.price / m0 - 1) <= OUTLIER);
  const price = median(kept.map(q => q.price));
  return { symbol, price, status: kept.length >= MIN_SOURCES ? "ok" : "too-few-sources", sourcesUsed: kept.length, sourcesTotal: SOURCES.length, updatedAt: new Date(Math.max(...kept.map(q => q.at))).toISOString() };
}
const message = (symbols: string[]) => JSON.stringify({ type: "prices", timestamp: new Date().toISOString(), data: symbols.map(priceOf) });
const symbolsOf = (url: URL) => (url.searchParams.get("symbols") ?? [...wanted].join(",")).split(",").map(s => s.trim().toUpperCase()).filter(s => /^[A-Z0-9]{1,12}$/.test(s));

// Polling loops: one per source, each on its own clock; a failing exchange stops none of the others.
for (const src of SOURCES) (async () => {
  for (;;) {
    const t0 = Date.now();
    await src.poll([...wanted]).then(() => errors.delete(src.name)).catch(e => { if (!errors.has(src.name)) log(src.name, "failing:", String(e?.message ?? e).slice(0, 80)); errors.set(src.name, { at: Date.now(), what: String(e?.message ?? e).slice(0, 80) }); });
    await new Promise(r => setTimeout(r, Math.max(200, src.every - (Date.now() - t0))));
  }
})();
(async () => { for (;;) { await pollUsdt(); await new Promise(r => setTimeout(r, 15_000)); } })();

// Live streams: what to connect to, what to subscribe to, and how a message reads.
type Stream = { url: () => Promise<string>; hello: (s: string[]) => object[]; read: (j: any) => { symbol: string; bid: number; ask: number } | undefined; usdt?: boolean };
const top = (symbol: unknown, bid: unknown, ask: unknown) => ({ symbol: String(symbol), bid: Number(bid), ask: Number(ask) });
const STREAMS: Record<string, Stream> = {
  coinbase: { url: async () => "wss://ws-feed.exchange.coinbase.com", hello: s => [{ type: "subscribe", product_ids: s.map(x => `${x}-USD`), channels: ["ticker"] }],
    read: j => (j.type === "ticker" ? top(j.product_id.split("-")[0], j.best_bid, j.best_ask) : undefined) },
  kraken: { url: async () => "wss://ws.kraken.com/v2", hello: s => [{ method: "subscribe", params: { channel: "ticker", symbol: s.map(x => `${x}/USD`), event_trigger: "bbo" } }],
    read: j => (j.channel === "ticker" && j.data?.[0] ? top(j.data[0].symbol.split("/")[0], j.data[0].bid, j.data[0].ask) : undefined) },
  bitstamp: { url: async () => "wss://ws.bitstamp.net", hello: s => s.map(x => ({ event: "bts:subscribe", data: { channel: `order_book_${x.toLowerCase()}usd` } })),
    read: j => (j.event === "data" ? top(String(j.channel).slice(11, -3).toUpperCase(), j.data?.bids?.[0]?.[0], j.data?.asks?.[0]?.[0]) : undefined) },
  okx: { url: async () => "wss://ws.okx.com/ws/v5/public", hello: s => [{ op: "subscribe", args: s.map(x => ({ channel: "tickers", instId: `${x}-USDT` })) }], usdt: true,
    read: j => (j.data?.[0]?.bidPx ? top(j.data[0].instId.split("-")[0], j.data[0].bidPx, j.data[0].askPx) : undefined) },
  bybit: { url: async () => "wss://stream.bybit.com/v5/public/spot", hello: s => [{ op: "subscribe", args: s.map(x => `orderbook.1.${x}USDT`) }], usdt: true,
    read: j => (j.data?.b?.[0] && j.data?.a?.[0] ? top(String(j.data.s).slice(0, -4), j.data.b[0][0], j.data.a[0][0]) : undefined) },
  kucoin: { url: async () => { const j = (await (await fetch("https://api.kucoin.com/api/v1/bullet-public", { method: "POST", signal: AbortSignal.timeout(4000) })).json()).data; return `${j.instanceServers[0].endpoint}?token=${j.token}`; },
    hello: s => [{ id: "1", type: "subscribe", topic: `/market/ticker:${s.map(x => `${x}-USDT`).join(",")}`, response: false }], usdt: true,
    read: j => (j.type === "message" && j.data?.bestBid ? top(String(j.topic).split(":")[1].split("-")[0], j.data.bestBid, j.data.bestAsk) : undefined) },
};
const PING: Record<string, () => string> = { okx: () => "ping", bybit: () => '{"op":"ping"}', kucoin: () => `{"id":"${Date.now()}","type":"ping"}` };
for (const src of SOURCES) { const st = STREAMS[src.name]; if (st) (async () => {
  for (let wait = 1_000; ; wait = Math.min(60_000, wait * 2)) {
    try {
      const ws = new WebSocket(await st.url(), { handshakeTimeout: 5_000 });
      await new Promise<void>(done => {
        let heard = Date.now();
        // A stream that stops talking is opened again (the polls carry on meanwhile).
        const watch = setInterval(() => { if (Date.now() - heard > 15_000) ws.terminate(); else if (PING[src.name] && ws.readyState === ws.OPEN) ws.send(PING[src.name]()); }, 10_000);
        ws.on("open", () => { for (const h of st.hello([...wanted])) ws.send(JSON.stringify(h)); });
        ws.on("message", d => {
          try {
            const q = st.read(JSON.parse(d.toString()));
            if (!q || !wanted.has(q.symbol) || !(q.bid > 0) || !(q.ask >= q.bid)) return;
            heard = Date.now(); wait = 1_000;
            put(src.name, q.symbol, (q.bid + q.ask) / 2, !!st.usdt, true);
          } catch { /* not a price */ }
        });
        ws.on("error", () => {});
        ws.on("close", () => { clearInterval(watch); done(); });
      });
    } catch { /* tried again */ }
    await new Promise(r => setTimeout(r, wait));
  }
})(); }

http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  const symbols = symbolsOf(url);
  // Only the SYMBOLS given at start are polled (asking for others gives "no-data"): each symbol
  // costs every exchange a request a second or two, and they rate-limit.
  if (url.pathname === "/v1/stream/prices") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write("retry: 3000\n\n");
    const tick = setInterval(() => res.write(`data: ${message(symbols)}\n\n`), 1000);
    req.on("close", () => clearInterval(tick));
    return;
  }
  if (url.pathname === "/v1/prices") { res.writeHead(200, { "content-type": "application/json" }); res.end(message(symbols)); return; }
  if (url.pathname === "/") {
    const now = Date.now();
    const out = { usdt: usdt.price, symbols: [...wanted].map(s => ({ ...priceOf(s), quotes: Object.fromEntries([...(quotes.get(s) ?? [])].map(([ex, q]) => [ex, { price: q.price, ageMs: now - q.at }])) })), failing: Object.fromEntries(errors) };
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(out, null, 1)); return;
  }
  res.writeHead(404); res.end();
}).listen(PORT, "127.0.0.1", () => log(`price service on 127.0.0.1:${PORT}, ${SOURCES.length} exchanges, symbols ${[...wanted].join(",")}`));
