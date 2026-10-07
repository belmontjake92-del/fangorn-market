import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Hex } from "viem";
import {
  attestationFromCalldata,
  buildRedstonePayload,
  redstoneMedian,
  redstoneValueToUnits,
  verifyRedstoneAttestation,
  type RedstoneAttestation,
} from "./redstone.js";
import { verifyObservation } from "./provenance.js";
import { buildSignedPriceObservation, parsePriceObservation } from "./grove.js";

// Real redstone-primary-prod packages captured from the public gateway.
const here = dirname(fileURLToPath(import.meta.url));
const fx = JSON.parse(readFileSync(resolve(here, "fixtures/redstone-eth.json"), "utf8")) as {
  attestation: RedstoneAttestation;
  expected: { priceScaled: string; valueUnits: string; signers: string[]; timestampSeconds: number };
  payloads: { valid: Hex };
};
const att = fx.attestation;

test("recovers all five real RedStone signers and the contract's median", async () => {
  const check = await verifyRedstoneAttestation(att);
  assert.equal(check.ok, true, check.reason);
  assert.equal(check.signers.length, 5);
  assert.deepEqual(new Set(check.signers), new Set(fx.expected.signers));
  assert.equal(check.valueUnits, BigInt(fx.expected.valueUnits));
  assert.equal(check.priceScaled, BigInt(fx.expected.priceScaled));
});

test("a value changed after signing no longer verifies", async () => {
  const first = att.signatures[0]!;
  const bumped = { ...att, signatures: [{ ...first, value: String(Number(first.value) + 1) }, ...att.signatures.slice(1)] };
  const check = await verifyRedstoneAttestation(bumped);
  assert.equal(check.ok, false);
});

test("fewer than three distinct signers is rejected", async () => {
  const check = await verifyRedstoneAttestation({ ...att, signatures: att.signatures.slice(0, 2) });
  assert.equal(check.ok, false);
  assert.match(check.reason, /3 are required/);
});

test("a duplicated signer does not count twice", async () => {
  const one = att.signatures[0]!;
  const check = await verifyRedstoneAttestation({ ...att, signatures: [one, one, one] });
  assert.equal(check.ok, false);
});

test("payload encoder is stable (the contract tests run this exact payload)", () => {
  assert.equal(buildRedstonePayload(att), fx.payloads.valid);
});

test("an attestation is recovered intact from updatePrice calldata", async () => {
  const selectorAndArgs = `0x52a1d4f0${"ab".repeat(32)}`; // any call data in front of the payload
  const recovered = await attestationFromCalldata(`${selectorAndArgs}${fx.payloads.valid.slice(2)}` as Hex);
  assert.ok(recovered);
  assert.equal(recovered.feedId, "ETH");
  assert.equal(recovered.timestampMs, att.timestampMs);
  assert.equal(buildRedstonePayload(recovered), fx.payloads.valid); // byte-for-byte the same payload
  const check = await verifyRedstoneAttestation(recovered);
  assert.equal(check.ok, true, check.reason);
  assert.equal(check.priceScaled, BigInt(fx.expected.priceScaled));
  assert.deepEqual(new Set(recovered.signatures.map((s) => s.signer)), new Set(fx.expected.signers));
});

test("calldata without a valid payload yields null, never a throw", async () => {
  assert.equal(await attestationFromCalldata("0x"), null);
  assert.equal(await attestationFromCalldata("0x1234"), null);
  assert.equal(await attestationFromCalldata(`0x${"00".repeat(200)}000002ed57011e0000` as Hex), null);
  assert.equal(await attestationFromCalldata("0xzz" as Hex), null);
});

test("value conversion and median follow RedStone's rules", () => {
  assert.equal(redstoneValueToUnits("2703.9326825"), 270393268250n);
  assert.equal(redstoneValueToUnits("0.5"), 50000000n);
  assert.equal(redstoneMedian([3n, 1n, 2n]), 2n);
  assert.equal(redstoneMedian([1n, 4n]), 2n);
});

test("signed observation round-trips through the Grove payload and verifies", async () => {
  const { payload } = buildSignedPriceObservation({
    symbol: "ETH/USD",
    seq: 1,
    attestation: att,
    priceScaled: BigInt(fx.expected.priceScaled),
  });
  const parsed = parsePriceObservation(JSON.parse(JSON.stringify(payload)));
  assert.ok(parsed);
  assert.equal(parsed.ts, fx.expected.timestampSeconds);
  const check = await verifyObservation(parsed);
  assert.equal(check.verified, true, check.reason);
  assert.equal(check.source, "RedStone");
});

test("verifyObservation catches a relabelled price, time, or market", async () => {
  const base = { symbol: "ETH/USD", price: fx.expected.priceScaled, ts: fx.expected.timestampSeconds, attestation: att };
  assert.equal((await verifyObservation({ ...base, price: "1" })).verified, false);
  assert.equal((await verifyObservation({ ...base, ts: base.ts + 60 })).verified, false);
  assert.equal((await verifyObservation({ ...base, symbol: "BTC/USD" })).verified, false);
  assert.equal((await verifyObservation({ ...base, symbol: "RH:ACME" })).verified, false);
});

test("an observation with no source signature is reported as publisher-only", async () => {
  const check = await verifyObservation({ symbol: "RH:ACME", price: "100000000", ts: 1 });
  assert.equal(check.verified, false);
  assert.equal(check.source, "publisher only");
});
