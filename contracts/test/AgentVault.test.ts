import { expect } from "chai";
import hre from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { getAddress, maxUint256, parseUnits, type Hex } from "viem";
import { market, price, expectRevert } from "./helpers";
import { FEE, UNI, deployUniswap, priceFromSqrt, sortTokens, sqrtPriceX96, tickRange } from "../scripts/uniswap-lib";

const ETH = market("ETH/USD");
// Hardhat sometimes reports this custom error by selector only once Uniswap's
// separately compiled contracts are on the same chain; accept either form.
const NOT_OWNER_SELECTOR = "0x30cd7471"; // NotOwner()
async function expectNotOwner(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("NotOwner") || msg.includes(NOT_OWNER_SELECTOR)) return;
    throw new Error(`Expected NotOwner but got:
${msg}`);
  }
  throw new Error("Expected NotOwner but the call succeeded");
}
const ETH_PRICE = price(2500); // signed price, 1e6

describe("AgentVault on real Uniswap v3", () => {
  async function deploy() {
    const [admin, agent, stranger] = await hre.viem.getWalletClients();
    const pc = await hre.viem.getPublicClient();
    const me = admin.account.address;

    const weth = await hre.viem.deployContract("TestToken", ["Test Wrapped Ether", "tWETH", 18, me]);
    const usdc = await hre.viem.deployContract("TestToken", ["Test USD Coin", "tUSDC", 6, me]);
    const base = { address: getAddress(weth.address) as Hex, decimals: 18 };
    const quote = { address: getAddress(usdc.address) as Hex, decimals: 6 };

    // Owner-set test feed with the same getPrice() shape as SignedPriceOracle.
    const feed = await hre.viem.deployContract("PriceOracle", [me]);
    await feed.write.setPrice([ETH, ETH_PRICE]);

    const uni = await deployUniswap(admin, pc, base.address);
    const [t0, t1] = sortTokens(base, quote);
    const sqrt = sqrtPriceX96(ETH_PRICE, base, quote);
    const pm = { address: uni.positionManager, abi: UNI.positionManager().abi };
    await admin.writeContract({ ...pm, functionName: "createAndInitializePoolIfNecessary", args: [t0.address, t1.address, FEE, sqrt] });

    // Liquidity: 200 tWETH and 500k tUSDC within +/-20% of the signed price.
    await weth.write.mint([me, parseUnits("1000", 18)]);
    await usdc.write.mint([me, parseUnits("3000000", 6)]);
    await weth.write.approve([uni.positionManager, maxUint256]);
    await usdc.write.approve([uni.positionManager, maxUint256]);
    const [lo, hi] = tickRange(sqrt, 0.2);
    const amt = (t: { address: Hex }) => (t.address === base.address ? parseUnits("200", 18) : parseUnits("500000", 6));
    await admin.writeContract({
      ...pm,
      functionName: "mint",
      args: [{ token0: t0.address, token1: t1.address, fee: FEE, tickLower: lo, tickUpper: hi, amount0Desired: amt(t0), amount1Desired: amt(t1), amount0Min: 0n, amount1Min: 0n, recipient: me, deadline: maxUint256 }],
    });

    const vault = await hre.viem.deployContract("AgentVault", [
      {
        base: base.address,
        quote: quote.address,
        router: uni.router,
        poolFee: FEE,
        oracle: feed.address,
        marketId: ETH,
        owner: me,
        operator: agent.account.address,
        maxDeviationBps: 100,
        maxStaleness: 300n,
        maxPositionNotional: parseUnits("2000", 6),
      },
    ]);
    await usdc.write.mint([vault.address, parseUnits("1000", 6)]);

    const factory = { address: uni.factory, abi: UNI.factory().abi };
    const poolAddr = (await pc.readContract({ ...factory, functionName: "getPool", args: [t0.address, t1.address, FEE] })) as Hex;
    const pool = { address: poolAddr, abi: UNI.pool().abi };
    return { admin, agent, stranger, pc, weth, usdc, feed, vault, uni, pool, base, quote };
  }

  it("buys and sells real tokens through the Uniswap pool near the signed price", async () => {
    const { agent, vault, weth, usdc } = await loadFixture(deploy);
    await vault.write.swap([true, parseUnits("500", 6)], { account: agent.account });
    const bought = await weth.read.balanceOf([vault.address]);
    // $500 at $2,500 is 0.2 tWETH; the 0.05% fee and a little price impact come off.
    expect(bought > parseUnits("0.198", 18) && bought < parseUnits("0.2", 18)).to.equal(true);
    expect(await usdc.read.balanceOf([vault.address])).to.equal(parseUnits("500", 6));

    await vault.write.swap([false, bought], { account: agent.account });
    expect(await weth.read.balanceOf([vault.address])).to.equal(0n);
    const back = await usdc.read.balanceOf([vault.address]);
    expect(back > parseUnits("999", 6) && back < parseUnits("1000", 6)).to.equal(true); // round trip costs about 2 fees
  });

  it("refuses a fill more than 1% worse than the signed price", async () => {
    const { agent, vault, feed } = await loadFixture(deploy);
    await feed.write.setPrice([ETH, price(2400)]); // pool still trades near 2,500, i.e. 4% too expensive
    await expectRevert(vault.write.swap([true, parseUnits("500", 6)], { account: agent.account }), "Too little received");
  });

  it("refuses to trade on a stale signed price", async () => {
    const { agent, vault } = await loadFixture(deploy);
    await hre.network.provider.send("evm_increaseTime", [301]);
    await hre.network.provider.send("evm_mine", []);
    await expectRevert(vault.write.swap([true, parseUnits("100", 6)], { account: agent.account }), "StalePrice");
  });

  it("caps the position size", async () => {
    const { agent, vault, usdc, admin } = await loadFixture(deploy);
    await usdc.write.mint([vault.address, parseUnits("5000", 6)], { account: admin.account });
    await expectRevert(vault.write.swap([true, parseUnits("2500", 6)], { account: agent.account }), "PositionLimitExceeded");
  });

  it("only the operator trades, only the owner pauses or withdraws", async () => {
    const { agent, stranger, vault, usdc, admin } = await loadFixture(deploy);
    await expectRevert(vault.write.swap([true, 1n], { account: stranger.account }), "NotOperator");
    await expectNotOwner(vault.write.withdraw([usdc.address, agent.account.address, 1n], { account: agent.account }));
    await expectNotOwner(vault.write.setPaused([true], { account: agent.account }));
    await vault.write.setPaused([true], { account: admin.account });
    await expectRevert(vault.write.swap([true, parseUnits("10", 6)], { account: agent.account }), "IsPaused");
    await vault.write.withdraw([usdc.address, admin.account.address, parseUnits("1000", 6)], { account: admin.account });
    expect(await usdc.read.balanceOf([vault.address])).to.equal(0n);
  });

  it("only the owner can mint test tokens", async () => {
    const { usdc, stranger } = await loadFixture(deploy);
    await expectRevert(usdc.write.mint([stranger.account.address, 1n], { account: stranger.account }), "OwnableUnauthorizedAccount");
  });

  it("a rebalancing swap with a price limit moves the pool exactly to a new signed price", async () => {
    const { admin, pc, uni, pool, base, quote, weth, usdc } = await loadFixture(deploy);
    const target = price(2600);
    const sqrtTarget = sqrtPriceX96(target, base, quote);
    await weth.write.approve([uni.router, maxUint256]);
    await usdc.write.approve([uni.router, maxUint256]);
    // Price of the base must rise: pay quote, receive base, stop at the target.
    await admin.writeContract({
      address: uni.router,
      abi: UNI.router().abi,
      functionName: "exactInputSingle",
      args: [{ tokenIn: quote.address, tokenOut: base.address, fee: FEE, recipient: admin.account.address, amountIn: parseUnits("1000000", 6), amountOutMinimum: 0n, sqrtPriceLimitX96: sqrtTarget }],
    });
    const [sqrtNow] = (await pc.readContract({ ...pool, functionName: "slot0" })) as [bigint];
    const now = priceFromSqrt(sqrtNow, base, quote);
    expect(Number(now) / 1e6).to.be.closeTo(2600, 0.5);
  });
});
