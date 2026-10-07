// The platform/seller wallet (Phase 1/2 publisher + resource owner). Used as the
// default Earnings owner when no wallet is connected.
export const PLATFORM_OWNER = "0xA6F07F90Fb1dEfe9a3847870e5860D6C9017Bb6d";

// The chain the backend is currently pointed at (set via VITE_NETWORK_LABEL).
export const NETWORK_LABEL = (import.meta.env.VITE_NETWORK_LABEL as string | undefined) ?? "Arbitrum Sepolia";

// Paid-data settlement mode differs by chain: Robinhood = direct (public buyer),
// Arbitrum Sepolia = stealth (x402f + Semaphore ZK, unlinkable buyer).
export const SETTLEMENT_MODE = NETWORK_LABEL.toLowerCase().includes("robinhood")
  ? { label: "Direct", detail: "Robinhood-native · public buyer address" }
  : { label: "Stealth", detail: "x402f + Semaphore ZK · unlinkable buyer" };

export const kindLabel: Record<string, string> = {
  observation: "Observation",
  fill: "Fill",
  "risk-rejected": "Risk gate",
  "deployment-opened": "Deployment",
  paused: "Paused",
  resumed: "Resumed",
  "commit-indexed": "Grove commit",
  "resource-published": "Published",
  "access-payment": "Access paid",
  alert: "Alert",
};

/** Agent kind → label + badge tone. */
export const agentKind: Record<string, { label: string; tone: string }> = {
  trade: { label: "Trading", tone: "public" },
  signal: { label: "Signal", tone: "monetized" },
  alert: { label: "Monitor", tone: "encrypted" },
};

/** Block explorer base URL per chain key (no trailing slash). */
export const EXPLORER: Record<string, string> = {
  arbitrum: "https://sepolia.arbiscan.io",
  robinhood: "https://explorer.testnet.chain.robinhood.com",
};

/** SignedPriceOracle per chain: the only price source the ledger reads. */
export const SIGNED_ORACLE: Record<string, string> = {
  arbitrum: "0x879f1a7293119fde51b6c280a37175ef93a3d009",
  robinhood: "0x175af7d461f86878d06cf0b36534a262b73df07d",
};

/** SettlementLedger per chain (same address on both testnets). */
export const LEDGER: Record<string, `0x${string}`> = {
  arbitrum: "0x76e33c415595550f30286114b4270fc3ef857303",
  robinhood: "0x76e33c415595550f30286114b4270fc3ef857303",
};
