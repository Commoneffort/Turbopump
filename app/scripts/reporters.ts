// The reporter set: who may post prices, and the reporters' own votes on changing it (router
// `reporters`). Every change needs more than half of the seated reporters (and at least the price
// quorum), then waits 7 days; anyone can then apply it.
//
//   NETWORK=x1-testnet npx tsx scripts/reporters.ts status
//   ... init                                   create the set from the build's starting list (anyone, once)
//   ... propose-add <pubkey> [seat]            seat a new reporter (first empty seat by default)
//   ... propose-remove <seat>
//   ... propose-quorum <n>                     must stay above half of the seated and at most their number
//   ... vote <nonce>
//   ... execute <nonce>                        anyone, after approval + 7 days
//   ... close <nonce>                          anyone, a proposal that can no longer apply
//   ... remove-silent <seat>                   anyone, a reporter with no BTC price for about a day
//   env: REPORTER_KEY (the signing reporter; default ../keys/witness-keypair.json), RPC
import fs from "fs";
import bs58 from "bs58";
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import * as C from "../src/chain";

const conn = new Connection(process.env.RPC ?? C.RPC_URL, "confirmed");
const keyPath = process.env.REPORTER_KEY ?? "../keys/witness-keypair.json";
const signer = () => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(keyPath, "utf8"))));
const [cmd, a1, a2] = process.argv.slice(2);

async function send(ix: TransactionInstruction, kp: Keypair) {
  const sig = await conn.sendTransaction(new Transaction().add(ix), [kp]);
  await conn.confirmTransaction(sig, "confirmed");
  console.log("ok", sig);
}

async function proposals() {
  const magic = bs58.encode(Buffer.from("PRRPTPRP"));
  const accs = await conn.getProgramAccounts(C.ROUTER, { filters: [{ dataSize: 112 }, { memcmp: { offset: 0, bytes: magic } }] });
  return accs.map(a => ({ address: a.pubkey, ...C.decodeReporterProposal(new Uint8Array(a.account.data)) }));
}

const KIND = ["", "seat", "remove", "quorum"];
const set = await C.loadReporterSet(conn, 0);
const seated = C.reporterSlots();
const needed = Math.max(Math.floor(seated.length / 2) + 1, set.quorum);

switch (cmd ?? "status") {
  case "status": {
    console.log(set.onChain ? `reporter set v${set.version}` : "reporter set NOT CREATED (run: init); the build's starting list:");
    console.log(`quorum ${set.quorum} of ${seated.length} seated; a change needs ${needed} votes, then waits 7 days`);
    for (const i of seated) console.log(`  seat ${i}: ${set.keys[i].toBase58()}`);
    const now = Math.floor(Date.now() / 1000);
    for (const p of await proposals()) {
      const what = p.kind === 1 ? `seat ${p.key.toBase58()} in ${p.seat}` : p.kind === 2 ? `remove seat ${p.seat}` : `quorum ${p.quorum}`;
      const votes = seated.filter(i => p.votes & (1 << i)).length;
      const state = p.version !== set.version ? "STALE (set changed; close it)"
        : p.approved ? (now >= p.approved + C.REPORTER_TIMELOCK_SECS ? "READY: execute" : `approved, applies in ${((p.approved + C.REPORTER_TIMELOCK_SECS - now) / 3600).toFixed(1)} h`)
        : `${votes}/${needed} votes`;
      console.log(`  proposal ${p.nonce}: ${KIND[p.kind]} — ${what} — ${state}`);
    }
    break;
  }
  case "init": await send(C.initReporterSet(signer().publicKey), signer()); break;
  case "propose-add": case "propose-remove": case "propose-quorum": {
    const kp = signer();
    const nonce = BigInt(Date.now());
    let ix: TransactionInstruction;
    if (cmd === "propose-add") {
      const seat = a2 !== undefined ? Number(a2) : set.keys.findIndex(k => k.equals(PublicKey.default));
      ix = C.proposeReporterChange(kp.publicKey, nonce, 1, seat, 0, new PublicKey(a1));
    } else if (cmd === "propose-remove") ix = C.proposeReporterChange(kp.publicKey, nonce, 2, Number(a1), 0);
    else ix = C.proposeReporterChange(kp.publicKey, nonce, 3, 0, Number(a1));
    await send(ix, kp);
    console.log(`proposal ${nonce}: ask the other reporters to run "vote ${nonce}"`);
    break;
  }
  case "vote": await send(C.voteReporterChange(signer().publicKey, BigInt(a1)), signer()); break;
  case "execute": case "close": {
    const p = (await proposals()).find(x => x.nonce === BigInt(a1));
    if (!p) throw new Error(`no proposal ${a1}`);
    const kp = signer();
    await send((cmd === "execute" ? C.executeReporterChange : C.closeReporterProposal)(kp.publicKey, BigInt(a1), p.proposer), kp);
    break;
  }
  case "remove-silent": await send(C.removeSilentReporter(signer().publicKey, Number(a1)), signer()); break;
  default: console.log("unknown command; see the top of scripts/reporters.ts");
}
