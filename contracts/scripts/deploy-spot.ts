import hre from "hardhat";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { getAddress, keccak256, maxUint256, parseUnits, toBytes, type Hex } from "viem";
import { FEE, UNI, deployUniswap, priceFromSqrt, sortTokens, sqrtPriceX96, tickRange } from "./uniswap-lib";

/**
 * Real-token spot trading on Robinhood testnet:
 *   - tWETH and tUSDC test tokens (owner-only mint)
 *   - Uniswap v3 (factory, position manager, SwapRouter02, QuoterV2) from
 *     Uniswap's official build artifacts
 *   - a 0.05% tWETH/tUSDC pool opened at the current RedStone-signed ETH price,
 *     funded with liquidity within +/-25% of it
 *   - an AgentVault for the Heartwood agent, funded with 1,000 tUSDC, that can
 *     only fill within 1% of the signed price
 * Merges everything into deployments/<network>.json under "spot".
 *
 * Run: pnpm --filter @fangorn-market/contracts deploy:spot:robinhood
 */
async function main() {
  const pc = await hre.viem.getPublicClient();
  const [deployer] = await hre.viem.getWalletClients();
  const me = deployer.account.address;
  const file = resolve(__dirname, "../../deployments", `${hre.network.name}.json`);
  if (!existsSync(file)) throw new Error(`${file} missing`);
  const record = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const oracleAddr = record.signedPriceOracle as Hex | undefined;
  if (!oracleAddr) throw new Error("signedPriceOracle missing: deploy the signed oracle first");
  const ETH = keccak256(toBytes("ETH/USD"));

  const oracle = await hre.viem.getContractAt("SignedPriceOracle", oracleAddr);
  const [signed, updatedAt] = await oracle.read.getPrice([ETH]);
  if (updatedAt === 0n) throw new Error("No signed ETH price yet: let the agent push one first");
  console.log(`Signed ETH/USD: $${Number(signed) / 1e6} (signed ${Math.round(Date.now() / 1000 - Number(updatedAt))}s ago)`);

  const wait = async (hash: Hex) => {
    const r = await pc.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`reverted: ${hash}`);
  };

  const weth = await hre.viem.deployContract("TestToken", ["Test Wrapped Ether", "tWETH", 18, me]);
  const usdc = await hre.viem.deployContract("TestToken", ["Test USD Coin", "tUSDC", 6, me]);
  console.log(`  tWETH            ${weth.address}\n  tUSDC            ${usdc.address}`);
  const base = { address: getAddress(weth.address) as Hex, decimals: 18 };
  const quote = { address: getAddress(usdc.address) as Hex, decimals: 6 };

  const uni = await deployUniswap(deployer, pc, base.address);
  console.log(`  UniswapV3Factory ${uni.factory}\n  PositionManager  ${uni.positionManager}\n  SwapRouter02     ${uni.router}\n  QuoterV2         ${uni.quoter}`);

  const [t0, t1] = sortTokens(base, quote);
  const sqrt = sqrtPriceX96(signed, base, quote);
  const pm = { address: uni.positionManager, abi: UNI.positionManager().abi };
  await wait(await deployer.writeContract({ ...pm, functionName: "createAndInitializePoolIfNecessary", args: [t0.address, t1.address, FEE, sqrt] }));

  // Liquidity: 400 tWETH + 1,000,000 tUSDC offered within +/-25% of the signed price.
  await wait(await weth.write.mint([me, parseUnits("1000", 18)]));
  await wait(await usdc.write.mint([me, parseUnits("5000000", 6)]));
  await wait(await weth.write.approve([uni.positionManager, maxUint256]));
  await wait(await usdc.write.approve([uni.positionManager, maxUint256]));
  await wait(await weth.write.approve([uni.router, maxUint256])); // for the rebalancer
  await wait(await usdc.write.approve([uni.router, maxUint256]));
  const [lo, hi] = tickRange(sqrt, 0.25);
  const amt = (t: { address: Hex }) => (t.address === base.address ? parseUnits("400", 18) : parseUnits("1000000", 6));
  await wait(
    await deployer.writeContract({
      ...pm,
      functionName: "mint",
      args: [{ token0: t0.address, token1: t1.address, fee: FEE, tickLower: lo, tickUpper: hi, amount0Desired: amt(t0), amount1Desired: amt(t1), amount0Min: 0n, amount1Min: 0n, recipient: me, deadline: maxUint256 }],
    }),
  );
  const pool = (await pc.readContract({ address: uni.factory, abi: UNI.factory().abi, functionName: "getPool", args: [t0.address, t1.address, FEE] })) as Hex;
  const [sqrtNow] = (await pc.readContract({ address: pool, abi: UNI.pool().abi, functionName: "slot0" })) as [bigint];
  console.log(`  Pool tWETH/tUSDC ${pool} at $${Number(priceFromSqrt(sqrtNow, base, quote)) / 1e6}`);

  const vault = await hre.viem.deployContract("AgentVault", [
    {
      base: base.address,
      quote: quote.address,
      router: uni.router,
      poolFee: FEE,
      oracle: oracleAddr,
      marketId: ETH,
      owner: me,
      operator: me,
      maxDeviationBps: 100,
      maxStaleness: 300n,
      maxPositionNotional: parseUnits("2000", 6),
    },
  ]);
  await wait(await usdc.write.mint([vault.address, parseUnits("1000", 6)]));
  console.log(`  AgentVault       ${vault.address} (funded with 1,000 tUSDC)`);

  record.spot = {
    tWETH: base.address,
    tUSDC: quote.address,
    uniswapV3Factory: uni.factory,
    positionManager: uni.positionManager,
    swapRouter02: uni.router,
    quoterV2: uni.quoter,
    pool,
    fee: FEE,
    heartwoodVault: vault.address,
    fromBlock: (await pc.getBlockNumber()).toString(),
    deployedAt: new Date().toISOString(),
  };
  writeFileSync(file, JSON.stringify(record, null, 2) + "\n");
  console.log(`\nWrote ${file}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
