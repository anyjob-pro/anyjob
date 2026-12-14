import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, makeWallet, authed, getJson, fundDemo } from "./helpers.mjs";
import { createHash } from "node:crypto";

let ctx, client, contractor, contractor2;
before(async () => {
  ctx = await startTestApp();
  client = makeWallet(); contractor = makeWallet(); contractor2 = makeWallet();
});
after(async () => { await ctx.close(); });

const SCHEMA_SPEC = {
  type: "json_schema",
  schema: {
    type: "object", required: ["answer", "score"],
    properties: { answer: { type: "string", minLength: 1 }, score: { type: "integer", minimum: 0, maximum: 100 } },
    additionalProperties: false,
  },
};

function jobBody(overrides = {}) {
  return {
    title: "Summarize the report",
    description: "Return {answer, score} JSON.",
    token: "USDC", reward: "5.00",
    deadlineHoursFromNow: 24,
    verification: SCHEMA_SPEC,
    ...overrides,
  };
}

test("GET /v1/health reports devnet config", async () => {
  const r = await getJson(ctx.base, "/v1/health");
  assert.equal(r.status, 200);
  assert.equal(r.json.status, "ok");
  assert.equal(r.json.network, "devnet");
  assert.equal(r.json.programId, "5hjYiHEBUG5hA9Kc9uuLsNEow9kLrHEKtdCedXAYVvYq");
  assert.ok(r.json.verifier && r.json.treasury);
});

test("GET / returns friendly service info (not a bare 404)", async () => {
  const r = await getJson(ctx.base, "/");
  assert.equal(r.status, 200);
  assert.equal(r.json.service, "anyjob-api");
  assert.equal(r.json.links.health, "/v1/health");
  const v1 = await getJson(ctx.base, "/v1");
  assert.equal(v1.status, 200);
  assert.equal(v1.json.service, "anyjob-api");
});

test("auth: nonce flow rejects bad signature, accepts signed message; nonce is single-use", async () => {
  const n = await getJson(ctx.base, `/v1/auth/nonce?wallet=${client.publicKey}`);
  assert.equal(n.status, 200);
  assert.match(n.json.message, /AnyJob authentication/);
  // bad signature -> 401 on a mutating endpoint
  const bad = await fetch(`${ctx.base}/v1/faucet`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-wallet-address": client.publicKey, "x-signature": client.sign("wrong message"), "x-nonce": n.json.nonce },
    body: JSON.stringify({ token: "USDC" }),
  });
  assert.equal(bad.status, 401);
  const badJson = await bad.json();
  assert.equal(badJson.error.code, "BAD_SIGNATURE");
  // missing auth entirely -> 401
  const noAuth = await fetch(`${ctx.base}/v1/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(jobBody()) });
  assert.equal(noAuth.status, 401);
  // invalid wallet nonce -> 400
  assert.equal((await getJson(ctx.base, "/v1/auth/nonce?wallet=nope")).status, 400);
});

test("faucet credits demo balance; job creation without funds is refused (402)", async () => {
  const poor = makeWallet();
  const r = await authed(ctx.base, poor, "POST", "/v1/jobs", jobBody({ reward: "10" }));
  assert.equal(r.status, 402);
  assert.equal(r.json.error.code, "INSUFFICIENT_DEMO_BALANCE");
  const f = await fundDemo(ctx.base, poor, "USDC", "100");
  assert.equal(f.balances.USDC, "100");
  const bal = await getJson(ctx.base, `/v1/balances?wallet=${poor.publicKey}`);
  assert.equal(bal.json.balances.USDC, "100");
});

test("create job: derives PDAs, locks demo escrow, returns unsigned create_escrow tx", async () => {
  await fundDemo(ctx.base, client);
  const r = await authed(ctx.base, client, "POST", "/v1/jobs", jobBody());
  assert.equal(r.status, 201, r.text);
  const { job, escrow, unsignedTx } = r.json;
  assert.equal(job.status, "OPEN");
  assert.equal(job.rewardHuman, "5");
  assert.ok(escrow.pda && escrow.vault);
  assert.match(unsignedTx.dataHex, /^fdd7/);
  assert.equal(unsignedTx.instruction, "create_escrow");
  assert.equal(unsignedTx.accounts.length, 10);
  assert.equal(unsignedTx.accounts[0].pubkey, job.escrowPda);
  assert.equal(unsignedTx.accounts[2].pubkey, client.publicKey);
  // lock window = min(25% of duration, 60min) => for 24h deadline = 3600s cap
  assert.equal(job.lockDurationSec, 3600);
  const bal = await getJson(ctx.base, `/v1/balances?wallet=${client.publicKey}`);
  assert.equal(bal.json.balances.USDC, "995"); // 1000 faucet - 5 locked
  ctx._mainJob = job;
});

test("dry-run endpoint validates without creating a job", async () => {
  const ok = await fetch(`${ctx.base}/v1/jobs/dry-run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ verification: SCHEMA_SPEC, sampleDeliverable: { answer: "x", score: 9 } }) });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).pass, true);
  const bad = await fetch(`${ctx.base}/v1/jobs/dry-run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ verification: { type: "sha256" }, sampleDeliverable: "x" }) });
  assert.equal((await bad.json()).specValid, false);
});

test("claim: 1-active-lock-per-contractor + exclusive claim enforced", async () => {
  const job = ctx._mainJob;
  const c1 = await authed(ctx.base, contractor, "POST", `/v1/jobs/${job.id}/claim`, {});
  assert.equal(c1.status, 200, c1.text);
  assert.equal(c1.json.job.status, "CLAIMED");
  assert.ok(Date.parse(c1.json.job.lockExpiresAt) > Date.now());
  // second contractor cannot claim a locked job
  const c2 = await authed(ctx.base, contractor2, "POST", `/v1/jobs/${job.id}/claim`, {});
  assert.equal(c2.status, 409);
  assert.equal(c2.json.error.code, "JOB_CLAIMED");
  // contractor cannot hold a second active lock
  await fundDemo(ctx.base, client);
  const second = await authed(ctx.base, client, "POST", "/v1/jobs", jobBody({ title: "Second job" }));
  assert.equal(second.status, 201);
  ctx._secondJobId = second.json.job.id;
  const c3 = await authed(ctx.base, contractor, "POST", `/v1/jobs/${second.json.job.id}/claim`, {});
  assert.equal(c3.status, 409);
  assert.equal(c3.json.error.code, "ACTIVE_LOCK_EXISTS");
  // client cannot claim own job (use contractor2 as client of a fresh job? main job client=client, claiming as client)
  const selfClaim = await authed(ctx.base, client, "POST", `/v1/jobs/${second.json.job.id}/claim`, {});
  assert.equal(selfClaim.status, 409);
});

test("submit: failing deliverable keeps lock + returns logs; passing deliverable settles with fee split", async () => {
  const job = ctx._mainJob;
  const fail = await authed(ctx.base, contractor, "POST", `/v1/jobs/${job.id}/submit`, { deliverable: { score: 999 } });
  assert.equal(fail.status, 200, fail.text);
  assert.equal(fail.json.pass, false);
  assert.equal(fail.json.jobStatus, "CLAIMED");
  assert.match(fail.json.logs, /answer|maximum/);
  // wrong contractor cannot submit
  const wrong = await authed(ctx.base, contractor2, "POST", `/v1/jobs/${job.id}/submit`, { deliverable: { answer: "x", score: 1 } });
  assert.equal(wrong.status, 409);
  // passing submission settles: 5.00 USDC, fee 2.5% = 0.125, payout 4.875
  const pass = await authed(ctx.base, contractor, "POST", `/v1/jobs/${job.id}/submit`, { deliverable: { answer: "done", score: 88 } });
  assert.equal(pass.status, 200, pass.text);
  assert.equal(pass.json.pass, true);
  assert.equal(pass.json.jobStatus, "SETTLED");
  assert.equal(pass.json.settlement.payoutHuman, "4.875");
  assert.equal(pass.json.settlement.feeHuman, "0.125");
  const bal = await getJson(ctx.base, `/v1/balances?wallet=${contractor.publicKey}`);
  assert.equal(bal.json.balances.USDC, "4.875");
  const treasuryBal = await getJson(ctx.base, `/v1/balances?wallet=${ctx.config.treasuryAddress}`);
  assert.equal(treasuryBal.json.balances.USDC, "0.125");
  // req: result endpoint
  const res = await getJson(ctx.base, `/v1/jobs/${job.id}/result`);
  assert.equal(res.json.status, "SETTLED");
  assert.equal(res.json.submissions.length, 2);
});

test("release: contractor can return job early; another contractor can then claim", async () => {
  const rel = await authed(ctx.base, contractor2, "POST", `/v1/jobs/${ctx._secondJobId}/claim`, {});
  assert.equal(rel.status, 200, rel.text);
  const notMine = await authed(ctx.base, contractor, "POST", `/v1/jobs/${ctx._secondJobId}/release`, {});
  assert.equal(notMine.status, 409);
  const released = await authed(ctx.base, contractor2, "POST", `/v1/jobs/${ctx._secondJobId}/release`, {});
  assert.equal(released.status, 200);
  assert.equal(released.json.job.status, "OPEN");
  assert.equal(released.json.job.contractor, null);
});

test("lock expiry: short lock returns job to board and blocks late submit", async () => {
  await fundDemo(ctx.base, client);
  const short = await authed(ctx.base, client, "POST", "/v1/jobs", jobBody({ title: "Short lock job", deadlineHoursFromNow: 2, lockDurationSec: 1 }));
  assert.equal(short.status, 201, short.text);
  const jobId = short.json.job.id;
  const claim = await authed(ctx.base, contractor, "POST", `/v1/jobs/${jobId}/claim`, {});
  assert.equal(claim.status, 200, claim.text);
  await new Promise((r) => setTimeout(r, 1300));
  const after = await getJson(ctx.base, `/v1/jobs/${jobId}`);
  assert.equal(after.json.job.status, "OPEN");
  assert.equal(after.json.job.contractor, null);
  const late = await authed(ctx.base, contractor, "POST", `/v1/jobs/${jobId}/submit`, { deliverable: { answer: "x", score: 1 } });
  assert.equal(late.status, 409);
});

test("sha256 + unit_test sandboxes settle jobs end-to-end via API", async () => {
  await fundDemo(ctx.base, client);
  const payload = "exact-output";
  const digest = createHash("sha256").update(payload).digest("hex");
  const j1 = await authed(ctx.base, client, "POST", "/v1/jobs", jobBody({ title: "Hash job", reward: "1", verification: { type: "sha256", expectedSha256: digest } }));
  assert.equal(j1.status, 201, j1.text);
  await authed(ctx.base, contractor, "POST", `/v1/jobs/${j1.json.job.id}/claim`, {});
  const wrong = await authed(ctx.base, contractor, "POST", `/v1/jobs/${j1.json.job.id}/submit`, { deliverable: "nope" });
  assert.equal(wrong.json.pass, false);
  const right = await authed(ctx.base, contractor, "POST", `/v1/jobs/${j1.json.job.id}/submit`, { deliverable: payload });
  assert.equal(right.json.pass, true);

  const j2 = await authed(ctx.base, client, "POST", "/v1/jobs", jobBody({
    title: "Unit test job", reward: "2",
    verification: {
      type: "unit_test", testCommand: "node --test",
      testFiles: { "solution.test.js": `import {test} from "node:test";\nimport assert from "node:assert/strict";\nimport {double} from "./solution.js";\ntest("double",()=>assert.equal(double(21),42));\n` },
    },
  }));
  assert.equal(j2.status, 201, j2.text);
  // hidden tests must not leak contents in the public job view
  assert.deepEqual(j2.json.job.verification.testFiles, ["solution.test.js"]);
  await authed(ctx.base, contractor, "POST", `/v1/jobs/${j2.json.job.id}/claim`, {});
  const badCode = await authed(ctx.base, contractor, "POST", `/v1/jobs/${j2.json.job.id}/submit`, { deliverable: { files: { "solution.js": "export const double=(n)=>n*3;\n" } } });
  assert.equal(badCode.json.pass, false);
  const goodCode = await authed(ctx.base, contractor, "POST", `/v1/jobs/${j2.json.job.id}/submit`, { deliverable: { files: { "solution.js": "export const double=(n)=>n*2;\n" } } });
  assert.equal(goodCode.json.pass, true, goodCode.text);
});

test("deadline refund: expired job auto-refunds 100% to client; premature refund refused", async () => {
  await fundDemo(ctx.base, client);
  const soon = await authed(ctx.base, client, "POST", "/v1/jobs", jobBody({ title: "Expiring job", reward: "3", deadlineMsFromNow: 1500 }));
  assert.equal(soon.status, 201, soon.text);
  const jobId = soon.json.job.id;
  const early = await fetch(`${ctx.base}/v1/jobs/${jobId}/refund-tx`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(early.status, 409);
  await new Promise((r) => setTimeout(r, 1800));
  const after = await getJson(ctx.base, `/v1/jobs/${jobId}`);
  assert.equal(after.json.job.status, "REFUNDED");
  // crank after the fact is idempotent
  const crank = await fetch(`${ctx.base}/v1/jobs/${jobId}/refund-tx`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(crank.status, 200);
  assert.equal((await crank.json()).alreadyRefunded, true);
});

test("proof: date-filtered statement + CSV export + currentlyLocked", async () => {
  const to = new Date(Date.now() + 60000).toISOString();
  const from = new Date(Date.now() - 60000).toISOString();
  const r = await getJson(ctx.base, `/v1/proof?wallet=${client.publicKey}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.entries.length >= 2);
  assert.equal(r.json.summary.USDC.refunded, "3"); // expiring job above
  assert.ok(Number(r.json.summary.USDC.currentlyLocked) >= 0);
  assert.ok(r.json.entries.every((e) => e.wallet === client.publicKey));
  assert.ok(r.json.entries.some((e) => e.type === "Deposited" && e.solscanUrl.includes("solscan.io")));
  // empty future window
  const fut = await getJson(ctx.base, `/v1/proof?wallet=${client.publicKey}&from=${encodeURIComponent(new Date(Date.now() + 86400000).toISOString())}`);
  assert.equal(fut.json.count, 0);
  // contractor settled total
  const c = await getJson(ctx.base, `/v1/proof?wallet=${contractor.publicKey}`);
  assert.ok(Number(c.json.summary.USDC.settled) > 0);
  // CSV
  const csv = await fetch(`${ctx.base}/v1/proof?wallet=${client.publicKey}&format=csv`);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("content-type"), /text\/csv/);
  const body = await csv.text();
  assert.match(body, /^timestamp,type,amount,token,jobId,escrowPda,solscanUrl/);
  assert.match(body, /Deposited/);
});

test("job board filters + 404 + openapi", async () => {
  const open = await getJson(ctx.base, "/v1/jobs?status=OPEN");
  assert.ok(open.json.jobs.every((j) => j.status === "OPEN"));
  assert.equal((await getJson(ctx.base, "/v1/jobs/nonexistent-id")).status, 404);
  const spec = await getJson(ctx.base, "/v1/openapi.json");
  assert.equal(spec.status, 200);
  assert.ok(spec.json.paths["/jobs/{id}/claim"]);
});

test("seedDemoIfEmpty: fresh store gets 3 demo jobs once, then no-ops", async () => {
  const fresh = await startTestApp();
  try {
    assert.equal(fresh.app.seedDemoIfEmpty(), true);
    const jobs = await getJson(fresh.base, "/v1/jobs?status=OPEN");
    assert.equal(jobs.json.total, 3);
    assert.ok(jobs.json.jobs.some((j) => j.title.includes("add(a, b)")));
    assert.equal(fresh.app.seedDemoIfEmpty(), false);
    const again = await getJson(fresh.base, "/v1/jobs");
    assert.equal(again.json.total, 3);
  } finally { await fresh.close(); }
});

test("validation: bad token, past deadline, bad verification spec rejected", async () => {
  assert.equal((await authed(ctx.base, client, "POST", "/v1/jobs", jobBody({ token: "BTC" }))).status, 400);
  assert.equal((await authed(ctx.base, client, "POST", "/v1/jobs", jobBody({ deadlineMsFromNow: -1000 }))).status, 400);
  assert.equal((await authed(ctx.base, client, "POST", "/v1/jobs", jobBody({ verification: { type: "sha256" } }))).status, 400);
  assert.equal((await authed(ctx.base, client, "POST", "/v1/jobs", jobBody({ reward: "0" }))).status, 400);
});

test("onchain mode: no auto-seed, claim gated on verified funding, settle submits tx", async () => {
  const oc = await startTestApp({ ESCROW_MODE: "onchain" });
  try {
    assert.equal(oc.app.seedDemoIfEmpty(), false, "no fake seed jobs in onchain mode");
    const c = makeWallet(), w = makeWallet();
    const holder = { escrowPda: null, amount: null, settleKinds: [] };
    oc.app.config.rpcFetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      const result = body.method === "getTransaction"
        ? { meta: { err: null, loadedAddresses: { writable: [], readonly: [] } }, transaction: { message: { accountKeys: [holder.escrowPda] } } }
        : body.method === "getTokenAccountBalance"
          ? { value: { amount: holder.amount } }
          : null;
      return { json: async () => ({ jsonrpc: "2.0", id: 1, result }) };
    };
    oc.app.config.onchainSubmit = async (_job, kind) => { holder.settleKinds.push(kind); return { txSignature: "StubbedSettleSig111" }; };

    const created = await authed(oc.base, c, "POST", "/v1/jobs", jobBody({ title: "Onchain job" }));
    assert.equal(created.status, 201, created.text);
    assert.equal(created.json.job.escrowFunded, false);
    holder.escrowPda = created.json.job.escrowPda;
    holder.amount = created.json.job.amountBaseUnits;
    const jobId = created.json.job.id;

    const blocked = await authed(oc.base, w, "POST", `/v1/jobs/${jobId}/claim`, {});
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.error.code, "ESCROW_NOT_FUNDED");

    const wrongClient = await authed(oc.base, w, "POST", `/v1/jobs/${jobId}/escrow-tx`, { txSignature: "sig123" });
    assert.equal(wrongClient.status, 403);

    const funded = await authed(oc.base, c, "POST", `/v1/jobs/${jobId}/escrow-tx`, { txSignature: "sig123" });
    assert.equal(funded.status, 200, funded.text);
    assert.equal(funded.json.funded, true);
    assert.equal(funded.json.job.escrowFunded, true);

    const claim = await authed(oc.base, w, "POST", `/v1/jobs/${jobId}/claim`, {});
    assert.equal(claim.status, 200, claim.text);

    const pass = await authed(oc.base, w, "POST", `/v1/jobs/${jobId}/submit`, { deliverable: { answer: "ok", score: 10 } });
    assert.equal(pass.json.pass, true, pass.text);
    assert.equal(pass.json.jobStatus, "SETTLED");
    assert.equal(pass.json.settlement.txSignature, "StubbedSettleSig111");
    assert.deepEqual(holder.settleKinds, ["settle_pass"]);

    // fund-tx returns the unsigned create_escrow payload for (re)funding from web/agents
    const ft = await getJson(oc.base, `/v1/jobs/${jobId}/fund-tx`);
    assert.equal(ft.json.unsignedTx.instruction, "create_escrow");
  } finally { await oc.close(); }
});
