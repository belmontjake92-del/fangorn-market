// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PrimaryProdDataServiceConsumerBase} from
    "@redstone-finance/evm-connector/contracts/data-services/PrimaryProdDataServiceConsumerBase.sol";

/// @title SignedPriceOracle
/// @notice Price feed for the SettlementLedger that only accepts prices signed by
///         RedStone's oracle nodes. Anyone can push an update: what makes a price
///         trustworthy is the signatures on it, not who sends the transaction.
///         There is no owner price setter. The deployer can only map a new market
///         to a RedStone feed, and can never change that mapping or write a price.
/// @dev Updates use RedStone's pull model: the signed packages are appended to the
///      calldata of {updatePrice}. RedStone's verifier requires 3 of the 5
///      redstone-primary-prod nodes, all signing the same timestamp, and that
///      timestamp must be at most 3 minutes old (1 minute ahead is tolerated).
///      On top of that, each update must be newer than the last one stored, so an
///      older signed price can't be replayed to move the mark. RedStone values
///      have 8 decimals; prices are stored at PRICE_SCALE (1e6), rounding down.
contract SignedPriceOracle is PrimaryProdDataServiceConsumerBase {
    uint256 public constant PRICE_SCALE = 1e6;
    uint256 private constant REDSTONE_TO_PRICE_SCALE = 1e2;

    struct Price {
        uint256 price; // quote per base, PRICE_SCALE fixed point
        uint64 updatedAt; // signed time capped at block time, seconds; 0 = never set
        uint64 sourceTimestampMs; // RedStone package timestamp, milliseconds
    }

    /// @notice May register new markets. Has no other power.
    address public immutable admin;

    mapping(bytes32 marketId => bytes32 feedId) public feedOf;
    mapping(bytes32 marketId => Price) private _prices;

    event MarketRegistered(bytes32 indexed marketId, bytes32 indexed feedId);
    event PriceUpdated(
        bytes32 indexed marketId,
        bytes32 indexed feedId,
        uint256 price,
        uint64 updatedAt,
        uint64 sourceTimestampMs,
        address updater
    );

    error NotAdmin();
    error ZeroFeed();
    error MarketAlreadyRegistered();
    error UnknownMarket();
    error NotNewer(uint256 receivedTimestampMs, uint256 lastTimestampMs);
    error ZeroPrice();

    constructor() {
        admin = msg.sender;
    }

    /// @notice Map `marketId` to a RedStone feed (e.g. bytes32("ETH")). One time only.
    function registerMarket(bytes32 marketId, bytes32 feedId) external {
        if (msg.sender != admin) revert NotAdmin();
        if (feedId == bytes32(0)) revert ZeroFeed();
        if (feedOf[marketId] != bytes32(0)) revert MarketAlreadyRegistered();
        feedOf[marketId] = feedId;
        emit MarketRegistered(marketId, feedId);
    }

    /// @notice Store the RedStone-signed price appended to this call's calldata.
    /// @return price The accepted price at PRICE_SCALE.
    function updatePrice(bytes32 marketId) external returns (uint256 price) {
        bytes32 feedId = feedOf[marketId];
        if (feedId == bytes32(0)) revert UnknownMarket();

        bytes32[] memory feeds = new bytes32[](1);
        feeds[0] = feedId;
        (uint256[] memory values, uint256 timestampMs) = getOracleNumericValuesAndTimestampFromTxMsg(feeds);
        validateTimestamp(timestampMs);

        Price storage p = _prices[marketId];
        if (timestampMs <= p.sourceTimestampMs) revert NotNewer(timestampMs, p.sourceTimestampMs);

        price = values[0] / REDSTONE_TO_PRICE_SCALE;
        if (price == 0) revert ZeroPrice();

        uint64 signedAt = uint64(timestampMs / 1000);
        uint64 updatedAt = signedAt < block.timestamp ? signedAt : uint64(block.timestamp);
        p.price = price;
        p.updatedAt = updatedAt;
        p.sourceTimestampMs = uint64(timestampMs);
        emit PriceUpdated(marketId, feedId, price, updatedAt, uint64(timestampMs), msg.sender);
    }

    /// @notice Latest price and its age anchor. Same shape as PriceOracle, so the
    ///         SettlementLedger reads it unchanged. `updatedAt == 0` means never set.
    function getPrice(bytes32 marketId) external view returns (uint256 price, uint64 updatedAt) {
        Price storage p = _prices[marketId];
        return (p.price, p.updatedAt);
    }

    /// @notice Latest price with the RedStone timestamp it was signed at.
    function getSignedPrice(bytes32 marketId)
        external
        view
        returns (uint256 price, uint64 updatedAt, uint64 sourceTimestampMs)
    {
        Price storage p = _prices[marketId];
        return (p.price, p.updatedAt, p.sourceTimestampMs);
    }

    /// @notice True if a price exists and is no older than `maxStaleness` seconds.
    function isFresh(bytes32 marketId, uint64 maxStaleness) external view returns (bool) {
        Price storage p = _prices[marketId];
        if (p.updatedAt == 0) return false;
        return block.timestamp - p.updatedAt <= maxStaleness;
    }
}
