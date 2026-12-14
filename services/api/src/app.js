// AnyJob REST API (Stage 1–4): wallet-signature auth, job board, exclusive
// claim locks (1 active lock / contractor), automated verification sandbox,
// demo-ledger escrow mirroring the on-chain Anchor state machine, and
// date-filtered proof statements. Zero required runtime dependencies.
import { createServer } from "node:http";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { join, extname, resolve, sep } from "node:path";
import { createStore } from "./store.js";
import {
  PROGRAM_ID as DEFAULT_PROGRAM_ID, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID,
  isValidPubkey, bs58encode, bs58decode, sha256, sha256hex, verifyEd25519, generateKeypair,
  keypairFromSecret, deriveEscrowPda, deriveVaultPda, getAssociatedTokenAddress,
  encodeCreateEscrowData, encodeSimpleIxData, humanToBaseUnits, baseUnitsToHuman,
  explorerAddressUrl, solscanAddressUrl, solscanTxUrl,
} from "./solana.js";
import { validateVerificationSpec, runVerification, dryRun as verifierDryRun, canonicalJson } from "./verifier.js";

const ZERO32 = "11111111111111111111111111111111";
class HttpError extends Error { constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; } }
const err = (status, code, msg, extra) => new HttpError(status, code, msg, extra);

function loadOrCreateKeypair(path, envSecret) {
  if (envSecret) {
    try {
      const arr = JSON.parse(envSecret);
      return keypairFromSecret(Buffer.from(arr));
    } catch { return keypairFromSecret(Buffer.from(envSecret.replace(/^0x/, ""), "hex")); }
  }
  if (existsSync(path)) {
    try { return keypairFromSecret(Buffer.from(JSON.parse(readFileSync(path, "utf8")))); } catch {}
  }
  const kp = generateKeypair();
  try { writeFileSync(path, kp.toSolanaCliJson(), { mode: 0o600 }); chmodSync(path, 0o600); } catch {}
  return kp;
}

export function loadConfig(env = process.env) {
  const dataDir = env.ANYJOB_DATA_DIR || join(process.cwd(), "data");
  const demoMint = (label) => bs58encode(sha256(`anyjob-demo-${label}-mint`));
  return {
    port: Number(env.PORT || 8787),
    host: env.HOST || "0.0.0.0",
    dataDir,
    storeBackend: env.ANYJOB_STORE || "auto",
    escrowMode: env.ESCROW_MODE || "demo-ledger", // demo-ledger | onchain
    rpcUrl: env.SOLANA_RPC_URL || "https://api.devnet.solana.com",
    programId: env.ANYJOB_ESCROW_PROGRAM_ID || DEFAULT_PROGRAM_ID,
    feeBps: Number(env.ANYJOB_FEE_BPS ?? 250),
    demoMode: env.DEMO_MODE !== "false",
    sandboxTimeoutMs: Number(env.ANYJOB_SANDBOX_TIMEOUT_MS || 10000),
    webDir: env.ANYJOB_WEB_DIR || "",
    verifierKeypairPath: env.ANYJOB_VERIFIER_KEYPAIR || join(dataDir, "verifier-keypair.json"),
    treasuryKeypairPath: env.ANYJOB_TREASURY_KEYPAIR || join(dataDir, "treasury-keypair.json"),
    tokenMints: {
      USDC: env.ANYJOB_USDC_MINT || "4zMMC9srt5Ri5X14rLrRxaDLTwTzhjpBSxYbzWX3vkJ",
      USDT: env.ANYJOB_USDT_MINT || demoMint("usdt"),
    },
    env,
  };
}

export async function createApp(config = loadConfig()) {
  const store = await createStore({ backend: config.storeBackend, dataDir: config.dataDir });
  const verifierKp = loadOrCreateKeypair(config.verifierKeypairPath, config.env?.ANYJOB_VERIFIER_PRIVATE_KEY);
  const treasuryKp = config.env?.ANYJOB_TREASURY_WALLET
    ? { publicKey: config.env.ANYJOB_TREASURY_WALLET }
    : loadOrCreateKeypair(config.treasuryKeypairPath, config.env?.ANYJOB_TREASURY_PRIVATE_KEY);
  config.verifierAddress = verifierKp.publicKey;
  config.treasuryAddress = treasuryKp.publicKey;

  // Optional AJV (full JSON Schema) when installed; built-in subset otherwise.
  let ajvValidate = null;
  try {
    const { default: Ajv } = await import("ajv");
    const ajv = new Ajv({ allErrors: true, strict: false });
    ajvValidate = (schema, value) => {
      try {
        const v = ajv.compile(schema);
        return v(value) ? [] : (v.errors ?? []).map((e) => `${e.instancePath || "$"} ${e.message}`);
      } catch (e) { return [`invalid schema: ${e.message}`]; }
    };
  } catch { ajvValidate = null; }
  config.jsonSchemaEngine = ajvValidate ? "ajv" : "builtin-subset";

  const now = () => Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const lockCapSec = 3600;

  // ---------- store helpers ----------
  const getJob = (id) => store.get(`job:${id}`);
  const saveJob = (job) => { job.updatedAt = iso(now()); store.set(`job:${job.id}`, job); };
  const allJobs = () => store.list("job:");
  function nextSeq() { const k = "seq:ledger"; const v = (store.get(k)?.v ?? 0) + 1; store.set(k, { v }); return v; }
  function addLedger({ walletAddress, jobId, type, amountBaseUnits, token, counterparty = null, note = "", txSignature = null }) {
    const id = randomUUID();
    const entry = {
      id, seq: nextSeq(), wallet: walletAddress, jobId: jobId ?? null, type,
      amountBaseUnits: String(amountBaseUnits), amountHuman: baseUnitsToHuman(amountBaseUnits),
      token, counterparty, note, at: iso(now()), atMs: now(),
      escrowPda: jobId ? (getJob(jobId)?.escrowPda ?? null) : null,
      txSignature, solscanTxUrl: txSignature ? solscanTxUrl(txSignature) : null,
      solscanUrl: null, explorerUrl: null,
    };
    if (entry.escrowPda) { entry.solscanUrl = solscanAddressUrl(entry.escrowPda); entry.explorerUrl = explorerAddressUrl(entry.escrowPda); }
    store.set(`ledger:${id}`, entry);
    return entry;
  }
  const allLedger = () => store.list("ledger:").sort((a, b) => a.seq - b.seq);
  function getBalances(wallet) { return store.get(`balance:${wallet}`) ?? { USDC: "0", USDT: "0" }; }
  function addBalance(wallet, token, deltaBase) {
    const b = getBalances(wallet);
    b[token] = (BigInt(b[token] ?? "0") + BigInt(deltaBase)).toString();
    store.set(`balance:${wallet}`, b);
    return b;
  }
  const balancesHuman = (wallet) => {
    const b = getBalances(wallet);
    return { USDC: baseUnitsToHuman(b.USDC ?? "0"), USDT: baseUnitsToHuman(b.USDT ?? "0"), baseUnits: b };
  };

  // ---------- domain transitions ----------
  function publicJob(job) {
    if (!job) return null;
    const { testFiles, ...verification } = job.verification ?? {};
    const pubVerification = { ...verification };
    if (testFiles) pubVerification.testFiles = Object.keys(testFiles); // names only, contents stay hidden
    return { ...job, verification: pubVerification, submissions: (job.submissions ?? []).map(({ deliverableSha256, ...s }) => s) };
  }
  function unlockJob(job, reason) {
    job.status = "OPEN"; job.contractor = null; job.claimedAt = null; job.lockExpiresAt = null;
    job.lastUnlockReason = reason; job.unlockCount = (job.unlockCount ?? 0) + 1;
  }
  function refundJob(job, reason) {
    const amount = BigInt(job.amountBaseUnits);
    job.status = "REFUNDED"; job.refundedAt = iso(now()); job.refundReason = reason;
    job.contractor = null; job.lockExpiresAt = null;
    if (config.escrowMode === "demo-ledger") addBalance(job.client, job.token, amount);
    addLedger({ walletAddress: job.client, jobId: job.id, type: "Refunded", amountBaseUnits: amount, token: job.token, note: reason });
    saveJob(job);
  }
  function sweep(jobArg = null) {
    const t = now();
    for (const job of jobArg ? [jobArg] : allJobs()) {
      if (!job || job.status === "SETTLED" || job.status === "REFUNDED") continue;
      let changed = false;
      if (job.status === "CLAIMED" && job.lockExpiresAt && Date.parse(job.lockExpiresAt) <= t) {
        unlockJob(job, "lock_expired"); changed = true;
      }
      if (t > Date.parse(job.deadline) && (job.status === "OPEN" || job.status === "CLAIMED")) {
        if (config.escrowMode === "demo-ledger") { refundJob(job, "deadline_passed_auto_refund"); continue; }
        job.status = "EXPIRED"; job.expiredAt = iso(t); changed = true;
      }
      if (changed) saveJob(job);
    }
  }

  async function settleJob(job, submission) {
    const amount = BigInt(job.amountBaseUnits);
    const fee = (amount * BigInt(job.feeBps)) / 10000n;
    const payout = amount - fee;
    let txSignature = null;
    if (config.escrowMode === "onchain") {
      // Real settlement: verifier submits settle_pass on-chain BEFORE we mark settled.
      const submitted = await submitOnchainIx(job, "settle_pass");
      txSignature = submitted.txSignature;
    }
    job.status = "SETTLED"; job.settledAt = iso(now());
    job.result = { pass: true, submissionId: submission?.id ?? null, payoutBaseUnits: payout.toString(), payoutHuman: baseUnitsToHuman(payout), feeBaseUnits: fee.toString(), feeHuman: baseUnitsToHuman(fee), ...(txSignature ? { txSignature, solscanTxUrl: solscanTxUrl(txSignature) } : {}) };
    if (config.escrowMode === "demo-ledger") {
      addBalance(job.contractor, job.token, payout);
      if (fee > 0n) addBalance(config.treasuryAddress, job.token, fee);
    }
    addLedger({ walletAddress: job.contractor, jobId: job.id, type: "Settled", amountBaseUnits: payout, token: job.token, counterparty: job.client, note: "verification PASS", txSignature });
    if (fee > 0n) addLedger({ walletAddress: config.treasuryAddress, jobId: job.id, type: "FeeReceived", amountBaseUnits: fee, token: job.token, counterparty: job.client, note: `${job.feeBps} bps protocol fee`, txSignature });
    saveJob(job);
    return job.result;
  }

  function unsignedRefundTx(job) {
    const tokenMint = config.tokenMints[job.token];
    return {
      programId: config.programId, instruction: "refund_expired", escrowMode: config.escrowMode,
      dataHex: encodeSimpleIxData("refund_expired").toString("hex"),
      accounts: [
        { pubkey: job.escrowPda, signer: false, writable: true, name: "escrow" },
        { pubkey: job.vaultPda, signer: false, writable: true, name: "vault" },
        { pubkey: tokenMint, signer: false, writable: false, name: "token_mint" },
        { pubkey: job.client, signer: false, writable: true, name: "client" },
        { pubkey: getAssociatedTokenAddress(job.client, tokenMint).address, signer: false, writable: true, name: "client_token_account" },
        { pubkey: config.verifierAddress, signer: true, writable: true, name: "caller" },
        { pubkey: TOKEN_PROGRAM_ID, signer: false, writable: false, name: "token_program" },
        { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, signer: false, writable: false, name: "associated_token_program" },
        { pubkey: SYSTEM_PROGRAM_ID, signer: false, writable: false, name: "system_program" },
      ],
      note: "Permissionless refund_expired (caller acts as crank signer and pays ATA rent if needed).",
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

  // Submit settle_pass / refund_expired as the verifier keypair (onchain mode).
  // config.onchainSubmit(job, kind) may be injected by tests to stub submission.
  async function submitOnchainIx(job, kind) {
    if (typeof config.onchainSubmit === "function") return config.onchainSubmit(job, kind);
    const secret = verifierKp.secretKey ? Uint8Array.from(verifierKp.secretKey) : null;
    if (!secret) throw err(500, "NO_VERIFIER_KEY", "verifier signing key not configured (set ANYJOB_VERIFIER_PRIVATE_KEY)");
    const unsigned = kind === "settle_pass" ? unsignedSettleTx(job) : unsignedRefundTx(job);
    const { Connection, Keypair, Transaction, TransactionInstruction, PublicKey } = await import("@solana/web3.js");
    const signer = Keypair.fromSecretKey(secret);
    if (signer.publicKey.toBase58() !== config.verifierAddress) {
      throw err(500, "VERIFIER_KEY_MISMATCH", `verifier keypair ${signer.publicKey.toBase58()} != configured verifier ${config.verifierAddress}`);
    }
    const conn = new Connection(config.rpcUrl, "confirmed");
    const ix = new TransactionInstruction({
      programId: new PublicKey(unsigned.programId),
      keys: unsigned.accounts.map((a) => ({ pubkey: new PublicKey(a.pubkey), isSigner: !!a.signer, isWritable: !!a.writable })),
      data: Buffer.from(unsigned.dataHex, "hex"),
    });
    const tx = new Transaction();
    tx.feePayer = signer.publicKey;
    const bh = await conn.getLatestBlockhash();
    tx.recentBlockhash = bh.blockhash;
    tx.add(ix);
    tx.sign(signer);
    const sig = await conn.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
    await conn.confirmTransaction({ signature: sig, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }, "confirmed");
    return { txSignature: sig };
  }

  function unsignedCreateEscrowTx(job) {
    const tokenMint = config.tokenMints[job.token];
    const ata = getAssociatedTokenAddress(job.client, tokenMint).address;
    const jobIdBytes = bs58decode(job.jobIdB58);
    const data = encodeCreateEscrowData({
      jobIdBytes, amountBaseUnits: BigInt(job.amountBaseUnits),
      deadlineUnix: Math.floor(Date.parse(job.deadline) / 1000),
      specHashBytes: Buffer.from(job.specHash, "hex"),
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
      dataHex: data.toString("hex"), discriminatorHex: data.subarray(0, 8).toString("hex"),
      accounts: keys, note: config.escrowMode === "onchain"
        ? "Sign with the client wallet and send to Solana Devnet; the API records the job as OPEN once funded (confirm via txSignature). Typed client: protocol/client.ts createCreateEscrowInstruction()."
        : "Demo-ledger mode: escrow PDAs are derived exactly as on-chain and the ledger mirrors create_escrow. This payload is the real unsigned instruction for the deployed program; sign+send it to execute on-chain.",
    };
  }
  function unsignedSettleTx(job) {
    const tokenMint = config.tokenMints[job.token];
    return {
      programId: config.programId, instruction: "settle_pass", escrowMode: config.escrowMode,
      dataHex: encodeSimpleIxData("settle_pass").toString("hex"),
      accounts: [
        { pubkey: job.escrowPda, signer: false, writable: true, name: "escrow" },
        { pubkey: job.vaultPda, signer: false, writable: true, name: "vault" },
        { pubkey: tokenMint, signer: false, writable: false, name: "token_mint" },
        { pubkey: config.verifierAddress, signer: true, writable: true, name: "verifier" },
        { pubkey: job.contractor, signer: false, writable: true, name: "contractor" },
        { pubkey: getAssociatedTokenAddress(job.contractor, tokenMint).address, signer: false, writable: true, name: "contractor_token_account" },
        { pubkey: config.treasuryAddress, signer: false, writable: true, name: "treasury" },
        { pubkey: getAssociatedTokenAddress(config.treasuryAddress, tokenMint).address, signer: false, writable: true, name: "treasury_token_account" },
        { pubkey: job.client, signer: false, writable: true, name: "client" },
        { pubkey: TOKEN_PROGRAM_ID, signer: false, writable: false, name: "token_program" },
        { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, signer: false, writable: false, name: "associated_token_program" },
        { pubkey: SYSTEM_PROGRAM_ID, signer: false, writable: false, name: "system_program" },
      ],
      note: "Verifier-signed settle_pass instruction (verifier key stays server-side).",
    };
  }

  // ---------- auth ----------
  function issueNonce(wallet) {
    if (!isValidPubkey(wallet)) throw err(400, "INVALID_WALLET", "wallet must be a base58 Solana public key (32 bytes)");
    const nonce = randomBytes(16).toString("hex");
    const issuedAt = iso(now());
    const message = `AnyJob authentication\nwallet: ${wallet}\nnonce: ${nonce}\nuri: https://anyjob.pro\nissuedAt: ${issuedAt}`;
    const expiresAt = iso(now() + 5 * 60 * 1000);
    store.set(`nonce:${wallet}`, { nonce, message, expiresAt });
    return { wallet, nonce, message, expiresAt };
  }
  function authenticate(req) {
    const wallet = req.headers["x-wallet-address"];
    const signature = req.headers["x-signature"];
    if (!wallet || !signature) throw err(401, "AUTH_REQUIRED", "Send X-Wallet-Address and X-Signature headers (see GET /v1/auth/nonce)");
    if (!isValidPubkey(wallet)) throw err(401, "INVALID_WALLET", "X-Wallet-Address is not a valid Solana public key");
    const rec = store.get(`nonce:${wallet}`);
    if (!rec || Date.parse(rec.expiresAt) <= now()) throw err(401, "NONCE_EXPIRED", "Nonce missing/expired — call GET /v1/auth/nonce and sign the message");
    const nonceHeader = req.headers["x-nonce"];
    if (nonceHeader && nonceHeader !== rec.nonce) throw err(401, "NONCE_MISMATCH", "X-Nonce does not match issued nonce");
    const candidates = [
      Buffer.from(rec.message, "utf8"),
      Buffer.from(rec.nonce, "utf8"),
      Buffer.from(rec.nonce, "hex"),
    ];
    const ok = candidates.some((m) => verifyEd25519(wallet, m, signature));
    if (!ok) throw err(401, "BAD_SIGNATURE", "Signature verification failed for the issued nonce message");
    store.delete(`nonce:${wallet}`); // single-use
    return wallet;
  }

  // ---------- http helpers ----------
  function sendJson(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
    res.end(body);
  }
  function sendError(res, e) {
    if (e instanceof HttpError) return sendJson(res, e.status, { error: { code: e.code, message: e.message, ...e.extra } });
    console.error(e);
    return sendJson(res, 500, { error: { code: "INTERNAL", message: String(e?.message ?? e) } });
  }
  async function readBody(req) {
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > 5 * 1024 * 1024) throw err(413, "BODY_TOO_LARGE", "request body exceeds 5 MB"); chunks.push(c); }
    const raw = Buffer.concat(chunks).toString("utf8");
    if (!raw) return {};
    try { return JSON.parse(raw); } catch { throw err(400, "BAD_JSON", "request body must be valid JSON"); }
  }
  function parseDateParam(v, name) {
    if (!v) return null;
    const t = /^\d+$/.test(v) ? Number(v) * (v.length <= 10 ? 1000 : 1) : Date.parse(v);
    if (Number.isNaN(t)) throw err(400, "BAD_DATE", `${name} must be ISO date or unix seconds`);
    return t;
  }

  const submitLocks = new Map();
  async function withJobLock(id, fn) {
    const prev = submitLocks.get(id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    submitLocks.set(id, run.catch(() => {}));
    return run;
  }

  // ---------- routes ----------
  async function handle(req, res) {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname.replace(/\/$/, "") || "/";
    const method = req.method;
    try {
      if (method === "OPTIONS") {
        res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "content-type,x-wallet-address,x-signature,x-nonce" });
        return res.end();
      }
      // service root (friendly landing instead of a bare 404)
      if ((path === "/" || path === "/v1") && method === "GET") {
        return sendJson(res, 200, {
          service: "anyjob-api", status: "ok", version: "0.1.0",
          message: "AnyJob REST API (Solana Devnet escrow marketplace). All endpoints live under /v1 — start with /v1/health or the OpenAPI spec.",
          network: "devnet", escrowMode: config.escrowMode, programId: config.programId,
          links: { health: "/v1/health", openapi: "/v1/openapi.json", jobs: "/v1/jobs", proof: "/v1/proof", balances: "/v1/balances" },
          web: "https://anyjob.pro",
        });
      }
      // health (also at root for load-balancer style checks)
      if ((path === "/v1/health" || path === "/health") && method === "GET") {
        sweep();
        const jobs = allJobs();
        return sendJson(res, 200, {
          status: "ok", service: "anyjob-api", version: "0.1.0", time: iso(now()),
          network: "devnet", rpcUrl: config.rpcUrl, escrowMode: config.escrowMode, demoMode: config.demoMode,
          programId: config.programId, verifier: config.verifierAddress, treasury: config.treasuryAddress,
          feeBps: config.feeBps, jsonSchemaEngine: config.jsonSchemaEngine, tokenMints: config.tokenMints,
          counts: { jobs: jobs.length, open: jobs.filter((j) => j.status === "OPEN").length, claimed: jobs.filter((j) => j.status === "CLAIMED").length, settled: jobs.filter((j) => j.status === "SETTLED").length, refunded: jobs.filter((j) => j.status === "REFUNDED").length },
        });
      }
      if (path === "/v1/auth/nonce" && method === "GET") {
        return sendJson(res, 200, issueNonce(url.searchParams.get("wallet") ?? ""));
      }
      if (path === "/v1/openapi.json" && method === "GET") return sendJson(res, 200, openApiSpec(config));
      if (path === "/openapi.json" && method === "GET") return sendJson(res, 200, openApiSpec(config));

      if (path === "/v1/jobs" && method === "GET") {
        sweep();
        const status = url.searchParams.get("status");
        const token = url.searchParams.get("token");
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        let jobs = allJobs().sort((a, b) => b.createdAtMs - a.createdAtMs);
        if (status) jobs = jobs.filter((j) => j.status === status.toUpperCase());
        if (token) jobs = jobs.filter((j) => j.token === token.toUpperCase());
        if (q) jobs = jobs.filter((j) => (j.title + " " + j.description).toLowerCase().includes(q));
        const limit = Math.min(Number(url.searchParams.get("limit") ?? 100) || 100, 500);
        const offset = Number(url.searchParams.get("offset") ?? 0) || 0;
        return sendJson(res, 200, { jobs: jobs.slice(offset, offset + limit).map(publicJob), total: jobs.length });
      }

      if (path === "/v1/jobs/dry-run" && method === "POST") {
        const body = await readBody(req);
        const result = await verifierDryRun(body.verification, body.sampleDeliverable ?? body.deliverable, { timeoutMs: config.sandboxTimeoutMs, ajvValidate });
        return sendJson(res, 200, { dryRun: true, ...result });
      }

      if (path === "/v1/jobs" && method === "POST") {
        const client = authenticate(req);
        const body = await readBody(req);
        return createJob(res, client, body);
      }

      const m = path.match(/^\/v1\/jobs\/([^/]+)(?:\/(claim|submit|release|refund-tx|result|escrow-tx|fund-tx))?$/);
      if (m) {
        const [, id, action] = m;
        let job = getJob(id);
        if (!job) throw err(404, "JOB_NOT_FOUND", `job ${id} not found`);
        sweep(job); job = getJob(id);

        if (!action && method === "GET") return sendJson(res, 200, { job: publicJob(job) });

        if (action === "fund-tx" && method === "GET") {
          return sendJson(res, 200, { jobId: job.id, escrowFunded: !!job.escrowFunded, unsignedTx: unsignedCreateEscrowTx(job) });
        }

        if (action === "escrow-tx" && method === "POST") {
          const client = authenticate(req);
          const body = await readBody(req);
          if (job.client !== client) throw err(403, "NOT_CLIENT", "only the job client can confirm escrow funding");
          const txSignature = String(body.txSignature ?? "");
          if (!txSignature) throw err(400, "MISSING_TX", "body.txSignature is required");
          if (config.escrowMode === "onchain") await verifyEscrowFunding(job, txSignature);
          job.escrowFunded = true; job.fundedTxSignature = txSignature; job.fundedAt = iso(now());
          saveJob(job);
          return sendJson(res, 200, { funded: true, txSignature, solscanTxUrl: solscanTxUrl(txSignature), job: publicJob(job) });
        }

        if (action === "result" && method === "GET") {
          const last = (job.submissions ?? []).at(-1) ?? null;
          return sendJson(res, 200, { jobId: job.id, status: job.status, result: job.result ?? (last ? { pass: last.pass, submissionId: last.id } : null), lastSubmission: last, submissions: job.submissions ?? [] });
        }

        if (action === "claim" && method === "POST") {
          await readBody(req).catch(() => ({}));
          const contractor = authenticate(req);
          sweep(job); job = getJob(id);
          if (job.status === "SETTLED" || job.status === "REFUNDED") throw err(409, "JOB_CLOSED", `job is ${job.status}`);
          if (config.escrowMode === "onchain" && !job.escrowFunded) throw err(409, "ESCROW_NOT_FUNDED", "escrow is not funded on-chain yet — client must send create_escrow and confirm via POST /v1/jobs/:id/escrow-tx");
          if (Date.parse(job.deadline) <= now()) throw err(409, "DEADLINE_PASSED", "job deadline has passed");
          if (job.client === contractor) throw err(409, "SELF_CLAIM", "client cannot claim their own job");
          if (job.status === "CLAIMED" && job.contractor) {
            if (job.contractor === contractor && Date.parse(job.lockExpiresAt) > now()) {
              return sendJson(res, 200, { job: publicJob(job), alreadyClaimed: true });
            }
            if (Date.parse(job.lockExpiresAt) > now()) throw err(409, "JOB_CLAIMED", `job is locked by ${job.contractor} until ${job.lockExpiresAt}`);
          }
          const active = allJobs().find((j) => j.id !== id && j.status === "CLAIMED" && j.contractor === contractor && Date.parse(j.lockExpiresAt) > now());
          if (active) throw err(409, "ACTIVE_LOCK_EXISTS", `wallet already holds active lock on job ${active.id} (1-lock-per-contractor rule)`, { activeJobId: active.id });
          const lockMs = Math.min(job.lockDurationSec * 1000, Date.parse(job.deadline) - now());
          job.status = "CLAIMED"; job.contractor = contractor;
          job.claimedAt = iso(now()); job.lockExpiresAt = iso(now() + lockMs);
          saveJob(job);
          return sendJson(res, 200, { job: publicJob(job) });
        }

        if (action === "release" && method === "POST") {
          await readBody(req).catch(() => ({}));
          const contractor = authenticate(req);
          sweep(job); job = getJob(id);
          if (job.status !== "CLAIMED" || job.contractor !== contractor) throw err(409, "NOT_CLAIMANT", "only the active contractor can release this job");
          unlockJob(job, "released_by_contractor"); saveJob(job);
          return sendJson(res, 200, { job: publicJob(job) });
        }

        if (action === "submit" && method === "POST") {
          const contractor = authenticate(req);
          const body = await readBody(req);
          const deliverable = body.deliverable ?? body.files ?? body.content ?? body.output;
          if (deliverable === undefined) throw err(400, "MISSING_DELIVERABLE", "body.deliverable is required");
          return await withJobLock(id, async () => {
            let fresh = getJob(id); sweep(fresh); fresh = getJob(id);
            if (fresh.status !== "CLAIMED" || fresh.contractor !== contractor) throw err(409, "NOT_CLAIMANT", "job is not actively claimed by this wallet");
            if (!fresh.lockExpiresAt || Date.parse(fresh.lockExpiresAt) <= now()) throw err(409, "LOCK_EXPIRED", "claim lock has expired; job returned to the board");
            const result = await runVerification(fresh.verification, deliverable, { timeoutMs: config.sandboxTimeoutMs, ajvValidate });
            const submission = {
              id: randomUUID(), at: iso(now()), by: contractor, pass: result.pass,
              checks: result.checks, logs: result.logs, durationMs: result.durationMs,
              deliverableSha256: sha256hex(typeof deliverable === "string" ? deliverable : canonicalJson(deliverable)),
            };
            const j = getJob(id);
            j.submissions = [...(j.submissions ?? []), submission];
            let settled = null, settlementError = null;
            if (result.pass) {
              try { settled = await settleJob(j, submission); }
              catch (e) { settlementError = e.message; saveJob(j); }
            } else saveJob(j);
            return sendJson(res, 200, {
              pass: result.pass, jobStatus: (settled ? "SETTLED" : "CLAIMED"),
              checks: result.checks, logs: result.logs, durationMs: result.durationMs,
              submission, settlement: settled, ...(settlementError ? { settlementError, note: "Verification PASSED but on-chain settlement failed — job remains CLAIMED; resubmit to retry settlement." } : {}),
              job: publicJob(getJob(id)),
            });
          });
        }

        if (action === "refund-tx" && method === "POST") {
          await readBody(req).catch(() => ({}));
          // Permissionless crank after deadline (auth optional).
          sweep(job); job = getJob(id);
          if (job.status === "SETTLED") throw err(409, "ALREADY_SETTLED", "job already settled");
          if (job.status === "REFUNDED") return sendJson(res, 200, { refunded: true, alreadyRefunded: true, job: publicJob(job) });
          if (Date.parse(job.deadline) > now()) throw err(409, "NOT_EXPIRED", `job deadline ${job.deadline} not reached yet`);
          if (config.escrowMode === "onchain") {
            if (!job.escrowFunded) throw err(409, "ESCROW_NOT_FUNDED", "escrow was never funded on-chain; nothing to refund");
            let submitted;
            try { submitted = await submitOnchainIx(job, "refund_expired"); }
            catch (e) {
              job.status = "EXPIRED"; saveJob(job);
              return sendJson(res, 502, { error: { code: "REFUND_SUBMIT_FAILED", message: e.message }, unsignedTx: unsignedRefundTx(job), job: publicJob(job) });
            }
            refundJob(job, "deadline_passed_via_refund_tx");
            const refreshed = getJob(id);
            refreshed.refundTxSignature = submitted.txSignature; saveJob(refreshed);
            return sendJson(res, 200, { refunded: true, txSignature: submitted.txSignature, solscanTxUrl: solscanTxUrl(submitted.txSignature), job: publicJob(refreshed), unsignedTx: unsignedRefundTx(refreshed) });
          }
          refundJob(job, "deadline_passed_via_refund_tx");
          return sendJson(res, 200, { refunded: true, job: publicJob(getJob(id)), unsignedTx: { programId: config.programId, instruction: "refund_expired", dataHex: encodeSimpleIxData("refund_expired").toString("hex"), escrow: getJob(id).escrowPda } });
        }
        throw err(405, "METHOD_NOT_ALLOWED", `${method} ${path} not supported`);
      }

      if (path === "/v1/proof" && method === "GET") {
        sweep();
        const wallet = url.searchParams.get("wallet") ?? "";
        if (wallet && !isValidPubkey(wallet)) throw err(400, "INVALID_WALLET", "wallet must be a base58 Solana public key");
        const fromMs = parseDateParam(url.searchParams.get("from"), "from");
        const toMs = parseDateParam(url.searchParams.get("to"), "to");
        if (fromMs !== null && toMs !== null && fromMs > toMs) throw err(400, "BAD_RANGE", "from must be <= to");
        let entries = allLedger();
        if (wallet) entries = entries.filter((e) => e.wallet === wallet);
        if (fromMs !== null) entries = entries.filter((e) => e.atMs >= fromMs);
        if (toMs !== null) entries = entries.filter((e) => e.atMs <= toMs);
        const summary = {};
        for (const token of ["USDC", "USDT"]) {
          const t = entries.filter((e) => e.token === token);
          const sum = (type) => t.filter((e) => e.type === type).reduce((a, e) => a + BigInt(e.amountBaseUnits), 0n);
          const lockedJobs = allJobs().filter((j) => j.token === token && (!wallet || j.client === wallet) && (j.status === "OPEN" || j.status === "CLAIMED"))
            .reduce((a, j) => a + BigInt(j.amountBaseUnits), 0n);
          summary[token] = {
            deposited: baseUnitsToHuman(sum("Deposited") < 0n ? -sum("Deposited") : sum("Deposited")),
            settled: baseUnitsToHuman(sum("Settled")),
            refunded: baseUnitsToHuman(sum("Refunded")),
            feesReceived: baseUnitsToHuman(sum("FeeReceived")),
            demoCredited: baseUnitsToHuman(sum("DemoCredited")),
            currentlyLocked: baseUnitsToHuman(lockedJobs),
          };
        }
        if ((url.searchParams.get("format") ?? "") === "csv") {
          const rows = [["timestamp", "type", "amount", "token", "jobId", "escrowPda", "solscanUrl"].join(",")];
          for (const e of entries) rows.push([e.at, e.type, e.amountHuman, e.token, e.jobId ?? "", e.escrowPda ?? "", e.solscanUrl ?? ""].join(","));
          res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": "attachment; filename=\"anyjob-proof.csv\"" });
          return res.end(rows.join("\n"));
        }
        return sendJson(res, 200, { wallet: wallet || null, from: fromMs ? iso(fromMs) : null, to: toMs ? iso(toMs) : null, summary, entries, count: entries.length });
      }

      if (path === "/v1/balances" && method === "GET") {
        const wallet = url.searchParams.get("wallet") ?? "";
        if (!isValidPubkey(wallet)) throw err(400, "INVALID_WALLET", "wallet query param must be a base58 Solana public key");
        return sendJson(res, 200, { wallet, balances: balancesHuman(wallet), mode: config.escrowMode });
      }

      if (path === "/v1/faucet" && method === "POST") {
        if (!config.demoMode) throw err(403, "DEMO_DISABLED", "faucet disabled (DEMO_MODE=false)");
        const wallet = authenticate(req);
        const body = await readBody(req);
        const token = (body.token ?? "USDC").toUpperCase();
        if (!["USDC", "USDT"].includes(token)) throw err(400, "BAD_TOKEN", "token must be USDC or USDT");
        let amount;
        try { amount = humanToBaseUnits(body.amountHuman ?? body.amount ?? "1000"); } catch (e) { throw err(400, "BAD_AMOUNT", e.message); }
        if (amount <= 0n) throw err(400, "BAD_AMOUNT", "amount must be > 0");
        const cap = humanToBaseUnits("10000");
        if (amount > cap) amount = cap;
        addBalance(wallet, token, amount);
        addLedger({ walletAddress: wallet, jobId: null, type: "DemoCredited", amountBaseUnits: amount, token, note: "devnet demo faucet" });
        return sendJson(res, 200, { credited: { token, amountHuman: baseUnitsToHuman(amount) }, balances: balancesHuman(wallet) });
      }

      // ---------- static web (same-origin deployment) ----------
      if (method === "GET" && config.webDir && !path.startsWith("/v1")) {
        return serveStatic(req, res, path, config.webDir);
      }
      throw err(404, "NOT_FOUND", `${method} ${path} not found`);
    } catch (e) {
      if (res.headersSent) return;
      return sendError(res, e);
    }
  }

  function buildJobRecord(client, body) {
    const t = now();
    const title = String(body.title ?? "").trim();
    const description = String(body.description ?? "").trim();
    if (!title) throw err(400, "MISSING_TITLE", "title is required");
    if (!description) throw err(400, "MISSING_DESCRIPTION", "description is required");
    const token = String(body.token ?? "USDC").toUpperCase();
    if (!["USDC", "USDT"].includes(token)) throw err(400, "BAD_TOKEN", "token must be USDC or USDT");
    let amountBase;
    try {
      amountBase = body.amountBaseUnits ? BigInt(body.amountBaseUnits) : humanToBaseUnits(body.reward ?? body.amount ?? body.rewardHuman ?? "0");
    } catch (e) { throw err(400, "BAD_AMOUNT", e.message); }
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
      const bal = BigInt(getBalances(client)[token] ?? "0");
      if (bal < amountBase) throw err(402, "INSUFFICIENT_DEMO_BALANCE", `demo balance ${baseUnitsToHuman(bal)} ${token} < reward ${baseUnitsToHuman(amountBase)} ${token} — call POST /v1/faucet first`, { balanceHuman: baseUnitsToHuman(bal) });
      addBalance(client, token, -amountBase);
    }

    const id = randomUUID();
    const jobIdBytes = sha256(id);
    const specForHash = { ...verification, testFiles: verification.testFiles ? Object.keys(verification.testFiles) : undefined };
    const specHash = sha256hex(canonicalJson({ title, description, token, rewardHuman: baseUnitsToHuman(amountBase), deadline: iso(deadlineMs), verification: specForHash }));
    const escrow = deriveEscrowPda(client, jobIdBytes, config.programId);
    const vault = deriveVaultPda(escrow.address, config.programId);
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
    saveJob(job);
    addLedger({ walletAddress: client, jobId: id, type: "Deposited", amountBaseUnits: -amountBase, token, note: config.escrowMode === "demo-ledger" ? "locked into PDA vault (demo-ledger)" : "create_escrow pending on-chain confirmation" });
    return job;
  }

  function createJob(res, client, body) {
    const job = buildJobRecord(client, body);
    return sendJson(res, 201, { job: publicJob(job), escrow: { pda: job.escrowPda, vault: job.vaultPda, explorerUrl: job.escrowExplorerUrl, solscanUrl: job.escrowSolscanUrl }, unsignedTx: unsignedCreateEscrowTx(job) });
  }

  // Seed the demo board when the store is empty (fresh boot / ephemeral FS reset,
  // e.g. Render free-tier spin-down). No-op once any job exists. Demo-mode only.
  function seedDemoIfEmpty() {
    // Demo-ledger only: in onchain mode jobs must be funded by real client txs,
    // so the board intentionally starts empty.
    if (!config.demoMode || config.escrowMode === "onchain") return false;
    if (allJobs().length > 0) return false;
    const seed = generateKeypair();
    addBalance(seed.publicKey, "USDC", humanToBaseUnits("1000"));
    addLedger({ walletAddress: seed.publicKey, jobId: null, type: "DemoCredited", amountBaseUnits: humanToBaseUnits("1000"), token: "USDC", note: "devnet demo faucet (auto-seed)" });
    const exactText = "anyjob-exact-output";
    const specs = [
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
        verification: { type: "sha256", expectedSha256: sha256hex(exactText) },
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
    for (const spec of specs) buildJobRecord(seed.publicKey, spec);
    return true;
  }

  const server = createServer((req, res) => {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "content-type,x-wallet-address,x-signature,x-nonce");
    res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
    handle(req, res);
  });

  let timer = null;
  return {
    server, config, store,
    seedDemoIfEmpty,
    sweep: () => sweep(),
    startSweeper(intervalMs = 1000) { timer = setInterval(() => { try { sweep(); } catch (e) { console.error("sweep", e); } }, intervalMs); timer.unref?.(); return timer; },
    stopSweeper() { if (timer) clearInterval(timer); },
    listen() { return new Promise((resolvePromise) => server.listen(config.port, config.host, () => resolvePromise(server.address()))); },
    close() { this.stopSweeper(); return new Promise((r) => { server.close(() => r()); store.close?.(); }); },
  };
}

const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };
function serveStatic(req, res, path, webDir) {
  const root = resolve(webDir);
  let target = resolve(root, "." + (path === "/" ? "/index.html" : path));
  if (!(target === root || target.startsWith(root + sep))) { res.writeHead(403); return res.end("forbidden"); }
  try {
    const body = readFileSync(target);
    res.writeHead(200, { "content-type": MIME[extname(target)] ?? "application/octet-stream" });
    return res.end(body);
  } catch {
    try { const body = readFileSync(join(root, "index.html")); res.writeHead(200, { "content-type": MIME[".html"] }); return res.end(body); }
    catch { res.writeHead(404); return res.end("not found"); }
  }
}

export function openApiSpec(config) {
  const H = { "X-Wallet-Address": { schema: { type: "string" } }, "X-Signature": { schema: { type: "string" } }, "X-Nonce": { schema: { type: "string" } } };
  return {
    openapi: "3.1.0",
    info: { title: "AnyJob API", version: "0.1.0", description: "Trustless fixed-price task marketplace for humans and AI agents. Auth: GET /v1/auth/nonce, sign message with Ed25519 wallet key, send X-Wallet-Address/X-Signature/X-Nonce. Solana Devnet escrow program: " + config.programId },
    servers: [{ url: "https://api.anyjob.pro/v1" }, { url: "http://127.0.0.1:8787/v1" }],
    paths: {
      "/health": { get: { summary: "Health + escrow config", responses: { 200: { description: "ok" } } } },
      "/auth/nonce": { get: { summary: "Issue single-use auth nonce for ?wallet=", parameters: [{ name: "wallet", in: "query", required: true, schema: { type: "string" } }], responses: { 200: { description: "nonce + message to sign" } } } },
      "/jobs": {
        get: { summary: "List jobs (?status=OPEN&token=&q=)", responses: { 200: { description: "jobs" } } },
        post: { summary: "Create job + lock escrow (auth)", parameters: Object.entries(H).map(([name, v]) => ({ name, in: "header", ...v })), responses: { 201: { description: "job + unsignedTx create_escrow" } } },
      },
      "/jobs/dry-run": { post: { summary: "Validate verification spec against a sample deliverable", responses: { 200: { description: "dry-run result" } } } },
      "/jobs/{id}": { get: { summary: "Get job", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "job" } } } },
      "/jobs/{id}/claim": { post: { summary: "Claim job (1 active lock per wallet, auth)" } },
      "/jobs/{id}/submit": { post: { summary: "Submit deliverable; sandbox verifies; PASS settles (auth)" } },
      "/jobs/{id}/release": { post: { summary: "Release claimed job early (auth)" } },
      "/jobs/{id}/refund-tx": { post: { summary: "Crank deadline refund (permissionless after deadline)" } },
      "/jobs/{id}/result": { get: { summary: "Latest verification result + submissions" } },
      "/proof": { get: { summary: "Date-filtered proof statement (?wallet=&from=&to=&format=csv)" } },
      "/balances": { get: { summary: "Demo balances for ?wallet=" } },
      "/faucet": { post: { summary: "Demo faucet credit (auth, DEMO_MODE)" } },
    },
  };
}

export { verifyEd25519, bs58encode, bs58decode, ZERO32 };
