import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getAddress, type Abi, type Hex, type PublicClient, type WalletClient } from "viem";

/**
 * Deploy Uniswap v3 from Uniswap's own published build artifacts (no
 * recompiling), so the pool init-code hash matches what their periphery
 * expects. Shared by the tests and deploy-spot.ts.
 */
const NM = resolve(__dirname, "../node_modules/@uniswap");
function artifact(rel: string): { abi: Abi; bytecode: Hex } {
  const j = JSON.parse(readFileSync(resolve(NM, rel), "utf8"));
  return { abi: j.abi as Abi, bytecode: j.bytecode as Hex };
}
export const UNI = {
  factory: () => artifact("v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json"),
  pool: () => artifact("v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json"),
  positionManager: () => artifact("v3-periphery/artifacts/contracts/NonfungiblePositionManager.sol/NonfungiblePositionManager.json"),
  router: () => artifact("swap-router-contracts/artifacts/contracts/SwapRouter02.sol/SwapRouter02.json"),
  quoter: () => artifact("v3-periphery/artifacts/contracts/lens/QuoterV2.sol/QuoterV2.json"),
};

export const ZERO = "0x0000000000000000000000000000000000000000" as const;
export const FEE = 500; // 0.05%, same tier as ETH/USDC on Arbitrum One
export const TICK_SPACING = 10;

async function deploy(wallet: WalletClient, pc: PublicClient, a: { abi: Abi; bytecode: Hex }, args: unknown[]): Promise<Hex> {
  const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args, account: wallet.account!, chain: wallet.chain });
  const r = await pc.waitForTransactionReceipt({ hash });
  if (r.status !== "success" || !r.contractAddress) throw new Error(`deploy failed: ${hash}`);
  return getAddress(r.contractAddress);
}

/** Factory, position manager, SwapRouter02 and QuoterV2. `weth` is only used for native-ETH paths, which we don't use. */
export async function deployUniswap(wallet: WalletClient, pc: PublicClient, weth: Hex) {
  const factory = await deploy(wallet, pc, UNI.factory(), []);
  const positionManager = await deploy(wallet, pc, UNI.positionManager(), [factory, weth, ZERO]);
  const router = await deploy(wallet, pc, UNI.router(), [ZERO, factory, positionManager, weth]);
  const quoter = await deploy(wallet, pc, UNI.quoter(), [factory, weth]);
  return { factory, positionManager, router, quoter };
}

function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = n, y = (x + 1n) / 2n;
  while (y < x) { x = y; y = (x + n / x) / 2n; }
  return x;
}

/**
 * Uniswap's sqrtPriceX96 for a USD price of the base token (1e6-scaled, as
 * SignedPriceOracle stores it). Pool price is token1 per token0 in raw units.
 */
export function sqrtPriceX96(usdPrice6: bigint, base: { address: Hex; decimals: number }, quote: { address: Hex; decimals: number }): bigint {
  // raw quote per raw base = usdPrice6 * 10^quoteDec / (1e6 * 10^baseDec)
  let num = usdPrice6 * 10n ** BigInt(quote.decimals);
  let den = 1_000_000n * 10n ** BigInt(base.decimals);
  if (BigInt(quote.address) < BigInt(base.address)) [num, den] = [den, num]; // quote is token0: invert
  return isqrt((num << 192n) / den);
}

/** USD price (1e6) implied by a pool's sqrtPriceX96. */
export function priceFromSqrt(sqrtX96: bigint, base: { address: Hex; decimals: number }, quote: { address: Hex; decimals: number }): bigint {
  const baseIs0 = BigInt(base.address) < BigInt(quote.address);
  const sq = sqrtX96 * sqrtX96; // token1/token0 * 2^192
  const scale = 1_000_000n * 10n ** BigInt(base.decimals);
  const q = 10n ** BigInt(quote.decimals);
  return baseIs0 ? (sq * scale) / (q << 192n) : ((1n << 192n) * scale) / (sq * q);
}

/** Tick range of about +/- `pct` around a sqrt price, aligned to the fee tier's spacing. */
export function tickRange(sqrtX96: bigint, pct: number): [number, number] {
  const price = Number(sqrtX96) / 2 ** 96;
  const tick = Math.log(price * price) / Math.log(1.0001);
  const span = Math.log(1 + pct) / Math.log(1.0001);
  const lo = Math.floor((tick - span) / TICK_SPACING) * TICK_SPACING;
  const hi = Math.ceil((tick + span) / TICK_SPACING) * TICK_SPACING;
  return [lo, hi];
}

export function sortTokens<T extends { address: Hex }>(a: T, b: T): [T, T] {
  return BigInt(a.address) < BigInt(b.address) ? [a, b] : [b, a];
}
