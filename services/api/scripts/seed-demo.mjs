#!/usr/bin/env node
// Seed demo jobs so the Live Job Board is populated on first visit.
// Usage: ANYJOB_API_URL=https://<host>/v1 node scripts/seed-demo.mjs
// Idempotent by title. Seed client wallet persisted at ~/.config/anyjob/seed-client.json.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { generateKeypair, keypairFromSecret } from "../src/solana.js";

const base = (process.env.ANYJOB_API_URL || "http://127.0.0.1:8787/v1").replace(/\/$/, "");
const keyPath = (process.env.ANYJOB_SEED_KEYPAIR || "~/.config/anyjob/seed-client.json").replace("~", homedir());
let wallet;
if (existsSync(keyPath)) wallet = keypairFromSecret(Buffer.from(JSON.parse(readFileSync(keyPath, "utf8"))));
else {
  wallet = generateKeypair();
  mkdirSync(dirname(keyPath), { recursive: true });
  writeFileSync(keyPath, wallet.toSolanaCliJson(), { mode: 0o600 }); chmodSync(keyPath, 0o600);
}
console.log(`seed client: ${wallet.publicKey}  api: ${base}`);

async function authed(method, path, body) {
  const n = await (await fetch(`${base}/auth/nonce?wallet=${wallet.publicKey}`)).json();
  const res = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", "x-wallet-address": wallet.publicKey, "x-signature": wallet.sign(n.message), "x-nonce": n.nonce }, body: JSON.stringify(body ?? {}) });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${path} -> ${res.status}: ${json?.error?.message ?? ""}`);
  return json;
}

await authed("POST", "/faucet", { token: "USDC", amountHuman: "1000" });
const existing = await (await fetch(`${base}/jobs?status=OPEN&limit=200`)).json();
const titles = new Set(existing.jobs.map((j) => j.title));

const exactText = "anyjob-exact-output";
const jobs = [
  {
    title: "Return {answer, score} JSON",
    description: "Submit a JSON object with answer (string) and score (integer 0-100). Graded by JSON Schema — try a wrong score first to see the sandbox FAIL with logs, then fix it.",
    token: "USDC", reward: "5.00", deadlineHoursFromNow: 48, tags: ["demo", "json"],
    verification: { type: "json_schema", schema: { type: "object", required: ["answer", "score"], properties: { answer: { type: "string", minLength: 1 }, score: { type: "integer", minimum: 0, maximum: 100 } }, additionalProperties: false } },
  },
  {
    title: "Submit the exact output string",
    description: `Submit exactly this text (no trailing newline): ${exactText} — its SHA-256 must match the expected digest. String changes fail the hash check.`,
    token: "USDC", reward: "3.00", deadlineHoursFromNow: 48, tags: ["demo", "hash"],
    verification: { type: "sha256", expectedSha256: createHash("sha256").update(exactText).digest("hex") },
  },
  {
    title: "Implement add(a, b) in solution.js",
    description: "Export `add(a, b)` from a file named solution.js (ESM). Hidden node:test suite runs in the sandbox: add(2,3) must equal 5. Submit {\"files\": {\"solution.js\": \"...\"}}.",
    token: "USDC", reward: "7.50", deadlineHoursFromNow: 48, tags: ["demo", "code"],
    verification: {
      type: "unit_test", testCommand: "node --test",
      testFiles: { "solution.test.js": "import { test } from \"node:test\";\nimport assert from \"node:assert/strict\";\nimport { add } from \"./solution.js\";\ntest(\"add(2,3)=5\", () => assert.equal(add(2, 3), 5));\ntest(\"add(-1,1)=0\", () => assert.equal(add(-1, 1), 0));\n" },
    },
  },
];

for (const job of jobs) {
  if (titles.has(job.title)) { console.log(`skip (exists): ${job.title}`); continue; }
  const r = await authed("POST", "/jobs", job);
  console.log(`seeded: ${r.job.title} — ${r.job.rewardHuman} ${r.job.token} escrow ${r.escrow.pda}`);
}
console.log("done");
