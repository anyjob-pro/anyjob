// Minimal Solana helpers (zero dependencies): base58, Ed25519 verify/sign,
// PDA derivation (SHA-256 + ed25519 on-curve check with BigInt), Borsh
// encoding for the AnyJob escrow instructions, explorer links.
import { createHash, createPublicKey, createPrivateKey, generateKeyPairSync, verify as cryptoVerify, sign as cryptoSign } from "node:crypto";

export const DEVNET_RPC = "https://api.devnet.solana.com";
export const PROGRAM_ID = "5hjYiHEBUG5hA9Kc9uuLsNEow9kLrHEKtdCedXAYVvYq";
// SPL Token program id (verified against @solana/spl-token).
export const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const ASSOCIATED_TOKEN_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
// System program is 111... (32 zero bytes).
export const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_MAP = new Map([...B58].map((c, i) => [c, BigInt(i)]));

export function bs58encode(bytes) {
  const b = Buffer.from(bytes);
  let n = BigInt("0x" + (b.toString("hex") || "0"));
  let out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  const pad = b.filter((x) => x === 0).length;
  // count leading zero bytes properly
  let zeros = 0; while (zeros < b.length && b[zeros] === 0) zeros++;
  void pad;
  return "1".repeat(zeros) + out;
}

export function bs58decode(str) {
  if (typeof str !== "string" || str.length === 0) throw new Error("invalid base58");
  let n = 0n;
  for (const ch of str) {
    const v = B58_MAP.get(ch);
    if (v === undefined) throw new Error(`invalid base58 char: ${ch}`);
    n = n * 58n + v;
  }
  let zeros = 0; while (zeros < str.length && str[zeros] === "1") zeros++;
  let hex = n.toString(16); if (hex.length % 2) hex = "0" + hex;
  const body = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, "hex");
  return Buffer.concat([Buffer.alloc(zeros), body]);
}

export function isValidPubkey(s) {
  try { return typeof s === "string" && bs58decode(s).length === 32; } catch { return false; }
}

export const sha256hex = (data) => createHash("sha256").update(data).digest("hex");
export const sha256 = (data) => createHash("sha256").update(data).digest();

// ---- Ed25519 ----
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export function verifyEd25519(pubkeyB58, message, signatureB58orHex) {
  try {
    const pub = typeof pubkeyB58 === "string" ? bs58decode(pubkeyB58) : pubkeyB58;
    if (pub.length !== 32) return false;
    let sig;
    if (Buffer.isBuffer(signatureB58orHex) || signatureB58orHex instanceof Uint8Array) sig = Buffer.from(signatureB58orHex);
    else if (/^[0-9a-fA-F]+$/.test(signatureB58orHex) && signatureB58orHex.length === 128) sig = Buffer.from(signatureB58orHex, "hex");
    else sig = bs58decode(signatureB58orHex);
    if (sig.length !== 64) return false;
    const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, pub]), format: "der", type: "spki" });
    return cryptoVerify(null, Buffer.from(message), key, sig);
  } catch { return false; }
}

/** Generate an Ed25519 keypair. Returns helpers used by tests/agents/web demo. */
export function generateKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubDer = publicKey.export({ format: "der", type: "spki" });
  const privDer = privateKey.export({ format: "der", type: "pkcs8" });
  const pub = pubDer.subarray(pubDer.length - 32);
  const seed = privDer.subarray(privDer.length - 32);
  const secret = Buffer.concat([seed, pub]); // solana-cli keypair format (64 bytes)
  return {
    publicKey: bs58encode(pub),
    pubkeyBytes: Buffer.from(pub),
    secretKey: secret,
    toSolanaCliJson: () => JSON.stringify([...secret]),
    sign: (message) => bs58encode(cryptoSign(null, Buffer.from(message), privateKey)),
    signHex: (message) => cryptoSign(null, Buffer.from(message), privateKey).toString("hex"),
  };
}

export function keypairFromSecret(secretBytes) {
  const secret = Buffer.from(secretBytes);
  if (secret.length === 32) {
    const priv = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, secret]), format: "der", type: "pkcs8" });
    const pub = createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(-32);
    return { publicKey: bs58encode(pub), pubkeyBytes: Buffer.from(pub),
      secretKey: Buffer.concat([secret, pub]), sign: (m) => bs58encode(cryptoSign(null, Buffer.from(m), priv)) };
  }
  if (secret.length === 64) return keypairFromSecret(secret.subarray(0, 32));
  throw new Error("secret key must be 32 or 64 bytes");
}

// ---- PDA derivation ----
const P = (1n << 255n) - 19n;
const mod = (a) => ((a % P) + P) % P;
const D = mod(-121665n * powmod(121666n, P - 2n));
function powmod(base, exp) {
  let r = 1n, b = mod(base);
  while (exp > 0n) { if (exp & 1n) r = mod(r * b); b = mod(b * b); exp >>= 1n; }
  return r;
}
/** Is this 32-byte value a valid ed25519 point (i.e. NOT a valid PDA)? */
export function isOnCurve(bytes) {
  const b = Buffer.from(bytes);
  if (b.length !== 32) return false;
  // little-endian y, top bit is x sign
  const yBytes = Buffer.from(b); yBytes[31] &= 0x7f;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(yBytes[i]);
  if (y >= P) return false;
  const y2 = mod(y * y);
  const u = mod(y2 - 1n);
  const v = mod(D * y2 + 1n);
  if (v === 0n) return false;
  const x2 = mod(u * powmod(v, P - 2n));
  // x exists iff x2 is a quadratic residue (Legendre symbol != -1)
  if (x2 === 0n) return true;
  return powmod(x2, (P - 1n) / 2n) === 1n;
}

export function createProgramAddress(seeds, programIdB58) {
  const prog = bs58decode(programIdB58);
  const hash = sha256(Buffer.concat([...seeds.map((s) => Buffer.from(s)), prog, Buffer.from("ProgramDerivedAddress")]));
  return isOnCurve(hash) ? null : hash;
}

export function findProgramAddress(seeds, programIdB58 = PROGRAM_ID) {
  for (let bump = 255; bump >= 0; bump--) {
    const hash = createProgramAddress([...seeds, Buffer.from([bump])], programIdB58);
    if (hash) return { address: bs58encode(hash), bump, bytes: hash };
  }
  throw new Error("no viable bump");
}

export function deriveEscrowPda(clientB58, jobIdBytes, programId = PROGRAM_ID) {
  return findProgramAddress([Buffer.from("escrow"), bs58decode(clientB58), Buffer.from(jobIdBytes)], programId);
}
export function deriveVaultPda(escrowB58, programId = PROGRAM_ID) {
  return findProgramAddress([Buffer.from("vault"), bs58decode(escrowB58)], programId);
}
export function getAssociatedTokenAddress(walletB58, mintB58) {
  return findProgramAddress(
    [bs58decode(walletB58), bs58decode(TOKEN_PROGRAM_ID), bs58decode(mintB58)],
    ASSOCIATED_TOKEN_PROGRAM_ID
  );
}

// ---- Borsh helpers for escrow instructions ----
export function ixDiscriminator(name) {
  return sha256(`global:${name}`).subarray(0, 8);
}
const u64le = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const i64le = (n) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };
const u16le = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(Number(n)); return b; };

export function encodeCreateEscrowData({ jobIdBytes, amountBaseUnits, deadlineUnix, specHashBytes, feeBps, lockDurationSec }) {
  return Buffer.concat([
    ixDiscriminator("create_escrow"), Buffer.from(jobIdBytes), u64le(amountBaseUnits),
    i64le(deadlineUnix), Buffer.from(specHashBytes), u16le(feeBps), i64le(lockDurationSec),
  ]);
}
export function encodeSimpleIxData(name, args = []) {
  return Buffer.concat([ixDiscriminator(name), ...args]);
}

// ---- Amount helpers (6-decimal stablecoins, string-safe) ----
export function humanToBaseUnits(human, decimals = 6) {
  const s = String(human).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`invalid amount: ${human}`);
  const [whole, frac = ""] = s.split(".");
  if (frac.length > decimals) throw new Error(`too many decimal places (max ${decimals})`);
  const base = BigInt(whole) * 10n ** BigInt(decimals) + BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0");
  return base;
}
export function baseUnitsToHuman(base, decimals = 6) {
  let v = BigInt(base); const neg = v < 0n; if (neg) v = -v;
  const scale = 10n ** BigInt(decimals);
  const whole = v / scale; let frac = (v % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return (neg ? "-" : "") + whole.toString() + (frac ? "." + frac : "");
}

export const explorerAddressUrl = (addr, cluster = "devnet") => `https://explorer.solana.com/address/${addr}?cluster=${cluster}`;
export const explorerTxUrl = (sig, cluster = "devnet") => `https://explorer.solana.com/tx/${sig}?cluster=${cluster}`;
// Solscan devnet links (used in proof statements)
export const solscanAddressUrl = (addr) => `https://solscan.io/address/${addr}?cluster=devnet`;
export const solscanTxUrl = (sig) => `https://solscan.io/tx/${sig}?cluster=devnet`;

export async function rpcRequest(url, method, params) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const json = await res.json();
  if (json.error) throw new Error(json.error.message || JSON.stringify(json.error));
  return json.result;
}
