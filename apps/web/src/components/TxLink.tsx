import { EXPLORER } from "../lib/constants";
import { useNetwork } from "../lib/prefs";

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

/**
 * Link to a transaction on the current chain's block explorer, so anyone can
 * check an event themselves instead of taking our word for it. Renders nothing
 * unless `hash` is a real 32-byte transaction hash (e.g. not a paper fill).
 */
export function TxLink({ hash, label = "View tx" }: { hash?: string | null; label?: string }) {
  const net = useNetwork();
  if (!hash || !TX_HASH.test(hash)) return null;
  const base = EXPLORER[net] ?? EXPLORER.arbitrum;
  return (
    <a
      href={`${base}/tx/${hash}`}
      target="_blank"
      rel="noopener noreferrer"
      title={`${hash} on ${net === "robinhood" ? "the Robinhood Chain explorer" : "Arbiscan"}`}
      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-cyan/30 px-1.5 py-0.5 font-mono text-[10px] text-cyan hover:bg-cyan/10"
    >
      {label} <span aria-hidden>↗</span>
    </a>
  );
}
