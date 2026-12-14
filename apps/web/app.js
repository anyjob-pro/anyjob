"use strict";
/* AnyJob web app — 4 screens, wallet-signature auth, demo wallet + faucet.
   Every action goes through the REST API (api.anyjob.pro/v1 equivalent). */

// ---------- config / API base ----------
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

function apiBase() {
  const stored = localStorage.getItem("anyjob_api_url");
  const v = (stored !== null && stored !== "") ? stored : (window.ANYJOB_API_URL || "");
  const base = v ? v.replace(/\/$/, "") : location.origin;
  return base.endsWith("/v1") ? base : base + "/v1";
}
async function api(path, opts = {}) {
  const res = await fetch(apiBase() + path, opts);
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  if (!res.ok) {
    const msg = json?.error?.message ?? text ?? res.statusText;
    const e = new Error(msg); e.status = res.status; e.code = json?.error?.code; e.body = json;
    throw e;
  }
  return json;
}

// ---------- base58 (encode only needs; decode for completeness) ----------
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function bs58enc(bytes) {
  const b = Uint8Array.from(bytes);
  let n = 0n;
  for (const byte of b) n = (n << 8n) | BigInt(byte);
  let out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  let zeros = 0; while (zeros < b.length && b[zeros] === 0) zeros++;
  return "1".repeat(zeros) + out;
}
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// ---------- toast ----------
let toastTimer = null;
function toast(msg, isError = false) {
  const t = $("#toast");
  t.textContent = msg; t.classList.toggle("error", isError); t.classList.remove("hidden");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add("hidden"), 6000);
}
async function guard(fn) {
  try { return await fn(); }
  catch (e) { toast(e.message || String(e), true); throw e; }
}

// ---------- wallet: extension (Phantom/Solflare/Backpack) or demo keypair ----------
let wallet = null; // {address, sign(messageBytes)->Promise<Uint8Array>, kind}
const walletProviders = () => [
  { name: "Phantom", get: () => window.phantom?.solana || window.solana },
  { name: "Solflare", get: () => window.solflare },
  { name: "Backpack", get: () => window.backpack?.solana || window.backpack },
].filter((p) => { try { return !!p.get(); } catch { return false; } });

async function connectExtension() {
  const providers = walletProviders();
  if (!providers.length) { toast("No Solana wallet extension found (Phantom / Solflare / Backpack). Use “Demo wallet” instead.", true); return false; }
  for (const p of providers) {
    try {
      const prov = p.get();
      const resp = await prov.connect();
      const pub = resp?.publicKey || prov.publicKey;
      if (!pub) continue;
      wallet = {
        address: pub.toString(), kind: p.name, provider: prov,
        sign: async (bytes) => {
          const out = await prov.signMessage(bytes, "utf8");
          return out?.signature || out;
        },
        signTransaction: prov.signTransaction ? (tx) => prov.signTransaction(tx) : null,
      };
      localStorage.setItem("anyjob_wallet_kind", "extension");
      onWalletChanged();
      toast(`Connected ${p.name}: ${wallet.address.slice(0, 6)}…${wallet.address.slice(-6)}`);
      return true;
    } catch (e) { /* try next provider */ }
  }
  toast("Wallet connection was rejected or failed. Try again or use the demo wallet.", true);
  return false;
}

async function demoWallet() {
  const stored = localStorage.getItem("anyjob_demo_pkcs8");
  let keyPair;
  try {
    if (stored) {
      keyPair = await crypto.subtle.importKey("pkcs8", unb64(stored).buffer, { name: "Ed25519" }, true, ["sign"]);
    } else {
      keyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
      const pkcs8 = await crypto.subtle.exportKey("pkcs8", keyPair.privateKey);
      localStorage.setItem("anyjob_demo_pkcs8", b64(pkcs8));
    }
    const pubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
    return {
      address: bs58enc(pubRaw), kind: "Demo wallet", keyPair,
      sign: async (bytes) => new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, keyPair.privateKey, bytes)),
      signTxMessage: async (bytes) => new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, keyPair.privateKey, bytes)),
    };
  } catch (e) {
    toast("This browser lacks Ed25519 WebCrypto (try Chrome/Edge/Firefox) — or connect Phantom/Solflare/Backpack.", true);
    return null;
  }
}

async function onWalletChanged() {
  $("#connectBtn").textContent = wallet ? `${wallet.address.slice(0, 4)}…${wallet.address.slice(-4)}` : "Connect wallet";
  $("#demoWalletBtn").textContent = wallet?.kind === "Demo wallet" ? "Demo wallet ✓" : "Demo wallet";
  if (wallet) {
    if (!$("#proofWallet").value) $("#proofWallet").value = wallet.address;
    await refreshBalance();
    await loadWorkspaceJobs();
  }
}

async function requireWallet() {
  if (wallet) return wallet;
  if (await connectExtension()) return wallet;
  wallet = await demoWallet();
  if (wallet) { localStorage.setItem("anyjob_wallet_kind", "demo"); await onWalletChanged(); }
  return wallet;
}

// Authenticated API call: fresh nonce -> sign -> headers (single-use nonces).
async function authed(path, { method = "POST", body } = {}) {
  const w = await requireWallet();
  if (!w) throw new Error("No wallet connected");
  const { message, nonce } = await api(`/auth/nonce?wallet=${encodeURIComponent(w.address)}`);
  const sigBytes = await w.sign(new TextEncoder().encode(message));
  const signature = bs58enc(sigBytes);
  return api(path, {
    method,
    headers: { "content-type": "application/json", "x-wallet-address": w.address, "x-signature": signature, "x-nonce": nonce },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

// On-chain escrow funding: build the create_escrow transaction from the API's
// unsigned payload, sign with the connected wallet, send to Devnet, then
// confirm with the API (which verifies vault balance on-chain).
const DEVNET_RPC = "https://api.devnet.solana.com";
const hexToBytes = (hex) => Uint8Array.from({ length: hex.length / 2 }, (_, i) => parseInt(hex.substr(i * 2, 2), 16));
async function sendCreateEscrow(unsignedTx) {
  const W = window.solanaWeb3;
  if (!W) throw new Error("Solana web3 library failed to load (CDN unreachable). Fund via MCP/agent instead — the unsigned transaction is shown in the result.");
  if (!wallet) throw new Error("Connect a wallet first");
  const conn = new W.Connection(DEVNET_RPC, "confirmed");
  const ix = new W.TransactionInstruction({
    programId: new W.PublicKey(unsignedTx.programId),
    keys: unsignedTx.accounts.map((a) => ({ pubkey: new W.PublicKey(a.pubkey), isSigner: !!a.signer, isWritable: !!a.writable })),
    data: hexToBytes(unsignedTx.dataHex),
  });
  const tx = new W.Transaction();
  tx.feePayer = new W.PublicKey(wallet.address);
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  tx.add(ix);
  let signed;
  if (wallet.signTransaction) signed = await wallet.signTransaction(tx);
  else if (wallet.signTxMessage) { tx.addSignature(new W.PublicKey(wallet.address), await wallet.signTxMessage(tx.serializeMessage())); signed = tx; }
  else throw new Error("Connected wallet cannot sign transactions — use Phantom/Solflare/Backpack or the demo wallet.");
  const sig = await conn.sendRawTransaction(signed.serialize());
  await conn.confirmTransaction(sig, "confirmed").catch(() => {});
  return sig;
}
async function fundEscrow(jobId, unsignedTx) {
  const sig = await sendCreateEscrow(unsignedTx);
  const r = await authed(`/jobs/${jobId}/escrow-tx`, { body: { txSignature: sig } });
  return { sig, job: r.job };
}

async function refreshBalance() {
  if (!wallet) { $("#balanceLabel").textContent = ""; return; }
  try {
    const r = await api(`/balances?wallet=${encodeURIComponent(wallet.address)}`);
    $("#balanceLabel").textContent = `${wallet.address.slice(0, 6)}… · ${r.balances.USDC} USDC · ${r.balances.USDT} USDT (demo)`;
  } catch { $("#balanceLabel").textContent = wallet.address; }
}

// ---------- screen navigation ----------
function showScreen(name) {
  $$(".screen").forEach((s) => s.classList.toggle("hidden", s.id !== `screen-${name}`));
  $$("#screenNav button").forEach((b) => b.classList.toggle("active", b.dataset.screen === name));
  if (name === "board") loadBoard();
  if (name === "workspace") loadWorkspaceJobs();
  if (name === "proof" && wallet && !$("#proofWallet").value) $("#proofWallet").value = wallet.address;
}
$("#screenNav").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-screen]"); if (b) showScreen(b.dataset.screen);
});

// ---------- helpers ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function fmtCountdown(ms) {
  if (ms <= 0) return "expired";
  const s = Math.floor(ms / 1000), d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m ${sec}s`;
}
setInterval(() => {
  $$("[data-deadline]").forEach((el) => {
    const ms = Number(el.dataset.deadline) - Date.now();
    el.textContent = "⏳ " + fmtCountdown(ms);
    el.classList.toggle("urgent", ms > 0 && ms < 3600_000);
  });
  $$("[data-lockexpires]").forEach((el) => {
    const ms = Number(el.dataset.lockexpires) - Date.now();
    el.textContent = ms > 0 ? `lock expires in ${fmtCountdown(ms)}` : "lock expired";
  });
}, 1000);

// ---------- 1. Job board ----------
async function loadBoard() {
  try {
    const token = $("#boardToken").value, q = $("#boardSearch").value.trim();
    const params = new URLSearchParams();
    if (!$("#boardAll").checked) params.set("status", "OPEN");
    if (token) params.set("token", token);
    if (q) params.set("q", q);
    const r = await api(`/jobs?${params}`);
    const grid = $("#jobGrid"); grid.innerHTML = "";
    $("#boardEmpty").classList.toggle("hidden", r.jobs.length > 0);
    $("#boardCount").textContent = `${r.total} job(s)`;
    for (const j of r.jobs) {
      const card = document.createElement("article"); card.className = "card jobcard";
      card.innerHTML = `
        <div class="meta"><span class="badge ${j.status.toLowerCase()}">${esc(j.status)}</span>
        <span class="badge">${esc(j.verification?.type ?? "none")}</span>
        ${(j.tags ?? []).map((t) => `<span class="badge">${esc(t)}</span>`).join("")}</div>
        <h3>${esc(j.title)}</h3>
        <p class="desc">${esc(j.description)}</p>
        <p><span class="reward">${esc(j.rewardHuman)} ${esc(j.token)}</span></p>
        <p class="hint">Deadline <span class="countdown" data-deadline="${Date.parse(j.deadline)}"></span> · ${esc(new Date(j.deadline).toISOString().slice(0, 16).replace("T", " "))} UTC</p>
        <p class="hint">Lock window ${j.lockDurationSec}s · fee ${(j.feeBps / 100).toFixed(2)}% on PASS</p>
        <p class="hint">Escrow <a href="${esc(j.escrowSolscanUrl)}" target="_blank" rel="noopener">${esc(j.escrowPda.slice(0, 8))}…${esc(j.escrowPda.slice(-6))}</a>
        · <a href="${esc(j.escrowExplorerUrl)}" target="_blank" rel="noopener">Explorer</a>
        ${j.escrowFunded === false ? '· <span class="badge claimed">⏳ funding pending</span>' : ""}</p>
        <button class="btn primary claim-btn" data-id="${j.id}" ${j.status !== "OPEN" || j.escrowFunded === false ? "disabled" : ""}>Claim job</button>`;
      grid.appendChild(card);
    }
    $$(".claim-btn", grid).forEach((b) => b.addEventListener("click", async () => {
      await guard(async () => {
        const r = await authed(`/jobs/${b.dataset.id}/claim`, { body: {} });
        toast(`Claimed "${r.job.title}" — lock expires ${r.job.lockExpiresAt}`);
        showScreen("workspace");
        setTimeout(() => { const s = $("#wsJobSelect"); if (s) { s.value = r.job.id; showWorkspaceJob(r.job.id); } }, 300);
      });
    }));
  } catch (e) { toast(`Board failed: ${e.message}`, true); }
}

// ---------- 2. Post a job ----------
function buildVerification(form) {
  const type = form.verType.value;
  const field = (name) => form.querySelector(`#verFields-${type} [name="${name}"]`);
  if (type === "json_schema") {
    let schema; try { schema = JSON.parse(field("schema").value); } catch { throw new Error("JSON Schema is not valid JSON"); }
    return { verification: { type, schema }, sample: parseMaybeJson(field("sample").value) };
  }
  if (type === "sha256") {
    return { verification: { type, expectedSha256: field("expectedSha256").value.trim() }, sample: field("sample").value };
  }
  if (type === "unit_test") {
    const verification = { type, testCommand: field("testCommand").value.trim() || "node --test" };
    const tf = field("testFiles").value.trim();
    if (tf) { try { verification.testFiles = JSON.parse(tf); } catch { throw new Error("Hidden test files must be JSON {path: content}"); } }
    let sample;
    const sf = field("sampleFiles").value.trim();
    if (sf) { try { sample = { files: JSON.parse(sf) }; } catch { throw new Error("Sample solution files must be JSON {path: content}"); } }
    return { verification, sample };
  }
  return { verification: { type: "none" }, sample: undefined };
}
const parseMaybeJson = (s) => { const t = s.trim(); if (!t) return undefined; try { return JSON.parse(t); } catch { return t; } };

function showPostResult(obj, pass) {
  const pre = $("#postResult");
  pre.textContent = typeof obj === "string" ? obj : JSON.stringify(obj, null, 2);
  pre.classList.remove("hidden"); pre.classList.toggle("fail", pass === false);
}

$("#verType").addEventListener("change", (e) => {
  $$(".verfield").forEach((f) => f.classList.add("hidden"));
  $(`#verFields-${e.target.value}`)?.classList.remove("hidden");
});

$("#dryRunBtn").addEventListener("click", async () => {
  await guard(async () => {
    const form = $("#postForm");
    if (!form.title.value.trim()) { toast("Add a title first (dry-run itself does not need it, but keep it realistic).", true); }
    const { verification, sample } = buildVerification(form);
    const r = await api("/jobs/dry-run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ verification, sampleDeliverable: sample }) });
    showPostResult(r, r.pass === false ? false : true);
    toast(r.specValid ? (r.pass === null ? "Spec is valid — add a sample to evaluate pass/fail." : `Dry-run: ${r.pass ? "PASS ✓" : "FAIL ✗ (see logs)"}`) : `Invalid spec: ${(r.errors ?? []).join("; ")}`, r.pass === false || !r.specValid);
  }).catch(() => {});
});

$("#postForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  await guard(async () => {
    const form = e.target;
    const { verification } = buildVerification(form);
    const body = {
      title: form.title.value.trim(), description: form.description.value.trim(),
      reward: form.reward.value.trim(), token: form.token.value,
      deadlineHoursFromNow: Number(form.deadlineHours.value || 24),
      verification,
    };
    let r;
    try { r = await authed("/jobs", { body }); }
    catch (err) {
      if (err.code === "INSUFFICIENT_DEMO_BALANCE") {
        toast("Funding demo wallet from faucet…");
        await authed("/faucet", { body: { token: body.token, amountHuman: "1000" } });
        r = await authed("/jobs", { body });
      } else throw err;
    }
    if (r.unsignedTx?.escrowMode === "onchain") {
      showPostResult(r, true);
      toast("Job created — sending create_escrow transaction on-chain…");
      try {
        const { sig } = await fundEscrow(r.job.id, r.unsignedTx);
        toast(`Escrow funded on Devnet ✓ Tx ${sig.slice(0, 8)}… — see Solscan link in the result`);
        showPostResult({ ...r, fundedTxSignature: sig, solscanTx: `https://solscan.io/tx/${sig}?cluster=devnet` }, true);
      } catch (e) {
        toast(`Job created but on-chain funding failed: ${e.message}. Use “Fund escrow on-chain” in the Workspace to retry.`, true);
      }
    } else {
      showPostResult(r, true);
      toast(`Job posted ✓ Escrow ${r.escrow.pda.slice(0, 8)}… locked ${body.reward} ${body.token}`);
    }
    await refreshBalance();
    setTimeout(() => showScreen("board"), 800);
  }).catch(() => {});
});

// ---------- 3. Workspace ----------
async function loadWorkspaceJobs() {
  try {
    const r = await api("/jobs?limit=200");
    const sel = $("#wsJobSelect"); const prev = sel.value;
    sel.innerHTML = '<option value="">Select a job…</option>';
    const mine = wallet ? r.jobs.filter((j) => j.client === wallet.address || j.contractor === wallet.address) : [];
    const list = (mine.length ? mine : r.jobs.filter((j) => j.status === "CLAIMED" || j.status === "OPEN"));
    for (const j of list) {
      const o = document.createElement("option");
      o.value = j.id;
      o.textContent = `${j.title} — ${j.rewardHuman} ${j.token} [${j.status}]`;
      sel.appendChild(o);
    }
    if (prev) sel.value = prev;
  } catch {}
}
let wsCurrent = null;
async function showWorkspaceJob(id) {
  if (!id) { $("#wsDetail").classList.add("hidden"); return; }
  const r = await guard(() => api(`/jobs/${encodeURIComponent(id)}`));
  const j = r.job; wsCurrent = j;
  $("#wsDetail").classList.remove("hidden");
  $("#wsTitle").textContent = j.title;
  $("#wsDesc").textContent = j.description;
  $("#wsMeta").innerHTML = `${j.rewardHuman} ${j.token} · status <b>${esc(j.status)}</b> · ` +
    (j.lockExpiresAt ? `<span data-lockexpires="${Date.parse(j.lockExpiresAt)}"></span> · ` : "") +
    `deadline <span data-deadline="${Date.parse(j.deadline)}"></span> · escrow <a target="_blank" rel="noopener" href="${esc(j.escrowSolscanUrl)}">Solscan</a>` +
    (j.contractor ? ` · contractor ${esc(j.contractor.slice(0, 8))}…` : "");
  $("#wsHint").textContent =
    j.verification?.type === "json_schema" ? "JSON object matching the schema." :
    j.verification?.type === "sha256" ? "Exact text whose SHA-256 must match." :
    j.verification?.type === "unit_test" ? 'JSON: {"files": {"solution.js": "..."}} — hidden tests are added by the sandbox.' :
    "Anything (no automated checks).";
  $("#wsSubmit").disabled = !(j.status === "CLAIMED" && wallet && j.contractor === wallet.address);
  const showFund = wallet && j.client === wallet.address && j.escrowFunded === false;
  $("#wsFund").classList.toggle("hidden", !showFund);
  renderHistory(j);
}
function renderHistory(j) {
  const h = $("#wsHistory");
  h.innerHTML = (j.submissions ?? []).length ? (j.submissions ?? []).map((s) =>
    `<p>${s.pass ? "✅ PASS" : "❌ FAIL"} · ${esc(s.at)} · ${s.durationMs}ms <span class="hint">sha256 ${esc((s.deliverableSha256 ?? "").slice(0, 12))}…</span></p>`).join("")
    : '<p class="hint">No submissions yet.</p>';
}
$("#wsJobSelect").addEventListener("change", (e) => showWorkspaceJob(e.target.value).catch(() => {}));
$("#wsRefresh").addEventListener("click", async () => { await loadWorkspaceJobs(); if (wsCurrent) await showWorkspaceJob(wsCurrent.id); });

$("#wsExample").addEventListener("click", () => {
  const j = wsCurrent; if (!j) return;
  const t = j.verification?.type;
  $("#wsDeliverable").value =
    t === "json_schema" ? JSON.stringify({ answer: "ok", score: 42 }, null, 2) :
    t === "unit_test" ? JSON.stringify({ files: { "solution.js": "export const add = (a, b) => a + b;\n" } }, null, 2) :
    t === "sha256" ? "exact-output" : "my deliverable";
  toast("Example filled — adjust it to the actual spec before submitting.");
});

$("#wsSubmit").addEventListener("click", async () => {
  await guard(async () => {
    const raw = $("#wsDeliverable").value;
    let deliverable; try { deliverable = JSON.parse(raw); } catch { deliverable = raw; }
    const r = await authed(`/jobs/${wsCurrent.id}/submit`, { body: { deliverable } });
    const pre = $("#wsResult");
    pre.textContent = `${r.pass ? "PASS ✓" : "FAIL ✗"}\n${r.logs}`;
    pre.classList.remove("hidden"); pre.classList.toggle("fail", !r.pass);
    toast(r.pass ? `PASS — settled: ${r.settlement?.payoutHuman} ${wsCurrent.token} paid to contractor` : "FAIL — see logs, fix and resubmit while your lock lasts", !r.pass);
    await showWorkspaceJob(wsCurrent.id);
    await refreshBalance();
  }).catch(() => {});
});

$("#wsFund").addEventListener("click", async () => {
  await guard(async () => {
    toast("Fetching funding transaction…");
    const ft = await api(`/jobs/${wsCurrent.id}/fund-tx`);
    const { sig } = await fundEscrow(wsCurrent.id, ft.unsignedTx);
    toast(`Escrow funded on Devnet ✓ ${sig.slice(0, 8)}…`);
    await showWorkspaceJob(wsCurrent.id);
  }).catch(() => {});
});

$("#wsRelease").addEventListener("click", async () => {
  await guard(async () => {
    const r = await authed(`/jobs/${wsCurrent.id}/release`, { body: {} });
    toast("Job released back to the board.");
    await showWorkspaceJob(r.job.id);
  }).catch(() => {});
});

// ---------- 4. Proof ----------
async function queryProof() {
  const walletAddr = $("#proofWallet").value.trim();
  const from = $("#proofFrom").value, to = $("#proofTo").value;
  const qs = new URLSearchParams();
  if (walletAddr) qs.set("wallet", walletAddr);
  if (from) qs.set("from", new Date(from + "T00:00:00Z").toISOString());
  if (to) qs.set("to", new Date(to + "T23:59:59Z").toISOString());
  const r = await guard(() => api(`/proof?${qs}`));
  const sg = $("#proofSummary"); sg.innerHTML = "";
  for (const token of ["USDC", "USDT"]) {
    const s = r.summary[token];
    const div = document.createElement("div"); div.className = "stat";
    div.innerHTML = `<div class="hint">${token} statement</div>
      <div>Deposited <b>${s.deposited}</b></div><div>Settled <b>${s.settled}</b></div>
      <div>Refunded <b>${s.refunded}</b></div><div>Fees received <b>${s.feesReceived}</b></div>
      <div>Currently locked <b>${s.currentlyLocked}</b></div>`;
    sg.appendChild(div);
  }
  const tbody = $("#proofTable tbody"); tbody.innerHTML = "";
  for (const e of r.entries) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td>${esc(e.at.replace("T", " ").slice(0, 19))}</td><td>${esc(e.type)}</td>
      <td>${esc(e.amountHuman)}</td><td>${esc(e.token)}</td>
      <td>${e.jobId ? esc(e.jobId.slice(0, 8)) + "…" : "—"}</td>
      <td>${e.solscanUrl ? `<a target="_blank" rel="noopener" href="${esc(e.solscanUrl)}">Solscan ↗</a>` : "—"}</td>`;
    tbody.appendChild(tr);
  }
  return r;
}
$("#proofQuery").addEventListener("click", () => queryProof().catch(() => {}));
$("#proofCsv").addEventListener("click", async () => {
  await guard(async () => {
    const walletAddr = $("#proofWallet").value.trim();
    const from = $("#proofFrom").value, to = $("#proofTo").value;
    const qs = new URLSearchParams({ format: "csv" });
    if (walletAddr) qs.set("wallet", walletAddr);
    if (from) qs.set("from", new Date(from + "T00:00:00Z").toISOString());
    if (to) qs.set("to", new Date(to + "T23:59:59Z").toISOString());
    const res = await fetch(`${apiBase()}/proof?${qs}`);
    if (!res.ok) throw new Error(`CSV export failed (${res.status})`);
    const blob = await res.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = "anyjob-proof.csv"; a.click();
    URL.revokeObjectURL(a.href);
  }).catch(() => {});
});

// ---------- header actions ----------
$("#connectBtn").addEventListener("click", async () => {
  if (wallet && wallet.kind !== "Demo wallet") { toast(`Connected (${wallet.kind}): ${wallet.address}`); return; }
  if (!(await connectExtension())) { wallet = await demoWallet(); if (wallet) { localStorage.setItem("anyjob_wallet_kind", "demo"); await onWalletChanged(); toast(`Demo wallet ready: ${wallet.address}`); } }
});
$("#demoWalletBtn").addEventListener("click", async () => {
  wallet = await demoWallet();
  if (wallet) { localStorage.setItem("anyjob_wallet_kind", "demo"); await onWalletChanged(); toast(`Demo wallet: ${wallet.address} — click 🚰 Faucet for test USDC.`); }
});
$("#faucetBtn").addEventListener("click", async () => {
  await guard(async () => {
    const r = await authed("/faucet", { body: { token: "USDC", amountHuman: "1000" } });
    toast(`Faucet: +1000 demo USDC · balance ${r.balances.USDC} USDC`);
    await refreshBalance();
  }).catch(() => {});
});
$("#settingsBtn").addEventListener("click", () => {
  const bar = $("#settingsBar"); bar.classList.toggle("hidden");
  $("#apiUrlInput").value = localStorage.getItem("anyjob_api_url") || window.ANYJOB_API_URL || location.origin;
});
$("#apiUrlSave").addEventListener("click", async () => {
  const v = $("#apiUrlInput").value.trim();
  if (v && v !== location.origin) localStorage.setItem("anyjob_api_url", v.replace(/\/$/, "")); else localStorage.removeItem("anyjob_api_url");
  toast(`API base set to ${apiBase()} — reloading data…`);
  await loadBoard(); await refreshBalance();
});
$("#boardRefresh").addEventListener("click", loadBoard);
$("#boardSearch").addEventListener("input", () => loadBoard());
$("#boardToken").addEventListener("change", loadBoard);
$("#boardAll").addEventListener("change", loadBoard);

// ---------- init ----------
(async () => {
  try {
    const h = await api("/health");
    $("#footerProgram").textContent = h.programId;
    if (h.escrowMode !== "demo-ledger") $("#footerProgram").textContent += ` (${h.escrowMode})`;
  } catch (e) {
    toast(`Cannot reach API at ${apiBase()} — check the API URL in ⚙ settings. (${e.message})`, true);
  }
  if (localStorage.getItem("anyjob_wallet_kind") === "demo" && localStorage.getItem("anyjob_demo_pkcs8")) {
    wallet = await demoWallet(); if (wallet) await onWalletChanged();
  }
  loadBoard();
  setInterval(() => { if (!$("#screen-board").classList.contains("hidden")) loadBoard(); }, 15000);
})();
