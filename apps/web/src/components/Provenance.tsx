import { useState } from "react";
import { verifyObservation, type ObservationCheck } from "@fangorn-market/shared/provenance";
import { fetchObservation } from "../lib/api";
import { useNetwork } from "../lib/prefs";
import { shortAddr } from "../lib/format";

/** Where an agent's fill prices come from. */
export function PriceSourceBadge({ source }: { source?: "redstone" | "test-feed" }) {
  if (source === "redstone") {
    return (
      <span
        className="rounded-full border border-accent/40 bg-accent/10 px-2 py-0.5 text-[11px] font-medium text-accent"
        title="Fills settle at prices signed by RedStone's oracle nodes. The oracle contract rejects anything unsigned."
      >
        Signed prices
      </span>
    );
  }
  return (
    <span
      className="rounded-full border border-border bg-white/5 px-2 py-0.5 text-[11px] font-medium text-muted"
      title="Priced by our own test feed. Nobody but the publisher vouches for these prices."
    >
      Test feed
    </span>
  );
}

/** Provenance of a Grove data asset: how many of its records a source signed. */
export function SignedShareBadge({ verified, total }: { verified: number; total: number }) {
  if (total > 0 && verified === total) {
    return (
      <span className="rounded-full border border-accent/40 bg-accent/10 px-2 py-0.5 text-[11px] font-medium text-accent">
        Source-signed
      </span>
    );
  }
  if (verified > 0) {
    return (
      <span className="rounded-full border border-amber/40 bg-amber/10 px-2 py-0.5 text-[11px] font-medium text-amber">
        {verified}/{total} signed
      </span>
    );
  }
  return (
    <span
      className="rounded-full border border-border bg-white/5 px-2 py-0.5 text-[11px] font-medium text-muted"
      title="No source signature. Only the publisher vouches for these values."
    >
      Unverified
    </span>
  );
}

/**
 * Fetch one observation's raw RedStone signatures and re-check them right here
 * in the browser: recover each signer, confirm it is a RedStone node, and
 * confirm the price and time match what was signed. Nothing is taken on trust
 * from our API except the bytes themselves.
 */
export function VerifyInBrowser({ symbol, seq }: { symbol: string; seq: number }) {
  const net = useNetwork();
  const [state, setState] = useState<"idle" | "checking" | "done" | "error">("idle");
  const [check, setCheck] = useState<ObservationCheck | null>(null);
  const [ms, setMs] = useState(0);

  const run = async () => {
    setState("checking");
    try {
      const o = await fetchObservation(symbol, seq, net);
      const t0 = performance.now();
      const result = await verifyObservation(o);
      setMs(Math.round(performance.now() - t0));
      setCheck(result);
      setState("done");
    } catch {
      setState("error");
    }
  };

  return (
    <div>
      <button
        onClick={run}
        disabled={state === "checking"}
        className="rounded-lg border border-accent/40 px-3 py-1.5 text-xs font-medium text-accent hover:bg-accent/10 disabled:opacity-50"
      >
        {state === "checking" ? "Checking…" : state === "done" ? "Check again" : "Check signatures in your browser"}
      </button>
      {state === "error" && <div className="mt-2 text-[11px] text-loss">Could not load this record.</div>}
      {state === "done" && check && (
        <div
          className={`mt-2 rounded-lg border px-3 py-2 text-[11px] ${
            check.verified ? "border-accent/30 bg-accent/5 text-accent" : "border-loss/40 bg-loss/10 text-loss"
          }`}
        >
          <div className="font-medium">
            {check.verified ? "✓ " : "✕ "}
            {check.reason}
          </div>
          {check.signers.length > 0 && (
            <div className="mt-1 font-mono text-[10px] text-muted">
              {check.signers.map((s) => shortAddr(s)).join("  ")}
            </div>
          )}
          <div className="mt-1 text-[10px] text-dim">Recovered from the signatures in {ms} ms, without trusting our server.</div>
        </div>
      )}
    </div>
  );
}
