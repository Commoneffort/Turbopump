// Upgrades a program from a filled buffer with the upgradeable loader's own Upgrade instruction,
// sent as a plain transaction (simulated first): the validators judge the binary, not the CLI.
// solana-cli 3.0 cannot read sBPF v3 files and refuses them before sending, while Solana devnet now
// takes new uploads only as v3 (2026-12-06). Used by deploy/upgrade-program.sh for devnet.
//
//   PAYER=<deploy wallet> RPC=... npx tsx scripts/upgrade-raw.ts <buffer> <program id> <upgrade authority keypair>
import fs from "fs";
import { Connection, Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY, Transaction, TransactionInstruction } from "@solana/web3.js";

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const load = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8"))));
const conn = new Connection(process.env.RPC!, "confirmed");
const payer = load(process.env.PAYER!);
const [bufferArg, programArg, authorityPath] = process.argv.slice(2);
const buffer = new PublicKey(bufferArg), program = new PublicKey(programArg), authority = load(authorityPath);
const programData = PublicKey.findProgramAddressSync([program.toBuffer()], LOADER)[0];
const upgrade = new TransactionInstruction({
  programId: LOADER,
  data: Buffer.from([3, 0, 0, 0]), // Upgrade
  keys: [
    { pubkey: programData, isSigner: false, isWritable: true },
    { pubkey: program, isSigner: false, isWritable: true },
    { pubkey: buffer, isSigner: false, isWritable: true },
    { pubkey: payer.publicKey, isSigner: false, isWritable: true }, // the buffer's rent comes back here
    { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
    { pubkey: authority.publicKey, isSigner: true, isWritable: false },
  ],
});
const tx = new Transaction().add(upgrade);
tx.feePayer = payer.publicKey;
const signers = authority.publicKey.equals(payer.publicKey) ? [payer] : [payer, authority];
const sim = await conn.simulateTransaction(tx, signers);
if (sim.value.err) {
  console.log("upgrade refused in simulation:", JSON.stringify(sim.value.err), (sim.value.logs ?? []).slice(-3).join(" | "));
  process.exit(1);
}
const sig = await conn.sendTransaction(tx, signers);
await conn.confirmTransaction(sig, "confirmed");
console.log("upgraded", program.toBase58(), sig);
