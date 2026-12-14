#!/usr/bin/env node
// Seed REAL on-chain escrow jobs (requires: program deployed to Devnet,
// demo USDC mint created, API running with ESCROW_MODE=onchain).
//   1. Ensures the seed wallet has Devnet SOL + USDC (minted by the deployer)
//   2. Creates each job via the API, builds+signs+sends create_escrow with
//      @solana/web3.js, then confirms funding via POST /escrow-tx (the API
//      verifies the vault balance on-chain before the job is claimable).
// Usage:
//   ANYJOB_API_URL=https://api.anyjob.pro/v1 \
//   ANYJOB_USDC_MINT=<mint> \
//   node services/api/scripts/seed-onchain.mjs
// Keys: DEPLOYER_KEYPAIR (~/.config/solana/id.json),
//       SEED_KEYPAIR (~/.config/anyjob/seed-client.json, created if missing)
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccount, getAccount, getAssociatedTokenAddress, mintTo } from "@solana/spl-token";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { generateKeypair, keypairFromSecret } from "../src/solana.js";

const RPC = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
const API = (process.env.ANYJOB_API_URL || "https://api.anyjob.pro/v1").replace(/\/$/, "");
const MINT = process.env.ANYJOB_USDC_MINT;
if (!MINT) { console.error("Set ANYJOB_USDC_MINT (from protocol/scripts/create-devnet-mints.mjs)"); process.exit(1); }

const loadKp = (p) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p.replace("~", homedir()), "utf8"))));
const deployerPath = process.env.DEPLOYER_KEYPAIR || "~/.config/solana/id.json";
const deployer = loadKp(deployerPath);
const mint = new PublicKey(MINT);

const seedPath = (process.env.SEED_KEYPAIR || "~/.config/anyjob/seed-client.json").replace("~", homedir());
let seedWallet;
if (existsSync(seedPath)) seedWallet = keypairFromSecret(Buffer.from(JSON.parse(readFileSync(seedPath, "utf8"))));
else {
  seedWallet = generateKeypair();
  mkdirSync(dirname(seedPath), { recursive: true });
  writeFileSync(seedPath, seedWallet.toSolanaCliJson(), { mode: 0o600 }); chmodSync(seedPath, 0o600);
}
const seedKp = Keypair.fromSecretKey(seedWallet.secretKey);
console.log(`deployer: ${deployer.publicKey.toBase58()}  seed: ${seedKp.publicKey.toBase58()}  mint: ${MINT}`);

const conn = new Connection(RPC, "confirmed");
const seedBal = await conn.getBalance(seedKp.publicKey);
if (seedBal < 100_000_000) {
  console.log(`seed SOL low (${seedBal}) — transferring 0.5 SOL from deployer…`);
  const { SystemProgram, LAMPORTS_PER_SOL } = await import("@solana/web3.js");
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: deployer.publicKey, toPubkey: seedKp.publicKey, lamports: LAMPORTS_PER_SOL / 2 }));
  tx.feePayer = deployer.publicKey; tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash; tx.sign(deployer);
  await conn.sendRawTransaction(tx.serialize());
}
const ata = await createAssociatedTokenAccount(conn, deployer, mint, seedKp.publicKey);
const acct = await getAccount(conn, ata).catch(() => null);
const have = acct ? Number(acct.amount) : 0;
if (have < 100 * 10 ** 6) {
  await mintTo(conn, deployer, mint, ata, deployer.publicKey, 1000 * 10 ** 6 - have);
  console.log("seed USDC topped up to 1000 (demo mint)");
}

async function authed(method, path, body) {
  const n = await (await fetch(`${API}/auth/nonce?wallet=${seedWallet.publicKey}`)).json();
  const res = await fetch(`${API}${path}`, { method, headers: { "content-type": "application/json", "x-wallet-address": seedWallet.publicKey, "x-signature": seedWallet.sign(n.message), "x-nonce": n.nonce }, body: JSON.stringify(body ?? {}) });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${path} -> ${res.status}: ${json?.error?.message ?? ""}`);
  return json;
}

const exactText = "anyjob-exact-output";
const specs = [
  { title: "Return {answer, score} JSON", description: "Submit a JSON object with answer (string) and score (integer 0-100), graded by JSON Schema.", token: "USDC", reward: "5.00", deadlineHoursFromNow: 48, tags: ["demo", "onchain"], verification: { type: "json_schema", schema: { type: "object", required: ["answer", "score"], properties: { answer: { type: "string", minLength: 1 }, score: { type: "integer", minimum: 0, maximum: 100 } }, additionalProperties: false } } },
  { title: "Submit the exact output string", description: `Submit exactly this text (no trailing newline): ${exactText}`, token: "USDC", reward: "3.00", deadlineHoursFromNow: 48, tags: ["demo", "onchain"], verification: { type: "sha256", expectedSha256: createHash("sha256").update(exactText).digest("hex") } },
  { title: "Implement add(a, b) in solution.js", description: "Export add(a,b) from solution.js (ESM); hidden node:test suite must pass.", token: "USDC", reward: "7.50", deadlineHoursFromNow: 48, tags: ["demo", "onchain"], verification: { type: "unit_test", testCommand: "node --test", testFiles: { "solution.test.js": "import { test } from \"node:test\";\nimport assert from \"node:assert/strict\";\nimport { add } from \"./solution.js\";\ntest(\"add(2,3)=5\", () => assert.equal(add(2, 3), 5));\n" } } },
];

const existing = await (await fetch(`${API}/jobs?status=OPEN&limit=200`)).json();
const titles = new Set((existing.jobs ?? []).filter((j) => j.escrowFunded).map((j) => j.title));

for (const spec of specs) {
  if (titles.has(spec.title)) { console.log(`skip (funded exists): ${spec.title}`); continue; }
  const created = await authed("POST", "/jobs", spec);
  const { job, unsignedTx } = created;
  const ix = new TransactionInstruction({
    programId: new PublicKey(unsignedTx.programId),
    keys: unsignedTx.accounts.map((a) => ({ pubkey: new PublicKey(a.pubkey), isSigner: !!a.signer, isWritable: !!a.writable })),
    data: Buffer.from(unsignedTx.dataHex, "hex"),
  });
  const tx = new Transaction();
  tx.feePayer = seedKp.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  tx.add(ix); tx.sign(seedKp);
  const sig = await conn.sendRawTransaction(tx.serialize());
  await conn.confirmTransaction(sig, "confirmed");
  await authed("POST", `/jobs/${job.id}/escrow-tx`, { txSignature: sig });
  console.log(`REAL job funded: ${job.title} — ${job.rewardHuman} USDC · escrow ${job.escrowPda} · tx https://solscan.io/tx/${sig}?cluster=devnet`);
}
console.log("done");
