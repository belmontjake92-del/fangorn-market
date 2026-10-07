export type AgentState = "live" | "paper" | "backtest";

export const CATEGORIES = [
  "Portfolio Management",
  "Market Research",
  "Risk Monitoring",
  "Yield & Treasury",
  "Crypto",
  "Data Collection",
  "Execution",
  "Alerts",
] as const;

export const RISK_LEVELS = ["Read-only", "Conservative", "Low", "Low-Medium", "Medium", "Medium-High"] as const;
