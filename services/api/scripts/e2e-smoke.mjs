#!/usr/bin/env node
// AnyJob end-to-end smoke test.
//   node scripts/e2e-smoke.mjs                      # spawns a local API on a temp DB
//   ANYJOB_API_URL=https://<host>/v1 node scripts/e2e-smoke.mjs   # against a deployment
// Scenario: client funds demo wallet + posts a JSON-schema job -> contractor
// claims -> submits FAILING deliverable (lock retained, logs returned) ->
// submits PASSING deliverable -> settlement (payout = reward - 2.5% fee) ->
// proof statement shows Deposited/Settled. Exits non-zero on any failure.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeypair } from "../src/solana.js";

const apiRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let base = process.env.ANYJOB_API_URL?.replace(/\/$/, "");
let proc = null;
const log = (...a) => console.log("[e2e]", ...a);
function assert(cond, msg) { if (!cond) throw new Error(`ASSERT FAILED: ${msg}`); log("ok —", msg); }

async function waitHealth(url, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(`${url}/health`); if (r.ok) return await r.json(); } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`API at ${url} did not become healthy`);
}

async function authed(wallet, method, path, body) {
  const n = await (await fetch(`${base}/auth/nonce?wallet=${wallet.publicKey}`)).json();
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-wallet-address": wallet.publicKey, "x-signature": wallet.sign(n.message), "x-nonce": n.nonce },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}
async function pub(path) {
  const res = await fetch(`${base}${path}`);
  return { status: res.status, json: await res.json().catch(() => null) };
}

try {
  if (!base) {
    const port = 18787 + Math.floor(Math.random() * 500);
    const dataDir = mkdtempSync(join(tmpdir(), "anyjob-e2e-"));
    proc = spawn(process.execPath, [join(apiRoot, "src/server.js")], {
      env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", ANYJOB_DATA_DIR: dataDir, ANYJOB_STORE: "sqlite" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    proc.stderr.on("data", (d) => process.stderr.write(`[api] ${d}`));
    base = `http://127.0.0.1:${port}/v1`;
    log(`spawned local API at ${base} (data ${dataDir})`);
  } else {
    log(`using deployed API at ${base}`);
  }
  const health = await waitHealth(base);
  assert(health.status === "ok", `health ok (mode=${health.escrowMode}, program=${health.programId})`);

  const client = generateKeypair();
  const contractor = generateKeypair();
  assert((await authed(client, "POST", "/faucet", { token: "USDC", amountHuman: "1000" })).status === 200, "client funded via demo faucet");

  const created = await authed(client, "POST", "/jobs", {
    title: "E2E: return {answer, score}",
    description: "Automated JSON-schema graded deliverable.",
    token: "USDC", reward: "10.00", deadlineHoursFromNow: 24,
    verification: { type: "json_schema", schema: { type: "object", required: ["answer", "score"], properties: { answer: { type: "string", minLength: 1 }, score: { type: "integer", minimum: 0, maximum: 100 } }, additionalProperties: false } },
  });
  assert(created.status === 201, `job created (HTTP ${created.status})`);
  const job = created.json.job;
  assert(created.json.escrow.pda && created.json.unsignedTx.dataHex.startsWith("fdd7"), `escrow PDA ${created.json.escrow.pda} + unsigned create_escrow tx`);
  log(`   escrow: ${created.json.escrow.solscanUrl}`);

  const board = await pub("/jobs?status=OPEN");
  assert(board.json.jobs.some((j) => j.id === job.id), "job visible on live board");

  const claim = await authed(contractor, "POST", `/jobs/${job.id}/claim`, {});
  assert(claim.status === 200 && claim.json.job.status === "CLAIMED", "contractor claimed (exclusive lock)");

  const fail = await authed(contractor, "POST", `/jobs/${job.id}/submit`, { deliverable: { answer: "x", score: 999 } });
  assert(fail.json.pass === false && fail.json.jobStatus === "CLAIMED", `failing submission rejected with logs, lock retained: ${String(fail.json.logs).split("\n")[0]}`);

  const pass = await authed(contractor, "POST", `/jobs/${job.id}/submit`, { deliverable: { answer: "done", score: 95 } });
  assert(pass.json.pass === true && pass.json.jobStatus === "SETTLED", "passing submission settled");
  assert(pass.json.settlement.payoutHuman === "9.75" && pass.json.settlement.feeHuman === "0.25", `fee split payout=${pass.json.settlement.payoutHuman} fee=${pass.json.settlement.feeHuman}`);

  const bal = await pub(`/balances?wallet=${contractor.publicKey}`);
  assert(bal.json.balances.USDC === "9.75", `contractor demo balance ${bal.json.balances.USDC} USDC`);

  const proof = await pub(`/proof?wallet=${contractor.publicKey}`);
  assert(proof.json.summary.USDC.settled === "9.75", "proof statement shows Settled 9.75");
  const clientProof = await pub(`/proof?wallet=${client.publicKey}`);
  assert(clientProof.json.summary.USDC.deposited === "10", "client proof shows Deposited 10");

  log(`\nE2E SMOKE: PASS — job ${job.id} escrow ${created.json.escrow.pda}`);
  process.exitCode = 0;
} catch (e) {
  console.error("[e2e] FAILED:", e.message);
  process.exitCode = 1;
} finally {
  if (proc) proc.kill("SIGTERM");
}
