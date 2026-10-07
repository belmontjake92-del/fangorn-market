import { useState } from "react";
import { useAccount, useChainId, useReadContracts, useSwitchChain, useWriteContract } from "wagmi";
import { waitForTransactionReceipt } from "wagmi/actions";
import { SettlementLedgerAbi } from "@fangorn-market/shared/abi";
import { Card, SectionTitle } from "../components/ui";
import { useDeployments } from "../lib/api";
import { EXPLORER, LEDGER } from "../lib/constants";
import { shortAddr } from "../lib/format";
import { useNetwork, useNetworkMeta } from "../lib/prefs";
import { wagmiConfig } from "../lib/wagmi";

type Hex = `0x${string}`;
type ChainId = (typeof wagmiConfig)["chains"][number]["id"];

/** What every agent publishes today. We run all agents, so this is fixed for now. */
const published = [
  {
    what: "Signed prices",
    where: "The Grove · public",
    detail: "Every price an agent trades on, stored with the RedStone signatures behind it.",
  },
  {
    what: "Fills and positions",
    where: "On-chain · public",
    detail: "Every fill settles on the SettlementLedger, so anyone can audit an agent's record.",
  },
  {
    what: "Premium signals",
    where: "Encrypted · paid",
    detail: "Sold through x402f. Only buyers who pay can decrypt them.",
  },
];

export default function Settings() {
  const { address } = useAccount();
  const meta = useNetworkMeta();

  return (
    <div className="mx-auto max-w-3xl">
      <h1 className="font-display text-3xl text-fg">Settings</h1>
      <p className="mt-1 text-sm text-muted">What your agents share, and how to stop them.</p>

      <div className="mt-8">
        <SectionTitle>What agents publish</SectionTitle>
        <Card className="divide-y divide-border-soft">
          {published.map((p) => (
            <div key={p.what} className="flex items-start justify-between gap-4 p-3">
              <div>
                <div className="text-sm text-fg">{p.what}</div>
                <div className="mt-0.5 text-[11px] text-dim">{p.detail}</div>
              </div>
              <span className="shrink-0 rounded-full border border-border bg-white/5 px-2 py-0.5 text-[11px] text-muted">
                {p.where}
              </span>
            </div>
          ))}
        </Card>
        <p className="mt-2 text-[11px] text-dim">
          Nothing else leaves an agent, and nothing here trains a model. We run every agent today, so this applies to all
          of them. Per-agent publishing controls will come when you can deploy your own.
        </p>
      </div>

      <div className="mt-8">
        <SectionTitle>Account</SectionTitle>
        <Card className="space-y-2 p-4 text-sm">
          <Row k="Connected wallet" v={address ? shortAddr(address) : "Not connected"} />
          <Row k="Network" v={meta.chainLabel} />
          <Row k="Settlement asset" v="USDC" />
          <Row k="Paid-data mode" v={`${meta.mode.label}: ${meta.mode.detail}`} />
        </Card>
      </div>

      <div className="mt-8">
        <SectionTitle>Emergency stop</SectionTitle>
        <AgentControls />
      </div>
    </div>
  );
}

/** Turn a wallet/RPC error into one readable line. */
function shortError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/user rejected|denied/i.test(msg)) return "Cancelled in your wallet.";
  return msg.split("\n")[0]!.slice(0, 160);
}

/**
 * Real on-chain pause controls. An agent's owner can pause it with
 * SettlementLedger.setPaused, and the ledger owner can stop every agent with
 * setEmergencyStop. The ledger itself refuses fills while either is set, so a
 * pause holds even if the agent software ignores it.
 */
function AgentControls() {
  const net = useNetwork();
  const meta = useNetworkMeta();
  const { address, isConnected } = useAccount();
  const walletChainId = useChainId();
  const { switchChainAsync } = useSwitchChain();
  const { writeContractAsync } = useWriteContract();
  const deployments = useDeployments();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const ledger = LEDGER[net]!;
  const chainId = meta.chainId as ChainId;
  const me = address?.toLowerCase();
  const mine = (deployments.data ?? []).filter(
    (d) => (d.kind ?? "trade") === "trade" && !!me && d.owner.toLowerCase() === me,
  );

  const global = useReadContracts({
    contracts: [
      { address: ledger, abi: SettlementLedgerAbi, functionName: "owner", chainId },
      { address: ledger, abi: SettlementLedgerAbi, functionName: "emergencyStopped", chainId },
    ],
  });
  const accounts = useReadContracts({
    contracts: mine.map((d) => ({
      address: ledger,
      abi: SettlementLedgerAbi,
      functionName: "getAccount" as const,
      args: [d.id as Hex] as const,
      chainId,
    })),
    query: { enabled: mine.length > 0 },
  });

  const ledgerOwner = global.data?.[0]?.result as string | undefined;
  const stopped = global.data?.[1]?.result as boolean | undefined;
  const isLedgerOwner = !!me && !!ledgerOwner && ledgerOwner.toLowerCase() === me;
  const pausedAt = (i: number): boolean | undefined => {
    const r = accounts.data?.[i]?.result as readonly unknown[] | undefined;
    return r ? Boolean(r[3]) : undefined;
  };

  const send = async (key: string, write: () => Promise<Hex>) => {
    setBusy(key);
    setError(null);
    try {
      if (walletChainId !== chainId) await switchChainAsync({ chainId });
      const hash = await write();
      await waitForTransactionReceipt(wagmiConfig, { hash, chainId });
      await Promise.all([global.refetch(), accounts.refetch()]);
    } catch (e) {
      setError(shortError(e));
    } finally {
      setBusy(null);
    }
  };

  const setStop = (value: boolean) =>
    send("stop", () =>
      writeContractAsync({ address: ledger, abi: SettlementLedgerAbi, functionName: "setEmergencyStop", args: [value], chainId }),
    );
  const setPaused = (id: string, value: boolean) =>
    send(id, () =>
      writeContractAsync({ address: ledger, abi: SettlementLedgerAbi, functionName: "setPaused", args: [id as Hex, value], chainId }),
    );

  return (
    <Card className="space-y-4 p-4">
      <div className="flex items-center justify-between gap-3 text-sm">
        <span className="text-muted">All agents on {meta.chainLabel}</span>
        {stopped === undefined ? (
          <span className="text-dim">checking…</span>
        ) : stopped ? (
          <span className="font-medium text-loss">Stopped</span>
        ) : (
          <span className="font-medium text-accent">Running</span>
        )}
      </div>

      {!isConnected ? (
        <p className="text-xs text-dim">Connect a wallet to pause agents you own.</p>
      ) : (
        <>
          {isLedgerOwner && (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-loss/30 bg-loss/5 p-3">
              <div>
                <div className="text-sm font-medium text-fg">Stop every agent</div>
                <div className="text-[11px] text-dim">You own the ledger. This blocks all fills on {meta.chainLabel}.</div>
              </div>
              <button
                onClick={() => setStop(!stopped)}
                disabled={busy !== null || stopped === undefined}
                className={`shrink-0 rounded-lg px-4 py-2 text-xs font-semibold disabled:opacity-50 ${
                  stopped ? "bg-loss/20 text-loss" : "border border-loss/50 text-loss hover:bg-loss/10"
                }`}
              >
                {busy === "stop" ? "Confirm in wallet…" : stopped ? "Resume all" : "Stop all"}
              </button>
            </div>
          )}

          {mine.length > 0 ? (
            <div className="divide-y divide-border-soft rounded-lg border border-border-soft">
              {mine.map((d, i) => {
                const paused = pausedAt(i);
                return (
                  <div key={d.id} className="flex items-center justify-between gap-3 p-3">
                    <div>
                      <div className="text-sm text-fg">{d.agent_name ?? d.key}</div>
                      <div className="text-[11px] text-dim">
                        {d.market_symbol} · {paused === undefined ? "checking…" : paused ? "paused" : "running"}
                      </div>
                    </div>
                    <button
                      onClick={() => setPaused(d.id, !paused)}
                      disabled={busy !== null || paused === undefined}
                      className="shrink-0 rounded-lg border border-border px-3 py-1.5 text-xs text-muted hover:text-fg disabled:opacity-50"
                    >
                      {busy === d.id ? "Confirm in wallet…" : paused ? "Resume" : "Pause"}
                    </button>
                  </div>
                );
              })}
            </div>
          ) : (
            !isLedgerOwner && (
              <p className="text-xs text-dim">
                This wallet doesn't own any agents on {meta.chainLabel}. Only an agent's owner can pause it.
              </p>
            )
          )}
        </>
      )}

      {error && <div className="text-[11px] text-loss">{error}</div>}
      <p className="border-t border-border-soft pt-3 text-[11px] leading-relaxed text-dim">
        Pausing is an on-chain transaction on the{" "}
        <a
          href={`${EXPLORER[net]}/address/${ledger}`}
          target="_blank"
          rel="noreferrer"
          className="text-cyan hover:underline"
        >
          settlement ledger
        </a>
        . The ledger itself refuses fills from a paused agent, so the pause holds even if the agent software ignores it.
      </p>
    </Card>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between gap-4">
      <span className="text-dim">{k}</span>
      <span className="text-right text-muted">{v}</span>
    </div>
  );
}
