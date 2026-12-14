// AnyJob REST API — Cloudflare Workers build.
// Same routes and domain rules as services/api (Node), adapted for the
// Workers runtime: fetch handler, D1-backed async store, WebCrypto.
// Differences vs the Node build (by platform necessity):
//  - unit_test sandbox execution is unavailable (see verifier.js)
//  - no static file serving (frontend hosts separately: Surge/GitHub Pages)
//  - verifier/treasury are public addresses from env vars (no keypairs here)
import {
  PROGRAM_ID as DEFAULT_PROGRAM_ID, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID,
  isValidPubkey, bs58encode, bs58decode, sha256, sha256hex, verifyEd25519,
  deriveEscrowPda, deriveVaultPda, getAssociatedTokenAddress,
  encodeCreateEscrowData, encodeSimpleIxData, toHex,
  humanToBaseUnits, baseUnitsToHuman, explorerAddressUrl, solscanAddressUrl,
} from "./solana.js";
import { createStoreFromEnv, MemoryStore } from "./store.js";
import { validateVerificationSpec, runVerification, dryRun as verifierDryRun, canonicalJson } from "./verifier.js";

class HttpError extends Error { constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; } }
const err = (status, code, msg, extra) => new HttpError(status, code, msg, extra);

export function loadConfig(env = {}) {
  const demoMint = (label) => bs58encode(new Uint8Array(32).fill(7)); // replaced below if env set; deterministic placeholder
  void demoMint;
  return {
    escrowMode: env.ESCROW_MODE || "demo-ledger",
    rpcUrl: env.SOLANA_RPC_URL || "https://api.devnet.solana.com",
    programId: env.ANYJOB_ESCROW_PROGRAM_ID || DEFAULT_PROGRAM_ID,
    feeBps: Number(env.ANYJOB_FEE_BPS ?? 250),
    demoMode: env.DEMO_MODE !== "false",
    verifierAddress: env.VERIFIER_ADDRESS || "56CB2fzKcF1RUcW8UchzAw8zjaTgpqDuRddQ5DsiV6Av",
    treasuryAddress: env.TREASURY_ADDRESS || "GJBroZ3XXhaRQmg4MYLhhfgtvUcLLEP2k3UeoA88JCUc",
    tokenMints: {
      USDC: env.ANYJOB_USDC_MINT || "4zMMC9srt5Ri5X14rLrRxaDLTwTzhjpBSxYbzWX3vkJ",
      USDT: env.ANYJOB_USDT_MINT || "FaVDAVsExcTpc4s4aP69VhgthkXjS4sPQdEo3gtCVdtk",
    },
    env,
  };
}

const jsonRes = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "content-type,x-wallet-address,x-signature,x-nonce",
};

export function createHandler(env = {}, storeOverride = null) {
  const config = loadConfig(env);
  const store = storeOverride ?? createStoreFromEnv(env);
  const now = () => Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const lockCapSec = 3600;
  const submitLocks = new Map();

  const getJob = async (id) => store.get(`job:${id}`);
  const saveJob = async (job) => { job.updatedAt = iso(now()); await store.set(`job:${job.id}`, job); };
  const allJobs = async () => store.list("job:");

  async function nextSeq() { const k = "seq:ledger"; const v = ((await store.get(k))?.v ?? 0) + 1; await store.set(k, { v }); return v; }
  async function addLedger({ walletAddress, jobId, type, amountBaseUnits, token, counterparty = null, note = "" }) {
    const id = crypto.randomUUID();
    const job = jobId ? await getJob(jobId) : null;
    const entry = {
      id, seq: await nextSeq(), wallet: walletAddress, jobId: jobId ?? null, type,
      amountBaseUnits: String(amountBaseUnits), amountHuman: baseUnitsToHuman(amountBaseUnits),
      token, counterparty, note, at: iso(now()), atMs: now(),
      escrowPda: job?.escrowPda ?? null, solscanUrl: null, explorerUrl: null,
    };
    if (entry.escrowPda) { entry.solscanUrl = solscanAddressUrl(entry.escrowPda); entry.explorerUrl = explorerAddressUrl(entry.escrowPda); }
    await store.set(`ledger:${id}`, entry);
    return entry;
  }
  const allLedger = async () => (await store.list("ledger:")).sort((a, b) => a.seq - b.seq);
  const getBalances = async (wallet) => (await store.get(`balance:${wallet}`)) ?? { USDC: "0", USDT: "0" };
  async function addBalance(wallet, token, deltaBase) {
    const b = await getBalances(wallet);
    b[token] = (BigInt(b[token] ?? "0") + BigInt(deltaBase)).toString();
    await store.set(`balance:${wallet}`, b);
    return b;
  }
  const balancesHuman = async (wallet) => {
    const b = await getBalances(wallet);
    return { USDC: baseUnitsToHuman(b.USDC ?? "0"), USDT: baseUnitsToHuman(b.USDT ?? "0"), baseUnits: b };
  };

  function publicJob(job) {
    if (!job) return null;
    const { testFiles, ...verification } = job.verification ?? {};
    const pubVerification = { ...verification };
    if (testFiles) pubVerification.testFiles = Object.keys(testFiles);
    return { ...job, verification: pubVerification, submissions: (job.submissions ?? []).map(({ deliverableSha256, ...s }) => s) };
  }
  function unlockJob(job, reason) {
    job.status = "OPEN"; job.contractor = null; job.claimedAt = null; job.lockExpiresAt = null;
    job.lastUnlockReason = reason; job.unlockCount = (job.unlockCount ?? 0) + 1;
  }
  async function refundJob(job, reason) {
    const amount = BigInt(job.amountBaseUnits);
    job.status = "REFUNDED"; job.refundedAt = iso(now()); job.refundReason = reason;
    job.contractor = null; job.lockExpiresAt = null;
    if (config.escrowMode === "demo-ledger") await addBalance(job.client, job.token, amount);
    await addLedger({ walletAddress: job.client, jobId: job.id, type: "Refunded", amountBaseUnits: amount, token: job.token, note: reason });
    await saveJob(job);
  }
  async function sweep(jobArg = null) {
    const t = now();
    for (const job of jobArg ? [jobArg] : await allJobs()) {
      if (!job || job.status === "SETTLED" || job.status === "REFUNDED") continue;
      let changed = false;
      if (job.status === "CLAIMED" && job.lockExpiresAt && Date.parse(job.lockExpiresAt) <= t) {
        unlockJob(job, "lock_expired"); changed = true;
      }
      if (t > Date.parse(job.deadline) && (job.status === "OPEN" || job.status === "CLAIMED")) {
        if (config.escrowMode === "demo-ledger") { await refundJob(job, "deadline_passed_auto_refund"); continue; }
        job.status = "EXPIRED"; job.expiredAt = iso(t); changed = true;
      }
      if (changed) await saveJob(job);
    }
  }
  async function unsignedRefundTx(job) {
    const tokenMint = config.tokenMints[job.token];
    return {
      programId: config.programId, instruction: "refund_expired", escrowMode: config.escrowMode,
      dataHex: toHex(await encodeSimpleIxData("refund_expired")),
      accounts: [
        { pubkey: job.escrowPda, signer: false, writable: true, name: "escrow" },
        { pubkey: job.vaultPda, signer: false, writable: true, name: "vault" },
        { pubkey: tokenMint, signer: false, writable: false, name: "token_mint" },
        { pubkey: job.client, signer: false, writable: true, name: "client" },
        { pubkey: (await getAssociatedTokenAddress(job.client, tokenMint)).address, signer: false, writable: true, name: "client_token_account" },
        { pubkey: config.verifierAddress, signer: true, writable: true, name: "caller" },
        { pubkey: TOKEN_PROGRAM_ID, signer: false, writable: false, name: "token_program" },
        { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, signer: false, writable: false, name: "associated_token_program" },
        { pubkey: SYSTEM_PROGRAM_ID, signer: false, writable: false, name: "system_program" },
      ],
      note: "Permissionless refund_expired (caller acts as crank signer).",
    };
  }

  async function rpcJson(method, params) {
    const fetcher = config.rpcFetch || fetch;
    const res = await fetcher(config.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const j = await res.json();
    if (j.error) throw err(502, "RPC_ERROR", j.error.message || JSON.stringify(j.error));
    return j.result;
  }
  async function verifyEscrowFunding(job, txSignature) {
    const tx = await rpcJson("getTransaction", [txSignature, { encoding: "json", maxSupportedTransactionVersion: 0 }]);
    if (!tx) throw err(400, "TX_NOT_FOUND", "transaction not found on-chain (yet?) — retry in a few seconds");
    if (tx.meta?.err) throw err(400, "TX_FAILED", "create_escrow transaction failed on-chain");
    const keys = (tx.transaction?.message?.accountKeys ?? []).map((k) => (typeof k === "string" ? k : k.pubkey));
    const loaded = tx.meta?.loadedAddresses ?? {};
    const allKeys = [...keys, ...(loaded.writable ?? []), ...(loaded.readonly ?? [])];
    if (!allKeys.includes(job.escrowPda)) throw err(400, "TX_MISMATCH", "transaction does not involve this job's escrow PDA");
    const bal = await rpcJson("getTokenAccountBalance", [job.vaultPda]);
    if (!bal?.value || bal.value.amount !== job.amountBaseUnits) {
      throw err(400, "VAULT_BALANCE_MISMATCH", `vault balance ${bal?.value?.amount ?? "?"} != expected ${job.amountBaseUnits}`);
    }
    return true;
  }

  async function settleJob(job, submission) {
    if (config.escrowMode === "onchain") {
      // Workers build has no signing key/subprocess: refuse to fake settlement.
      throw err(501, "ONCHAIN_SUBMIT_UNSUPPORTED", "on-chain settle_pass submission is not supported in the Workers build — use the Node API deployment for onchain mode");
    }
    const amount = BigInt(job.amountBaseUnits);
    const fee = (amount * BigInt(job.feeBps)) / 10000n;
    const payout = amount - fee;
    job.status = "SETTLED"; job.settledAt = iso(now());
    job.result = { pass: true, submissionId: submission?.id ?? null, payoutBaseUnits: payout.toString(), payoutHuman: baseUnitsToHuman(payout), feeBaseUnits: fee.toString(), feeHuman: baseUnitsToHuman(fee) };
    if (config.escrowMode === "demo-ledger") {
      await addBalance(job.contractor, job.token, payout);
      if (fee > 0n) await addBalance(config.treasuryAddress, job.token, fee);
    }
    await addLedger({ walletAddress: job.contractor, jobId: job.id, type: "Settled", amountBaseUnits: payout, token: job.token, counterparty: job.client, note: "verification PASS" });
    if (fee > 0n) await addLedger({ walletAddress: config.treasuryAddress, jobId: job.id, type: "FeeReceived", amountBaseUnits: fee, token: job.token, counterparty: job.client, note: `${job.feeBps} bps protocol fee` });
    await saveJob(job);
    return job.result;
  }

  async function unsignedCreateEscrowTx(job) {
    const tokenMint = config.tokenMints[job.token];
    const ata = (await getAssociatedTokenAddress(job.client, tokenMint)).address;
    const jobIdBytes = bs58decode(job.jobIdB58);
    const data = await encodeCreateEscrowData({
      jobIdBytes, amountBaseUnits: BigInt(job.amountBaseUnits),
      deadlineUnix: Math.floor(Date.parse(job.deadline) / 1000),
      specHashBytes: Uint8Array.from({ length: job.specHash.length / 2 }, (_, i) => parseInt(job.specHash.substr(i * 2, 2), 16)),
      feeBps: job.feeBps, lockDurationSec: job.lockDurationSec,
    });
    const keys = [
      { pubkey: job.escrowPda, signer: false, writable: true, name: "escrow" },
      { pubkey: job.vaultPda, signer: false, writable: true, name: "vault" },
      { pubkey: job.client, signer: true, writable: true, name: "client" },
      { pubkey: config.verifierAddress, signer: false, writable: false, name: "verifier" },
      { pubkey: config.treasuryAddress, signer: false, writable: false, name: "treasury" },
      { pubkey: tokenMint, signer: false, writable: false, name: "token_mint" },
      { pubkey: ata, signer: false, writable: true, name: "client_token_account" },
      { pubkey: TOKEN_PROGRAM_ID, signer: false, writable: false, name: "token_program" },
      { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, signer: false, writable: false, name: "associated_token_program" },
      { pubkey: SYSTEM_PROGRAM_ID, signer: false, writable: false, name: "system_program" },
    ];
    return {
      programId: config.programId, instruction: "create_escrow", escrowMode: config.escrowMode,
      dataHex: toHex(data), discriminatorHex: toHex(data.subarray(0, 8)), accounts: keys,
      note: "Demo-ledger mode: PDAs derived exactly as on-chain; payload is the real unsigned instruction for protocol/client.ts. Sign+send to execute on-chain once the program is deployed.",
    };
  }
  async function unsignedSettleTx(job) {
    const tokenMint = config.tokenMints[job.token];
    return {
      programId: config.programId, instruction: "settle_pass", escrowMode: config.escrowMode,
      dataHex: toHex(await encodeSimpleIxData("settle_pass")),
      accounts: [
        { pubkey: job.escrowPda, signer: false, writable: true, name: "escrow" },
        { pubkey: job.vaultPda, signer: false, writable: true, name: "vault" },
        { pubkey: tokenMint, signer: false, writable: false, name: "token_mint" },
        { pubkey: config.verifierAddress, signer: true, writable: true, name: "verifier" },
        { pubkey: job.contractor, signer: false, writable: true, name: "contractor" },
        { pubkey: (await getAssociatedTokenAddress(job.contractor, tokenMint)).address, signer: false, writable: true, name: "contractor_token_account" },
        { pubkey: config.treasuryAddress, signer: false, writable: true, name: "treasury" },
        { pubkey: (await getAssociatedTokenAddress(config.treasuryAddress, tokenMint)).address, signer: false, writable: true, name: "treasury_token_account" },
        { pubkey: job.client, signer: false, writable: true, name: "client" },
        { pubkey: TOKEN_PROGRAM_ID, signer: false, writable: false, name: "token_program" },
        { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, signer: false, writable: false, name: "associated_token_program" },
        { pubkey: SYSTEM_PROGRAM_ID, signer: false, writable: false, name: "system_program" },
      ],
      note: "Verifier-signed settle_pass instruction.",
    };
  }

  function issueNonce(wallet) {
    if (!isValidPubkey(wallet)) throw err(400, "INVALID_WALLET", "wallet must be a base58 Solana public key (32 bytes)");
    const nonceBytes = crypto.getRandomValues(new Uint8Array(16));
    const nonce = [...nonceBytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    const issuedAt = iso(now());
    const message = `AnyJob authentication\nwallet: ${wallet}\nnonce: ${nonce}\nuri: https://anyjob.pro\nissuedAt: ${issuedAt}`;
    const expiresAt = iso(now() + 5 * 60 * 1000);
    return { nonce, message, expiresAt };
  }
  async function authenticate(req) {
    const wallet = req.headers.get("x-wallet-address");
    const signature = req.headers.get("x-signature");
    if (!wallet || !signature) throw err(401, "AUTH_REQUIRED", "Send X-Wallet-Address and X-Signature headers (see GET /v1/auth/nonce)");
    if (!isValidPubkey(wallet)) throw err(401, "INVALID_WALLET", "X-Wallet-Address is not a valid Solana public key");
    const rec = await store.get(`nonce:${wallet}`);
    if (!rec || Date.parse(rec.expiresAt) <= now()) throw err(401, "NONCE_EXPIRED", "Nonce missing/expired — call GET /v1/auth/nonce and sign the message");
    const nonceHeader = req.headers.get("x-nonce");
    if (nonceHeader && nonceHeader !== rec.nonce) throw err(401, "NONCE_MISMATCH", "X-Nonce does not match issued nonce");
    const candidates = [
      new TextEncoder().encode(rec.message),
      new TextEncoder().encode(rec.nonce),
      Uint8Array.from({ length: rec.nonce.length / 2 }, (_, i) => parseInt(rec.nonce.substr(i * 2, 2), 16)),
    ];
    let ok = false;
    for (const m of candidates) { if (await verifyEd25519(wallet, m, signature)) { ok = true; break; } }
    if (!ok) throw err(401, "BAD_SIGNATURE", "Signature verification failed for the issued nonce message");
    await store.delete(`nonce:${wallet}`);
    return wallet;
  }

  async function readBody(req) {
    const raw = await req.text();
    if (!raw) return {};
    if (raw.length > 5 * 1024 * 1024) throw err(413, "BODY_TOO_LARGE", "request body exceeds 5 MB");
    try { return JSON.parse(raw); } catch { throw err(400, "BAD_JSON", "request body must be valid JSON"); }
  }
  function parseDateParam(v, name) {
    if (!v) return null;
    const t = /^\d+$/.test(v) ? Number(v) * (v.length <= 10 ? 1000 : 1) : Date.parse(v);
    if (Number.isNaN(t)) throw err(400, "BAD_DATE", `${name} must be ISO date or unix seconds`);
    return t;
  }
  async function withJobLock(id, fn) {
    const prev = submitLocks.get(id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    submitLocks.set(id, run.catch(() => {}));
    return run;
  }

  async function createJob(client, body) {
    const t = now();
    const title = String(body.title ?? "").trim();
    const description = String(body.description ?? "").trim();
    if (!title) throw err(400, "MISSING_TITLE", "title is required");
    if (!description) throw err(400, "MISSING_DESCRIPTION", "description is required");
    const token = String(body.token ?? "USDC").toUpperCase();
    if (!["USDC", "USDT"].includes(token)) throw err(400, "BAD_TOKEN", "token must be USDC or USDT");
    let amountBase;
    try { amountBase = body.amountBaseUnits ? BigInt(body.amountBaseUnits) : humanToBaseUnits(body.reward ?? body.amount ?? body.rewardHuman ?? "0"); }
    catch (e) { throw err(400, "BAD_AMOUNT", e.message); }
    if (amountBase <= 0n) throw err(400, "BAD_AMOUNT", "reward must be > 0");
    const feeBpsReq = body.feeBps === undefined ? config.feeBps : Number(body.feeBps);
    if (!Number.isInteger(feeBpsReq) || feeBpsReq < 0 || feeBpsReq > 1000) throw err(400, "BAD_FEE", "feeBps must be an integer 0..1000");
    let deadlineMs;
    if (body.deadlineISO) deadlineMs = Date.parse(body.deadlineISO);
    else if (body.deadlineUnix) deadlineMs = Number(body.deadlineUnix) * 1000;
    else if (body.deadlineMsFromNow !== undefined) deadlineMs = t + Number(body.deadlineMsFromNow);
    else if (body.deadlineHoursFromNow) deadlineMs = t + Number(body.deadlineHoursFromNow) * 3600_000;
    else deadlineMs = t + 24 * 3600_000;
    if (Number.isNaN(deadlineMs) || deadlineMs <= t) throw err(400, "BAD_DEADLINE", "deadline must be in the future");
    const verification = body.verification ?? { type: "none" };
    const specErrors = validateVerificationSpec(verification);
    if (specErrors.length) throw err(400, "BAD_VERIFICATION", `invalid verification spec: ${specErrors.join("; ")}`, { errors: specErrors });
    const totalSec = Math.floor((deadlineMs - t) / 1000);
    let lockDurationSec = body.lockDurationSec ? Math.floor(Number(body.lockDurationSec)) : Math.min(lockCapSec, Math.max(5, Math.floor(totalSec * 0.25)));
    lockDurationSec = Math.max(1, Math.min(lockCapSec, lockDurationSec, totalSec));

    if (config.escrowMode === "demo-ledger") {
      const bal = BigInt((await getBalances(client))[token] ?? "0");
      if (bal < amountBase) throw err(402, "INSUFFICIENT_DEMO_BALANCE", `demo balance ${baseUnitsToHuman(bal)} ${token} < reward ${baseUnitsToHuman(amountBase)} ${token} — call POST /v1/faucet first`, { balanceHuman: baseUnitsToHuman(bal) });
      await addBalance(client, token, -amountBase);
    }
    const id = crypto.randomUUID();
    const jobIdBytes = await sha256(id);
    const specForHash = { ...verification, testFiles: verification.testFiles ? Object.keys(verification.testFiles) : undefined };
    const specHash = await sha256hex(canonicalJson({ title, description, token, rewardHuman: baseUnitsToHuman(amountBase), deadline: iso(deadlineMs), verification: specForHash }));
    const escrow = await deriveEscrowPda(client, jobIdBytes, config.programId);
    const vault = await deriveVaultPda(escrow.address, config.programId);
    const job = {
      id, title, description, token, amountBaseUnits: amountBase.toString(), rewardHuman: baseUnitsToHuman(amountBase),
      feeBps: feeBpsReq, client, verifier: config.verifierAddress, treasury: config.treasuryAddress,
      contractor: null, status: "OPEN", verification,
      deadline: iso(deadlineMs), createdAt: iso(t), createdAtMs: t, updatedAt: iso(t),
      lockDurationSec, claimedAt: null, lockExpiresAt: null, unlockCount: 0,
      jobIdB58: bs58encode(jobIdBytes), specHash,
      escrowPda: escrow.address, escrowBump: escrow.bump, vaultPda: vault.address, vaultBump: vault.bump,
      tokenMint: config.tokenMints[token],
      escrowFunded: config.escrowMode !== "onchain", fundedTxSignature: null, fundedAt: null,
      escrowExplorerUrl: explorerAddressUrl(escrow.address), escrowSolscanUrl: solscanAddressUrl(escrow.address),
      vaultExplorerUrl: explorerAddressUrl(vault.address),
      tags: Array.isArray(body.tags) ? body.tags.map(String) : [], submissions: [],
    };
    await saveJob(job);
    await addLedger({ walletAddress: client, jobId: id, type: "Deposited", amountBaseUnits: -amountBase, token, note: "locked into PDA vault (demo-ledger)" });
    return jsonRes(201, { job: publicJob(job), escrow: { pda: job.escrowPda, vault: job.vaultPda, explorerUrl: job.escrowExplorerUrl, solscanUrl: job.escrowSolscanUrl }, unsignedTx: await unsignedCreateEscrowTx(job) });
  }

  async function handle(req) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/$/, "") || "/";
    const method = req.method;
    try {
      if (method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      if ((path === "/" || path === "/v1") && method === "GET") {
        return jsonRes(200, {
          service: "anyjob-api", status: "ok", version: "0.1.0", runtime: "cloudflare-workers",
          message: "AnyJob REST API (Solana Devnet escrow marketplace). All endpoints live under /v1 — start with /v1/health or the OpenAPI spec.",
          network: "devnet", escrowMode: config.escrowMode, programId: config.programId,
          links: { health: "/v1/health", openapi: "/v1/openapi.json", jobs: "/v1/jobs", proof: "/v1/proof", balances: "/v1/balances" },
          web: "https://anyjob.pro",
        });
      }
      if ((path === "/v1/health" || path === "/health") && method === "GET") {
        await sweep();
        const jobs = await allJobs();
        return jsonRes(200, {
          status: "ok", service: "anyjob-api", runtime: "cloudflare-workers", version: "0.1.0", time: iso(now()),
          network: "devnet", rpcUrl: config.rpcUrl, escrowMode: config.escrowMode, demoMode: config.demoMode,
          programId: config.programId, verifier: config.verifierAddress, treasury: config.treasuryAddress,
          feeBps: config.feeBps, jsonSchemaEngine: "builtin-subset",
          sandbox: { json_schema: true, sha256: true, unit_test: false, note: "unit_test subprocess sandbox unavailable in Workers; use the Node deployment for unit_test jobs" },
          store: store.backend, tokenMints: config.tokenMints,
          counts: { jobs: jobs.length, open: jobs.filter((j) => j.status === "OPEN").length, claimed: jobs.filter((j) => j.status === "CLAIMED").length, settled: jobs.filter((j) => j.status === "SETTLED").length, refunded: jobs.filter((j) => j.status === "REFUNDED").length },
        });
      }
      if (path === "/v1/auth/nonce" && method === "GET") {
        const wallet = url.searchParams.get("wallet") ?? "";
        const n = issueNonce(wallet);
        await store.set(`nonce:${wallet}`, n);
        return jsonRes(200, { wallet, ...n });
      }
      if (path === "/v1/openapi.json" && method === "GET") return jsonRes(200, openApiSpec(config));
      if (path === "/v1/jobs" && method === "GET") {
        await sweep();
        const status = url.searchParams.get("status");
        const token = url.searchParams.get("token");
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        let jobs = (await allJobs()).sort((a, b) => b.createdAtMs - a.createdAtMs);
        if (status) jobs = jobs.filter((j) => j.status === status.toUpperCase());
        if (token) jobs = jobs.filter((j) => j.token === token.toUpperCase());
        if (q) jobs = jobs.filter((j) => (j.title + " " + j.description).toLowerCase().includes(q));
        const limit = Math.min(Number(url.searchParams.get("limit") ?? 100) || 100, 500);
        const offset = Number(url.searchParams.get("offset") ?? 0) || 0;
        return jsonRes(200, { jobs: jobs.slice(offset, offset + limit).map(publicJob), total: jobs.length });
      }
      if (path === "/v1/jobs/dry-run" && method === "POST") {
        const body = await readBody(req);
        const result = await verifierDryRun(body.verification, body.sampleDeliverable ?? body.deliverable);
        return jsonRes(200, { dryRun: true, ...result });
      }
      if (path === "/v1/jobs" && method === "POST") {
        const client = await authenticate(req);
        const body = await readBody(req);
        return await createJob(client, body);
      }
      const m = path.match(/^\/v1\/jobs\/([^/]+)(?:\/(claim|submit|release|refund-tx|result|escrow-tx|fund-tx))?$/);
      if (m) {
        const [, id, action] = m;
        let job = await getJob(id);
        if (!job) throw err(404, "JOB_NOT_FOUND", `job ${id} not found`);
        await sweep(job); job = await getJob(id);
        if (!action && method === "GET") return jsonRes(200, { job: publicJob(job) });
        if (action === "fund-tx" && method === "GET") {
          return jsonRes(200, { jobId: job.id, escrowFunded: !!job.escrowFunded, unsignedTx: await unsignedCreateEscrowTx(job) });
        }
        if (action === "escrow-tx" && method === "POST") {
          const client = await authenticate(req);
          const body = await readBody(req);
          if (job.client !== client) throw err(403, "NOT_CLIENT", "only the job client can confirm escrow funding");
          const txSignature = String(body.txSignature ?? "");
          if (!txSignature) throw err(400, "MISSING_TX", "body.txSignature is required");
          if (config.escrowMode === "onchain") await verifyEscrowFunding(job, txSignature);
          job.escrowFunded = true; job.fundedTxSignature = txSignature; job.fundedAt = iso(now());
          await saveJob(job);
          return jsonRes(200, { funded: true, txSignature, job: publicJob(job) });
        }
        if (action === "result" && method === "GET") {
          const last = (job.submissions ?? []).at(-1) ?? null;
          return jsonRes(200, { jobId: job.id, status: job.status, result: job.result ?? (last ? { pass: last.pass, submissionId: last.id } : null), lastSubmission: last, submissions: job.submissions ?? [] });
        }
        if (action === "claim" && method === "POST") {
          await readBody(req).catch(() => ({}));
          const contractor = await authenticate(req);
          await sweep(job); job = await getJob(id);
          if (job.status === "SETTLED" || job.status === "REFUNDED") throw err(409, "JOB_CLOSED", `job is ${job.status}`);
          if (config.escrowMode === "onchain" && !job.escrowFunded) throw err(409, "ESCROW_NOT_FUNDED", "escrow is not funded on-chain yet — client must send create_escrow and confirm via POST /v1/jobs/:id/escrow-tx");
          if (Date.parse(job.deadline) <= now()) throw err(409, "DEADLINE_PASSED", "job deadline has passed");
          if (job.client === contractor) throw err(409, "SELF_CLAIM", "client cannot claim their own job");
          if (job.status === "CLAIMED" && job.contractor) {
            if (job.contractor === contractor && Date.parse(job.lockExpiresAt) > now()) return jsonRes(200, { job: publicJob(job), alreadyClaimed: true });
            if (Date.parse(job.lockExpiresAt) > now()) throw err(409, "JOB_CLAIMED", `job is locked by ${job.contractor} until ${job.lockExpiresAt}`);
          }
          const active = (await allJobs()).find((j) => j.id !== id && j.status === "CLAIMED" && j.contractor === contractor && Date.parse(j.lockExpiresAt) > now());
          if (active) throw err(409, "ACTIVE_LOCK_EXISTS", `wallet already holds active lock on job ${active.id} (1-lock-per-contractor rule)`, { activeJobId: active.id });
          const lockMs = Math.min(job.lockDurationSec * 1000, Date.parse(job.deadline) - now());
          job.status = "CLAIMED"; job.contractor = contractor;
          job.claimedAt = iso(now()); job.lockExpiresAt = iso(now() + lockMs);
          await saveJob(job);
          return jsonRes(200, { job: publicJob(job) });
        }
        if (action === "release" && method === "POST") {
          await readBody(req).catch(() => ({}));
          const contractor = await authenticate(req);
          await sweep(job); job = await getJob(id);
          if (job.status !== "CLAIMED" || job.contractor !== contractor) throw err(409, "NOT_CLAIMANT", "only the active contractor can release this job");
          unlockJob(job, "released_by_contractor"); await saveJob(job);
          return jsonRes(200, { job: publicJob(job) });
        }
        if (action === "submit" && method === "POST") {
          const contractor = await authenticate(req);
          const body = await readBody(req);
          const deliverable = body.deliverable ?? body.files ?? body.content ?? body.output;
          if (deliverable === undefined) throw err(400, "MISSING_DELIVERABLE", "body.deliverable is required");
          return await withJobLock(id, async () => {
            let fresh = await getJob(id); await sweep(fresh); fresh = await getJob(id);
            if (fresh.status !== "CLAIMED" || fresh.contractor !== contractor) throw err(409, "NOT_CLAIMANT", "job is not actively claimed by this wallet");
            if (!fresh.lockExpiresAt || Date.parse(fresh.lockExpiresAt) <= now()) throw err(409, "LOCK_EXPIRED", "claim lock has expired; job returned to the board");
            const result = await runVerification(fresh.verification, deliverable);
            const submission = {
              id: crypto.randomUUID(), at: iso(now()), by: contractor, pass: result.pass,
              checks: result.checks, logs: result.logs, durationMs: result.durationMs,
              deliverableSha256: await sha256hex(typeof deliverable === "string" ? deliverable : canonicalJson(deliverable)),
              ...(result.sandboxUnavailable ? { sandboxUnavailable: true } : {}),
            };
            const j = await getJob(id);
            j.submissions = [...(j.submissions ?? []), submission];
            let settled = null, settlementError = null;
            if (result.pass) {
              try { settled = await settleJob(j, submission); }
              catch (e) { settlementError = e.message; await saveJob(j); }
            } else await saveJob(j);
            return jsonRes(200, {
              pass: result.pass, jobStatus: (settled ? "SETTLED" : "CLAIMED"),
              checks: result.checks, logs: result.logs, durationMs: result.durationMs,
              submission, settlement: settled, ...(settlementError ? { settlementError } : {}),
              job: publicJob(await getJob(id)),
              ...(result.sandboxUnavailable ? { sandboxUnavailable: true } : {}),
            });
          });
        }
        if (action === "refund-tx" && method === "POST") {
          await readBody(req).catch(() => ({}));
          await sweep(job); job = await getJob(id);
          if (job.status === "SETTLED") throw err(409, "ALREADY_SETTLED", "job already settled");
          if (job.status === "REFUNDED") return jsonRes(200, { refunded: true, alreadyRefunded: true, job: publicJob(job) });
          if (Date.parse(job.deadline) > now()) throw err(409, "NOT_EXPIRED", `job deadline ${job.deadline} not reached yet`);
          if (config.escrowMode === "onchain") {
            return jsonRes(501, { error: { code: "ONCHAIN_SUBMIT_UNSUPPORTED", message: "on-chain refund submission is not supported in the Workers build — submit unsignedTx with any funded wallet (permissionless)" }, unsignedTx: await unsignedRefundTx(job), job: publicJob(job) });
          }
          await refundJob(job, "deadline_passed_via_refund_tx");
          return jsonRes(200, { refunded: true, job: publicJob(await getJob(id)), unsignedTx: { programId: config.programId, instruction: "refund_expired", dataHex: toHex(await encodeSimpleIxData("refund_expired")), escrow: (await getJob(id)).escrowPda } });
        }
        throw err(405, "METHOD_NOT_ALLOWED", `${method} ${path} not supported`);
      }
      if (path === "/v1/proof" && method === "GET") {
        await sweep();
        const wallet = url.searchParams.get("wallet") ?? "";
        if (wallet && !isValidPubkey(wallet)) throw err(400, "INVALID_WALLET", "wallet must be a base58 Solana public key");
        const fromMs = parseDateParam(url.searchParams.get("from"), "from");
        const toMs = parseDateParam(url.searchParams.get("to"), "to");
        if (fromMs !== null && toMs !== null && fromMs > toMs) throw err(400, "BAD_RANGE", "from must be <= to");
        let entries = await allLedger();
        if (wallet) entries = entries.filter((e) => e.wallet === wallet);
        if (fromMs !== null) entries = entries.filter((e) => e.atMs >= fromMs);
        if (toMs !== null) entries = entries.filter((e) => e.atMs <= toMs);
        const jobsAll = await allJobs();
        const summary = {};
        for (const token of ["USDC", "USDT"]) {
          const t = entries.filter((e) => e.token === token);
          const sum = (type) => t.filter((e) => e.type === type).reduce((a, e) => a + BigInt(e.amountBaseUnits), 0n);
          const locked = jobsAll.filter((j) => j.token === token && (!wallet || j.client === wallet) && (j.status === "OPEN" || j.status === "CLAIMED"))
            .reduce((a, j) => a + BigInt(j.amountBaseUnits), 0n);
          const dep = sum("Deposited");
          summary[token] = {
            deposited: baseUnitsToHuman(dep < 0n ? -dep : dep),
            settled: baseUnitsToHuman(sum("Settled")), refunded: baseUnitsToHuman(sum("Refunded")),
            feesReceived: baseUnitsToHuman(sum("FeeReceived")), demoCredited: baseUnitsToHuman(sum("DemoCredited")),
            currentlyLocked: baseUnitsToHuman(locked),
          };
        }
        if ((url.searchParams.get("format") ?? "") === "csv") {
          const rows = [["timestamp", "type", "amount", "token", "jobId", "escrowPda", "solscanUrl"].join(",")];
          for (const e of entries) rows.push([e.at, e.type, e.amountHuman, e.token, e.jobId ?? "", e.escrowPda ?? "", e.solscanUrl ?? ""].join(","));
          return new Response(rows.join("\n"), { status: 200, headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": "attachment; filename=\"anyjob-proof.csv\"" } });
        }
        return jsonRes(200, { wallet: wallet || null, from: fromMs ? iso(fromMs) : null, to: toMs ? iso(toMs) : null, summary, entries, count: entries.length });
      }
      if (path === "/v1/balances" && method === "GET") {
        const wallet = url.searchParams.get("wallet") ?? "";
        if (!isValidPubkey(wallet)) throw err(400, "INVALID_WALLET", "wallet query param must be a base58 Solana public key");
        return jsonRes(200, { wallet, balances: await balancesHuman(wallet), mode: config.escrowMode });
      }
      if (path === "/v1/faucet" && method === "POST") {
        if (!config.demoMode) throw err(403, "DEMO_DISABLED", "faucet disabled (DEMO_MODE=false)");
        const wallet = await authenticate(req);
        const body = await readBody(req);
        const token = (body.token ?? "USDC").toUpperCase();
        if (!["USDC", "USDT"].includes(token)) throw err(400, "BAD_TOKEN", "token must be USDC or USDT");
        let amount;
        try { amount = humanToBaseUnits(body.amountHuman ?? body.amount ?? "1000"); } catch (e) { throw err(400, "BAD_AMOUNT", e.message); }
        if (amount <= 0n) throw err(400, "BAD_AMOUNT", "amount must be > 0");
        const cap = humanToBaseUnits("10000");
        if (amount > cap) amount = cap;
        await addBalance(wallet, token, amount);
        await addLedger({ walletAddress: wallet, jobId: null, type: "DemoCredited", amountBaseUnits: amount, token, note: "devnet demo faucet" });
        return jsonRes(200, { credited: { token, amountHuman: baseUnitsToHuman(amount) }, balances: await balancesHuman(wallet) });
      }
      throw err(404, "NOT_FOUND", `${method} ${path} not found`);
    } catch (e) {
      if (e instanceof HttpError) {
        const res = jsonRes(e.status, { error: { code: e.code, message: e.message, ...e.extra } });
        for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
        return res;
      }
      console.error(e);
      const res = jsonRes(500, { error: { code: "INTERNAL", message: String(e?.message ?? e) } });
      for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
      return res;
    }
  }

  const handler = async (req) => {
    const res = await handle(req);
    for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
    return res;
  };
  handler.config = config;
  handler.store = store;
  return handler;
}

export function openApiSpec(config) {
  return {
    openapi: "3.1.0",
    info: { title: "AnyJob API (Cloudflare Workers)", version: "0.1.0", description: "Wallet-signature auth: GET /auth/nonce, sign with Ed25519, send X-Wallet-Address/X-Signature/X-Nonce. unit_test sandbox unavailable on Workers (see /health sandbox field)." },
    paths: {
      "/health": { get: { summary: "Health + sandbox capabilities" } },
      "/auth/nonce": { get: { summary: "Issue single-use auth nonce for ?wallet=" } },
      "/jobs": { get: { summary: "List jobs" }, post: { summary: "Create job + lock escrow (auth)" } },
      "/jobs/dry-run": { post: { summary: "Validate verification spec against a sample" } },
      "/jobs/{id}": { get: { summary: "Get job" } },
      "/jobs/{id}/claim": { post: { summary: "Claim job (auth, 1 lock/wallet)" } },
      "/jobs/{id}/submit": { post: { summary: "Submit deliverable; PASS settles (auth)" } },
      "/jobs/{id}/release": { post: { summary: "Release claimed job (auth)" } },
      "/jobs/{id}/refund-tx": { post: { summary: "Crank deadline refund" } },
      "/jobs/{id}/result": { get: { summary: "Latest verification result" } },
      "/proof": { get: { summary: "Date-filtered proof statement; ?format=csv for CSV" } },
      "/balances": { get: { summary: "Demo balances for ?wallet=" } },
      "/faucet": { post: { summary: "Demo faucet credit (auth)" } },
    },
  };
}

export { MemoryStore };
