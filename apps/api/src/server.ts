import { existsSync } from "node:fs";
import { resolve } from "node:path";
import express, { type Express, type Request, type Response } from "express";
import type { Repo } from "@fangorn-market/db";
import { SIGNED_MARKETS } from "@fangorn-market/shared";
import { sendJson } from "./serialize.js";
import { parseBacktestParams, runBacktest } from "./backtest.js";

/**
 * Where an agent's fill prices come from. Signed markets settle against
 * SignedPriceOracle, which only accepts RedStone-signed prices; any other market
 * was priced by our own test feed through the old owner-set oracle.
 */
function withPriceSource(d: Record<string, unknown>): Record<string, unknown> {
  return {
    ...d,
    price_source: SIGNED_MARKETS[String(d.market_symbol)] ? "redstone" : "test-feed",
    // "-spot" agents trade real test tokens through an AgentVault on Uniswap v3.
    venue: String(d.key).endsWith("-spot") ? "uniswap" : "ledger",
  };
}

/** Resolve the repo for a request's `?network=` (arbitrum | robinhood). */
export type RepoFor = (network: string) => Repo;

/**
 * Build the Fangorn Market API. Data is served per-network - the same routes
 * back both Arbitrum Sepolia (stealth) and Robinhood Chain (direct), selected by
 * a `?network=` query param. Amounts are decimal strings of 1e6 fixed point.
 *
 * In production, pass `webDist` (the built `apps/web/dist`) to serve the SPA
 * from the same origin - then the frontend's relative `/api` calls just work.
 */
export function createServer(repoFor: RepoFor, webDist?: string): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "16kb" }));
  app.use((_req, res, next) => {
    // Baseline hardening. The CSP allows the Google Fonts the app loads and
    // HTTPS/WSS connections (wallet RPCs, the Uniswap quoter on Arbitrum One).
    res.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    res.header("X-Content-Type-Options", "nosniff");
    res.header("X-Frame-Options", "DENY");
    res.header("Referrer-Policy", "strict-origin-when-cross-origin");
    res.header(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com data:",
        "img-src 'self' data:",
        "connect-src 'self' https: wss:",
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "object-src 'none'",
      ].join("; "),
    );
    next();
  });
  app.use((_req, res, next) => {
    res.header("Access-Control-Allow-Origin", "*");
    res.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.header("Access-Control-Allow-Headers", "Content-Type");
    next();
  });

  const repo = (req: Request): Repo => repoFor(String(req.query.network ?? "arbitrum"));

  app.get("/health", (_req, res) => sendJson(res, { ok: true, service: "fangorn-market-api" }));

  // ── The Grove ────────────────────────────────────────────────────────────
  app.get("/api/data-assets", (req, res) => sendJson(res, repo(req).listDataAssets()));
  app.get("/api/observations/:symbol", (req, res) =>
    sendJson(res, repo(req).listObservations(String(req.params.symbol), Math.min(Number(req.query.limit ?? 500), 5000))),
  );
  // One observation with its raw source signatures, so anyone can re-check it
  // themselves (the web app does this in the browser).
  app.get("/api/observations/:symbol/:seq", (req, res) => {
    const o = repo(req).getObservation(String(req.params.symbol), Number(req.params.seq));
    if (!o) return sendJson(res, { error: "not found" }, 404);
    sendJson(res, o);
  });
  // Latest source-verified price per market.
  app.get("/api/signed-prices", (req, res) => sendJson(res, repo(req).latestSignedObservations()));

  // ── Marketplace ──────────────────────────────────────────────────────────
  app.get("/api/deployments", (req, res) => sendJson(res, repo(req).listDeployments().map(withPriceSource)));
  app.get("/api/deployments/:id", (req: Request, res: Response) => {
    const id = String(req.params.id);
    const r = repo(req);
    const deployment = r.getDeployment(id);
    if (!deployment) return sendJson(res, { error: "not found" }, 404);
    sendJson(res, { deployment: withPriceSource(deployment), positions: r.getPositions(id), fills: r.listFills(id, 50) });
  });
  app.get("/api/deployments/:id/positions", (req, res) => sendJson(res, repo(req).getPositions(String(req.params.id))));
  app.get("/api/deployments/:id/fills", (req, res) =>
    sendJson(res, repo(req).listFills(String(req.params.id), Math.min(Number(req.query.limit ?? 200), 2000))),
  );

  // ── Monetized resources & earnings ───────────────────────────────────────
  app.get("/api/resources", (req, res) => sendJson(res, repo(req).listResources()));
  app.get("/api/resources/:id/purchases", (req, res) => sendJson(res, repo(req).listPurchases(String(req.params.id))));
  app.get("/api/earnings/:owner", (req, res) => {
    const owner = String(req.params.owner);
    const r = repo(req);
    const { gross, count } = r.earningsForOwner(owner);
    sendJson(res, { owner, grossUsdcBaseUnits: gross, purchases: count, recent: r.listPurchases().slice(0, 20) });
  });

  // ── Agent Lab: backtest (chain-agnostic) ─────────────────────────────────
  app.get("/api/backtest", (req, res) => sendJson(res, runBacktest(parseBacktestParams(req.query as Record<string, unknown>))));

  // ── Activity ─────────────────────────────────────────────────────────────
  app.get("/api/activity", (req, res) => sendJson(res, repo(req).listActivity(Math.min(Number(req.query.limit ?? 100), 1000))));

  // ── Static frontend (production) ─────────────────────────────────────────
  // Serve the built SPA and fall back to index.html for client-side routes,
  // leaving /api and /health to the handlers above.
  if (webDist && existsSync(webDist)) {
    const indexHtml = resolve(webDist, "index.html");
    app.use(express.static(webDist));
    app.use((req, res, next) => {
      if (req.method !== "GET" || req.path.startsWith("/api") || req.path === "/health") return next();
      res.sendFile(indexHtml);
    });
  }

  return app;
}
