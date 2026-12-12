// Worker-compatible Solana helpers (no Node APIs): base58, async SHA-256 via
// crypto.subtle, PDA derivation (BigInt ed25519 on-curve check), Ed25519
// signature verification (pure BigInt point math + subtle SHA-512), Borsh
// encoding for escrow instructions. Mirrors services/api/src/solana.js.
export const PROGRAM_ID = "5hjYiHEBUG5hA9Kc9uuLsNEow9kLrHEKtdCedXAYVvYq";
export const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const ASSOCIATED_TOKEN_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_MAP = new Map([...B58].map((c, i) => [c, BigInt(i)]));

export function bs58encode(bytes) {
  const b = Uint8Array.from(bytes);
  let n = 0n;
  for (const byte of b) n = (n << 8n) | BigInt(byte);
  let out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  let zeros = 0; while (zeros < b.length && b[zeros] === 0) zeros++;
  return "1".repeat(zeros) + out;
}
export function bs58decode(str) {
  if (typeof str !== "string" || !str) throw new Error("invalid base58");
  let n = 0n;
  for (const ch of str) { const v = B58_MAP.get(ch); if (v === undefined) throw new Error("invalid base58"); n = n * 58n + v; }
  let zeros = 0; while (zeros < str.length && str[zeros] === "1") zeros++;
  let hex = n === 0n ? "" : n.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  const body = new Uint8Array(hex.length / 2);
  for (let i = 0; i < body.length; i++) body[i] = parseInt(hex.substr(i * 2, 2), 16);
  const out = new Uint8Array(zeros + body.length);
  out.set(body, zeros);
  return out;
}
export function isValidPubkey(s) {
  try { return typeof s === "string" && bs58decode(s).length === 32; } catch { return false; }
}

export async function sha256(data) {
  const buf = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
}
export async function sha256hex(data) {
  return [...await sha256(data)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sha512(data) {
  return new Uint8Array(await crypto.subtle.digest("SHA-512", data));
}

// ---- ed25519 curve math (BigInt) ----
const Q = (1n << 255n) - 19n;
const L = (1n << 252n) + 27742317777372353535851937790883648493n;
const mod = (a) => ((a % Q) + Q) % Q;
function powmod(base, exp, m = Q) {
  let r = 1n, b = ((base % m) + m) % m;
  while (exp > 0n) { if (exp & 1n) r = (r * b) % m; b = (b * b) % m; exp >>= 1n; }
  return r;
}
const D = mod(-121665n * powmod(121666n, Q - 2n));
const I = powmod(2n, (Q - 1n) / 4n);

function decodePoint(bytes) {
  const b = Uint8Array.from(bytes);
  const sign = (b[31] >> 7) & 1;
  b[31] &= 0x7f;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(b[i]);
  if (y >= Q) return null;
  const y2 = mod(y * y);
  const u = mod(y2 - 1n);
  const v = mod(D * y2 + 1n);
  if (v === 0n) return null;
  let x2 = mod(u * powmod(v, Q - 2n));
  // x = (u/v)^((q+3)/8), adjust by I if needed
  let x = powmod(x2, (Q + 3n) / 8n);
  if (mod(x * x - x2) !== 0n) {
    x = mod(x * I);
    if (mod(x * x - x2) !== 0n) return null;
  }
  if (x === 0n && sign === 1) return null;
  if (Number(x & 1n) !== sign) x = Q - x;
  return { x, y };
}
function pointAdd(p, q) {
  const t = mod(D * p.x * q.x * p.y * q.y);
  const x = mod((p.x * q.y + q.x * p.y) * powmod(1n + t, Q - 2n));
  const y = mod((p.y * q.y + p.x * q.x) * powmod(1n - t, Q - 2n));
  return { x, y };
}
function scalarMult(p, e) {
  let result = { x: 0n, y: 1n };
  let addend = p;
  while (e > 0n) {
    if (e & 1n) result = pointAdd(result, addend);
    addend = pointAdd(addend, addend);
    e >>= 1n;
  }
  return result;
}
const B = (() => {
  const y = mod(4n * powmod(5n, Q - 2n));
  const y2 = mod(y * y);
  const x2 = mod((y2 - 1n) * powmod(mod(D * y2 + 1n), Q - 2n));
  let x = powmod(x2, (Q + 3n) / 8n);
  // base point x is even
  if (mod(x * x - x2) !== 0n) x = mod(x * I);
  if (x & 1n) x = Q - x;
  return { x, y };
})();

function bytesToIntLE(bytes) {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]);
  return n;
}
const pointsEqual = (a, b) => a.x === b.x && a.y === b.y;

/** Verify via native WebCrypto Ed25519 when available (fast, Workers-safe);
 *  falls back to the pure-JS implementation below. */
export async function verifyEd25519(pubkey, message, signature) {
  try {
    const A_bytes = typeof pubkey === "string" ? bs58decode(pubkey) : Uint8Array.from(pubkey);
    let sig;
    if (typeof signature === "string" && /^[0-9a-fA-F]+$/.test(signature) && signature.length === 128) {
      sig = Uint8Array.from({ length: 64 }, (_, i) => parseInt(signature.substr(i * 2, 2), 16));
    } else if (typeof signature === "string") sig = bs58decode(signature);
    else sig = Uint8Array.from(signature);
    if (A_bytes.length !== 32 || sig.length !== 64) return false;
    const msg = typeof message === "string" ? new TextEncoder().encode(message) : Uint8Array.from(message);
    const key = await crypto.subtle.importKey("raw", A_bytes, { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, sig, msg);
  } catch {
    return verifyEd25519Pure(pubkey, message, signature);
  }
}

/** Pure-JS Ed25519 verification (RFC 8032) — fallback when WebCrypto Ed25519 is unavailable. */
export async function verifyEd25519Pure(pubkey, message, signature) {
  try {
    const A_bytes = typeof pubkey === "string" ? bs58decode(pubkey) : Uint8Array.from(pubkey);
    let sig;
    if (typeof signature === "string" && /^[0-9a-fA-F]+$/.test(signature) && signature.length === 128) {
      sig = Uint8Array.from({ length: 64 }, (_, i) => parseInt(signature.substr(i * 2, 2), 16));
    } else if (typeof signature === "string") sig = bs58decode(signature);
    else sig = Uint8Array.from(signature);
    if (A_bytes.length !== 32 || sig.length !== 64) return false;
    const A = decodePoint(A_bytes);
    const R = decodePoint(sig.subarray(0, 32));
    if (!A || !R) return false;
    const S = bytesToIntLE(sig.subarray(32, 64));
    if (S >= L) return false;
    const msg = typeof message === "string" ? new TextEncoder().encode(message) : Uint8Array.from(message);
    const hBytes = await sha512(concatBytes([sig.subarray(0, 32), A_bytes, msg]));
    const h = bytesToIntLE(hBytes) % L;
    const left = scalarMult(B, S);
    const right = pointAdd(R, scalarMult(A, h));
    return pointsEqual(left, right);
  } catch { return false; }
}
function concatBytes(parts) {
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

// ---- PDA ----
export function isOnCurve(bytes) {
  const p = decodePoint(bytes);
  return p !== null;
}
export async function findProgramAddress(seeds, programIdB58 = PROGRAM_ID) {
  const prog = bs58decode(programIdB58);
  for (let bump = 255; bump >= 0; bump--) {
    const hash = await sha256(concatBytes([...seeds.map((s) => Uint8Array.from(s)), Uint8Array.of(bump), prog, new TextEncoder().encode("ProgramDerivedAddress")]));
    if (!isOnCurve(hash)) return { address: bs58encode(hash), bump, bytes: hash };
  }
  throw new Error("no viable bump");
}
export async function deriveEscrowPda(clientB58, jobIdBytes, programId = PROGRAM_ID) {
  return findProgramAddress([new TextEncoder().encode("escrow"), bs58decode(clientB58), Uint8Array.from(jobIdBytes)], programId);
}
export async function deriveVaultPda(escrowB58, programId = PROGRAM_ID) {
  return findProgramAddress([new TextEncoder().encode("vault"), bs58decode(escrowB58)], programId);
}
export async function getAssociatedTokenAddress(walletB58, mintB58) {
  return findProgramAddress(
    [bs58decode(walletB58), bs58decode(TOKEN_PROGRAM_ID), bs58decode(mintB58)],
    ASSOCIATED_TOKEN_PROGRAM_ID
  );
}

// ---- Borsh ----
export async function ixDiscriminator(name) {
  return (await sha256(`global:${name}`)).subarray(0, 8);
}
function u64le(n) { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return b; }
function i64le(n) { const b = new Uint8Array(8); new DataView(b.buffer).setBigInt64(0, BigInt(n), true); return b; }
function u16le(n) { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, Number(n), true); return b; }
export async function encodeCreateEscrowData({ jobIdBytes, amountBaseUnits, deadlineUnix, specHashBytes, feeBps, lockDurationSec }) {
  return concatBytes([
    await ixDiscriminator("create_escrow"), Uint8Array.from(jobIdBytes), u64le(amountBaseUnits),
    i64le(deadlineUnix), Uint8Array.from(specHashBytes), u16le(feeBps), i64le(lockDurationSec),
  ]);
}
export async function encodeSimpleIxData(name) {
  return await ixDiscriminator(name);
}
export const toHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

// ---- amounts (6 decimals) ----
export function humanToBaseUnits(human, decimals = 6) {
  const s = String(human).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`invalid amount: ${human}`);
  const [whole, frac = ""] = s.split(".");
  if (frac.length > decimals) throw new Error(`too many decimal places (max ${decimals})`);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0");
}
export function baseUnitsToHuman(base, decimals = 6) {
  let v = BigInt(base); const neg = v < 0n; if (neg) v = -v;
  const scale = 10n ** BigInt(decimals);
  const whole = v / scale;
  const frac = (v % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return (neg ? "-" : "") + whole.toString() + (frac ? "." + frac : "");
}

export const explorerAddressUrl = (addr, cluster = "devnet") => `https://explorer.solana.com/address/${addr}?cluster=${cluster}`;
export const solscanAddressUrl = (addr) => `https://solscan.io/address/${addr}?cluster=devnet`;
