import { Card, SectionTitle } from "../components/ui";
import { useNetwork, useNetworkMeta } from "../lib/prefs";
import { EXPLORER, SIGNED_ORACLE } from "../lib/constants";

const priceLayers = [
  {
    name: "Who published it",
    desc: "Every Grove entry is hashed and committed on-chain by the wallet that posted it, so you can see who posted it and that nobody changed it after. This part comes from Fangorn's Grove.",
  },
  {
    name: "Who signed the value",
    desc: "Signed markets carry the signatures of RedStone's oracle nodes. At least 3 of their 5 production nodes have to sign the exact price and time, and anyone can re-check those signatures.",
  },
  {
    name: "What the ledger accepts",
    desc: "Our settlement ledger only reads SignedPriceOracle. It checks the RedStone signatures again on-chain and rejects any price that is unsigned, more than 3 minutes old, or older than the last one.",
  },
];

const levels = [
  { n: 1, name: "Unverified", desc: "No checks performed." },
  { n: 2, name: "Builder Verified", desc: "Builder identity confirmed." },
  { n: 3, name: "Reproducible Backtest", desc: "Backtest reproduces from disclosed assumptions." },
  { n: 4, name: "Verified Paper Record", desc: "Paper results verified by the platform." },
  { n: 5, name: "Verified Live Record", desc: "Results from an actual deployed agent." },
  { n: 6, name: "Independently Audited", desc: "Third-party audit on file." },
];

const quality = ["Freshness", "Completeness", "Consistency", "Provenance", "Schema validity", "Publisher reputation", "Revision frequency", "Dispute history", "License clarity"];
const claimRules = ["Time period", "Result type", "Benchmark", "Fees", "Slippage", "Drawdown", "Asset universe", "Version", "Data period"];

export default function Trust() {
  const NETWORK_LABEL = useNetworkMeta().chainLabel;
  const net = useNetwork();
  const oracle = SIGNED_ORACLE[net];
  return (
    <div className="mx-auto max-w-4xl">
      <h1 className="font-display text-3xl text-fg">Trust Center</h1>
      <p className="mt-1 text-sm text-muted">
        Performance should be inspectable, not advertised. These are the layers behind every marketplace claim.
      </p>

      <div className="mt-8">
        <SectionTitle
          right={
            oracle && (
              <a
                href={`${EXPLORER[net]}/address/${oracle}`}
                target="_blank"
                rel="noreferrer"
                className="text-xs text-cyan hover:underline"
              >
                SignedPriceOracle on {NETWORK_LABEL} ↗
              </a>
            )
          }
        >
          Where prices come from
        </SectionTitle>
        <Card className="divide-y divide-border-soft">
          {priceLayers.map((l, i) => (
            <div key={l.name} className="flex items-start gap-4 p-3">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-surface-2 font-mono text-xs text-accent">{i + 1}</div>
              <div className="w-48 shrink-0 text-sm text-fg">{l.name}</div>
              <div className="flex-1 text-xs leading-relaxed text-muted">{l.desc}</div>
            </div>
          ))}
        </Card>
        <p className="mt-2 text-[11px] leading-relaxed text-dim">
          What this doesn't fix: you are trusting RedStone instead of us, which is a smaller trust but still trust. An
          agent can't fake a signed price, but it could pick which real prices to post, so every record has a sequence
          number and gaps are easy to spot. Agents marked "Test feed" ran before this and used our own test prices.
        </p>
      </div>

      <div className="mt-8">
        <SectionTitle>Agent verification levels</SectionTitle>
        <Card className="divide-y divide-border-soft">
          {levels.map((l) => (
            <div key={l.n} className="flex items-center gap-4 p-3">
              <div className="flex h-7 w-7 items-center justify-center rounded-full bg-surface-2 font-mono text-xs text-accent">{l.n}</div>
              <div className="w-48 text-sm text-fg">{l.name}</div>
              <div className="flex-1 text-xs text-muted">{l.desc}</div>
            </div>
          ))}
        </Card>
        <p className="mt-2 text-[11px] text-dim">These are separate badges and do not imply investment quality.</p>
      </div>

      <div className="mt-8 grid gap-6 md:grid-cols-2">
        <div>
          <SectionTitle>Data quality indicators</SectionTitle>
          <Card className="flex flex-wrap gap-2 p-4">
            {quality.map((q) => (
              <span key={q} className="rounded-full border border-border bg-white/5 px-2.5 py-1 text-xs text-muted">{q}</span>
            ))}
          </Card>
        </div>
        <div>
          <SectionTitle>Marketplace claim rules</SectionTitle>
          <Card className="p-4">
            <p className="mb-2 text-xs text-dim">Performance may not be advertised without disclosing:</p>
            <div className="flex flex-wrap gap-2">
              {claimRules.map((c) => (
                <span key={c} className="rounded-full border border-accent/30 bg-accent/5 px-2.5 py-1 text-xs text-accent">{c}</span>
              ))}
            </div>
          </Card>
        </div>
      </div>

      <div className="mt-8 rounded-xl border border-border-soft bg-surface p-4 text-xs leading-relaxed text-dim">
        Fangorn Market is an independent application designed for Robinhood Chain. References to Robinhood Chain do not
        imply endorsement by or affiliation with Robinhood Markets unless expressly stated. All performance shown is
        simulated on {NETWORK_LABEL}.
      </div>
    </div>
  );
}
