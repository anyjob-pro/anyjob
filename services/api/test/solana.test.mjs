import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bs58encode, bs58decode, isValidPubkey, generateKeypair, verifyEd25519,
  deriveEscrowPda, deriveVaultPda, findProgramAddress, sha256, PROGRAM_ID,
  humanToBaseUnits, baseUnitsToHuman, encodeCreateEscrowData, ixDiscriminator,
} from "../src/solana.js";

test("base58 roundtrip incl. leading zeros", () => {
  for (const bytes of [Buffer.alloc(32), Buffer.from([0, 0, 1, 2, 3]), Buffer.alloc(32, 7)]) {
    assert.deepEqual(bs58decode(bs58encode(bytes)), bytes);
  }
  assert.equal(bs58encode(Buffer.alloc(32)), "11111111111111111111111111111111");
  assert.ok(isValidPubkey("11111111111111111111111111111111"));
  assert.equal(isValidPubkey("not!base58"), false);
  assert.equal(isValidPubkey("abc"), false);
});

test("ed25519 sign/verify (and tamper rejection)", () => {
  const kp = generateKeypair();
  const sig = kp.sign("AnyJob authentication\nnonce: abc");
  assert.equal(verifyEd25519(kp.publicKey, "AnyJob authentication\nnonce: abc", sig), true);
  assert.equal(verifyEd25519(kp.publicKey, "tampered", sig), false);
  assert.equal(verifyEd25519(kp.publicKey, "AnyJob authentication\nnonce: abc", kp.signHex("AnyJob authentication\nnonce: abc")), true, "hex signatures accepted");
});

test("PDA derivation matches @solana/web3.js ground truth", async () => {
  const { PublicKey } = await import("@solana/web3.js");
  const client = generateKeypair().publicKey;
  for (const label of ["job-1", "another-job", "x"]) {
    const jobId = sha256(label);
    const mine = deriveEscrowPda(client, jobId).address;
    const theirs = PublicKey.findProgramAddressSync(
      [Buffer.from("escrow"), new PublicKey(client).toBuffer(), jobId],
      new PublicKey(PROGRAM_ID))[0].toBase58();
    assert.equal(mine, theirs, `escrow PDA for ${label}`);
    const myVault = deriveVaultPda(mine).address;
    const theirVault = PublicKey.findProgramAddressSync(
      [Buffer.from("vault"), new PublicKey(theirs).toBuffer()],
      new PublicKey(PROGRAM_ID))[0].toBase58();
    assert.equal(myVault, theirVault, "vault PDA");
  }
  // Deterministic across calls
  assert.deepEqual(deriveEscrowPda(client, sha256("job-1")), deriveEscrowPda(client, sha256("job-1")));
});

test("amount parsing is exact (6 decimals)", () => {
  assert.equal(humanToBaseUnits("5").toString(), "5000000");
  assert.equal(humanToBaseUnits("5.25").toString(), "5250000");
  assert.equal(humanToBaseUnits("0.000001").toString(), "1");
  assert.equal(baseUnitsToHuman("5000000"), "5");
  assert.equal(baseUnitsToHuman("5250000"), "5.25");
  assert.throws(() => humanToBaseUnits("1.0000001"));
  assert.throws(() => humanToBaseUnits("-5"));
});

test("create_escrow Borsh encoding: discriminator + layout", () => {
  const data = encodeCreateEscrowData({
    jobIdBytes: Buffer.alloc(32, 1), amountBaseUnits: 5000000n, deadlineUnix: 1700000000n,
    specHashBytes: Buffer.alloc(32, 2), feeBps: 250, lockDurationSec: 900n,
  });
  assert.deepEqual([...data.subarray(0, 8)], [...ixDiscriminator("create_escrow")]);
  assert.equal(data.length, 8 + 32 + 8 + 8 + 32 + 2 + 8);
  assert.equal(data.readBigUInt64LE(8 + 32).toString(), "5000000");
  assert.equal(data.readBigInt64LE(8 + 32 + 8).toString(), "1700000000");
  assert.equal(data.readUInt16LE(8 + 32 + 8 + 8 + 32), 250);
  assert.equal(data.readBigInt64LE(data.length - 8).toString(), "900");
  // Discriminators match protocol IDL values
  assert.deepEqual([...ixDiscriminator("create_escrow")], [253, 215, 165, 116, 36, 108, 68, 80]);
  assert.deepEqual([...ixDiscriminator("settle_pass")], [58, 100, 54, 212, 232, 245, 153, 179]);
});
