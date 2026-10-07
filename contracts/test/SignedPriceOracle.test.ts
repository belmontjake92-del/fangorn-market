import { expect } from "chai";
import hre from "hardhat";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadFixture, time } from "@nomicfoundation/hardhat-network-helpers";
import { stringToHex, type Hex } from "viem";
import { deployment, expectRevert, market, size, usd } from "./helpers";

/**
 * Real RedStone packages (5 primary-prod signers) captured from the public
 * gateway, with calldata payloads built by our TypeScript encoder
 * (packages/shared/src/redstone.ts). If that encoder is wrong, RedStone's own
 * Solidity verifier rejects these payloads here.
 */
const fx = JSON.parse(
  readFileSync(resolve(__dirname, "../../packages/shared/src/fixtures/redstone-eth.json"), "utf8"),
) as {
  attestation: { feedId: string; timestampMs: number };
  expected: { priceScaled: string; timestampSeconds: number };
  payloads: { valid: Hex; tampered: Hex; tooFewSigners: Hex };
};

const ETH = market("ETH/USD");
const FEED = stringToHex(fx.attestation.feedId, { size: 32 });
const SIGNED_AT = BigInt(fx.expected.timestampSeconds);
const EXPECTED_PRICE = BigInt(fx.expected.priceScaled);

describe("SignedPriceOracle", () => {
  async function deploy() {
    const [admin, other] = await hre.viem.getWalletClients();
    const oracle = await hre.viem.deployContract("SignedPriceOracle", []);
    await oracle.write.registerMarket([ETH, FEED]);
    // Put the chain clock just after the packages were signed (hardhat starts
    // before the fixture date, see hardhat.config.ts initialDate).
    await time.increaseTo(SIGNED_AT + 5n);
    return { oracle, admin, other };
  }

  it("accepts RedStone-signed prices and stores the median at 1e6", async () => {
    const { oracle } = await loadFixture(deploy);
    await oracle.write.updatePrice([ETH], { dataSuffix: fx.payloads.valid });
    const [price, updatedAt, sourceTs] = await oracle.read.getSignedPrice([ETH]);
    expect(price).to.equal(EXPECTED_PRICE);
    expect(updatedAt).to.equal(SIGNED_AT);
    expect(sourceTs).to.equal(BigInt(fx.attestation.timestampMs));
    expect(await oracle.read.isFresh([ETH, 60n])).to.equal(true);
  });

  it("lets anyone push a signed price", async () => {
    const { oracle, other } = await loadFixture(deploy);
    await oracle.write.updatePrice([ETH], { dataSuffix: fx.payloads.valid, account: other.account });
    expect((await oracle.read.getPrice([ETH]))[0]).to.equal(EXPECTED_PRICE);
  });

  it("rejects a payload where one value was changed after signing", async () => {
    const { oracle } = await loadFixture(deploy);
    await expectRevert(oracle.write.updatePrice([ETH], { dataSuffix: fx.payloads.tampered }), "SignerNotAuthorised");
  });

  it("rejects fewer than 3 distinct RedStone signers", async () => {
    const { oracle } = await loadFixture(deploy);
    await expectRevert(
      oracle.write.updatePrice([ETH], { dataSuffix: fx.payloads.tooFewSigners }),
      "InsufficientNumberOfUniqueSigners",
    );
  });

  it("rejects a call with no signed payload", async () => {
    const { oracle } = await loadFixture(deploy);
    await expectRevert(oracle.write.updatePrice([ETH]));
    expect((await oracle.read.getPrice([ETH]))[1]).to.equal(0n);
  });

  it("refuses to replay the same or an older signed price", async () => {
    const { oracle } = await loadFixture(deploy);
    await oracle.write.updatePrice([ETH], { dataSuffix: fx.payloads.valid });
    await expectRevert(oracle.write.updatePrice([ETH], { dataSuffix: fx.payloads.valid }), "NotNewer");
  });

  it("rejects signed prices older than 3 minutes", async () => {
    const { oracle } = await loadFixture(deploy);
    await time.increaseTo(SIGNED_AT + 200n);
    await expectRevert(oracle.write.updatePrice([ETH], { dataSuffix: fx.payloads.valid }), "TimestampIsTooOld");
  });

  it("rejects markets with no registered feed", async () => {
    const { oracle } = await loadFixture(deploy);
    await expectRevert(
      oracle.write.updatePrice([market("RH:ACME")], { dataSuffix: fx.payloads.valid }),
      "UnknownMarket",
    );
  });

  it("only the admin registers markets, and a mapping can never change", async () => {
    const { oracle, other } = await loadFixture(deploy);
    await expectRevert(
      oracle.write.registerMarket([market("BTC/USD"), stringToHex("BTC", { size: 32 })], { account: other.account }),
      "NotAdmin",
    );
    await expectRevert(oracle.write.registerMarket([ETH, stringToHex("BTC", { size: 32 })]), "MarketAlreadyRegistered");
    await expectRevert(oracle.write.registerMarket([market("X"), `0x${"00".repeat(32)}`]), "ZeroFeed");
  });

  it("drives SettlementLedger fills at the signed price", async () => {
    const { oracle, admin } = await loadFixture(deploy);
    const ledger = await hre.viem.deployContract("SettlementLedger", [admin.account.address, oracle.address, 300n]);
    const id = deployment("signed-eth");
    await ledger.write.openDeployment([
      id,
      admin.account.address,
      admin.account.address,
      usd(1000),
      { maxPositionNotional: usd(5000), dailyLossLimit: usd(200) },
      [ETH],
    ]);
    await expectRevert(ledger.write.submitFill([id, ETH, size(0.25)]), "NoPrice");

    await oracle.write.updatePrice([ETH], { dataSuffix: fx.payloads.valid });
    await ledger.write.submitFill([id, ETH, size(0.25)]);
    const [posSize, entry] = await ledger.read.getPosition([id, ETH]);
    expect(posSize).to.equal(size(0.25));
    expect(entry).to.equal(EXPECTED_PRICE);
  });
});
