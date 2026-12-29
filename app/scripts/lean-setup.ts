// Sets up lean v2 trading on a network (Stage 1, Milestone 5): the lean dex for the network's test
// USDC (once), then for each feed asked a lean vault (its lean market priced at the reporters'
// current median), its work pool and its router book, and a seed deposit from the deploy wallet.
// Writes deploy/<network>.lean.json for the keeper and the page. Idempotent: what exists is kept.
//
// BUFFER_USDC: tops each market's bad-debt buffer up to that much from the deploy wallet (a loss
// that empties the buffer winds the market down; harvests keep it funded after that).
//
//   NETWORK=x1-testnet RPC=... KEYPAIR=... FEEDS=BTC SEED_USDC=400 BUFFER_USDC=50 npx tsx scripts/lean-setup.ts
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as C from "../src/chain";
import * as L from "../src/lean";
import { medianMaker } from "./lean-post";

const NETWORK = process.env.NETWORK ?? "x1-testnet";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG = process.env.LEAN_CONFIG ?? `${HERE}/../../deploy/${NETWORK}.lean.json`;
const conn = new Connection(process.env.RPC ?? C.RPC_URL, "confirmed");
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(
  process.env.KEYPAIR ?? `${process.env.HOME}/.config/solana/percolator-x1/deployer.json`, "utf8"))));
/** LEAN_MINT: a throwaway dex on another coin (scripts/lean-end-drill.ts), with a LEAN_CONFIG of its own. */
const mint = process.env.LEAN_MINT ? new PublicKey(process.env.LEAN_MINT) : C.MINT;
const SYMBOLS = (process.env.FEEDS ?? "BTC").split(",").map(s => s.trim());
const SEED = BigInt(Math.round(Number(process.env.SEED_USDC ?? 0) * 1e6));
const BUFFER = BigInt(Math.round(Number(process.env.BUFFER_USDC ?? 0) * 1e6));

async function send(label: string, ixs: TransactionInstruction[], signers: Keypair[] = []) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ...ixs);
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  tx.sign(payer, ...signers);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  // (A confirmed transaction can still have failed: on 2026-12-28 that left a market that was never
  // made in the config.)
  const { value } = await conn.confirmTransaction(sig, "confirmed");
  if (value.err) throw new Error(`${label} failed on chain: ${JSON.stringify(value.err)}`);
  console.log(`${label}: ${sig}`);
  return sig;
}

async function engineAccount(space: number) {
  const k = Keypair.generate();
  const lamports = await conn.getMinimumBalanceForRentExemption(space);
  return { k, ix: SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: k.publicKey, lamports, space, programId: L.LEAN_PROGRAM }) };
}

const { median, signersFor } = medianMaker(conn, payer);

async function main() {
  const cfg = fs.existsSync(CONFIG) ? JSON.parse(fs.readFileSync(CONFIG, "utf8")) : { network: NETWORK, mint: mint.toBase58(), vaults: [] };
  const save = () => fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 2) + "\n");
  console.log(`lean setup on ${NETWORK} by ${payer.publicKey.toBase58()} (${(await conn.getBalance(payer.publicKey)) / 1e9} coin)`);

  // 1. The dex (one per collateral mint).
  if (!cfg.dex) {
    const { k, ix } = await engineAccount(L.DEX_LEN);
    const init = new TransactionInstruction({
      programId: L.LEAN_PROGRAM,
      keys: [
        { pubkey: k.publicKey, isSigner: true, isWritable: true },
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: L.dexVault(k.publicKey), isSigner: false, isWritable: true },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: Buffer.from([0, 0]), // InitDex; a mint with a freeze authority is refused
    });
    await send("InitDex", [ix, init], [k]);
    cfg.dex = k.publicKey.toBase58();
    save();
  }
  const dex = new PublicKey(cfg.dex);

  // 2. A vault per feed.
  for (const sym of SYMBOLS) {
    const feed = C.FEEDS.find((f: any) => f.symbol === sym);
    if (!feed) throw new Error(`no feed ${sym}`);
    let entry = cfg.vaults.find((v: any) => v.feed === feed.id);
    const vaultKey = L.leanVaultAddress(dex, feed.id);
    if (!(await conn.getAccountInfo(vaultKey))) {
      // The opening reads the reporters' median, which must be at most 10 slots old: aggregated in
      // the same transaction (retried when too few reporters posted in the last 2 slots).
      for (let attempt = 0; ; attempt++) {
        const { k: mk, ix } = await engineAccount(L.MARKET_LEN);
        const keys = L.leanVaultKeys(dex, feed.id, mk.publicKey);
        try {
          // (LEAN_POST_KEY: our own reporter post first, where reporters do not post all the time.)
          // (With our post the three do not fit one transaction: the median first, then the opening
          // within its 10 slots.)
          const med = await median(feed.id);
          const extra = signersFor(med);
          if (extra.length) {
            await send(`median ${sym} (own post)`, med, extra);
            await send(`OpenLeanVault ${sym}`, [ix, L.openLeanVault(payer.publicKey, keys, mint)], [mk]);
          } else {
            await send(`OpenLeanVault ${sym}`, [ix, ...med, L.openLeanVault(payer.publicKey, keys, mint)], [mk]);
          }
          entry = { symbol: sym, feed: feed.id, market: mk.publicKey.toBase58(), vault: vaultKey.toBase58() };
          cfg.vaults.push(entry);
          save();
          break;
        } catch (e: any) {
          if (attempt >= 5) throw e;
          console.log(`  retry (${String(e?.message ?? e).match(/custom program error: 0x[0-9a-f]+/)?.[0] ?? "error"})`);
          await new Promise(r => setTimeout(r, 1500));
        }
      }
    }
    const keys = L.leanVaultKeys(dex, feed.id, new PublicKey(entry.market));
    if (!(await conn.getAccountInfo(keys.pool))) await send(`OpenWorkPool ${sym}`, [L.openWorkPool(payer.publicKey, keys)]);
    if (!(await conn.getAccountInfo(keys.book))) await send(`OpenBook ${sym}`, [L.openBook(payer.publicKey, keys)]);
    // The market's first price (the engine takes none in the slot it is created in).
    if (L.decodeMarket((await conn.getAccountInfo(keys.market))!.data).mark === 0n) {
      for (let attempt = 0; ; attempt++) {
        try { const med = await median(feed.id); await send(`first price ${sym}`, [...med, L.heartbeat(keys)], signersFor(med)); break; }
        catch (e: any) { if (attempt >= 8) throw e; await new Promise(r => setTimeout(r, 1500)); }
      }
    }
    if (BUFFER > 0n) {
      const have = L.decodeMarket((await conn.getAccountInfo(keys.market))!.data).buffer;
      if (have < BUFFER) await send(`buffer ${sym} +${Number(BUFFER - have) / 1e6} USDC`,
        [L.engineDepositBuffer(dex, mint, keys.market, payer.publicKey, getAssociatedTokenAddressSync(mint, payer.publicKey), BUFFER - have)]);
    }
    if (SEED > 0n) {
      const src = getAssociatedTokenAddressSync(mint, payer.publicKey);
      const data = Buffer.alloc(9);
      data.writeUInt8(L.V_REQUEST_DEPOSIT, 0);
      data.writeBigUInt64LE(SEED, 1);
      await send(`seed deposit ${sym} ${Number(SEED) / 1e6} USDC`, [new TransactionInstruction({
        programId: L.VAULT_PROGRAM,
        keys: [
          { pubkey: payer.publicKey, isSigner: true, isWritable: true },
          { pubkey: keys.vault, isSigner: false, isWritable: true },
          { pubkey: L.ticketAddress(keys.vault, payer.publicKey), isSigner: false, isWritable: true },
          { pubkey: src, isSigner: false, isWritable: true },
          { pubkey: keys.buffer, isSigner: false, isWritable: true },
          { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
        data,
      })]);
    }
  }
  console.log(JSON.stringify(cfg, null, 2));
}
main().catch(e => { console.error(e); process.exit(1); });
