/**
 * Link past activity to its on-chain transactions.
 *
 * Activity rows written before tx hashes were stored get one now: fills and
 * signal sales from the tables that already hold the hash, and signed prices
 * by matching each SignedPriceOracle PriceUpdated event to its row by signed
 * time. Read-only on chain, idempotent locally (only fills rows with no hash).
 *
 * Run: pnpm --filter @fangorn-market/agent-runtime backfill:activity-tx
 */
import { resolve } from "node:path";
import { createPublicClient, http, parseAbiItem, type Hex } from "viem";
import { Repo } from "@fangorn-market/db";
import { findRepoRoot, loadDeployment } from "@fangorn-market/shared";

const PRICE_UPDATED = parseAbiItem(
  "event PriceUpdated(bytes32 indexed marketId, bytes32 indexed feedId, uint256 price, uint64 updatedAt, uint64 sourceTimestampMs, address updater)",
);
const NETWORKS = [
  { file: "robinhoodTestnet", db: "robinhoodTestnet.db", rpc: process.env.RH_RPC_URL ?? "https://rpc.testnet.chain.robinhood.com" },
  { file: "arbitrumSepolia", db: "sepolia.db", rpc: "https://sepolia-rollup.arbitrum.io/rpc" },
];

async function main() {
  for (const n of NETWORKS) {
    const dep = loadDeployment(n.file) as (Record<string, unknown> & { signedPriceOracle?: Hex }) | null;
    const repo = Repo.open(resolve(findRepoRoot(), ".data", n.db));
    const fromTables = repo.backfillActivityTxFromTables();

    let prices = 0;
    if (dep?.signedPriceOracle && dep.signedFromBlock) {
      const client = createPublicClient({ transport: http(n.rpc) });
      const head = await client.getBlockNumber();
      let from = BigInt(String(dep.signedFromBlock));
      let span = 20_000n;
      while (from <= head) {
        const to = from + span - 1n < head ? from + span - 1n : head;
        try {
          const logs = await client.getLogs({ address: dep.signedPriceOracle, event: PRICE_UPDATED, fromBlock: from, toBlock: to });
          for (const l of logs) {
            if (!l.transactionHash || l.args.sourceTimestampMs === undefined) continue;
            if (repo.attachActivityTx("observation", Number(l.args.sourceTimestampMs / 1000n), l.transactionHash)) prices++;
          }
          from = to + 1n;
        } catch (err) {
          if (span <= 100n) throw err;
          span /= 2n;
        }
      }
    }
    console.log(`${n.file}: linked ${fromTables.fills} fills, ${fromTables.resources} signal sales, ${prices} signed prices`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
