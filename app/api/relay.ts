// POST /api/relay?network=x1-testnet  {wallet, key}  ->  {sig, lamports}
// GET  /api/relay?network=x1-testnet                 ->  {sponsor, enabled, topup}
//
// The fee sponsor (2026-11-07): when a wallet's trading key (router `session`) runs out of XNT
// for its fees, the sponsor sends it a small top-up, so trading needs no XNT from the user. (A
// first version co-signed the key's trades as their fee payer, but a second signer makes a quoted
// trade 7 bytes too large for a transaction; a top-up keeps the key's trades as they are.)
//
// The sponsor signs nothing but a transfer it builds itself, of TOPUP lamports to the key, and
// only when:
//   - the session account of (market, wallet) names that key, and has not expired, and the wallet
//     has its main trading account on that market;
//   - the key holds less than LOW lamports;
//   - the wallet has had fewer than PER_DAY top-ups in the last day, whatever keys it used and
//     whichever instance answered: every top-up names a marker address made from the wallet and the
//     day, so the chain itself keeps the count; and the sponsor gave fewer than GLOBAL_PER_MIN a
//     minute and GLOBAL_PER_DAY a day (per instance), and itself holds at least FLOOR.
// A top-up is counted before anything is waited for, so many requests at once count too.
// What a key holds goes back to the wallet when one-click trading is turned off, so a top-up is
// at most PER_DAY x TOPUP a day for one wallet.
// SPONSOR_SECRET_X1 holds the sponsor's keypair (JSON byte array).
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { createHmac } from "crypto";
import { MARKET, ROUTER, X1_MARKETS, networkOf } from "./_config.js";
import { LEAN_X1 } from "./_lean.js";

const TOPUP = 100_000_000, LOW = 20_000_000, PER_DAY = 3, GLOBAL_PER_MIN = 10, GLOBAL_PER_DAY = 200, FLOOR = 1_000_000_000;
const SESSION_LENS = new Set([152, 176]);
let conns: Record<string, Connection> = {};
const given = new Map<string, number[]>();
let recent: number[] = [];

export default async function handler(req: any, res: any) {
  res.setHeader("Cache-Control", "no-store");
  const x1 = req?.query?.network === "x1-testnet";
  const secret = process.env[x1 ? "SPONSOR_SECRET_X1" : "SPONSOR_SECRET"];
  if (!secret) return res.status(404).json({ error: "no fee sponsor on this network" });
  const sponsor = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(secret)));
  if (req.method !== "POST") return res.status(200).json({ sponsor: sponsor.publicKey.toBase58(), enabled: true, topup: TOPUP });
  let wallet: PublicKey, key: PublicKey;
  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
    wallet = new PublicKey(String(body?.wallet)); key = new PublicKey(String(body?.key));
  } catch {
    return res.status(400).json({ error: "wallet and key are needed" });
  }
  const refuse = (why: string, code = 403) => res.status(code).json({ error: why });
  const now = Date.now();
  const who = `${x1} ${wallet.toBase58()}`;
  const mine = (given.get(who) ?? []).filter(t => now - t < 86_400_000);
  if (mine.length >= PER_DAY) return refuse(`the sponsor tops a wallet's key up ${PER_DAY} times a day`, 429);
  recent = recent.filter(t => now - t < 86_400_000);
  if (recent.length >= GLOBAL_PER_DAY || recent.filter(t => now - t < 60_000).length >= GLOBAL_PER_MIN) return refuse("too many top-ups just now", 429);
  mine.push(now); given.set(who, mine); recent.push(now);
  if (given.size > 5_000) for (const [w, ts] of given) if (!ts.some(t => now - t < 86_400_000)) given.delete(w);
  let sent = false;
  const undo = () => { if (sent) return; const i = mine.indexOf(now); if (i >= 0) mine.splice(i, 1); const j = recent.indexOf(now); if (j >= 0) recent.splice(j, 1); };
  try {
    const net = networkOf(req);
    const conn = (conns[net.rpc] ??= new Connection(net.rpc, "confirmed"));
    const router = new PublicKey(ROUTER);
    // The key's approval on any of the network's markets (X1 runs five), or on a lean dex (its
    // session and trading account are keyed by the dex).
    const markets = x1 ? [...X1_MARKETS, LEAN_X1.dex] : [MARKET];
    const sessions = markets.map(m => PublicKey.findProgramAddressSync([Buffer.from("session"), new PublicKey(m).toBuffer(), wallet.toBuffer()], router)[0]);
    // The wallet's main trading account on each market: a key is topped up only for a wallet
    // that has one on the market its approval is for.
    const traders = markets.map(m => PublicKey.findProgramAddressSync([Buffer.from("trader"), new PublicKey(m).toBuffer(), wallet.toBuffer()], router)[0]);
    // (Not to be guessed before the first top-up of the day, so nobody can fill it up beforehand.)
    const day = Math.floor(now / 86_400_000);
    const marker = new PublicKey(createHmac("sha256", Buffer.from(sponsor.secretKey.slice(0, 32))).update(`topup ${wallet.toBase58()} ${day}`).digest());
    const [accs, before] = await Promise.all([conn.getMultipleAccountsInfo([...sessions, ...traders, key, sponsor.publicKey], "confirmed"), conn.getSignaturesForAddress(marker, { limit: PER_DAY }, "confirmed")]);
    if (before.filter(s => !s.err).length >= PER_DAY) return refuse(`the sponsor tops a wallet's key up ${PER_DAY} times a day`, 429);
    const n = sessions.length;
    const approved = accs.slice(0, n).some((a, i) => {
      if (!a || !a.owner.equals(router) || !SESSION_LENS.has(a.data.length)) return false;
      const d = a.data, t = accs[n + i];
      return new PublicKey(d.subarray(40, 72)).equals(wallet) && new PublicKey(d.subarray(72, 104)).equals(key) && Number(d.readBigInt64LE(104)) > now / 1000 + 60
        && !!t && t.owner.equals(router);
    });
    if (!approved) return refuse("no trading key of this wallet's is approved now, on a market where it has a trading account");
    const held = accs[2 * n]?.lamports ?? 0, have = accs[2 * n + 1]?.lamports ?? 0;
    if (held >= LOW) return refuse("the key still has XNT for its fees", 409);
    if (have < FLOOR + TOPUP) return refuse("the fee sponsor is out of funds", 503);
    const give = SystemProgram.transfer({ fromPubkey: sponsor.publicKey, toPubkey: key, lamports: TOPUP });
    give.keys.push({ pubkey: marker, isSigner: false, isWritable: false });
    const tx = new Transaction().add(give);
    tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
    tx.feePayer = sponsor.publicKey;
    tx.sign(sponsor);
    sent = true; // (counted even if the RPC's answer is lost: it may have gone out)
    const sig = await conn.sendRawTransaction(tx.serialize());
    return res.status(200).json({ sig, lamports: TOPUP });
  } catch (e: any) {
    return res.status(502).json({ error: String(e?.message ?? e).replace(/https?:\/\/\S+/g, "the RPC") });
  } finally { undo(); }
}
