import type { Hex } from "viem";

/**
 * Uniswap v3 price maths for a base/quote pool, in our 1e6 USD price scale.
 * (contracts/scripts/uniswap-lib.ts carries the same two functions for the
 * Hardhat side, which can't import this ESM package.)
 */
export interface PoolToken {
  address: Hex;
  decimals: number;
}

function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

/** sqrtPriceX96 for a base-token USD price (1e6). Pool price is token1 per token0, raw units. */
export function sqrtPriceX96(usdPrice6: bigint, base: PoolToken, quote: PoolToken): bigint {
  let num = usdPrice6 * 10n ** BigInt(quote.decimals);
  let den = 1_000_000n * 10n ** BigInt(base.decimals);
  if (BigInt(quote.address) < BigInt(base.address)) [num, den] = [den, num];
  return isqrt((num << 192n) / den);
}

/** Base-token USD price (1e6) implied by a pool's sqrtPriceX96. */
export function priceFromSqrtX96(sqrtX96: bigint, base: PoolToken, quote: PoolToken): bigint {
  const baseIs0 = BigInt(base.address) < BigInt(quote.address);
  const sq = sqrtX96 * sqrtX96;
  const scale = 1_000_000n * 10n ** BigInt(base.decimals);
  const q = 10n ** BigInt(quote.decimals);
  return baseIs0 ? (sq * scale) / (q << 192n) : ((1n << 192n) * scale) / (sq * q);
}
