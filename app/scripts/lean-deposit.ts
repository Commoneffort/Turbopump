// Deposits the deploy wallet's test USDC into lean vaults, so they have room for traders, and
// claims the shares once the epoch has settled (the keeper settles it).
//
//   NETWORK=x1-testnet RPC=... KEYPAIR=... DEPOSIT=BTC:2000,ETH:600 npx tsx scripts/lean-deposit.ts
//   ... CLAIM=BTC,ETH npx tsx scripts/lean-deposit.ts
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { Connection, Keypair, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as C from "../src/chain";
import * as L from "../src/lean";
import { sendRetry } from "./lean-drill-send";

const NETWORK = process.env.NETWORK ?? "x1-testnet";
const cfg = JSON.parse(fs.readFileSync(`${path.dirname(fileURLToPath(import.meta.url))}/../../deploy/${NETWORK}.lean.json`, "utf8"));
const conn = new Connection(process.env.RPC ?? C.RPC_URL, "confirmed");
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.env.KEYPAIR ?? `${process.env.HOME}/.config/solana/percolator-x1/deployer.json`, "utf8"))));
const mint = new PublicKey(cfg.mint), me = payer.publicKey;
const keysOf = (sym: string) => {
  const v = cfg.vaults.find((x: any) => x.symbol === sym);
  if (!v) throw new Error(`no lean vault for ${sym}`);
  return L.leanVaultKeys(new PublicKey(cfg.dex), v.feed, new PublicKey(v.market));
};
const meta = (pubkey: PublicKey, isWritable = true, isSigner = false) => ({ pubkey, isWritable, isSigner });

for (const part of (process.env.DEPOSIT ?? "").split(",").filter(Boolean)) {
  const [sym, usdc] = part.split(":"), k = keysOf(sym);
  const data = Buffer.alloc(9);
  data.writeUInt8(L.V_REQUEST_DEPOSIT, 0);
  data.writeBigUInt64LE(BigInt(Math.round(Number(usdc) * 1e6)), 1);
  const { sig } = await sendRetry(conn, `deposit ${sym}`, [new TransactionInstruction({
    programId: L.VAULT_PROGRAM, data,
    keys: [meta(me, true, true), meta(k.vault), meta(L.ticketAddress(k.vault, me)), meta(getAssociatedTokenAddressSync(mint, me)), meta(k.buffer), meta(TOKEN_PROGRAM_ID, false), meta(SystemProgram.programId, false)],
  })], [payer]);
  console.log(`deposit ${usdc} USDC into ${sym}: ${sig}`);
}
for (const sym of (process.env.CLAIM ?? "").split(",").filter(Boolean)) {
  const k = keysOf(sym);
  const [va, t] = await conn.getMultipleAccountsInfo([k.vault, L.ticketAddress(k.vault, me)]);
  if (!t) { console.log(`${sym}: nothing to claim`); continue; }
  const v = C.decodeVault(k.vault, va!.data), epoch = C.decodeTicket(t.data).epoch;
  if (epoch >= v.epoch) { console.log(`${sym}: the epoch has not settled yet`); continue; }
  const { sig } = await sendRetry(conn, `claim ${sym}`,
    [createAssociatedTokenAccountIdempotentInstruction(me, getAssociatedTokenAddressSync(v.shareMint, me), me, v.shareMint), C.claim(v, me, epoch)], [payer]);
  console.log(`claimed ${sym}: ${sig}`);
}
