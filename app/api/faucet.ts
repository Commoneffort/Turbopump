// Faucet: mints test USDC (and a little SOL, or XNT on X1 testnet, for fees and rent) to a wallet.
// FAUCET_SECRET (FAUCET_SECRET_X1 for X1) holds the faucet keypair (JSON byte array); it is that
// network's test USDC mint authority.
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { networkOf } from "./_config.js";

const USDC = 1_000_000;
const DRIP_USDC = 1_000;
const MAX_HELD_USDC = 5_000;
// The coin drip (0.3 on devnet, 2 XNT on X1) covers opening a trading account (~0.07), and on X1
// one-click trading's key with its fees (OneClick.tsx).

let drips: { to: string; at: number }[] = [];
const PER_MINUTE = 30;

export default async function handler(req: any, res: any) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  let to: PublicKey;
  try {
    to = new PublicKey((typeof req.body === "string" ? JSON.parse(req.body) : req.body).address);
  } catch {
    return res.status(400).json({ error: "invalid address" });
  }
  const net = networkOf(req);
  const DRIP_SOL = net.drip;
  const secret = process.env[net.faucetSecret];
  if (!secret) return res.status(500).json({ error: "faucet not configured" });
  const faucet = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(secret)));
  const conn = new Connection(net.rpc, "confirmed");
  const mint = new PublicKey(net.mint);
  const ata = getAssociatedTokenAddressSync(mint, to);

  // One drip at a time for each wallet, and so many a minute from an instance.
  const now = Date.now();
  drips = drips.filter(d => now - d.at < 60_000);
  if (drips.length >= PER_MINUTE || drips.some(d => d.to === to.toBase58())) return res.status(429).json({ error: "the faucet is busy, or you just used it: try again in a minute" });
  drips.push({ to: to.toBase58(), at: now });
  // (What a wallet holds has to be known: an RPC that does not answer is not an empty wallet.)
  let held: number, sol: number;
  try {
    const [token, wallet] = await conn.getMultipleAccountsInfo([ata, to], "confirmed");
    held = token && token.data.length >= 72 ? Number(token.data.readBigUInt64LE(64)) / USDC : 0;
    sol = (wallet?.lamports ?? 0) / LAMPORTS_PER_SOL;
  } catch { return res.status(502).json({ error: "the RPC did not answer: try again" }); }
  if (held >= MAX_HELD_USDC) return res.status(429).json({ error: `you already hold ${held} test USDC` });

  const tx = new Transaction().add(
    createAssociatedTokenAccountIdempotentInstruction(faucet.publicKey, ata, to, mint),
    createMintToInstruction(mint, ata, faucet.publicKey, BigInt(DRIP_USDC * USDC)),
  );
  const sendSol = sol < net.lowWater;
  if (sendSol) tx.add(SystemProgram.transfer({ fromPubkey: faucet.publicKey, toPubkey: to, lamports: DRIP_SOL * LAMPORTS_PER_SOL }));
  try {
    const sig = await conn.sendTransaction(tx, [faucet]);
    await conn.confirmTransaction(sig, "confirmed");
    return res.status(200).json({ usdc: DRIP_USDC, sol: sendSol ? DRIP_SOL : 0, coin: net.coin, sig });
  } catch (e: any) {
    return res.status(500).json({ error: String(e.message ?? e).replace(/https?:\/\/\S+/g, "the RPC").replace(/api-key=[^&\s"]+/g, "api-key=***") });
  }
}
