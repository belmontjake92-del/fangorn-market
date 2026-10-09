import { createPublicClient, defineChain, http, parseAbiItem, type Hex, type PublicClient } from "viem";
import { arbitrumSepolia } from "viem/chains";
import type { Repo } from "@fangorn-market/db";
import {
  SIGNED_MARKETS,
  SIGNED_PRICE_OBSERVATION_SCHEMA,
  attestationFromCalldata,
  buildSignedPriceObservation,
  deploymentId,
  formatUsd,
  loadDeployment,
  marketId,
  signedPriceNamespace,
  verifyObservation,
} from "@fangorn-market/shared";
import { applyFill, notional, unrealizedPnl } from "@fangorn-market/trading";
import type { RepoFor } from "./server.js";

/**
 * Read-only chain indexer. Follows SignedPriceOracle and SettlementLedger on
 * each testnet and mirrors new signed prices and fills into the database the
 * API serves, so the site stays current wherever the agents run. It holds no
 * keys and sends no transactions.
 *
 * Everything it reads is treated as untrusted: logs only from our two contract
 * addresses, RedStone signatures re-checked with the same verifier as the
 * Grove indexer, and inserts deduplicated (fills by tx hash, prices by signed
 * time) so a restart or overlap never double counts.
 */

const PRICE_UPDATED = parseAbiItem(
  "event PriceUpdated(bytes32 indexed marketId, bytes32 indexed feedId, uint256 price, uint64 updatedAt, uint64 sourceTimestampMs, address updater)",
);
const FILL_SETTLED = parseAbiItem(
  "event FillSettled(bytes32 indexed id, bytes32 indexed marketId, int256 sizeDelta, uint256 price, int256 newSize, uint256 newEntryPrice, int256 realizedPnl, int256 cashAfter)",
);

const POLL_MS = Number(process.env.CHAIN_INDEXER_POLL_MS ?? 60_000);
const MAX_SPAN = 20_000n;
const MIN_SPAN = 50n;

const SWAPPED = parseAbiItem(
  "event Swapped(bool buyBase, uint256 amountIn, uint256 amountOut, uint256 signedPrice, uint256 baseBalance, uint256 quoteBalance)",
);
const WEI_PER_UNIT = 10n ** 12n; // tWETH 1e18 -> our 1e6 size scale

interface Target {
  network: "robinhood" | "arbitrum";
  client: PublicClient;
  oracle: Hex;
  ledger: Hex;
  fromBlock: bigint;
  /** Agent vaults trading real test tokens on Uniswap: vault address -> deployment id. */
  vaults: Map<string, Hex>;
}

const robinhoodTestnet = defineChain({
  id: 46630,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.testnet.chain.robinhood.com"] } },
});

const symbolByMarketId = new Map(Object.keys(SIGNED_MARKETS).map((s) => [marketId(s).toLowerCase(), s]));
const fmtSize = (v: bigint) => `${v > 0n ? "+" : ""}${Number(v) / 1e6}`;

function targets(): Target[] {
  const out: Target[] = [];
  const spec = [
    { network: "robinhood" as const, file: "robinhoodTestnet", chain: robinhoodTestnet, rpc: process.env.RH_RPC_URL },
    { network: "arbitrum" as const, file: "arbitrumSepolia", chain: arbitrumSepolia, rpc: process.env.ARBITRUM_SEPOLIA_RPC_URL },
  ];
  for (const s of spec) {
    const dep = loadDeployment(s.file) as (Record<string, unknown> & { settlementLedger: Hex }) | null;
    const oracle = dep?.signedPriceOracle as Hex | undefined;
    if (!dep || !oracle || !dep.signedFromBlock) continue;
    out.push({
      network: s.network,
      client: createPublicClient({ chain: s.chain, transport: http(s.rpc ?? s.chain.rpcUrls.default.http[0]) }) as PublicClient,
      oracle: oracle.toLowerCase() as Hex,
      ledger: dep.settlementLedger.toLowerCase() as Hex,
      fromBlock: BigInt(String(dep.signedFromBlock)),
      vaults: vaultsOf(dep.spot),
    });
  }
  return out;
}

function vaultsOf(spot: unknown): Map<string, Hex> {
  const out = new Map<string, Hex>();
  const s = spot as { heartwoodVault?: string; heartwoodDeploymentKey?: string } | undefined;
  if (s?.heartwoodVault && s.heartwoodDeploymentKey) out.set(s.heartwoodVault.toLowerCase(), deploymentId(s.heartwoodDeploymentKey));
  return out;
}

/** First block at or after unix second `ts` (binary search on block timestamps). */
async function blockAtOrAfter(client: PublicClient, ts: bigint, lo: bigint, hi: bigint): Promise<bigint> {
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if ((await client.getBlock({ blockNumber: mid })).timestamp < ts) lo = mid;
    else hi = mid;
  }
  return hi;
}

class NetworkIndexer {
  private span = MAX_SPAN;
  private cursor: bigint | null = null;
  private readonly blockTs = new Map<bigint, number>();
  private readonly cursorKey: string;

  constructor(
    private readonly t: Target,
    private readonly repo: Repo,
  ) {
    this.cursorKey = `chain-indexer:${t.network}:${t.oracle}`;
  }

  /** Resume point: saved cursor, else just before the newest price we already have. */
  private async start(head: bigint): Promise<bigint> {
    const saved = this.repo.getState(this.cursorKey);
    if (saved) return BigInt(saved);
    const latest = this.repo.latestObservationTs(signedPriceNamespace());
    if (!latest) return this.t.fromBlock;
    const from = await blockAtOrAfter(this.t.client, BigInt(latest - 3600), this.t.fromBlock, head);
    return from > this.t.fromBlock ? from : this.t.fromBlock;
  }

  async sync(): Promise<number> {
    const head = await this.t.client.getBlockNumber();
    let cursor: bigint = this.cursor ?? (await this.start(head));
    let added = 0;
    while (cursor <= head) {
      const to: bigint = cursor + this.span - 1n < head ? cursor + this.span - 1n : head;
      let logs;
      try {
        logs = await this.t.client.getLogs({
          address: [this.t.oracle, this.t.ledger, ...([...this.t.vaults.keys()] as Hex[])],
          events: [PRICE_UPDATED, FILL_SETTLED, SWAPPED],
          fromBlock: cursor,
          toBlock: to,
        });
      } catch (err) {
        if (this.span > MIN_SPAN) {
          this.span /= 2n; // range or result too large for this RPC; retry smaller
          continue;
        }
        throw err;
      }
      // Pending logs have no block yet; only mined ones count.
      const mined = logs.filter((l) => l.blockNumber !== null && l.transactionHash !== null && l.logIndex !== null);
      mined.sort((a, b) => Number(a.blockNumber! - b.blockNumber!) || a.logIndex! - b.logIndex!);
      for (const l of mined) {
        const log = { ...l, blockNumber: l.blockNumber!, transactionHash: l.transactionHash! };
        if (log.eventName === "PriceUpdated" && log.address.toLowerCase() === this.t.oracle) added += await this.onPrice(log);
        if (log.eventName === "FillSettled" && log.address.toLowerCase() === this.t.ledger) added += await this.onFill(log);
        if (log.eventName === "Swapped" && this.t.vaults.has(log.address.toLowerCase())) added += await this.onSwap(log);
      }
      cursor = to + 1n;
      this.cursor = cursor;
      this.repo.setState(this.cursorKey, cursor.toString());
      if (this.span < MAX_SPAN) this.span *= 2n;
    }
    return added;
  }

  private async onPrice(log: {
    args: { marketId?: Hex; price?: bigint; sourceTimestampMs?: bigint; updater?: Hex };
    transactionHash: Hex;
  }): Promise<number> {
    const { marketId: mid, price, sourceTimestampMs, updater } = log.args;
    if (!mid || price === undefined || sourceTimestampMs === undefined || !updater) return 0;
    const symbol = symbolByMarketId.get(mid.toLowerCase());
    if (!symbol) return 0;
    const ts = Number(sourceTimestampMs / 1000n);
    if (this.repo.hasObservationAt(symbol, ts)) {
      // Already recorded (by the agent or a previous run): just make sure its activity links to the tx.
      this.repo.attachActivityTx("observation", ts, log.transactionHash);
      return 0;
    }

    // The signatures travel in the transaction's calldata; recover and re-check them.
    const tx = await this.t.client.getTransaction({ hash: log.transactionHash });
    const attestation = tx.to?.toLowerCase() === this.t.oracle ? await attestationFromCalldata(tx.input) : null;
    const namespace = signedPriceNamespace();
    const seq = this.repo.maxObservationSeq(updater, namespace, symbol) + 1;
    const { payload } = attestation
      ? buildSignedPriceObservation({ symbol, seq, attestation, priceScaled: price })
      : { payload: { marketId: mid, symbol, price: price.toString(), ts, seq, source: "redstone:redstone-primary-prod" } };
    const check = await verifyObservation({ ...payload, ts });
    const inserted = this.repo.recordObservation({
      publisher: updater,
      namespace,
      schemaId: SIGNED_PRICE_OBSERVATION_SCHEMA,
      symbol,
      marketId: mid,
      priceScaled: price,
      ts,
      seq,
      source: payload.source,
      attestation: attestation ? JSON.stringify(attestation) : null,
      verified: check.verified,
      verifyNote: attestation ? check.reason : "Accepted by the oracle on-chain, but its signatures were not in the transaction input.",
    });
    if (!inserted) return 0;
    this.repo.addActivity({
      ts,
      kind: "observation",
      txHash: log.transactionHash,
      message: check.verified
        ? `${symbol} ${formatUsd(price)} signed by ${check.signers.length} RedStone nodes, verified on-chain`
        : `${symbol} ${formatUsd(price)} accepted by the oracle (signatures not re-checked)`,
    });
    return 1;
  }

  /** A vault swap of real test tokens on Uniswap: record it as a fill at the price actually paid. */
  private async onSwap(log: {
    address: Hex;
    args: { buyBase?: boolean; amountIn?: bigint; amountOut?: bigint; signedPrice?: bigint; baseBalance?: bigint; quoteBalance?: bigint };
    transactionHash: Hex;
    blockNumber: bigint;
  }): Promise<number> {
    const a = log.args;
    const id = this.t.vaults.get(log.address.toLowerCase());
    if (!id || a.buyBase === undefined || !a.amountIn || !a.amountOut || !a.signedPrice) return 0;
    if (a.baseBalance === undefined || a.quoteBalance === undefined) return 0;
    const dep = this.repo.getDeployment(id);
    if (!dep) return 0;
    const ts = await this.blockTime(log.blockNumber);
    if (this.repo.hasFillTx(id, log.transactionHash)) {
      this.repo.attachActivityTx("fill", ts, log.transactionHash, id);
      return 0;
    }
    const symbol = String(dep.market_symbol);
    const mId = dep.market_id as Hex;
    const baseMoved = a.buyBase ? a.amountOut : a.amountIn;
    const quoteMoved = a.buyBase ? a.amountIn : a.amountOut;
    const fillPrice = (quoteMoved * 10n ** 18n) / baseMoved;
    const sizeDelta = (a.buyBase ? 1n : -1n) * (baseMoved / WEI_PER_UNIT);
    const prev = this.repo.getPositions(id)[0];
    const fill = applyFill(prev ? { size: prev.size, entry: prev.entryPrice } : { size: 0n, entry: 0n }, sizeDelta, fillPrice);
    const newSize = a.baseBalance / WEI_PER_UNIT;
    const entry = newSize === 0n ? 0n : fill.newEntry;
    this.repo.insertFill({
      deploymentId: id, marketId: mId, symbol, sizeDelta, price: fillPrice, newSize, newEntryPrice: entry,
      realizedPnl: fill.realized, cashAfter: a.quoteBalance, txHash: log.transactionHash, ts,
    });
    this.repo.upsertPosition({
      deploymentId: id, marketId: mId, symbol, size: newSize, entryPrice: entry, markPrice: a.signedPrice,
      unrealizedPnl: unrealizedPnl({ size: newSize, entry }, a.signedPrice), notional: notional(newSize, a.signedPrice),
    });
    const eth = (Number(baseMoved) / 1e18).toFixed(4);
    const usd = formatUsd(quoteMoved);
    this.repo.addActivity({
      ts, kind: "fill", deploymentId: id, txHash: log.transactionHash,
      message: `${String(dep.agent_name ?? "Agent")} ${a.buyBase ? `swapped ${usd} tUSDC for ${eth} tWETH` : `swapped ${eth} tWETH for ${usd} tUSDC`} on Uniswap @ ${formatUsd(fillPrice)} (signed ${formatUsd(a.signedPrice)}, realized ${formatUsd(fill.realized)})`,
    });
    return 1;
  }

  private async blockTime(blockNumber: bigint): Promise<number> {
    let ts = this.blockTs.get(blockNumber);
    if (ts === undefined) {
      ts = Number((await this.t.client.getBlock({ blockNumber })).timestamp);
      this.blockTs.set(blockNumber, ts);
      if (this.blockTs.size > 500) this.blockTs.clear();
    }
    return ts;
  }

  private async onFill(log: {
    args: {
      id?: Hex;
      marketId?: Hex;
      sizeDelta?: bigint;
      price?: bigint;
      newSize?: bigint;
      newEntryPrice?: bigint;
      realizedPnl?: bigint;
      cashAfter?: bigint;
    };
    transactionHash: Hex;
    blockNumber: bigint;
  }): Promise<number> {
    const a = log.args;
    if (!a.id || !a.marketId || a.sizeDelta === undefined || a.price === undefined || a.newSize === undefined) return 0;
    if (a.newEntryPrice === undefined || a.realizedPnl === undefined || a.cashAfter === undefined) return 0;
    const dep = this.repo.getDeployment(a.id);
    if (!dep) return 0;
    if (this.repo.hasFillTx(a.id, log.transactionHash)) {
      const fill = this.repo.listFills(a.id, 500).find((f) => f.txHash === log.transactionHash);
      if (fill) this.repo.attachActivityTx("fill", fill.ts, log.transactionHash, a.id);
      return 0;
    }
    const symbol = String(dep.market_symbol);

    let ts = this.blockTs.get(log.blockNumber);
    if (ts === undefined) {
      ts = Number((await this.t.client.getBlock({ blockNumber: log.blockNumber })).timestamp);
      this.blockTs.set(log.blockNumber, ts);
      if (this.blockTs.size > 500) this.blockTs.clear();
    }

    this.repo.insertFill({
      deploymentId: a.id,
      marketId: a.marketId,
      symbol,
      sizeDelta: a.sizeDelta,
      price: a.price,
      newSize: a.newSize,
      newEntryPrice: a.newEntryPrice,
      realizedPnl: a.realizedPnl,
      cashAfter: a.cashAfter,
      txHash: log.transactionHash,
      ts,
    });
    this.repo.upsertPosition({
      deploymentId: a.id,
      marketId: a.marketId,
      symbol,
      size: a.newSize,
      entryPrice: a.newEntryPrice,
      markPrice: a.price,
      unrealizedPnl: unrealizedPnl({ size: a.newSize, entry: a.newEntryPrice }, a.price),
      notional: notional(a.newSize, a.price),
    });
    this.repo.addActivity({
      ts,
      kind: "fill",
      deploymentId: a.id,
      txHash: log.transactionHash,
      message: `Filled ${fmtSize(a.sizeDelta)} ${symbol} @ ${formatUsd(a.price)} (realized ${formatUsd(a.realizedPnl)})`,
    });
    return 1;
  }
}

/** Start following both chains. Safe to run anywhere: read-only, no secrets. */
export function startChainIndexer(repoFor: RepoFor): void {
  for (const t of targets()) {
    const indexer = new NetworkIndexer(t, repoFor(t.network));
    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try {
        const n = await indexer.sync();
        if (n > 0) console.log(`[chain-indexer] ${t.network}: +${n} records`);
      } catch (err) {
        console.warn(`[chain-indexer] ${t.network}: ${(err instanceof Error ? err.message : String(err)).split("\n")[0]}`);
      } finally {
        running = false;
      }
    };
    setTimeout(tick, 3_000);
    setInterval(tick, POLL_MS);
    console.log(`[chain-indexer] following ${t.network} oracle ${t.oracle} and ledger ${t.ledger}`);
  }
}
