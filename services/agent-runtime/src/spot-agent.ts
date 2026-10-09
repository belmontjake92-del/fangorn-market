import { parseAbi, parseEventLogs, type Hex } from "viem";
import type { Repo } from "@fangorn-market/db";
import {
  AgentVaultAbi,
  TestTokenAbi,
  formatUsd,
  priceFromSqrtX96,
  sqrtPriceX96,
  type DeploymentConfig,
  type PoolToken,
} from "@fangorn-market/shared";
import { ThresholdMomentum, applyFill, notional, unrealizedPnl } from "@fangorn-market/trading";
import type { ChainContext } from "./chain.js";

/** Addresses written by contracts/scripts/deploy-spot.ts under "spot". */
export interface SpotDeployment {
  tWETH: Hex;
  tUSDC: Hex;
  swapRouter02: Hex;
  pool: Hex;
  fee: number;
  heartwoodVault: Hex;
}

const POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
]);
const ROUTER_ABI = parseAbi([
  "struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }",
  "function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)",
]);

const WEI_PER_UNIT = 10n ** 12n; // tWETH 1e18 -> our 1e6 size scale

function tokens(spot: SpotDeployment): { base: PoolToken; quote: PoolToken } {
  return { base: { address: spot.tWETH, decimals: 18 }, quote: { address: spot.tUSDC, decimals: 6 } };
}

/** The pool's current price as a USD price (1e6). */
export async function poolPrice(chain: ChainContext, spot: SpotDeployment): Promise<bigint> {
  const [sqrt] = await chain.publicClient.readContract({ address: spot.pool, abi: POOL_ABI, functionName: "slot0" });
  const { base, quote } = tokens(spot);
  return priceFromSqrtX96(sqrt, base, quote);
}

/**
 * Testnet stand-in for arbitrage traders: if the pool has drifted more than
 * `thresholdBps` from the signed price, swap from the liquidity wallet with a
 * price limit so the pool lands exactly on the signed price. On mainnet real
 * arbitrage does this for free; this exists only because testnet has none.
 */
export async function rebalancePool(
  chain: ChainContext,
  spot: SpotDeployment,
  signed: bigint,
  thresholdBps = 10n,
): Promise<{ moved: boolean; before: bigint; tx?: Hex }> {
  const before = await poolPrice(chain, spot);
  const diff = before > signed ? before - signed : signed - before;
  if (diff * 10_000n < signed * thresholdBps) return { moved: false, before };

  const { base, quote } = tokens(spot);
  const buyBase = before < signed; // base must get dearer: pay quote, receive base
  const tokenIn = buyBase ? quote.address : base.address;
  const cap = buyBase ? 2_000_000n * 10n ** 6n : 800n * 10n ** 18n;
  const bal = await chain.publicClient.readContract({ address: tokenIn, abi: TestTokenAbi, functionName: "balanceOf", args: [chain.address] });
  if (bal < cap) {
    // We own the test tokens; top the liquidity wallet up rather than stall.
    const mint = await chain.walletClient.writeContract({
      address: tokenIn, abi: TestTokenAbi, functionName: "mint", args: [chain.address, cap * 2n],
      account: chain.account, chain: chain.walletClient.chain,
    });
    await chain.publicClient.waitForTransactionReceipt({ hash: mint });
  }
  const tx = await chain.walletClient.writeContract({
    address: spot.swapRouter02,
    abi: ROUTER_ABI,
    functionName: "exactInputSingle",
    args: [{
      tokenIn,
      tokenOut: buyBase ? base.address : quote.address,
      fee: spot.fee,
      recipient: chain.address,
      amountIn: cap,
      amountOutMinimum: 0n, // the price limit bounds the trade
      sqrtPriceLimitX96: sqrtPriceX96(signed, base, quote),
    }],
    account: chain.account,
    chain: chain.walletClient.chain,
  });
  const r = await chain.publicClient.waitForTransactionReceipt({ hash: tx });
  if (r.status !== "success") throw new Error(`rebalance reverted: ${tx}`);
  return { moved: true, before, tx };
}

export interface SpotTickResult {
  action: "hold" | "swap" | "paused";
  txHash?: Hex;
  sizeDelta?: bigint;
  fillPrice?: bigint;
  realizedPnl?: bigint;
}

/**
 * A momentum agent trading real test tokens through its AgentVault on a
 * Uniswap v3 pool. Its position is the vault's actual tWETH balance; the vault
 * itself refuses any fill more than 1% worse than the signed price.
 */
export class SpotAgent {
  private readonly strategy: ThresholdMomentum;
  private pos: { size: bigint; entry: bigint } | null = null;

  constructor(
    private readonly deps: {
      chain: ChainContext;
      repo: Repo;
      config: DeploymentConfig;
      spot: SpotDeployment;
      warmup?: bigint[];
    },
  ) {
    this.strategy = new ThresholdMomentum(deps.config.strategy);
    for (const p of deps.warmup ?? []) this.strategy.observe(p);
  }

  private vault() {
    return { address: this.deps.spot.heartwoodVault, abi: AgentVaultAbi } as const;
  }

  async tick(signed: bigint, ts: number): Promise<SpotTickResult> {
    const { chain, repo, config } = this.deps;
    this.strategy.observe(signed);
    const target = this.strategy.targetSize(signed);

    const [[baseWei, quoteBal], paused] = await Promise.all([
      chain.publicClient.readContract({ ...this.vault(), functionName: "balances" }),
      chain.publicClient.readContract({ ...this.vault(), functionName: "paused" }),
    ]);
    const current = baseWei / WEI_PER_UNIT;
    const delta = target - current;
    const clip = BigInt(Math.round(config.strategy.clipSize * 1e6));
    if (delta === 0n || (delta > 0n ? delta : -delta) * 20n < clip) return { action: "hold" };
    if (paused) {
      repo.addActivity({ ts, kind: "risk-rejected", deploymentId: config.id, message: `${config.agentName} wanted to trade, but its vault is paused` });
      return { action: "paused" };
    }

    const buy = delta > 0n;
    let amountIn = buy ? (delta * signed) / 1_000_000n : -delta * WEI_PER_UNIT;
    if (buy && amountIn > quoteBal) amountIn = quoteBal;
    if (!buy && (target === 0n || amountIn > baseWei)) amountIn = baseWei; // flatten fully
    if (amountIn === 0n || (buy && amountIn < 1_000_000n)) return { action: "hold" };

    const hash = await chain.walletClient.writeContract({
      ...this.vault(), functionName: "swap", args: [buy, amountIn],
      account: chain.account, chain: chain.walletClient.chain,
    });
    const receipt = await chain.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`vault swap reverted: ${hash}`);
    const ev = parseEventLogs({ abi: AgentVaultAbi, logs: receipt.logs, eventName: "Swapped" })[0];
    if (!ev) throw new Error(`vault swap emitted no Swapped event: ${hash}`);
    const a = ev.args;

    const baseMoved = buy ? a.amountOut : a.amountIn;
    const quoteMoved = buy ? a.amountIn : a.amountOut;
    const fillPrice = (quoteMoved * 10n ** 18n) / baseMoved; // USD per tWETH, 1e6
    const sizeDelta = (buy ? 1n : -1n) * (baseMoved / WEI_PER_UNIT);

    if (!this.pos) {
      const p = repo.getPositions(config.id)[0];
      this.pos = p ? { size: p.size, entry: p.entryPrice } : { size: 0n, entry: 0n };
    }
    const fill = applyFill(this.pos, sizeDelta, fillPrice);
    const newSize = a.baseBalance / WEI_PER_UNIT;
    this.pos = { size: newSize, entry: newSize === 0n ? 0n : fill.newEntry };

    repo.insertFill({
      deploymentId: config.id, marketId: config.market.marketId, symbol: config.market.symbol,
      sizeDelta, price: fillPrice, newSize, newEntryPrice: this.pos.entry,
      realizedPnl: fill.realized, cashAfter: a.quoteBalance, txHash: hash, ts,
    });
    repo.upsertPosition({
      deploymentId: config.id, marketId: config.market.marketId, symbol: config.market.symbol,
      size: newSize, entryPrice: this.pos.entry, markPrice: signed,
      unrealizedPnl: unrealizedPnl(this.pos, signed), notional: notional(newSize, signed),
    });
    const eth = (Number(baseMoved) / 1e18).toFixed(4);
    const usd = formatUsd(quoteMoved);
    repo.addActivity({
      ts, kind: "fill", deploymentId: config.id, txHash: hash,
      message: `${config.agentName} ${buy ? `swapped ${usd} tUSDC for ${eth} tWETH` : `swapped ${eth} tWETH for ${usd} tUSDC`} on Uniswap @ ${formatUsd(fillPrice)} (signed ${formatUsd(signed)}, realized ${formatUsd(fill.realized)})`,
    });
    return { action: "swap", txHash: hash, sizeDelta, fillPrice, realizedPnl: fill.realized };
  }
}
