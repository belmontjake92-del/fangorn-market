/**
 * Capture a real, signed RedStone ETH price as a test fixture.
 *
 * Writes src/fixtures/redstone-eth.json with the attestation, the values our
 * verifier derives from it, and RedStone calldata payloads built by
 * buildRedstonePayload (valid, tampered, and too few signers). The contract tests
 * feed those payloads to RedStone's own Solidity verifier, so a bug in our
 * encoder fails there, against real signatures.
 *
 * Run: pnpm --filter @fangorn-market/shared capture:redstone
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildRedstonePayload,
  fetchRedstoneAttestation,
  redstoneValueToUnits,
  verifyRedstoneAttestation,
  type RedstoneAttestation,
} from "../src/redstone.js";

const FEED = process.env.FEED ?? "ETH";

async function main() {
  const attestation = await fetchRedstoneAttestation(FEED);
  const check = await verifyRedstoneAttestation(attestation);
  if (!check.ok || check.priceScaled === undefined) throw new Error(check.reason);

  // Same packages with one value nudged by a single unit: its signature no longer matches.
  const first = attestation.signatures[0]!;
  const nudged = (redstoneValueToUnits(first.value) + 1n).toString();
  const tampered: RedstoneAttestation = {
    ...attestation,
    signatures: [
      { ...first, value: `${nudged.slice(0, -8)}.${nudged.slice(-8)}` },
      ...attestation.signatures.slice(1),
    ],
  };
  const tooFew: RedstoneAttestation = { ...attestation, signatures: attestation.signatures.slice(0, 2) };

  const fixture = {
    capturedAt: new Date().toISOString(),
    note: "Real redstone-primary-prod packages from the public gateway. Regenerate with capture:redstone.",
    attestation,
    expected: {
      priceScaled: check.priceScaled.toString(),
      valueUnits: check.valueUnits!.toString(),
      signers: check.signers,
      timestampSeconds: Math.floor(attestation.timestampMs / 1000),
    },
    payloads: {
      valid: buildRedstonePayload(attestation),
      tampered: buildRedstonePayload(tampered),
      tooFewSigners: buildRedstonePayload(tooFew),
    },
  };

  const here = dirname(fileURLToPath(import.meta.url));
  const out = resolve(here, "../src/fixtures", `redstone-${FEED.toLowerCase()}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(fixture, null, 2) + "\n");
  console.log(`${FEED} ${check.priceScaled} (1e6) signed by ${check.signers.length} nodes at ${attestation.timestampMs}`);
  console.log(`wrote ${out}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
