// Live drill of what only happens when things go wrong, on a throwaway dex with a coin of its own
// (nothing of it is on the page or in the live services):
//
//   part 1  BTC: a trader stays while the only depositor leaves. The vault is made close-only, and
//           after its wait anybody closes the trader (`LeanUnwind`); the depositor is paid.
//   wait    BTC gets no price for 24 hours. ETH meanwhile holds a long and a short at high
//           leverage, its price held still. Once the real one is past the point where one of them
//           is liquidated by a few price steps, the price is brought just past that point, and the
//           keeper has to step it the rest of the way (`watchEth`; about 2.6% either way. After
//           ETH_LATE any move that liquidates will do, about 1.8%).
//   part 2  BTC ends: wound down, a stranger's early payout refused, everybody settled by the
//           keeper, half of the shares paid; the market is closed and gone, the other half paid.
//           Both halves must get the same.
//
// State in deploy/logs/end-drill/: started again, it goes on where it was.
//   NETWORK=x1-testnet RPC=... KEYPAIR=<deploy wallet> npx tsx scripts/lean-end-drill.ts
import { spawn, spawnSync, type ChildProcess } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createMint, createMintToInstruction, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import * as C from "../src/chain";
import * as L from "../src/lean";
import { sendRetry } from "./lean-drill-send";

const HERE = path.dirname(fileURLToPath(import.meta.url)), DIR = `${HERE}/../../deploy/logs/end-drill`;
fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
const RPC = process.env.RPC ?? C.RPC_URL;
const conn = new Connection(RPC, "confirmed");
const load = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8"))));
const KEYPAIR = process.env.KEYPAIR ?? `${process.env.HOME}/.config/solana/percolator-x1/deployer.json`;
const me = load(KEYPAIR);
const keyFor = (name: string) => {
  const f = `${DIR}/${name}.json`;
  if (!fs.existsSync(f)) fs.writeFileSync(f, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
  return load(f);
};
const STATE = `${DIR}/state.json`;
const st: any = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : { done: [] };
const save = () => fs.writeFileSync(STATE, JSON.stringify(st, null, 2));
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(0, 19), ...a);
const sleep = (s: number) => new Promise(r => setTimeout(r, s * 1000));
const usd = (n: bigint) => (Number(n) / 1e6).toFixed(6);
const U = 1_000_000n;
const must = (ok: boolean, what: string) => { if (!ok) throw new Error(`FAILED: ${what}`); log(`PASS ${what}`); };
async function step(name: string, f: () => Promise<void>) {
  if (st.done.includes(name)) return;
  log(`== ${name}`);
  await f();
  st.done.push(name);
  save();
}
async function until(what: string, secs: number, f: () => Promise<boolean>, every = 10) {
  const end = Date.now() + secs * 1000;
  for (;;) {
    if (await f().catch(e => { log(`(${what}: ${String(e?.message ?? e).slice(0, 100)})`); return false; })) return;
    if (Date.now() > end) throw new Error(`FAILED: ${what}: not within ${secs} s`);
    await sleep(every);
  }
}

// The drill's own keepers, slow enough to leave the RPC to the live services.
const keepers = new Map<string, ChildProcess>();
function keeper(name: string, extra: Record<string, string> = {}) {
  if (keepers.has(name)) return;
  const out = fs.openSync(`${DIR}/keeper-${name}.log`, "a");
  const p = spawn("npx", ["tsx", "scripts/lean-keeper.ts"], {
    cwd: `${HERE}/..`, detached: true, stdio: ["ignore", out, out],
    env: { ...process.env, KEYPAIR, RPC, LEAN_CONFIG: `${DIR}/${name}.json`, POLL_MS: "4000", WATCH_MS: "2000", BUSY_MS: "400", LIQ_SCAN_MS: "8000", ORDER_SCAN_MS: "600000", FOLLOW_MS: "10000", ...extra },
  });
  keepers.set(name, p);
  p.on("exit", () => { if (keepers.get(name) === p) { keepers.delete(name); setTimeout(() => { if (!stopped.has(name)) keeper(name, extra); }, 10_000); } });
}
const stopped = new Set<string>();
function stopKeeper(name: string) {
  stopped.add(name);
  const p = keepers.get(name);
  keepers.delete(name);
  if (p?.pid) try { process.kill(-p.pid); } catch { /* gone */ }
}
const stopAll = () => { for (const n of [...keepers.keys()]) stopKeeper(n); };
process.on("exit", stopAll);
for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => process.exit(1));

const t1 = keyFor("trader1"), t2 = keyFor("trader2"), e1 = keyFor("eth-long"), e2 = keyFor("eth-short");
let mint: PublicKey, dex: PublicKey, btc: L.LeanVaultKeys, eth: L.LeanVaultKeys;
const ata = (o: PublicKey, m = mint) => getAssociatedTokenAddressSync(m, o);
/** Reads as of at least the drill's last transaction: the RPC is several nodes, one can be behind. */
let minSlot = 0;
async function info(k: PublicKey) {
  for (let i = 0; ; i++) {
    try { return await conn.getAccountInfo(k, { commitment: "confirmed", minContextSlot: minSlot }); }
    catch (e: any) { if (i > 40 || !/Minimum context slot/.test(String(e?.message))) throw e; await sleep(0.3); }
  }
}
const bal = async (a: PublicKey) => { const d = (await info(a))?.data; return d ? Buffer.from(d).readBigUInt64LE(64) : 0n; };
const vaultOf = async (k: L.LeanVaultKeys) => C.decodeVault(k.vault, (await info(k.vault))!.data);
const marketOf = async (k: L.LeanVaultKeys) => { const a = await info(k.market); return a?.owner.equals(L.LEAN_PROGRAM) ? L.decodeMarket(a.data) : undefined; };
const sizeOf = async (p: PublicKey, k: L.LeanVaultKeys) => {
  const m = await marketOf(k), l = L.decodePortfolio((await info(p))!.data).legs.find(l => l.market.equals(k.market));
  return m && l ? L.legSize(l, m) : 0n;
};
const meta = (pubkey: PublicKey, isWritable = true, isSigner = false) => ({ pubkey, isWritable, isSigner });
const send = async (what: string, ixs: TransactionInstruction[], signers = [me]) => { const { sig, slot } = await sendRetry(conn, what, ixs, signers); minSlot = Math.max(minSlot, slot); log(what, sig); };
const request = (k: L.LeanVaultKeys, tag: number, from: PublicKey, to: PublicKey, amount: bigint) => {
  const data = Buffer.alloc(9);
  data.writeUInt8(tag, 0);
  data.writeBigUInt64LE(amount, 1);
  return new TransactionInstruction({ programId: L.VAULT_PROGRAM, data, keys: [meta(me.publicKey, true, true), meta(k.vault), meta(L.ticketAddress(k.vault, me.publicKey)), meta(from), meta(to), meta(TOKEN_PROGRAM_ID, false), meta(SystemProgram.programId, false)] });
};
/** Waits for the epoch a request is in, then claims it. Returns the coins that came back. */
async function settled(k: L.LeanVaultKeys, secs: number) {
  const t = L.ticketAddress(k.vault, me.publicKey);
  const epoch = C.decodeTicket((await info(t))!.data).epoch;
  await until(`epoch ${epoch} settles`, secs, async () => (await vaultOf(k)).epoch > epoch);
  const before = await bal(ata(me.publicKey));
  const shares = ata(me.publicKey, k.shareMint);
  await send("claim", [createAssociatedTokenAccountIdempotentInstruction(me.publicKey, shares, me.publicKey, k.shareMint), new TransactionInstruction({
    programId: L.VAULT_PROGRAM, data: Buffer.from([L.V_CLAIM]),
    keys: [meta(me.publicKey, false, true), meta(k.vault), meta(t), meta(C.epochAddress(k.vault, epoch), false), meta(ata(me.publicKey)), meta(shares), meta(k.buffer), meta(k.escrow), meta(TOKEN_PROGRAM_ID, false)],
  })]);
  return (await bal(ata(me.publicKey))) - before;
}
const deposit = (k: L.LeanVaultKeys, usdc: bigint) => send(`deposit ${usdc / U}`, [request(k, L.V_REQUEST_DEPOSIT, ata(me.publicKey), k.buffer, usdc)]);
const withdraw = async (k: L.LeanVaultKeys, part: bigint) => {
  const have = await bal(ata(me.publicKey, k.shareMint)), shares = have / part;
  await send(`ask for 1/${part} of the shares`, [request(k, L.V_REQUEST_WITHDRAW, ata(me.publicKey, k.shareMint), k.escrow, shares)]);
};
async function open(t: Keypair, k: L.LeanVaultKeys, size: bigint, usdc: bigint) {
  const p = L.traderPortfolio(dex, t.publicKey);
  if ((await conn.getBalance(t.publicKey)) < 3e9) await send("coins for a trader", [SystemProgram.transfer({ fromPubkey: me.publicKey, toPubkey: t.publicKey, lamports: 3e9 })]);
  if (!(await info(p))) await send("open an account", [L.openAccount(t.publicKey, dex)], [t]);
  await send(`fund it with ${usdc / U}`, [L.engineDeposit(dex, mint, p, me.publicKey, ata(me.publicKey), usdc)]);
  const want = (await sizeOf(p, k)) + size;
  await send(`request ${Number(size) / 1e6}`, [L.request(t.publicKey, k, size, false, [])], [t]);
  await until(`a trade of ${Number(size) / 1e6}`, 240, async () => (await sizeOf(p, k)) === want, 3);
}
const ETH_LATE = Date.parse(process.env.ETH_LATE ?? "2026-12-30T13:00:00Z");
async function watchEth() {
  const live = JSON.parse(fs.readFileSync(`${HERE}/../../deploy/x1-testnet.lean.json`, "utf8")).vaults.find((v: any) => v.symbol === "ETH");
  let said = 0;
  while (!st.ethDone) {
    await sleep(15);
    try {
      // (The live ETH market stays within a few bps of the reporters' prices.)
      const real = L.decodeMarket((await info(new PublicKey(live.market)))!.data).mark, m = (await marketOf(eth))!;
      const who = [];
      for (const [name, t] of [["long", e1], ["short", e2]] as const) {
        const p = L.decodePortfolio((await info(L.traderPortfolio(dex, t.publicKey)))!.data);
        const eq = Number(L.equity(p, new Map([[eth.market.toBase58(), m]]))), size = Number(await sizeOf(L.traderPortfolio(dex, t.publicKey), eth)) / 1e6, mark = Number(m.mark), mm = Number(m.mmBps) / 1e4;
        // equity(p) = eq + size x (p - mark); liquidated under mm x |size| x p.
        const at = size === 0 ? 0 : size > 0 ? (size * mark - eq) / (size * (1 - mm)) : (eq - size * mark) / (-size * (1 + mm));
        who.push({ name, size, at, past: size === 0 ? -1 : size > 0 ? at / Number(real) - 1 : Number(real) / at - 1 });
      }
      if (Date.now() - said > 3_600_000) { said = Date.now(); log(`ETH really ${usd(real)}, held at ${usd(m.mark)}; liquidated at ${who.map(w => `${w.name} ${(w.at / 1e6).toFixed(2)}`).join(", ")}`); }
      const step1 = Number(m.maxMoveBps) / 1e4, far = Date.now() > ETH_LATE ? 0.0005 : 1.5 * step1;
      const hit = who.find(w => w.past > far);
      if (!hit) continue;
      const portfolio = L.traderPortfolio(dex, (hit.name === "long" ? e1 : e2).publicKey), before = await sizeOf(portfolio, eth);
      log(`ETH really ${usd(real)}: the ${hit.name} (size ${hit.size}) is due at ${(hit.at / 1e6).toFixed(2)}; the price goes there step by step`);
      for (let i = 0; i < 12; i++) {
        const now = Number((await marketOf(eth))!.mark);
        if (hit.name === "long" ? now < hit.at : now > hit.at) break;
        await C.loadReporterSet(conn).catch(() => {});
        await send(`price step from ${(now / 1e6).toFixed(2)}`, [C.aggregatePrice(me.publicKey, eth.feedHex), L.advance(eth)]);
      }
      const mark = (await marketOf(eth))!.mark;
      log(`now at ${usd(mark)}, ${(Math.abs(Number(real) / Number(mark) - 1) / step1).toFixed(1)} steps behind: the keeper's turn`);
      await until("the liquidation", 600, async () => (await sizeOf(portfolio, eth)) !== before, 4);
      const end = (await marketOf(eth))!;
      log(`PASS the ${hit.name} was liquidated: ${before} -> ${await sizeOf(portfolio, eth)} at ${usd(end.mark)}, vault now holds ${await sizeOf(eth.lp, eth)}`);
      st.ethDone = true;
      save();
    } catch (e: any) { log(`(ETH: ${String(e?.message ?? e).slice(0, 160)})`); }
  }
}
async function simulate(ixs: TransactionInstruction[]) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ...ixs);
  tx.feePayer = me.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  return (await conn.simulateTransaction(tx)).value;
}

async function main() {
  await step("a coin and two markets of its own", async () => {
    if (!st.mint) { st.mint = (await createMint(conn, me, me.publicKey, null, 6)).toBase58(); save(); }
    mint = new PublicKey(st.mint);
    await send("mint 100,000", [createAssociatedTokenAccountIdempotentInstruction(me.publicKey, ata(me.publicKey), me.publicKey, mint), createMintToInstruction(mint, ata(me.publicKey), me.publicKey, 100_000n * U)]);
    const r = spawnSync("npx", ["tsx", "scripts/lean-setup.ts"], { cwd: `${HERE}/..`, encoding: "utf8", env: { ...process.env, KEYPAIR, RPC, LEAN_MINT: st.mint, LEAN_CONFIG: `${DIR}/both.json`, FEEDS: "BTC,ETH", BUFFER_USDC: "50" } });
    fs.writeFileSync(`${DIR}/setup.log`, r.stdout + r.stderr);
    if (r.status !== 0) throw new Error(`setup: ${r.stderr.slice(0, 300)}`);
    const both = JSON.parse(fs.readFileSync(`${DIR}/both.json`, "utf8"));
    for (const v of both.vaults) fs.writeFileSync(`${DIR}/${v.symbol.toLowerCase()}.json`, JSON.stringify({ ...both, mint: st.mint, vaults: [v] }, null, 2));
  });
  const both = JSON.parse(fs.readFileSync(`${DIR}/both.json`, "utf8"));
  mint = new PublicKey(st.mint);
  dex = new PublicKey(both.dex);
  [btc, eth] = ["BTC", "ETH"].map(s => { const v = both.vaults.find((x: any) => x.symbol === s); return L.leanVaultKeys(dex, v.feed, new PublicKey(v.market)); });
  log(`dex ${dex.toBase58()}, BTC ${btc.market.toBase58()}, ETH ${eth.market.toBase58()}`);

  const part2 = st.done.includes("BTC left without a price");
  if (!part2) keeper("btc", { FOLLOW_BPS: "15" });
  if (!st.done.includes("ETH set aside")) keeper("eth", { FOLLOW_BPS: "1000000", HELD_MARK_SECS: "100000000", KEEP_FRESH_SLOTS: "1000000000" });
  if (!st.done.includes("ETH set aside")) void watchEth();

  await step("deposits", async () => { await deposit(btc, 1_000n * U); await deposit(eth, 1_000n * U); });
  await step("first epochs", async () => { await settled(btc, 1_500); await settled(eth, 1_500); });

  await step("ETH: a long and a short at high leverage", async () => {
    // (The page's market margin is 5%, liquidation at 3.5%: about a 1.7% move against one of them.)
    const mark = (await marketOf(eth))!.mark, size = 400n * U * U / mark;
    const usdc = 22n * U;
    await open(e1, eth, size, usdc);
    await open(e2, eth, -size, usdc);
    log(`ETH mark ${usd(mark)}, vault holds ${await sizeOf(eth.lp, eth)}`);
  });

  await step("a trader stays while everybody leaves", async () => {
    await open(t1, btc, 400n * U * U / (await marketOf(btc))!.mark, 100n * U);
    await withdraw(btc, 1n);
  });
  await step("the vault becomes close-only", async () => {
    await until("LeanRequireFlat by the keeper", 1_500, async () => (await vaultOf(btc)).needsFlat);
    const v = await vaultOf(btc), slot = BigInt(await conn.getSlot());
    log(`anybody may close the trader from slot ${L.unwindFrom(v)}, now ${slot}`);
    const sim = await simulate([L.unwind(me.publicKey, btc, t1.publicKey, [])]);
    must(!!sim.err && slot < L.unwindFrom(v), `closing the trader before that is refused (${JSON.stringify(sim.err)})`);
  });
  await step("the trader is closed and the leaver paid", async () => {
    const p = L.traderPortfolio(dex, t1.publicKey), v = await vaultOf(btc);
    await until("the unwind", 6_000, async () => (await sizeOf(p, btc)) === 0n, 15);
    must(BigInt(await conn.getSlot()) > L.unwindFrom(v), "not closed before its time");
    const got = await settled(btc, 1_800);
    log(`the leaver got ${usd(got)} for 1000 (0.5% exit fee)`);
    must(got > 960n * U && got < 1_040n * U, "the leaver is paid");
    const left = L.decodePortfolio((await info(p))!.data);
    log(`the trader keeps ${usd(left.capital + left.totalLockedMm)} of 100`);
    must(left.capital + left.totalLockedMm > 70n * U, "the trader keeps its money");
  });

  await step("BTC again: a deposit, a long and a short", async () => {
    await deposit(btc, 1_000n * U);
    await settled(btc, 1_800);
    const mark = (await marketOf(btc))!.mark;
    await open(t1, btc, 400n * U * U / mark, 1n * U);
    await open(t2, btc, -150n * U * U / mark, 100n * U);
  });
  await step("BTC left without a price", async () => {
    stopKeeper("btc");
    await sleep(20);
    st.last = Number((await marketOf(btc))!.lastOracleSlot);
    log(`last price at slot ${st.last}: it may end after slot ${st.last + 216_000}`);
  });
  let ethSaid = "";
  await step("24 hours without a price", () => until("the BTC market goes stale", 30 * 3600, async () => {
    const m = (await marketOf(eth))!, now = `long ${await sizeOf(L.traderPortfolio(dex, e1.publicKey), eth)} short ${await sizeOf(L.traderPortfolio(dex, e2.publicKey), eth)} vault ${await sizeOf(eth.lp, eth)}`;
    if (now !== ethSaid) log(`ETH at ${usd(m.mark)}: ${ethSaid = now}`);
    const last = Number((await marketOf(btc))!.lastOracleSlot);
    if (last !== st.last) { log(`somebody refreshed the price at slot ${last}: the wait starts over`); st.last = last; save(); }
    return (await conn.getSlot()) > last + 216_010;
  }, 120));

  await step("BTC is wound down, and nobody is paid too early", async () => {
    await withdraw(btc, 2n);
    if ((await marketOf(btc))!.status === L.STATUS_ACTIVE) await send("wind down", [L.startWindDown(btc.market)]);
    await send("settle and close the vault's own position", [L.engineRefresh(dex, btc.lp, [btc.market]), L.clearDeadLeg(btc.market, btc.lp)]);
    const v = await vaultOf(btc);
    const sim = await simulate([L.rollFlat(me.publicKey, btc, mint, v.epoch)]);
    must(JSON.stringify(sim.err).includes("22030") && !!sim.logs?.some(l => l.includes("still ending")), `an early payout is refused (${JSON.stringify(sim.err)})`);
  });
  if (!st.done.includes("the other half, with the market gone")) { stopped.delete("btc"); keeper("btc", { FOLLOW_BPS: "15" }); }
  await step("the keeper ends the market and pays the first half", async () => {
    await until("the market resolves", 900, async () => (await marketOf(btc))!.status === L.STATUS_RESOLVED);
    st.half1 = (await settled(btc, 1_800)).toString();
    log(`first half: ${usd(BigInt(st.half1))}`);
  });
  await step("the other half, with the market gone", async () => {
    await until("nothing left in the market", 600, async () => { const m = (await marketOf(btc))!; return m.owed === 0n && m.buffer === 0n && m.rewardAccrued === 0n && m.pool === 0n; });
    await until("every account is out of it", 600, async () => {
      const r = await simulate([closeMarket()]);
      return !r.err;
    });
    await send("close the market", [closeMarket()]);
    must(!(await marketOf(btc)), "the market is gone");
    await withdraw(btc, 1n);
    const half2 = await settled(btc, 1_800), half1 = BigInt(st.half1);
    log(`second half: ${usd(half2)}`);
    must((half1 > half2 ? half1 - half2 : half2 - half1) < 1_000n, "both halves got the same");
  });
  await step("the traders take their money home", async () => {
    for (const t of [t1, t2]) {
      const p = L.decodePortfolio((await info(L.traderPortfolio(dex, t.publicKey)))!.data);
      must(p.legs.length === 0, "no position left");
      await send(`withdraw ${usd(p.capital)}`, [createAssociatedTokenAccountIdempotentInstruction(t.publicKey, ata(t.publicKey), t.publicKey, mint), L.withdraw(t.publicKey, dex, mint, ata(t.publicKey), p.capital, [])], [t]);
    }
  });
  await step("ETH set aside", async () => {
    const lines = fs.readFileSync(`${DIR}/keeper-eth.log`, "utf8").split("\n").filter(l => /liquidate|price step/.test(l));
    log(lines.length ? `ETH liquidations:\n${lines.slice(-30).join("\n")}` : "ETH never moved enough: no liquidation seen");
    stopKeeper("eth");
  });
  log("END DRILL PASSED");
}
const closeMarket = () => new TransactionInstruction({ programId: L.LEAN_PROGRAM, keys: [meta(btc.market), meta(me.publicKey)], data: Buffer.from([26]) });
main().then(() => process.exit(0), e => { log("END DRILL", String(e?.message ?? e).slice(0, 500)); process.exit(1); });
