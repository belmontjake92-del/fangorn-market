import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import type { Hex } from "viem";
import { Repo } from "@fangorn-market/db";
import {
  PRICE_OBSERVATION_SCHEMA,
  buildPriceObservation,
  buildSignedPriceObservation,
  type RedstoneAttestation,
  marketId,
  scaled,
} from "@fangorn-market/shared";
import { recordChange } from "./indexer.js";

const OWNER = "0x1111111111111111111111111111111111111111" as Hex;

// Minimal NamespaceChange stand-in carrying only what recordChange reads.
function changeWith(vertices: { schemaId: string; payload: unknown }[]) {
  return {
    namespace: "market-prices",
    owner: OWNER,
    commitCid: "bafycommit000000000000",
    addedVertices: vertices.map((v) => ({ cid: "bafyv", ...v })),
    addedEdges: [],
    removedVertexCids: [],
    removedEdges: [],
    oldRoot: "0x0" as Hex,
    newRoot: "0x1" as Hex,
    blockNumber: 100n,
  } as unknown as Parameters<typeof recordChange>[1];
}

test("recordChange mirrors price observations into the DB and skips foreign schemas", async () => {
  const repo = Repo.open();
  const v1 = buildPriceObservation({ symbol: "RH:ACME", priceScaled: scaled(100), ts: 1, seq: 1, source: "synthetic" });
  const v2 = buildPriceObservation({ symbol: "RH:ACME", priceScaled: scaled(101), ts: 2, seq: 2, source: "synthetic" });
  const foreign = { schemaId: "some.other/v1", payload: { hello: "world" } };

  const n = await recordChange(repo, changeWith([v1, v2, foreign]));
  assert.equal(n, 2);

  const assets = repo.listDataAssets();
  assert.equal(assets.length, 1);
  assert.equal(assets[0]!.recordCount, 2);
  assert.equal(assets[0]!.symbol, "RH:ACME");

  const latest = repo.latestObservation("RH:ACME");
  assert.equal(latest!.seq, 2);
  assert.equal(latest!.marketId, marketId("RH:ACME"));
  assert.equal(latest!.price, scaled(101));
});

// Real RedStone-signed ETH packages (see packages/shared/scripts/capture-redstone-fixture.ts).
const fx = JSON.parse(
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../shared/src/fixtures/redstone-eth.json"), "utf8"),
) as { attestation: RedstoneAttestation; expected: { priceScaled: string } };

test("signed observations are verified on ingest; unsigned and altered ones are not", async () => {
  const repo = Repo.open();
  const priceScaled = BigInt(fx.expected.priceScaled);
  const signed = buildSignedPriceObservation({ symbol: "ETH/USD", seq: 1, attestation: fx.attestation, priceScaled });
  const altered = buildSignedPriceObservation({ symbol: "ETH/USD", seq: 2, attestation: fx.attestation, priceScaled: priceScaled + 1n });
  const unsigned = buildPriceObservation({ symbol: "RH:ACME", priceScaled: scaled(100), ts: 1, seq: 1, source: "synthetic" });

  assert.equal(await recordChange(repo, changeWith([signed, altered, unsigned])), 3);

  const good = repo.getObservation("ETH/USD", 1)!;
  assert.equal(good.verified, true);
  assert.equal(good.hasAttestation, true);
  assert.deepEqual(good.attestation, fx.attestation);

  const bad = repo.getObservation("ETH/USD", 2)!;
  assert.equal(bad.verified, false);
  assert.match(bad.verifyNote ?? "", /does not match/);

  assert.equal(repo.latestObservation("RH:ACME")!.verified, false);
  const signedAsset = repo.listDataAssets().find((a) => a.symbol === "ETH/USD")!;
  assert.equal(signedAsset.recordCount, 2);
  assert.equal(signedAsset.verifiedCount, 1);
  assert.equal(repo.latestSignedObservations()[0]!.seq, 1);
});
