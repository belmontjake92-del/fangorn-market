import { concat, keccak256, recoverAddress, stringToHex, toHex, type Address, type Hex } from "viem";

/**
 * RedStone signed prices, checked with nothing but viem.
 *
 * Every RedStone oracle node signs each price it publishes. The signature covers
 * the exact bytes RedStone's own Solidity verifier hashes on-chain, so this one
 * check runs everywhere: in our indexer, in an agent before it pays for data, in
 * the browser, and (via the same bytes) inside SignedPriceOracle.
 *
 * One package, one data point:
 *   bytes32 feedId | uint256 value (8 decimals) | uint48 timestampMs
 *   | uint32 valueByteSize (32) | uint24 dataPointsCount (1)
 * signed as keccak256(bytes) with no message prefix.
 */

/** RedStone's production data service, exactly as PrimaryProdDataServiceConsumerBase.sol sees it. */
export const REDSTONE_PRIMARY_PROD = {
  dataServiceId: "redstone-primary-prod",
  uniqueSignersThreshold: 3,
  signers: [
    "0x8BB8F32Df04c8b654987DAaeD53D6B6091e3B774",
    "0xdEB22f54738d54976C4c0fe5ce6d408E40d88499",
    "0x51Ce04Be4b3E32572C4Ec9135221d0691Ba7d202",
    "0xDD682daEC5A90dD295d14DA4b0bec9281017b5bE",
    "0x9c5AE89C4Af6aA32cE58588DBaF90d18a855B6de",
  ] as readonly Address[],
  gateways: ["https://oracle-gateway-1.a.redstone.finance", "https://oracle-gateway-2.a.redstone.finance"],
} as const;

/** RedStone numeric values carry 8 decimals; SignedPriceOracle divides by 1e2 to get our 1e6. */
export const REDSTONE_DECIMALS = 8;
const VALUE_BYTE_SIZE = 32;
const REDSTONE_MARKER: Hex = "0x000002ed57011e0000";

/** One node's signature over one price. */
export interface RedstoneSignature {
  /** The value as the node published it, e.g. "2703.9326825". */
  value: string;
  /** 65-byte r | s | v signature over the package bytes. */
  signature: Hex;
  /** Signer the gateway claimed. Display only: verification recovers it from the signature. */
  signer: Address;
}

/** Everything needed to re-check a RedStone price without trusting whoever relayed it. */
export interface RedstoneAttestation {
  kind: "redstone";
  dataServiceId: string;
  feedId: string;
  timestampMs: number;
  decimals: number;
  signatures: RedstoneSignature[];
}

export interface RedstoneCheck {
  ok: boolean;
  /** Plain-English result, shown in the UI. */
  reason: string;
  /** Recovered RedStone signers (unique, authorised). */
  signers: Address[];
  /** Aggregated value with 8 decimals, computed the way the contract does. */
  valueUnits?: bigint;
  /** The same value in our 1e6 price scale. */
  priceScaled?: bigint;
}

/** Integer value with `decimals` places, using RedStone's own conversion (Number#toFixed). */
export function redstoneValueToUnits(value: string, decimals = REDSTONE_DECIMALS): bigint {
  const fixed = Number(value).toFixed(decimals);
  if (!/^\d+(\.\d+)?$/.test(fixed)) throw new Error(`Unsupported RedStone value: ${value}`);
  return BigInt(fixed.replace(".", ""));
}

/** bytes32 feed id, UTF-8 right-padded, as RedStone encodes ids of up to 31 chars. */
export function redstoneFeedId(feedId: string): Hex {
  if (feedId.length > 31) throw new Error(`Feed id too long: ${feedId}`);
  return stringToHex(feedId, { size: 32 });
}

/** The exact bytes a node signs for a single-price package. */
export function redstonePackageBytes(feedId: string, valueUnits: bigint, timestampMs: number): Hex {
  return concat([
    redstoneFeedId(feedId),
    toHex(valueUnits, { size: VALUE_BYTE_SIZE }),
    toHex(timestampMs, { size: 6 }),
    toHex(VALUE_BYTE_SIZE, { size: 4 }),
    toHex(1, { size: 3 }),
  ]);
}

/** Force v to 27/28 so ecrecover (on-chain) and viem agree. */
function normalizeSignature(signature: Hex): Hex {
  if (signature.length !== 132) throw new Error("RedStone signatures are 65 bytes");
  const v = parseInt(signature.slice(130), 16);
  return v < 27 ? (`${signature.slice(0, 130)}${(v + 27).toString(16)}` as Hex) : signature;
}

/** Recover who signed one price in an attestation. */
export function recoverRedstoneSigner(att: RedstoneAttestation, sig: RedstoneSignature): Promise<Address> {
  const bytes = redstonePackageBytes(att.feedId, redstoneValueToUnits(sig.value, att.decimals), att.timestampMs);
  return recoverAddress({ hash: keccak256(bytes), signature: normalizeSignature(sig.signature) });
}

/** NumericArrayLib.pickMedian: sorted middle, even counts average the middle two (rounding down). */
export function redstoneMedian(values: bigint[]): bigint {
  if (values.length === 0) throw new Error("Cannot take the median of no values");
  const s = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(s.length / 2);
  if (s.length % 2 === 1) return s[mid]!;
  return (s[mid - 1]! + s[mid]!) / 2n;
}

/** Our 1e6 price scale from a RedStone 8-decimal value, rounding down like the contract. */
export function redstoneToPriceScaled(valueUnits: bigint): bigint {
  return valueUnits / 100n;
}

/**
 * Check every signature in an attestation and compute the price exactly as
 * RedStone's verifier does on-chain: every signer must be one of the five
 * primary-prod nodes, at least three distinct nodes must have signed, and the
 * median is taken over the first three distinct signers reading the payload
 * from the end (the order the contract parses it).
 */
export async function verifyRedstoneAttestation(att: RedstoneAttestation): Promise<RedstoneCheck> {
  const fail = (reason: string, signers: Address[] = []): RedstoneCheck => ({ ok: false, reason, signers });
  const svc = REDSTONE_PRIMARY_PROD;

  if (att.kind !== "redstone") return fail("Not a RedStone attestation.");
  if (att.dataServiceId !== svc.dataServiceId) return fail(`Unknown RedStone data service "${att.dataServiceId}".`);
  if (att.decimals !== REDSTONE_DECIMALS) return fail(`Unsupported value precision (${att.decimals} decimals).`);
  if (!Number.isSafeInteger(att.timestampMs) || att.timestampMs <= 0) return fail("Missing signed timestamp.");

  const allowed = new Set(svc.signers.map((a) => a.toLowerCase()));
  const recovered: Address[] = [];
  for (const sig of att.signatures) {
    let signer: Address;
    try {
      signer = await recoverRedstoneSigner(att, sig);
    } catch {
      return fail("A signature could not be decoded.");
    }
    if (!allowed.has(signer.toLowerCase())) {
      return fail("A signature does not match this data, or was not made by a RedStone node.");
    }
    recovered.push(signer);
  }

  const unique = [...new Map(recovered.map((a) => [a.toLowerCase(), a])).values()];
  if (unique.length < svc.uniqueSignersThreshold) {
    return fail(`Only ${unique.length} RedStone node(s) signed. ${svc.uniqueSignersThreshold} are required.`, unique);
  }

  const used: bigint[] = [];
  const seen = new Set<string>();
  for (let i = att.signatures.length - 1; i >= 0 && used.length < svc.uniqueSignersThreshold; i--) {
    const key = recovered[i]!.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    used.push(redstoneValueToUnits(att.signatures[i]!.value, att.decimals));
  }
  const valueUnits = redstoneMedian(used);
  return {
    ok: true,
    reason: `Signed by ${unique.length} of ${svc.signers.length} RedStone oracle nodes.`,
    signers: unique,
    valueUnits,
    priceScaled: redstoneToPriceScaled(valueUnits),
  };
}

/**
 * The calldata suffix RedStone's on-chain verifier reads (SignedPriceOracle.updatePrice):
 * signed packages, their count, unsigned metadata and its size, then the marker.
 */
export function buildRedstonePayload(att: RedstoneAttestation, unsignedMetadata: Hex = "0x"): Hex {
  const packages = att.signatures.map((sig) =>
    concat([
      redstonePackageBytes(att.feedId, redstoneValueToUnits(sig.value, att.decimals), att.timestampMs),
      normalizeSignature(sig.signature),
    ]),
  );
  const metadataSize = (unsignedMetadata.length - 2) / 2;
  return concat([
    ...packages,
    toHex(att.signatures.length, { size: 2 }),
    unsignedMetadata,
    toHex(metadataSize, { size: 3 }),
    REDSTONE_MARKER,
  ]);
}

/** Narrow unknown JSON (e.g. a Grove payload) to an attestation, or null. */
export function parseRedstoneAttestation(raw: unknown): RedstoneAttestation | null {
  if (typeof raw !== "object" || raw === null) return null;
  const a = raw as Record<string, unknown>;
  if (a.kind !== "redstone" || typeof a.feedId !== "string" || typeof a.dataServiceId !== "string") return null;
  if (typeof a.timestampMs !== "number" || typeof a.decimals !== "number" || !Array.isArray(a.signatures)) return null;
  const signatures: RedstoneSignature[] = [];
  for (const s of a.signatures as unknown[]) {
    if (typeof s !== "object" || s === null) return null;
    const r = s as Record<string, unknown>;
    if (typeof r.value !== "string" || typeof r.signature !== "string" || typeof r.signer !== "string") return null;
    signatures.push({ value: r.value, signature: r.signature as Hex, signer: r.signer as Address });
  }
  return {
    kind: "redstone",
    dataServiceId: a.dataServiceId,
    feedId: a.feedId,
    timestampMs: a.timestampMs,
    decimals: a.decimals,
    signatures,
  };
}

// ───────────────────────────── gateway fetch ─────────────────────────────

/** A data package as RedStone's public gateway serves it. */
interface GatewayPackage {
  timestampMilliseconds: number;
  signature: string; // base64, 65 bytes
  signerAddress: string;
  dataPoints: { dataFeedId: string; value: unknown; decimals?: number }[];
}

function base64ToHex(b64: string): Hex {
  const bin = atob(b64);
  let hex = "0x";
  for (let i = 0; i < bin.length; i++) hex += bin.charCodeAt(i).toString(16).padStart(2, "0");
  return hex as Hex;
}

/**
 * Build an attestation from the gateway's packages for one feed: keep only
 * single-price packages from authorised nodes, then take the newest timestamp
 * that at least the threshold of distinct nodes signed (the contract requires
 * every package in one update to share a timestamp).
 */
export function attestationFromGateway(feedId: string, packages: readonly GatewayPackage[]): RedstoneAttestation | null {
  const svc = REDSTONE_PRIMARY_PROD;
  const allowed = new Set(svc.signers.map((a) => a.toLowerCase()));
  const byTs = new Map<number, Map<string, RedstoneSignature>>();
  for (const p of packages) {
    const dp = p.dataPoints?.[0];
    if (!dp || p.dataPoints.length !== 1 || dp.dataFeedId !== feedId) continue;
    if (typeof dp.value !== "number" || (dp.decimals ?? REDSTONE_DECIMALS) !== REDSTONE_DECIMALS) continue;
    if (!allowed.has(p.signerAddress.toLowerCase())) continue;
    const group = byTs.get(p.timestampMilliseconds) ?? new Map<string, RedstoneSignature>();
    group.set(p.signerAddress.toLowerCase(), {
      value: String(dp.value),
      signature: base64ToHex(p.signature),
      signer: p.signerAddress as Address,
    });
    byTs.set(p.timestampMilliseconds, group);
  }
  const newest = [...byTs.entries()]
    .filter(([, g]) => g.size >= svc.uniqueSignersThreshold)
    .sort(([a], [b]) => b - a)[0];
  if (!newest) return null;
  return {
    kind: "redstone",
    dataServiceId: svc.dataServiceId,
    feedId,
    timestampMs: newest[0],
    decimals: REDSTONE_DECIMALS,
    signatures: [...newest[1].values()],
  };
}

/**
 * Fetch the latest signed price for `feedId` from RedStone's public gateways and
 * verify it locally before returning. Throws if no gateway yields a valid set.
 */
export async function fetchRedstoneAttestation(
  feedId: string,
  opts: { gateways?: readonly string[]; timeoutMs?: number } = {},
): Promise<RedstoneAttestation> {
  const gateways = opts.gateways ?? REDSTONE_PRIMARY_PROD.gateways;
  let lastError: unknown = new Error("No RedStone gateways configured");
  for (const gateway of gateways) {
    try {
      const res = await fetch(`${gateway}/data-packages/latest/${REDSTONE_PRIMARY_PROD.dataServiceId}`, {
        signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
      });
      if (!res.ok) throw new Error(`${gateway} answered ${res.status}`);
      const body = (await res.json()) as Record<string, GatewayPackage[] | undefined>;
      const att = attestationFromGateway(feedId, body[feedId] ?? []);
      if (!att) throw new Error(`${gateway} has no signed ${feedId} price from enough nodes`);
      const check = await verifyRedstoneAttestation(att);
      if (!check.ok) throw new Error(`${gateway}: ${check.reason}`);
      return att;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}
