import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

export type Network = "arbitrum" | "robinhood";
export type Theme = "dark" | "light";
/** A settlement choice: which chain, and how paid data is settled on it. */
export type Choice = "robinhood-direct" | "robinhood-stealth" | "arbitrum-stealth";

export interface NetworkMeta {
  key: Choice;
  chain: Network; // which chain (and backend database) this choice uses
  chainLabel: string; // chain name for disclaimers, e.g. "Robinhood Chain"
  label: string; // option name in the switcher
  short: string; // compact label for the switcher chip
  chainId: number;
  mode: { label: string; detail: string }; // paid-data settlement mode
}

/** The settlement choices the app offers, picked live in the header. */
export const NETWORKS: Record<Choice, NetworkMeta> = {
  "robinhood-direct": {
    key: "robinhood-direct",
    chain: "robinhood",
    chainLabel: "Robinhood Chain",
    label: "Robinhood Chain · Direct",
    short: "Robinhood · Direct",
    chainId: 46630,
    mode: { label: "Direct", detail: "Settle straight from your wallet. Your address is public." },
  },
  "robinhood-stealth": {
    key: "robinhood-stealth",
    chain: "robinhood",
    chainLabel: "Robinhood Chain",
    label: "Robinhood Chain · Stealth",
    short: "Robinhood · Stealth",
    chainId: 46630,
    mode: { label: "Stealth", detail: "Access proven with a Semaphore zero-knowledge proof." },
  },
  "arbitrum-stealth": {
    key: "arbitrum-stealth",
    chain: "arbitrum",
    chainLabel: "Arbitrum Sepolia",
    label: "Arbitrum Sepolia · Stealth",
    short: "Arbitrum · Stealth",
    chainId: 421614,
    mode: { label: "Stealth", detail: "x402f with a Semaphore zero-knowledge proof." },
  },
};

const isChoice = (v: string | null): v is Choice => !!v && v in NETWORKS;
// Older saved values were just a chain name; map them onto a choice.
const LEGACY: Record<string, Choice> = { robinhood: "robinhood-direct", arbitrum: "arbitrum-stealth" };

const envDefault: Choice = ((import.meta.env.VITE_NETWORK_LABEL as string | undefined) ?? "")
  .toLowerCase()
  .includes("robinhood")
  ? "robinhood-direct"
  : "arbitrum-stealth";

interface Prefs {
  network: Network; // the chain, used for data
  choice: Choice; // chain + settlement mode
  meta: NetworkMeta;
  setChoice: (c: Choice) => void;
  theme: Theme;
  setTheme: (t: Theme) => void;
  toggleTheme: () => void;
}

const Ctx = createContext<Prefs | null>(null);

function read<T extends string>(key: string, fallback: T): T {
  if (typeof localStorage === "undefined") return fallback;
  return (localStorage.getItem(key) as T) ?? fallback;
}

export function PrefsProvider({ children }: { children: ReactNode }) {
  const [choice, setChoice] = useState<Choice>(() => {
    const saved = typeof localStorage === "undefined" ? null : localStorage.getItem("fm.network");
    if (isChoice(saved)) return saved;
    return (saved && LEGACY[saved]) || envDefault;
  });
  const [theme, setTheme] = useState<Theme>(() => read<Theme>("fm.theme", "dark"));

  useEffect(() => {
    localStorage.setItem("fm.network", choice);
  }, [choice]);

  useEffect(() => {
    localStorage.setItem("fm.theme", theme);
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  const value: Prefs = {
    network: NETWORKS[choice].chain,
    choice,
    meta: NETWORKS[choice],
    setChoice,
    theme,
    setTheme,
    toggleTheme: () => setTheme((t) => (t === "dark" ? "light" : "dark")),
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function usePrefs(): Prefs {
  const c = useContext(Ctx);
  if (!c) throw new Error("usePrefs must be used within PrefsProvider");
  return c;
}

/** The active network key - used by data hooks to select the backend DB. */
export const useNetwork = (): Network => usePrefs().network;
/** The active network's display metadata. */
export const useNetworkMeta = (): NetworkMeta => usePrefs().meta;

/** Append `network=<key>` to an API path, preserving existing query params. */
export const withNet = (path: string, network: string): string =>
  `${path}${path.includes("?") ? "&" : "?"}network=${network}`;
