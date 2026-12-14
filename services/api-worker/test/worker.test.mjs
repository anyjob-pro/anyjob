import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createHandler } from "../src/app.js";
import { MemoryStore } from "../src/store.js";
import { bs58encode as wB58enc, bs58decode as wB58dec, verifyEd25519 as wVerify, verifyEd25519Pure as wVerifyPure, deriveEscrowPda as wPda, sha256hex as wSha } from "../src/solana.js";
import { generateKeypair as nKp, verifyEd25519 as nVerify, deriveEscrowPda as nPda, sha256 as nSha } from "../../api/src/solana.js";

let handler, client, contractor;
before(async () => {
  handler = createHandler({ DEMO_MODE: "true", ESCROW_MODE: "demo-ledger" }, new MemoryStore());
  client = nKp(); contractor = nKp();
});

async function req(method, path, { wallet, body, headers = {} } = {}) {
  const h = { ...headers };
  if (wallet) {
    const nres = await handler(new Request(`http://w/v1/auth/nonce?wallet=${wallet.publicKey}`));
    const n = await nres.json();
    h["x-wallet-address"] = wallet.publicKey;
    h["x-signature"] = wallet.sign(n.message);
    h["x-nonce"] = n.nonce;
  }
  const res = await handler(new Request(`http://w${path}`, {
    method,
    headers: { "content-type": "application/json", ...h },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

test("crypto cross-checks: bs58, sha256, PDA, ed25519 verify (worker vs node)", async () => {
  const bytes = new Uint8Array([0, 0, 1, 2, 3, 250, 251, 252]);
  assert.deepEqual(wB58dec(wB58enc(bytes)), bytes);
  assert.equal(wB58enc(new Uint8Array(32)), "11111111111111111111111111111111");
  assert.equal(await wSha("abc"), createHash("sha256").update("abc").digest("hex"));
  assert.equal(await wSha(""), createHash("sha256").update("").digest("hex"));
  assert.equal(await wSha("x".repeat(1000)), createHash("sha256").update("x".repeat(1000)).digest("hex"));
  const kp = nKp();
  const jobId = nSha("worker-pda-job");
  assert.equal((await wPda(kp.publicKey, jobId)).address, nPda(kp.publicKey, jobId).address, "PDA matches Node build");
  const msg = "AnyJob authentication\nnonce: test123";
  const sig = kp.sign(msg);
  assert.equal(await wVerify(kp.publicKey, msg, sig), true, "worker verifies node signature");
  assert.equal(await wVerify(kp.publicKey, new TextEncoder().encode(msg), sig), true, "byte message ok");
  assert.equal(await wVerify(kp.publicKey, "tampered", sig), false);
  assert.equal(await wVerify(kp.publicKey, msg, kp.signHex(msg)), true, "hex sig ok");
  assert.equal(await wVerifyPure(kp.publicKey, msg, sig), true, "pure-JS fallback verifies");
  assert.equal(await wVerifyPure(kp.publicKey, "tampered", sig), false, "pure-JS fallback rejects tamper");
  assert.equal(nVerify(kp.publicKey, msg, sig), true);
});

test("health advertises Workers runtime + sandbox limits", async () => {
  const r = await req("GET", "/v1/health");
  assert.equal(r.status, 200);
  assert.equal(r.json.runtime, "cloudflare-workers");
  assert.equal(r.json.sandbox.unit_test, false);
  assert.equal(r.json.sandbox.json_schema, true);
});

test("auth: bad signature rejected; faucet credits demo balance", async () => {
  const nres = await handler(new Request(`http://w/v1/auth/nonce?wallet=${client.publicKey}`));
  const n = await nres.json();
  const bad = await handler(new Request("http://w/v1/faucet", {
    method: "POST",
    headers: { "content-type": "application/json", "x-wallet-address": client.publicKey, "x-signature": client.sign("wrong"), "x-nonce": n.nonce },
    body: JSON.stringify({ token: "USDC" }),
  }));
  assert.equal(bad.status, 401);
  assert.equal((await bad.json()).error.code, "BAD_SIGNATURE");
  const f = await req("POST", "/v1/faucet", { wallet: client, body: { token: "USDC", amountHuman: "1000" } });
  assert.equal(f.status, 200, f.text);
  assert.equal(f.json.balances.USDC, "1000");
});

const SCHEMA = { type: "json_schema", schema: { type: "object", required: ["answer", "score"], properties: { answer: { type: "string", minLength: 1 }, score: { type: "integer", minimum: 0, maximum: 100 } }, additionalProperties: false } };
function jobBody(over = {}) {
  return { title: "Worker job " + randomUUID().slice(0, 6), description: "d", token: "USDC", reward: "5.00", deadlineHoursFromNow: 24, verification: SCHEMA, ...over };
}

test("lifecycle: create -> claim (1-lock) -> FAIL keeps lock -> PASS settles -> proof", async () => {
  const created = await req("POST", "/v1/jobs", { wallet: client, body: jobBody() });
  assert.equal(created.status, 201, created.text);
  const job = created.json.job;
  // escrow PDA in worker response must match the Node implementation for same client+jobIdB58
  const nodePda = nPda(client.publicKey, Buffer.from(wB58dec(job.jobIdB58))).address;
  assert.equal(job.escrowPda, nodePda, "worker PDA == node PDA");
  assert.ok(created.json.unsignedTx.dataHex.startsWith("fdd7"), "create_escrow discriminator");

  const claim = await req("POST", `/v1/jobs/${job.id}/claim`, { wallet: contractor, body: {} });
  assert.equal(claim.status, 200, claim.text);

  // second job cannot be claimed by same contractor (1 active lock)
  const second = await req("POST", "/v1/jobs", { wallet: client, body: jobBody() });
  assert.equal(second.status, 201, second.text);
  const claim2 = await req("POST", `/v1/jobs/${second.json.job.id}/claim`, { wallet: contractor, body: {} });
  assert.equal(claim2.status, 409);
  assert.equal(claim2.json.error.code, "ACTIVE_LOCK_EXISTS");

  const fail = await req("POST", `/v1/jobs/${job.id}/submit`, { wallet: contractor, body: { deliverable: { score: 999 } } });
  assert.equal(fail.json.pass, false);
  assert.equal(fail.json.jobStatus, "CLAIMED");

  const pass = await req("POST", `/v1/jobs/${job.id}/submit`, { wallet: contractor, body: { deliverable: { answer: "ok", score: 50 } } });
  assert.equal(pass.json.pass, true, pass.text);
  assert.equal(pass.json.settlement.payoutHuman, "4.875");
  assert.equal(pass.json.settlement.feeHuman, "0.125");

  const proof = await req("GET", `/v1/proof?wallet=${contractor.publicKey}`);
  assert.equal(proof.json.summary.USDC.settled, "4.875");
  const csv = await req("GET", `/v1/proof?wallet=${contractor.publicKey}&format=csv`);
  assert.match(csv.headers.get("content-type") ?? "", /text\/csv/);
  assert.match(csv.text, /Settled/);
});

test("sha256 jobs work; unit_test jobs report sandbox_unavailable (not a silent fail)", async () => {
  const payload = "exact";
  const digest = createHash("sha256").update(payload).digest("hex");
  const j1 = await req("POST", "/v1/jobs", { wallet: client, body: jobBody({ reward: "1", verification: { type: "sha256", expectedSha256: digest } }) });
  assert.equal(j1.status, 201, j1.text);
  await req("POST", `/v1/jobs/${j1.json.job.id}/claim`, { wallet: contractor, body: {} });
  const ok = await req("POST", `/v1/jobs/${j1.json.job.id}/submit`, { wallet: contractor, body: { deliverable: payload } });
  assert.equal(ok.json.pass, true);
  // release claimant lock is settled; contractor free now
  const j2 = await req("POST", "/v1/jobs", { wallet: client, body: jobBody({ reward: "1", verification: { type: "unit_test", testCommand: "node --test", testFiles: { "x.test.js": "// t" } } }) });
  assert.equal(j2.status, 201, j2.text);
  await req("POST", `/v1/jobs/${j2.json.job.id}/claim`, { wallet: contractor, body: {} });
  const res = await req("POST", `/v1/jobs/${j2.json.job.id}/submit`, { wallet: contractor, body: { deliverable: { files: { "solution.js": "export const x=1;" } } } });
  assert.equal(res.json.pass, false);
  assert.equal(res.json.sandboxUnavailable, true);
  assert.match(res.json.logs, /unavailable in the Cloudflare Workers build/);
  const rel = await req("POST", `/v1/jobs/${j2.json.job.id}/release`, { wallet: contractor, body: {} });
  assert.equal(rel.json.job.status, "OPEN");
});

test("deadline refund + dry-run + validation", async () => {
  const soon = await req("POST", "/v1/jobs", { wallet: client, body: jobBody({ reward: "2", deadlineMsFromNow: 1200, deadlineHoursFromNow: undefined }) });
  assert.equal(soon.status, 201, soon.text);
  await new Promise((r) => setTimeout(r, 1500));
  const after = await req("GET", `/v1/jobs/${soon.json.job.id}`);
  assert.equal(after.json.job.status, "REFUNDED");
  const dry = await req("POST", "/v1/jobs/dry-run", { body: { verification: SCHEMA, sampleDeliverable: { answer: "a", score: 1 } } });
  assert.equal(dry.json.pass, true);
  assert.equal((await req("POST", "/v1/jobs", { wallet: client, body: jobBody({ token: "BTC" }) })).status, 400);
});

test("onchain mode (worker): claim gated until funding confirmed; settle refused not faked", async () => {
  const oc = createHandler({ DEMO_MODE: "true", ESCROW_MODE: "onchain" }, new MemoryStore());
  const holder = { escrowPda: null, amount: null };
  oc.config.rpcFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const result = body.method === "getTransaction"
      ? { meta: { err: null, loadedAddresses: { writable: [], readonly: [] } }, transaction: { message: { accountKeys: [holder.escrowPda] } } }
      : { value: { amount: holder.amount } };
    return { json: async () => ({ jsonrpc: "2.0", id: 1, result }) };
  };
  const oreq = async (method, path, { wallet, body } = {}) => {
    const h = {};
    if (wallet) {
      const n = await (await oc(new Request(`http://w/v1/auth/nonce?wallet=${wallet.publicKey}`))).json();
      h["x-wallet-address"] = wallet.publicKey; h["x-signature"] = wallet.sign(n.message); h["x-nonce"] = n.nonce;
    }
    const res = await oc(new Request(`http://w${path}`, { method, headers: { "content-type": "application/json", ...h }, body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const c = nKp(), w = nKp();
  const created = await oreq("POST", "/v1/jobs", { wallet: c, body: jobBody({ title: "Worker onchain job" }) });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.job.escrowFunded, false);
  holder.escrowPda = created.json.job.escrowPda; holder.amount = created.json.job.amountBaseUnits;
  assert.equal((await oreq("POST", `/v1/jobs/${created.json.job.id}/claim`, { wallet: w, body: {} })).json.error.code, "ESCROW_NOT_FUNDED");
  assert.equal((await oreq("POST", `/v1/jobs/${created.json.job.id}/escrow-tx`, { wallet: c, body: { txSignature: "sig" } })).json.funded, true);
  assert.equal((await oreq("POST", `/v1/jobs/${created.json.job.id}/claim`, { wallet: w, body: {} })).status, 200);
  const pass = await oreq("POST", `/v1/jobs/${created.json.job.id}/submit`, { wallet: w, body: { deliverable: { answer: "ok", score: 1 } } });
  assert.equal(pass.json.pass, true);
  assert.match(pass.json.settlementError ?? "", /not supported in the Workers build/);
  assert.equal(pass.json.jobStatus, "CLAIMED");
});

test("D1 store shape: MemoryStore + fake D1 both satisfy the async KV interface", async () => {
  const { D1Store } = await import("../src/store.js");
  const rows = new Map();
  const fakeDb = {
    prepare(sql) {
      return {
        bind(...args) {
          this.args = args;
          return {
            first: async () => rows.has(args[0]) ? { v: rows.get(args[0]) } : null,
            run: async () => {
              if (sql.startsWith("INSERT")) rows.set(args[0], args[1]);
              if (sql.startsWith("DELETE")) rows.delete(args[0]);
              return {};
            },
            all: async () => ({ results: [...rows.entries()].filter(([k]) => k.startsWith(args[0].replace("%", ""))).map(([, v]) => ({ v })) }),
          };
        },
      };
    },
  };
  const s = new D1Store(fakeDb);
  await s.set("job:x", { id: "x" });
  assert.deepEqual(await s.get("job:x"), { id: "x" });
  assert.equal((await s.list("job:")).length, 1);
  await s.delete("job:x");
  assert.equal(await s.get("job:x"), undefined);
});
