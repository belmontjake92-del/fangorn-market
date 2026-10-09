/**
 * Run a trading agent on source-signed prices, end to end, on a live testnet.
 *
 * Each tick:
 *   1. fetch the latest RedStone-signed price and verify all signatures locally
 *   2. push it to SignedPriceOracle, which verifies the same signatures on-chain
 *   3. the agent decides; any fill settles on SettlementLedger at that price
 * Each accepted price is recorded locally right away (verified, signatures kept).
 * Once PUBLISH_EVERY of them are waiting, they are committed to the Grove (IPFS +
 * DataRegistry) in one batch. Unpublished prices carry over between runs, so short
 * scheduled runs can batch Grove commits and stay inside the IPFS pinning quota.
 *
 * Nothing here can write a price by hand: the oracle only takes signed ones.
 *
 * Env: NETWORK=robinhood|arbitrumSepolia  SYMBOL=ETH/USD  TICKS=40  INTERVAL_MS=30000
 *      PUBLISH_EVERY=10  DEPLOYMENT_KEY  AGENT_NAME  CLIP (base units per signal)
 * Run: NETWORK=robinhood pnpm --filter @fangorn-market/agent-runtime run:signed-agent
 */
import { resolve } from "node:path";
import type { Hex } from "viem";
import { Repo } from "@fangorn-market/db";
import { backfill, createGroveClient, ensureRegistered, ensureRepo, publishBuiltObservations } from "@fangorn-market/grove";
import {
  SIGNED_MARKETS,
  buildRedstonePayload,
  buildSignedPriceObservation,
  deploymentId,
  fetchRedstoneAttestation,
  findRepoRoot,
  formatUsd,
  marketId,
  requireDeployment,
  signedPriceNamespace,
  unscaled,
  usd,
  verifyObservation,
  verifyRedstoneAttestation,
  type DeploymentConfig,
  type RedstoneAttestation,
} from "@fangorn-market/shared";
import { ChainContext } from "../chain.js";
import { DeterministicAgent } from "../agent.js";
import { SpotAgent, rebalancePool, type SpotDeployment } from "../spot-agent.js";

const NETWORK = process.env.NETWORK ?? "robinhood";
const IS_RH = NETWORK === "robinhood";
const DEPLOY_FILE = IS_RH ? "robinhoodTestnet" : NETWORK;
const DB_FILE = IS_RH ? "robinhoodTestnet.db" : "sepolia.db"; // the files the API serves
const SYMBOL = process.env.SYMBOL ?? "ETH/USD";
const TICKS = Number(process.env.TICKS ?? 40);
const INTERVAL_MS = Number(process.env.INTERVAL_MS ?? 30_000);
const PUBLISH_EVERY = Number(process.env.PUBLISH_EVERY ?? 10);
const AGENT_NAME = process.env.AGENT_NAME ?? "Heartwood Momentum";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const short = (h: string) => `${h.slice(0, 10)}…`;

async function main() {
  const market = SIGNED_MARKETS[SYMBOL];
  if (!market) throw new Error(`${SYMBOL} has no signed feed. Options: ${Object.keys(SIGNED_MARKETS).join(", ")}`);
  const key = process.env.FANGORN_PRIVATE_KEY as Hex | undefined;
  if (!key) throw new Error("FANGORN_PRIVATE_KEY is required in .env");

  const dep = requireDeployment(DEPLOY_FILE) as ReturnType<typeof requireDeployment> & {
    signedPriceOracle?: Hex;
    dataRegistry?: Hex;
    spot?: SpotDeployment;
  };
  if (!dep.signedPriceOracle) throw new Error(`No SignedPriceOracle on ${NETWORK}. Run deploy:signed first.`);
  const rpcUrl = IS_RH
    ? (process.env.RH_RPC_URL ?? "https://rpc.testnet.chain.robinhood.com")
    : (process.env.ARBITRUM_SEPOLIA_RPC_URL ?? "https://sepolia-rollup.arbitrum.io/rpc");
  const chain = new ChainContext({
    network: NETWORK,
    rpcUrl,
    privateKey: key,
    oracle: dep.signedPriceOracle,
    ledger: dep.settlementLedger,
  });

  // The Grove on the same chain: our DataRegistry on Robinhood, Fangorn's on Arbitrum Sepolia.
  if (IS_RH && !dep.dataRegistry) throw new Error("No Grove DataRegistry on Robinhood (deploy:grove:robinhood)");
  const groveEnv: NodeJS.ProcessEnv = IS_RH
    ? { ...process.env, NETWORK: "robinhood", DATA_REGISTRY_ADDRESS: dep.dataRegistry }
    : { ...process.env, NETWORK: "arbitrumSepolia" };
  const fangorn = await createGroveClient({ env: groveEnv });
  const namespace = signedPriceNamespace();
  await ensureRegistered(fangorn);
  await ensureRepo(fangorn, namespace);

  const repo = Repo.open(resolve(findRepoRoot(), ".data", DB_FILE));
  await backfill(repo, fangorn, namespace, chain.address);
  let seq = repo.latestObservation(SYMBOL)?.seq ?? 0;

  const deploymentKey = process.env.DEPLOYMENT_KEY ?? `${IS_RH ? "rh" : "arb"}-heartwood-${market.feedId.toLowerCase()}`;

  // Keep the clip an existing agent already trades with; otherwise size it from
  // the current signed price (about $500 a signal) unless CLIP is set.
  const existing = repo.getDeployment(deploymentId(deploymentKey));
  const savedClip = existing ? Number(JSON.parse(String(existing.strategy_json ?? "{}")).clipSize) : NaN;
  const clip = process.env.CLIP
    ? Number(process.env.CLIP)
    : Number.isFinite(savedClip) && savedClip > 0
      ? savedClip
      : Number(
          (500 / unscaled((await verifyRedstoneAttestation(await fetchRedstoneAttestation(market.feedId))).priceScaled!)).toPrecision(2),
        );
  const config: DeploymentConfig = {
    id: deploymentId(deploymentKey),
    key: deploymentKey,
    agentName: AGENT_NAME,
    owner: chain.address,
    operator: chain.address,
    openingCash: usd(1000),
    limits: { maxPositionNotional: usd(2000), dailyLossLimit: usd(100) },
    market: { symbol: SYMBOL, marketId: marketId(SYMBOL), label: market.label, assetClass: market.assetClass },
    // Only act on a move of more than 0.3% from the average of the last 15
    // prices (about 30 minutes at 2-minute ticks), so sideways noise is ignored.
    strategy: {
      kind: "threshold-momentum",
      lookback: Number(process.env.LOOKBACK ?? 15),
      band: Number(process.env.BAND ?? 0.003),
      clipSize: clip,
    },
  };
  try {
    await chain.openDeployment({
      id: config.id,
      owner: config.owner,
      operator: config.operator,
      openingCash: config.openingCash,
      limits: config.limits,
      markets: [config.market.marketId],
    });
    console.log(`Opened ${deploymentKey} on ${NETWORK}.`);
  } catch (err) {
    if (!/DeploymentExists/.test(err instanceof Error ? err.message : String(err))) throw err;
    console.log(`${deploymentKey} already open on ${NETWORK}, continuing.`);
  }
  repo.upsertDeployment(config, "live");

  console.log(`${AGENT_NAME} on ${SYMBOL} (RedStone ${market.feedId}), clip ${clip}, ${TICKS} ticks every ${INTERVAL_MS / 1000}s`);
  console.log(`  oracle ${dep.signedPriceOracle}  ledger ${dep.settlementLedger}  grove ns "${namespace}"\n`);

  // Refill the strategy window from the last signed prices so a restart doesn't
  // spend its first ticks warming up. Only recent ones: a stale average would
  // trigger a trade on the first tick.
  const recentSince = Math.floor(Date.now() / 1000) - 30 * 60;
  const warmup = repo
    .listObservations(SYMBOL, config.strategy.lookback)
    .filter((o) => o.ts >= recentSince)
    .reverse()
    .map((o) => o.price);
  const agent = new DeterministicAgent({ chain, repo, config, warmup });

  // Real-token twin: same strategy, trading tWETH/tUSDC through its vault on the
  // Uniswap v3 pool (Robinhood only, once deploy:spot has run).
  const spot = SYMBOL === "ETH/USD" && process.env.SPOT !== "0" ? dep.spot : undefined;
  const spotConfig: DeploymentConfig | undefined = spot && {
    ...config,
    id: deploymentId(`${deploymentKey}-spot`),
    key: `${deploymentKey}-spot`,
    agentName: "Heartwood Spot",
    limits: { maxPositionNotional: usd(2000), dailyLossLimit: 0n },
  };
  if (spotConfig) repo.upsertDeployment(spotConfig, "live");
  const spotAgent = spot && spotConfig ? new SpotAgent({ chain, repo, config: spotConfig, spot, warmup }) : undefined;
  let lastSignedMs = (repo.latestObservation(SYMBOL)?.ts ?? 0) * 1000;
  let fills = 0;

  /** Commit waiting signed prices to the Grove once at least `min` have built up. */
  const publish = async (min: number) => {
    const rows = repo.unpublishedObservations(chain.address, namespace, SYMBOL);
    if (rows.length === 0 || rows.length < min) return;
    const built = rows.map((o) =>
      buildSignedPriceObservation({ symbol: SYMBOL, seq: o.seq, attestation: o.attestation as RedstoneAttestation, priceScaled: o.price }),
    );
    const res = await publishBuiltObservations(fangorn, namespace, built);
    repo.markObservationsCommitted(chain.address, namespace, SYMBOL, rows.map((o) => o.seq), res.commitCid);
    repo.addActivity({
      ts: Math.floor(Date.now() / 1000),
      kind: "commit-indexed",
      txHash: res.txHash as Hex,
      message: `Committed ${res.count} signed ${SYMBOL} prices to the Grove (${res.commitCid.slice(0, 12)}…)`,
    });
    console.log(`  Grove: committed ${res.count} signed prices (tx ${short(res.txHash)})`);
  };
  await publish(PUBLISH_EVERY);

  try {
    for (let i = 0; i < TICKS; i++) {
      const started = Date.now();
      try {
        const att = await fetchRedstoneAttestation(market.feedId);
        if (att.timestampMs <= lastSignedMs) {
          console.log(`  tick ${i + 1}: no newer signed price yet`);
        } else {
          const check = await verifyRedstoneAttestation(att);
          const price = check.priceScaled!;
          const ts = Math.floor(att.timestampMs / 1000);
          const tx = await chain.updateSignedPrice(config.market.marketId, buildRedstonePayload(att));
          lastSignedMs = att.timestampMs;
          seq += 1;
          // Record it now, re-checked exactly as the indexer would; the Grove commit comes later in a batch.
          const { schemaId, payload } = buildSignedPriceObservation({ symbol: SYMBOL, seq, attestation: att, priceScaled: price });
          const verdict = await verifyObservation(payload);
          repo.recordObservation({
            publisher: chain.address,
            namespace,
            schemaId,
            symbol: SYMBOL,
            marketId: payload.marketId,
            priceScaled: price,
            ts,
            seq,
            source: payload.source,
            attestation: JSON.stringify(att),
            verified: verdict.verified,
            verifyNote: verdict.reason,
          });
          repo.addActivity({
            ts,
            kind: "observation",
            txHash: tx,
            message: `${SYMBOL} ${formatUsd(price)} signed by ${check.signers.length} RedStone nodes, verified on-chain`,
          });

          const r = await agent.tick(price, ts);
          const what =
            r.action === "fill"
              ? `FILL ${r.delta > 0n ? "+" : ""}${unscaled(r.delta)} realized ${formatUsd(r.realizedPnl ?? 0n)} tx ${short(r.txHash!)}`
              : r.action === "rejected"
                ? `REJECTED (${r.reason})`
                : "hold";
          if (r.action === "fill") fills++;
          console.log(`  tick ${i + 1}: ${formatUsd(price)} (${check.signers.length} signers, oracle tx ${short(tx)})  ${what}`);

          if (spot && spotAgent) {
            try {
              const rb = await rebalancePool(chain, spot, price);
              if (rb.moved) console.log(`    pool rebalanced from ${formatUsd(rb.before)} to the signed price (tx ${short(rb.tx!)})`);
              const sr = await spotAgent.tick(price, ts);
              if (sr.action === "swap") {
                fills++;
                console.log(`    SPOT swap ${sr.sizeDelta! > 0n ? "+" : ""}${unscaled(sr.sizeDelta!)} tWETH @ ${formatUsd(sr.fillPrice!)} realized ${formatUsd(sr.realizedPnl ?? 0n)} tx ${short(sr.txHash!)}`);
              } else if (sr.action === "paused") console.log("    SPOT vault paused");
            } catch (err) {
              console.log(`    SPOT skipped (${(err instanceof Error ? err.message : String(err)).split("\n")[0]})`);
            }
          }
        }
      } catch (err) {
        console.log(`  tick ${i + 1}: skipped (${(err instanceof Error ? err.message : String(err)).split("\n")[0]})`);
      }
      try {
        await publish(PUBLISH_EVERY);
      } catch (err) {
        console.log(`  Grove commit failed, will retry next time (${(err instanceof Error ? err.message : String(err)).split("\n")[0]})`);
      }
      if (i < TICKS - 1) await sleep(Math.max(0, INTERVAL_MS - (Date.now() - started)));
    }
  } finally {
    repo.upsertDeployment(config, "idle");
    if (spotConfig) repo.upsertDeployment(spotConfig, "idle");
  }

  const acct = await chain.getAccount(config.id);
  const pos = await chain.getPosition(config.id, config.market.marketId);
  console.log(`\nDone on ${NETWORK}: ${fills} fills, position ${unscaled(pos.size)} @ ${formatUsd(pos.entry)}, cash ${formatUsd(acct.cash)}`);
}

main()
  .then(() => setTimeout(() => process.exit(0), 300))
  .catch((err) => {
    console.error(err);
    setTimeout(() => process.exit(1), 300);
  });
