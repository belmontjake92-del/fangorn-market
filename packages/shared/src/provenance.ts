import type { Address } from "viem";
import { parseRedstoneAttestation, verifyRedstoneAttestation } from "./redstone.js";

/**
 * Source provenance for Grove price observations.
 *
 * The Grove already proves who published an entry and that it was not changed
 * afterwards. This adds the missing half: whether the value itself came from a
 * source that signed it. Browser-safe (viem only), so the indexer, agents and
 * the web app all run the same check.
 */

/** Markets priced from a signed source, and the RedStone feed each one follows. */
export const SIGNED_MARKETS: Readonly<Record<string, { feedId: string; label: string; assetClass: "crypto" | "equity" }>> = {
  "ETH/USD": { feedId: "ETH", label: "Ether", assetClass: "crypto" },
  "BTC/USD": { feedId: "BTC", label: "Bitcoin", assetClass: "crypto" },
  "TSLA/USD": { feedId: "TSLA", label: "Tesla", assetClass: "equity" },
};

export interface ObservationCheck {
  verified: boolean;
  /** Who vouches for the value: "RedStone" when a source signature is attached. */
  source: string;
  /** Plain-English result, shown in the UI. */
  reason: string;
  /** Recovered source signers when the check could get that far. */
  signers: Address[];
}

/** Anything shaped like a Grove price observation. */
export interface CheckableObservation {
  symbol: string;
  /** 1e6-scaled price. */
  price: string | bigint;
  /** Unix seconds. */
  ts: number;
  attestation?: unknown;
}

/**
 * Re-check an observation against its source signature. Verified means: enough
 * RedStone nodes signed exactly this price for this market at exactly this time.
 * No attestation means only the publisher vouches for the value.
 */
export async function verifyObservation(o: CheckableObservation): Promise<ObservationCheck> {
  if (o.attestation === undefined || o.attestation === null) {
    return {
      verified: false,
      source: "publisher only",
      reason: "No source signature. Only the publisher vouches for this price.",
      signers: [],
    };
  }
  const fail = (reason: string, signers: Address[] = []): ObservationCheck => ({
    verified: false,
    source: "RedStone",
    reason,
    signers,
  });

  const att = parseRedstoneAttestation(o.attestation);
  if (!att) return fail("The attached signature is in a format we can't check.");
  const market = SIGNED_MARKETS[o.symbol];
  if (!market || market.feedId !== att.feedId) {
    return fail(`The signed feed (${att.feedId}) is not the feed for ${o.symbol}.`);
  }

  const check = await verifyRedstoneAttestation(att);
  if (!check.ok || check.priceScaled === undefined) return fail(check.reason, check.signers);
  if (check.priceScaled !== BigInt(o.price)) return fail("The price does not match the signed value.", check.signers);
  if (Math.floor(att.timestampMs / 1000) !== o.ts) return fail("The time does not match the signed time.", check.signers);

  return { verified: true, source: "RedStone", reason: check.reason, signers: check.signers };
}
