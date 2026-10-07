import hre from "hardhat";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { keccak256, stringToHex, toBytes, type Hex } from "viem";

/**
 * Deploy SignedPriceOracle (RedStone-signed prices only), register the signed
 * markets, and point the existing SettlementLedger at it. From then on every
 * fill settles at a price RedStone's nodes signed, and nobody (us included) can
 * write a price by hand. Merges addresses into deployments/<network>.json and
 * keeps the old owner-set oracle as `legacyPriceOracle` for the record.
 *
 * Run: pnpm --filter @fangorn-market/contracts deploy:signed:robinhood
 *      pnpm --filter @fangorn-market/contracts deploy:signed:sepolia
 */
const MARKETS: Record<string, string> = { "ETH/USD": "ETH", "BTC/USD": "BTC", "TSLA/USD": "TSLA" };
const MAX_STALENESS = BigInt(process.env.MAX_STALENESS ?? "300");

async function main() {
  const publicClient = await hre.viem.getPublicClient();
  const [deployer] = await hre.viem.getWalletClients();
  const file = resolve(__dirname, "../../deployments", `${hre.network.name}.json`);
  if (!existsSync(file)) throw new Error(`${file} missing - deploy the base contracts first`);
  const record = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const ledgerAddress = record.settlementLedger as Hex | undefined;
  if (!ledgerAddress) throw new Error("settlementLedger missing from the deployment record");

  console.log(`Deploying SignedPriceOracle to ${hre.network.name} as ${deployer.account.address}`);
  const oracle = await hre.viem.deployContract("SignedPriceOracle", []);
  console.log(`  SignedPriceOracle  ${oracle.address}`);

  const wait = async (hash: Hex) => {
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`reverted: ${hash}`);
  };

  for (const [symbol, feed] of Object.entries(MARKETS)) {
    await wait(await oracle.write.registerMarket([keccak256(toBytes(symbol)), stringToHex(feed, { size: 32 })]));
    console.log(`  market ${symbol.padEnd(9)} -> RedStone ${feed}`);
  }

  const ledger = await hre.viem.getContractAt("SettlementLedger", ledgerAddress);
  await wait(await ledger.write.setOracle([oracle.address]));
  await wait(await ledger.write.setMaxStaleness([MAX_STALENESS]));
  console.log(`  SettlementLedger   ${ledgerAddress} now reads the signed oracle (max staleness ${MAX_STALENESS}s)`);

  if (!record.legacyPriceOracle) record.legacyPriceOracle = record.priceOracle;
  record.priceOracle = oracle.address;
  record.signedPriceOracle = oracle.address;
  record.signedMarkets = MARKETS;
  record.maxStaleness = MAX_STALENESS.toString();
  record.signedOracleDeployedAt = new Date().toISOString();
  writeFileSync(file, JSON.stringify(record, null, 2) + "\n");
  console.log(`\nWrote ${file}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
