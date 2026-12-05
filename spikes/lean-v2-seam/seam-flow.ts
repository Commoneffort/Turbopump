// Stage 0b spike: the Turbopump router <-> percolator-lean v2 seam, on X1 testnet.
// The seam program (seam/src/lib.rs, 4hNu3w…) stands in for the router. Flow:
//   new lean market whose oracle authority is the router's PDA, priced from our live BTC median
//   -> router-owned portfolios (taker + LP) -> deposits -> [median -> mark] + op 11 fill signed by
//   the router on BOTH sides -> close -> withdraw through the router
//   -> op 23 with the router as matcher (EOA taker) -> op 23 with the router as caller AND matcher.
// Run:  cd _spike_lean_v2 && npx tsx seam-flow.ts
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
  sendAndConfirmTransaction, ComputeBudgetProgram,
} from "@solana/web3.js";
import { createMint, createAccount, mintTo, getAccount, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import * as fs from "fs";

const RPC = process.env.RPC ?? "https://rpc.testnet.x1.xyz";
const DIR = "/home/owlx1/percolator/_spike_lean_v2";
const load = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8"))));
const conn = new Connection(RPC, "confirmed");
const payer = load(process.env.HOME + "/.config/solana/admin.json");
const ENGINE = new PublicKey("E3ZM3KmZuW2s6fn4cp9mnv3vKdKxsK9RDYwV2Kmqvwze");
const SEAM = new PublicKey("4hNu3wjnMRp8LBLReFyEzsHq7hKNocyUE3G6RmmkRS6t");
const ROUTER = new PublicKey("DkK9TSMpVXLq26HeqxTXLysXyRKDYHTKU94SLFDWgjw3");
const LP_LABEL = new PublicKey("LPv1111111111111111111111111111111111111111");
const BTC = Buffer.from("e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43", "hex");

const S = 1_000_000n;
const DEX_SIZE = 128, MKT_SIZE = 368, PFL_SIZE = 976;
const MKT_MARK = 80, MKT_LAST_ORACLE = 88, PFL_CAP = 88, PFL_LOCKED = 16, PFL_OWNER = 56;

const u64 = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; };
const meta = (pubkey: PublicKey, w: boolean, s = false) => ({ pubkey, isWritable: w, isSigner: s });
const eng = (keys: any[], data: Buffer) => new TransactionInstruction({ programId: ENGINE, keys, data });
const seam = (keys: any[], data: Buffer) => new TransactionInstruction({ programId: SEAM, keys, data });
const pda = (seeds: Buffer[], prog = SEAM) => PublicKey.findProgramAddressSync(seeds, prog)[0];
const ownerPda = (who: PublicKey) => pda([Buffer.from("owner"), who.toBuffer()]);
const pflPda = (who: PublicKey) => pda([Buffer.from("pfl"), who.toBuffer()]);
const ORACLE = pda([Buffer.from("oracle")]), CTX = pda([Buffer.from("mctx")]);
const REPORT = pda([Buffer.from("report"), BTC], ROUTER);

const cu: Record<string, number> = {};
const out: Record<string, any> = {};
let lastTxSlot = 0;

async function send(label: string, ixs: TransactionInstruction[], signers: Keypair[] = []) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ...ixs);
  const sig = await sendAndConfirmTransaction(conn, tx, [payer, ...signers], { commitment: "confirmed" });
  const t = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  cu[label] = t?.meta?.computeUnitsConsumed ?? -1;
  if (t?.slot) lastTxSlot = Math.max(lastTxSlot, t.slot);
  console.log(`  ok ${label.padEnd(34)} cu=${String(cu[label]).padStart(6)}  ${sig.slice(0, 20)}…`);
  return { sig, logs: t?.meta?.logMessages ?? [] };
}
async function rd(pk: PublicKey, off: number) {
  for (let i = 0; ; i++) {
    try {
      const a = await conn.getAccountInfo(pk, { commitment: "confirmed", minContextSlot: lastTxSlot });
      return a!.data.readBigUInt64LE(off);
    } catch (e: any) { if (i < 40 && /context slot/i.test(String(e?.message ?? e))) { await new Promise(r => setTimeout(r, 200)); continue; } throw e; }
  }
}
async function cap(pfl: PublicKey) { return (await rd(pfl, PFL_CAP)) + (await rd(pfl, PFL_LOCKED)); }

// ---- the router's median (AggregatePrice, tag 45, anyone): set, every seat's submission, tally.
async function seats(): Promise<number[]> {
  const set = await conn.getAccountInfo(pda([Buffer.from("reporter_set")], ROUTER));
  const d = set!.data; const res: number[] = [];
  for (let i = 0; i < 8; i++) if (!d.subarray(8 + 32 * i, 40 + 32 * i).equals(Buffer.alloc(32))) res.push(i);
  return res;
}
let SEATS: number[] = [];
const aggregateIx = () => new TransactionInstruction({ programId: ROUTER, keys: [
  meta(payer.publicKey, true, true), meta(REPORT, true), meta(SystemProgram.programId, false),
  meta(pda([Buffer.from("reporter_set")], ROUTER), false),
  ...SEATS.map(i => meta(pda([Buffer.from("submission"), BTC, Buffer.from([i])], ROUTER), false)),
  meta(pda([Buffer.from("tally"), BTC], ROUTER), true),
], data: Buffer.concat([Buffer.from([45]), BTC]) });
const pushIx = (mkt: PublicKey) => seam([meta(mkt, true), meta(ORACLE, false), meta(REPORT, false), meta(ENGINE, false)], Buffer.from([1]));

// median -> mark -> action, in one transaction; retried on "same slot" (engine 0x7e) and on a
// median that could not be formed this slot.
async function priced(label: string, mkt: PublicKey, ixs: TransactionInstruction[], signers: Keypair[] = []) {
  for (let i = 0; ; i++) {
    const last = await rd(mkt, MKT_LAST_ORACLE);
    while (BigInt(await conn.getSlot("processed")) <= last + 1n) await new Promise(r => setTimeout(r, 150));
    try { return await send(label, [aggregateIx(), pushIx(mkt), ...ixs], signers); }
    catch (e: any) {
      const m = String(e?.message ?? e);
      if (i < 12 && /0x7e|custom program error: 0x5[0-9a-f]{3}\b/.test(m)) { console.log(`  .. ${label}: retry (${m.match(/0x[0-9a-f]+/)?.[0]})`); await new Promise(r => setTimeout(r, 500)); continue; }
      throw e;
    }
  }
}

async function main() {
  console.log(`engine ${ENGINE.toBase58()}  seam ${SEAM.toBase58()}  router ${ROUTER.toBase58()}`);
  SEATS = await seats();
  const rep = (await conn.getAccountInfo(REPORT))!.data;
  const median = rep.readBigUInt64LE(40);
  console.log(`  BTC median now ${Number(median) / 1e6} (slot ${rep.readBigUInt64LE(72)}), seats ${SEATS.join(",")}`);
  const tokRent = [BigInt(await conn.getMinimumBalanceForRentExemption(165)), 2_039_280n].reduce((a, b) => (a > b ? a : b));

  // ---- dex + market (oracle authority = the router's PDA: no human key can move this price)
  const mint = await createMint(conn, payer, payer.publicKey, null, 6, Keypair.generate(), { commitment: "confirmed" });
  const alloc = async (size: number, label: string) => {
    const kp = Keypair.generate();
    await send(label, [SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: kp.publicKey,
      lamports: await conn.getMinimumBalanceForRentExemption(size), space: size, programId: ENGINE })], [kp]);
    return kp.publicKey;
  };
  const dex = await alloc(DEX_SIZE, `alloc dex`);
  const [vault, bump] = PublicKey.findProgramAddressSync([Buffer.from("dvlt"), dex.toBuffer()], ENGINE);
  await send("InitDex (op0)", [eng([meta(dex, true), meta(payer.publicKey, true, true), meta(mint, false), meta(vault, true),
    meta(TOKEN_PROGRAM_ID, false), meta(SystemProgram.programId, false)], Buffer.concat([Buffer.from([0, bump, 6, 0]), u64(tokRent)]))]);
  const im = 1000n, mm = 500n, liq = 100n; let mv = 400n;
  for (;;) {
    const k5 = 5n * mv + (12n * mv * mv + 9999n) / 10000n;
    const lp5 = liq + (liq * k5 + 9999n) / 10000n;
    if ((k5 + lp5 <= mm && mm + mv <= im) || mv <= 1n) break; mv--;
  }
  const mkt = await alloc(MKT_SIZE, "alloc market");
  await send("CreateMarket (op2), oracle=router", [eng([meta(dex, true), meta(mkt, true), meta(mint, false),
    meta(ORACLE, false), meta(payer.publicKey, false, true)],
    Buffer.concat([Buffer.from([2]), u64(median), u64(im), u64(mm), u64(liq), u64(10n), u64(mv), u64(1_000n * S), u64(10n), u64(50n), u64(1n)]))]);
  console.log(`  market ${mkt.toBase58()} at ${Number(median) / 1e6}, maxMoveBps ${mv}`);

  // ---- router-owned portfolios: a trader (alice) and the LP (the vault's side)
  const alice = Keypair.generate();
  const initPfl = (who: PublicKey, lp: boolean, signer?: Keypair) => send(`router InitPortfolio ${lp ? "LP" : "alice"}`, [seam([
    meta(payer.publicKey, true, true), meta(who, false, !lp), meta(pflPda(who), true), meta(ownerPda(who), false),
    meta(dex, true), meta(ENGINE, false), meta(SystemProgram.programId, false)], Buffer.from([0, lp ? 1 : 0]))], signer ? [signer] : []);
  await initPfl(alice.publicKey, false, alice);
  await initPfl(LP_LABEL, true);
  const aPfl = pflPda(alice.publicKey), lPfl = pflPda(LP_LABEL);
  const own = (await conn.getAccountInfo(aPfl, { minContextSlot: lastTxSlot }))!.data.subarray(PFL_OWNER, PFL_OWNER + 32);
  out.aliceOwnerIsRouterPda = new PublicKey(own).equals(ownerPda(alice.publicKey));
  console.log(`  alice's engine portfolio owner = router PDA: ${out.aliceOwnerIsRouterPda}`);

  // deposits (op 6 is permissionless: the token owner signs, the portfolio can be anyone's)
  const aTok = await createAccount(conn, payer, mint, alice.publicKey, Keypair.generate(), { commitment: "confirmed" });
  const pTok = await createAccount(conn, payer, mint, payer.publicKey, Keypair.generate(), { commitment: "confirmed" });
  await mintTo(conn, payer, mint, aTok, payer, 1_000n * S, [], { commitment: "confirmed" });
  await mintTo(conn, payer, mint, pTok, payer, 100_000n * S, [], { commitment: "confirmed" });
  const depIx = (pfl: PublicKey, auth: PublicKey, tok: PublicKey, amt: bigint) => eng([meta(dex, true), meta(pfl, true),
    meta(auth, false, true), meta(tok, true), meta(mint, false), meta(vault, true), meta(TOKEN_PROGRAM_ID, false)], Buffer.concat([Buffer.from([6]), u64(amt)]));
  await send("Deposit alice 1,000 (op6)", [depIx(aPfl, alice.publicKey, aTok, 1_000n * S)], [alice]);
  await send("Deposit LP 50,000 (op6)", [depIx(lPfl, payer.publicKey, pTok, 50_000n * S)]);

  // ---- op 11 through the router: median -> mark, then the fill signed by the router on both sides
  const qty = 10_000n; // 0.01 BTC
  const fillIx = (takerLong: boolean, mode: number) => seam([meta(alice.publicKey, false, true), meta(dex, true), meta(mkt, true),
    meta(aPfl, true), meta(ownerPda(alice.publicKey), false), meta(lPfl, true), meta(ownerPda(LP_LABEL), false), meta(ENGINE, false)],
    Buffer.concat([Buffer.from([3, takerLong ? 1 : 0, mode]), u64(qty)]));
  const capA0 = await cap(aPfl);
  await priced("median+mark+op11 open (router fill)", mkt, [fillIx(true, 0)], [alice]);
  const openMark = await rd(mkt, MKT_MARK);
  await priced("median+mark+op11 close (router fill)", mkt, [fillIx(true, 1)], [alice]);
  const closeMark = await rd(mkt, MKT_MARK);
  for (const [n, p] of [["alice", aPfl], ["LP", lPfl]] as const) {
    try { await send(`RefreshLeg ${n} (op10)`, [eng([meta(dex, true), meta(mkt, true), meta(p, true)], Buffer.from([10, 0]))]); }
    catch { console.log(`  .. RefreshLeg ${n}: nothing to refresh`); }
  }
  const capA1 = await cap(aPfl);
  out.op11 = { openMark: Number(openMark) / 1e6, closeMark: Number(closeMark) / 1e6, aliceCapBefore: Number(capA0) / 1e6, aliceCapAfter: Number(capA1) / 1e6 };
  console.log(`  alice: opened at ${Number(openMark) / 1e6}, closed at ${Number(closeMark) / 1e6}; capital ${Number(capA0) / 1e6} -> ${Number(capA1) / 1e6}`);

  // ---- withdraw through the router (op 7 signed by the router's owner PDA, to alice's wallet)
  const before = (await getAccount(conn, aTok, "confirmed")).amount;
  await send("router Withdraw alice (op7)", [seam([meta(alice.publicKey, false, true), meta(dex, true), meta(aPfl, true),
    meta(ownerPda(alice.publicKey), false), meta(aTok, true), meta(mint, false), meta(vault, true), meta(TOKEN_PROGRAM_ID, false),
    meta(ENGINE, false)], Buffer.concat([Buffer.from([4]), u64(capA1)]))], [alice]);
  while ((await conn.getSlot("confirmed")) < lastTxSlot) await new Promise(r => setTimeout(r, 200));
  const after = (await getAccount(conn, aTok, "confirmed")).amount;
  out.withdrawn = Number(after - before) / 1e6;
  out.withdrawOk = after - before === capA1;
  console.log(`  alice wallet +${out.withdrawn} (all of her capital: ${out.withdrawOk})`);

  // ---- op 23 with the router as MATCHER, taker = bob signing himself (EOA-owned portfolio)
  await send("router InitMatcherCtx", [seam([meta(payer.publicKey, true, true), meta(CTX, true), meta(SystemProgram.programId, false)], Buffer.from([6]))]);
  await send("router BindLpMatcher (op22)", [seam([meta(lPfl, true), meta(ownerPda(LP_LABEL), false), meta(CTX, false), meta(ENGINE, false)], Buffer.from([7]))]);
  const bob = Keypair.generate();
  const bPfl = await alloc(PFL_SIZE, "alloc bob portfolio");
  await send("InitPortfolio bob, EOA (op5)", [eng([meta(dex, true), meta(bPfl, true), meta(bob.publicKey, false, true)], Buffer.from([5]))], [bob]);
  const bTok = await createAccount(conn, payer, mint, bob.publicKey, Keypair.generate(), { commitment: "confirmed" });
  await mintTo(conn, payer, mint, bTok, payer, 1_000n * S, [], { commitment: "confirmed" });
  await send("Deposit bob 1,000 (op6)", [depIx(bPfl, bob.publicKey, bTok, 1_000n * S)], [bob]);
  const op23 = (mode: number, long: boolean) => eng([meta(dex, true), meta(bPfl, true), meta(bob.publicKey, false, true), meta(lPfl, true),
    meta(SEAM, false), meta(CTX, true), meta(mkt, true)], Buffer.concat([Buffer.from([23, 1, mode, long ? 1 : 0]), u64(qty), u64(0n)]));
  try {
    await priced("median+mark+op23 open (router=matcher)", mkt, [op23(0, true)], [bob]);
    await priced("median+mark+op23 close (router=matcher)", mkt, [op23(1, true)], [bob]);
    out.op23RouterAsMatcher = "works";
  } catch (e: any) { out.op23RouterAsMatcher = `FAILED: ${String(e?.message ?? e).slice(0, 200)}`; console.log(`  op23 router-as-matcher: ${out.op23RouterAsMatcher}`); }

  // ---- op 23 with the router as CALLER and MATCHER (router-owned taker = alice)
  try {
    await priced("median+mark+op23 via router (probe)", mkt, [seam([meta(alice.publicKey, false, true), meta(dex, true), meta(aPfl, true),
      meta(ownerPda(alice.publicKey), false), meta(lPfl, true), meta(SEAM, false), meta(CTX, true), meta(mkt, true), meta(ENGINE, false)],
      Buffer.concat([Buffer.from([5, 1]), u64(qty)]))], [alice]);
    out.op23RouterCallerAndMatcher = "works";
  } catch (e: any) {
    const logs: string[] = e?.logs ?? [];
    const why = logs.find(l => /reentran/i.test(l)) ?? String(e?.message ?? e).slice(0, 200);
    out.op23RouterCallerAndMatcher = `refused: ${why}`;
    console.log(`  op23 router-as-caller-and-matcher: ${out.op23RouterCallerAndMatcher}`);
  }

  out.cu = cu;
  out.accounts = { dex: dex.toBase58(), market: mkt.toBase58(), mint: mint.toBase58(), alicePfl: aPfl.toBase58(), lpPfl: lPfl.toBase58(), bobPfl: bPfl.toBase58() };
  fs.writeFileSync(`${DIR}/seam-flow.result.json`, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}
main().catch(e => { console.error(e?.logs ?? e); console.error(e); process.exit(1); });
