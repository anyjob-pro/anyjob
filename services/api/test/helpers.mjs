// Shared test helpers: spin an in-process API on an ephemeral port and
// provide a wallet-signing fetch client (nonce -> sign -> headers).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, createApp } from "../src/app.js";
import { generateKeypair } from "../src/solana.js";

export async function startTestApp(overrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "anyjob-test-"));
  const config = loadConfig({ PORT: "0", HOST: "127.0.0.1", ANYJOB_DATA_DIR: dataDir, ANYJOB_STORE: "memory", ...overrides });
  const app = await createApp(config);
  const addr = await app.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  return { app, config, base, close: () => app.close() };
}

export function makeWallet() { return generateKeypair(); }

/** Authenticated request: fetches a fresh nonce and signs it (single-use nonces). */
export async function authed(base, wallet, method, path, body) {
  const nres = await fetch(`${base}/v1/auth/nonce?wallet=${wallet.publicKey}`);
  if (!nres.ok) throw new Error(`nonce failed: ${nres.status} ${await nres.text()}`);
  const { message, nonce } = await nres.json();
  const signature = wallet.sign(message);
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-wallet-address": wallet.publicKey, "x-signature": signature, "x-nonce": nonce },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

export async function getJson(base, path) {
  const res = await fetch(`${base}${path}`);
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

export async function fundDemo(base, wallet, token = "USDC", amount = "1000") {
  const r = await authed(base, wallet, "POST", "/v1/faucet", { token, amountHuman: amount });
  if (r.status !== 200) throw new Error(`faucet failed ${r.status}: ${r.text}`);
  return r.json;
}
