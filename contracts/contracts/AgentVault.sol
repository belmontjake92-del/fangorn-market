// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20, IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IPriceFeed {
    function getPrice(bytes32 marketId) external view returns (uint256 price, uint64 updatedAt);
}

/// @dev Uniswap SwapRouter02 (IV3SwapRouter) exact-input single-pool swap.
interface IV3SwapRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

/// @title AgentVault
/// @notice Holds one agent's real tokens and lets its operator (the agent key)
///         swap them on a Uniswap v3 pool, inside hard limits:
///         - every swap must get at least the signed price minus `maxDeviationBps`
///           (the price comes from SignedPriceOracle, i.e. RedStone-signed), so a
///           thin, stale or manipulated pool can't fill the agent at a bad price;
///         - the signed price must be fresh (`maxStaleness`);
///         - buys can't take the position above `maxPositionNotional`;
///         - the owner can pause it and is the only one who can withdraw.
///         The operator can only swap between the two tokens, into this vault.
/// @dev `price` is quote-per-base at 1e6 (USD per 1 base token). The quote token
///      is assumed to be a USD stablecoin.
contract AgentVault {
    using SafeERC20 for IERC20;

    uint256 private constant PRICE_SCALE = 1e6;
    uint256 private constant BPS = 10_000;

    IERC20 public immutable base;
    IERC20 public immutable quote;
    IV3SwapRouter public immutable router;
    uint24 public immutable poolFee;
    IPriceFeed public immutable oracle;
    bytes32 public immutable marketId;
    uint256 private immutable baseUnit;
    uint256 private immutable quoteUnit;

    address public owner;
    address public operator;
    bool public paused;
    uint16 public maxDeviationBps;
    uint64 public maxStaleness;
    uint256 public maxPositionNotional; // quote units; 0 = unlimited

    event Swapped(
        bool buyBase,
        uint256 amountIn,
        uint256 amountOut,
        uint256 signedPrice,
        uint256 baseBalance,
        uint256 quoteBalance
    );
    event OperatorSet(address operator);
    event PausedSet(bool paused);
    event LimitsSet(uint16 maxDeviationBps, uint64 maxStaleness, uint256 maxPositionNotional);
    event OwnerSet(address owner);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);

    error NotOwner();
    error NotOperator();
    error IsPaused();
    error NoPrice();
    error StalePrice();
    error ZeroAmount();
    error PositionLimitExceeded();
    error BadLimits();

    struct Config {
        address base;
        address quote;
        address router;
        uint24 poolFee;
        address oracle;
        bytes32 marketId;
        address owner;
        address operator;
        uint16 maxDeviationBps;
        uint64 maxStaleness;
        uint256 maxPositionNotional;
    }

    constructor(Config memory c) {
        if (c.maxDeviationBps > 2_000 || c.maxStaleness == 0) revert BadLimits();
        base = IERC20(c.base);
        quote = IERC20(c.quote);
        router = IV3SwapRouter(c.router);
        poolFee = c.poolFee;
        oracle = IPriceFeed(c.oracle);
        marketId = c.marketId;
        baseUnit = 10 ** IERC20Metadata(c.base).decimals();
        quoteUnit = 10 ** IERC20Metadata(c.quote).decimals();
        owner = c.owner;
        operator = c.operator;
        maxDeviationBps = c.maxDeviationBps;
        maxStaleness = c.maxStaleness;
        maxPositionNotional = c.maxPositionNotional;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    // ─────────────────────────────── trading ───────────────────────────────

    /// @notice Swap `amountIn` of quote for base (`buyBase`) or base for quote.
    /// @return amountOut Tokens received into this vault.
    function swap(bool buyBase, uint256 amountIn) external returns (uint256 amountOut) {
        if (msg.sender != operator) revert NotOperator();
        if (paused) revert IsPaused();
        if (amountIn == 0) revert ZeroAmount();

        uint256 price = signedPrice();
        uint256 expected = buyBase ? toBase(amountIn, price) : toQuote(amountIn, price);
        uint256 minOut = (expected * (BPS - maxDeviationBps)) / BPS;

        (IERC20 tokenIn, IERC20 tokenOut) = buyBase ? (quote, base) : (base, quote);
        tokenIn.forceApprove(address(router), amountIn);
        amountOut = router.exactInputSingle(
            IV3SwapRouter.ExactInputSingleParams({
                tokenIn: address(tokenIn),
                tokenOut: address(tokenOut),
                fee: poolFee,
                recipient: address(this),
                amountIn: amountIn,
                amountOutMinimum: minOut,
                sqrtPriceLimitX96: 0
            })
        );
        tokenIn.forceApprove(address(router), 0);

        uint256 baseBal = base.balanceOf(address(this));
        if (buyBase && maxPositionNotional != 0 && toQuote(baseBal, price) > maxPositionNotional) {
            revert PositionLimitExceeded();
        }
        emit Swapped(buyBase, amountIn, amountOut, price, baseBal, quote.balanceOf(address(this)));
    }

    // ──────────────────────────────── views ────────────────────────────────

    /// @notice The fresh signed price (reverts if missing or stale).
    function signedPrice() public view returns (uint256 price) {
        uint64 updatedAt;
        (price, updatedAt) = oracle.getPrice(marketId);
        if (updatedAt == 0 || price == 0) revert NoPrice();
        if (block.timestamp - updatedAt > maxStaleness) revert StalePrice();
    }

    /// @notice Base and quote balances held by the vault.
    function balances() external view returns (uint256 baseBalance, uint256 quoteBalance) {
        return (base.balanceOf(address(this)), quote.balanceOf(address(this)));
    }

    function toBase(uint256 quoteAmount, uint256 price) public view returns (uint256) {
        return (quoteAmount * baseUnit * PRICE_SCALE) / (price * quoteUnit);
    }

    function toQuote(uint256 baseAmount, uint256 price) public view returns (uint256) {
        return (baseAmount * price * quoteUnit) / (baseUnit * PRICE_SCALE);
    }

    // ──────────────────────────────── owner ────────────────────────────────

    function setOperator(address operator_) external onlyOwner {
        operator = operator_;
        emit OperatorSet(operator_);
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    function setLimits(uint16 maxDeviationBps_, uint64 maxStaleness_, uint256 maxPositionNotional_) external onlyOwner {
        if (maxDeviationBps_ > 2_000 || maxStaleness_ == 0) revert BadLimits();
        maxDeviationBps = maxDeviationBps_;
        maxStaleness = maxStaleness_;
        maxPositionNotional = maxPositionNotional_;
        emit LimitsSet(maxDeviationBps_, maxStaleness_, maxPositionNotional_);
    }

    function setOwner(address owner_) external onlyOwner {
        owner = owner_;
        emit OwnerSet(owner_);
    }

    /// @notice Only the owner can take tokens out; the operator never can.
    function withdraw(address token, address to, uint256 amount) external onlyOwner {
        IERC20(token).safeTransfer(to, amount);
        emit Withdrawn(token, to, amount);
    }
}
