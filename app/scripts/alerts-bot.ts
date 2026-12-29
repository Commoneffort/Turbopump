// Telegram alerts for traders. Anyone can talk to the bot (the one in ~/.config/percolator/alerts.env):
//   /watch <wallet>    alerts for that wallet's Lean trading accounts (the main one and its isolated ones):
//                      each fill, a margin running thin, a liquidation
//   /unwatch <wallet>  stop;   /list   what this chat watches;   /help
// It only reads public accounts, holds no keys and cannot trade. Subscriptions are kept in
// deploy/logs/alerts-subs-<network>.json.
//
//   NETWORK=x1-testnet npx tsx scripts/alerts-bot.ts
//   DRY_WATCH=<wallet>,<wallet> ...   a test: prints the alerts for these wallets, never talks to Telegram
import fs from "fs";
import { Connection, PublicKey } from "@solana/web3.js";
import * as C from "../src/chain";
import * as L from "../src/lean";
import { LEAN, LEAN_DEX } from "../src/leanConfig";

const ENV_FILE = `${process.env.HOME}/.config/percolator/alerts.env`;
const env = Object.fromEntries((fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, "utf8") : "").split("\n").map(l => l.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/)).filter(Boolean).map(m => [m![1], m![2]]));
const TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? env.TELEGRAM_BOT_TOKEN;
const DRY = process.env.DRY_WATCH?.split(",").map(x => x.trim()).filter(Boolean);
if (!TOKEN && !DRY) { console.log(`no TELEGRAM_BOT_TOKEN in ${ENV_FILE}`); process.exit(1); }
if (!LEAN || !LEAN_DEX) { console.log(`no Lean markets on ${C.NETWORK}`); process.exit(1); }
const dex = LEAN_DEX;
const MARKETS = LEAN.vaults.map(v => ({ symbol: v.symbol, key: new PublicKey(v.market) }));
const conn = new Connection(process.env.RPC ?? C.RPC_URL, { commitment: "confirmed" });
const SUBS = `../deploy/logs/alerts-subs-${C.X1 ? "x1" : "devnet"}.json`;
const PAGE = process.env.PAGE_URL ?? "https://turbopumpx.vercel.app";
const THIN = 1.25; // warn when equity is under 1.25x the liquidation level
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

type Subs = { offset: number; chats: Record<string, string[]> };
const subs: Subs = DRY ? { offset: 0, chats: { dry: DRY } } : fs.existsSync(SUBS) ? JSON.parse(fs.readFileSync(SUBS, "utf8")) : { offset: 0, chats: {} };
const save = () => fs.writeFileSync(SUBS, JSON.stringify(subs, null, 1));

async function tg(method: string, body: object) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  return r.json();
}
async function say(chat: string, text: string) {
  if (DRY) return log(`[${chat}]`, text.replace(/\n/g, " | "));
  for (let i = 0; i < 3; i++) {
    try {
      const j: any = await tg("sendMessage", { chat_id: chat, text, disable_web_page_preview: true });
      if (j?.ok) return;
      // The bot was blocked or thrown out of the chat: nobody reads its alerts any more.
      if (j?.error_code === 403) { if (subs.chats[chat]) { delete subs.chats[chat]; save(); log("chat left", chat.slice(0, 3)); } return; }
      if (j?.error_code !== 429) return log("send refused", String(j?.description).slice(0, 80));
      await new Promise(r => setTimeout(r, Math.min(60, Number(j.parameters?.retry_after) || 5) * 1000));
    } catch (e) { log("send failed", String(e).slice(0, 80)); await new Promise(r => setTimeout(r, 2_000)); }
  }
}
/** Wallets watched by everyone together: each costs reads every few seconds. */
const MAX_WALLETS = 300;
const watchedWallets = () => new Set(Object.values(subs.chats).flat());

const HELP = `Turbopump alerts (${C.NETWORK_NAME}). I read the chain and tell you when something happens to a trading account:\n` +
  `• a fill (market, limit, stop, take-profit, copy)\n• its margin running thin (under ${THIN}x the liquidation level)\n• a liquidation\n\n` +
  `/watch <wallet address>\n/unwatch <wallet address>\n/list\n\nI hold no keys and cannot trade or move money.`;

async function commands() {
  for (;;) {
    try {
      const j: any = await tg("getUpdates", { offset: subs.offset, timeout: 25 });
      for (const u of j?.result ?? []) {
        subs.offset = u.update_id + 1;
        const m = u.message;
        if (!m?.text) continue;
        const chat = String(m.chat.id);
        let [cmd, arg] = m.text.trim().split(/\s+/);
        // The page's link (t.me/<bot>?start=<wallet>) arrives as "/start <wallet>".
        if (cmd === "/start" && arg) cmd = "/watch";
        const list = subs.chats[chat] ?? []; // (kept only once it watches something)
        if (cmd === "/watch" || cmd === "/unwatch") {
          let w: PublicKey;
          try { w = new PublicKey(arg); } catch { await say(chat, "That is not a wallet address. Example: /watch 3pevGJPB…"); continue; }
          const k = w.toBase58();
          if (cmd === "/watch") {
            if (list.length >= 10) { await say(chat, "At most 10 wallets per chat."); continue; }
            if (!watchedWallets().has(k) && watchedWallets().size >= MAX_WALLETS) { await say(chat, "The bot watches as many wallets as it can right now. Try again later."); continue; }
            if (!list.includes(k)) subs.chats[chat] = [...list, k];
            await say(chat, `Watching ${k.slice(0, 4)}…${k.slice(-4)}. ${L.made(await conn.getAccountInfo(L.traderPortfolio(dex, w))) ? "" : "It has no trading account yet; alerts start with its first trade."}`);
          } else {
            const left = list.filter(x => x !== k);
            if (left.length) subs.chats[chat] = left; else delete subs.chats[chat];
            await say(chat, `Stopped watching ${k.slice(0, 4)}…${k.slice(-4)}.`);
          }
          save();
        } else if (cmd === "/list") {
          await say(chat, list.length ? `Watching:\n${list.join("\n")}` : "Watching nothing. /watch <wallet>");
        } else {
          await say(chat, HELP);
        }
      }
      save();
    } catch (e: any) {
      log("getUpdates", String(e?.message ?? e).slice(0, 100));
      await new Promise(r => setTimeout(r, 5000));
    }
  }
}

// Per trading account: its position in each market when last read, whether it was under its
// liquidation level, and when it was last warned. The first read only notes what is there.
type Seen = { sizes: Map<string, bigint>; liquidatable: boolean };
const seen = new Map<string, Seen>();
const warnedAt = new Map<string, number>();
const EVERY_MS = 10_000;
/** A wallet's isolated accounts can be any of 255: they are looked for once a minute. */
const ISO_SCAN_MS = 60_000;
const isolated = new Map<string, { at: number; accts: L.LeanAcct[] }>();

async function many(keys: PublicKey[]) {
  const out = [];
  for (let i = 0; i < keys.length; i += 100) out.push(...(await conn.getMultipleAccountsInfo(keys.slice(i, i + 100))).map(L.made));
  return out;
}
async function accountsOf(w: string): Promise<L.LeanAcct[]> {
  const had = isolated.get(w), wallet = new PublicKey(w);
  if (had && Date.now() - had.at < ISO_SCAN_MS) return [L.mainAcct(dex, wallet), ...had.accts];
  // (Addresses are derived once: 255 of them take a moment.)
  const all = isoAll.get(w) ?? Array.from({ length: 255 }, (_, i) => L.isoAcct(dex, wallet, i + 1));
  isoAll.set(w, all);
  const found = await many(all.map(a => a.portfolio));
  const accts = all.filter((_, i) => found[i]);
  isolated.set(w, { at: Date.now(), accts });
  return [L.mainAcct(dex, wallet), ...accts];
}
const isoAll = new Map<string, L.LeanAcct[]>();

const usd = (x: bigint) => (Number(x) / 1e6).toFixed(2);
const qty = (x: bigint) => String(Number(x < 0n ? -x : x) / 1e6);
const side = (x: bigint) => (x === 0n ? "flat" : `${x > 0n ? "long" : "short"} ${qty(x)}`);

async function check() {
  const wallets = [...new Set(Object.values(subs.chats).flat())];
  if (!wallets.length) return;
  const accts = (await Promise.all(wallets.map(async w => (await accountsOf(w)).map(a => ({ w, a }))))).flat();
  // (The markets are read with the first accounts, in one call.)
  const read = await many([...MARKETS.map(m => m.key), ...accts.map(x => x.a.portfolio)]);
  const markets = new Map<string, L.LeanMarket>();
  MARKETS.forEach((m, i) => { if (read[i]) markets.set(m.key.toBase58(), L.decodeMarket(read[i]!.data)); });
  if (markets.size < MARKETS.length) return;
  // (Account by account: one that cannot be read keeps nobody else's alerts from going out.)
  for (const [i, { w, a }] of accts.entries()) try {
    const info = read[MARKETS.length + i], id = a.portfolio.toBase58();
    const chats = Object.entries(subs.chats).filter(([, l]) => l.includes(w)).map(([c]) => c);
    const tell = (text: string) => Promise.all(chats.map(c => void say(c, `${w.slice(0, 4)}…${w.slice(-4)}${a.sub ? " (isolated)" : ""}: ${text}\n${PAGE}/#/trader/${w}`)));
    const prev = seen.get(id);
    if (!info) { seen.set(id, { sizes: new Map(), liquidatable: false }); continue; }
    const p = L.decodePortfolio(info.data);
    const sizes = new Map(p.legs.map(l => [l.market.toBase58(), markets.has(l.market.toBase58()) ? L.legSize(l, markets.get(l.market.toBase58())!) : 0n]));
    const eq = L.equity(p, markets), mm = L.maintenance(p, markets);
    const now: Seen = { sizes, liquidatable: mm > 0n && eq < mm };
    seen.set(id, now); // (before the messages: one that fails is not sent again every pass)
    if (prev) for (const m of MARKETS) {
      const key = m.key.toBase58(), before = prev.sizes.get(key) ?? 0n, after = sizes.get(key) ?? 0n, diff = after - before;
      const mark = markets.get(key)!.mark;
      // (A cent or less is the engine's rounding, not a trade.)
      if ((diff < 0n ? -diff : diff) * mark / 1_000_000n <= 10_000n) continue;
      await tell(`${prev.liquidatable ? "liquidation: " : ""}${diff > 0n ? "bought" : "sold"} ${qty(diff)} ${m.symbol} at about $${(Number(mark) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })}. Position now: ${side(after)}${after ? ` ${m.symbol}` : ""}`);
    }
    if (now.liquidatable && !prev?.liquidatable) await tell(`below the liquidation level: its positions are being closed (equity $${usd(eq)}, needed $${usd(mm)})`);
    else if (!now.liquidatable && mm > 0n && Number(eq) < Number(mm) * THIN && Date.now() - (warnedAt.get(id) ?? 0) > 30 * 60_000) {
      warnedAt.set(id, Date.now());
      await tell(`margin thin: equity $${usd(eq)}, liquidated below $${usd(mm)}. Add collateral or reduce the position.`);
    }
  } catch (e: any) { log("account", a.portfolio.toBase58().slice(0, 8), String(e?.message ?? e).slice(0, 100)); }
}

log("alerts bot on", C.NETWORK_NAME, "watching", Object.values(subs.chats).flat().length, "wallet(s)");
if (!DRY) commands();
for (;;) {
  await check().catch(e => log("check", String(e?.message ?? e).slice(0, 120)));
  await new Promise(r => setTimeout(r, EVERY_MS));
}
