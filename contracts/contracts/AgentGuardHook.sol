// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {BaseHook} from "@uniswap/v4-periphery/src/utils/BaseHook.sol";
import {Hooks} from "@uniswap/v4-periphery/lib/v4-core/src/libraries/Hooks.sol";
import {IPoolManager} from "@uniswap/v4-periphery/lib/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-periphery/lib/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-periphery/lib/v4-core/src/types/PoolId.sol";
import {BalanceDelta} from "@uniswap/v4-periphery/lib/v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "@uniswap/v4-periphery/lib/v4-core/src/types/BeforeSwapDelta.sol";
import {SwapParams} from "@uniswap/v4-periphery/lib/v4-core/src/types/PoolOperation.sol";
import {StateLibrary} from "@uniswap/v4-periphery/lib/v4-core/src/libraries/StateLibrary.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IAgentGuardHook} from "./interfaces/IAgentGuardHook.sol";

/// @title AgentGuardHook
/// @notice Uniswap v4 hook that gates swaps to authorized agents with a per-swap cap,
///         a rolling daily limit and a per-pool volatility circuit breaker.
///         The agent authenticates each swap by signing EIP-712 `SwapAuth` data carried in hookData:
///         `abi.encode(address agent, uint256 deadline, uint256 nonce, bytes signature)`.
///         Only exact-input swaps are supported, so maxSwapAmount/dailyLimit are input-token amounts.
contract AgentGuardHook is BaseHook, Ownable2Step, EIP712, IAgentGuardHook {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    struct AgentPolicy {
        bool authorized;
        bool guardianOverride;
        bool pruned; // I3: once true, never reset
        uint128 maxSwapAmount; // input base units
        uint128 dailyLimit; // rolling 24h cap, base units
        uint128 dailySpent;
        uint64 windowStart;
        bytes32 ensNode;
    }

    uint64 public constant DAILY_WINDOW = 1 days;
    bytes32 public constant SWAP_AUTH_TYPEHASH = keccak256(
        "SwapAuth(address agent,address router,bytes32 poolId,bool zeroForOne,int256 amountSpecified,uint160 sqrtPriceLimitX96,uint256 nonce,uint256 deadline)"
    );
    uint256 public constant MAX_SIGNATURE_VALIDITY = 300;

    mapping(address => bool) public trustedRouters;
    mapping(address => AgentPolicy) public agentPolicies;
    /// @dev Anchor of the current volatility window (tick + timestamp it was recorded at).
    mapping(PoolId => int24) public lastTick;
    mapping(PoolId => uint64) public lastTickTimestamp;
    int24 public maxTickDeltaPerWindow;
    uint64 public volatilityWindowSec;
    mapping(address => mapping(uint256 => bool)) public usedNonces;

    error UntrustedRouter(address router);
    error AgentNotAuthorized(address agent);
    error AgentAlreadyPruned(address agent);
    error AgentCapExceeded(address agent, uint256 requested, uint256 maxAllowed);
    error DailyLimitExceeded(address agent, uint256 projected, uint256 dailyLimit);
    error VolatilityCircuitBreakerActive(int24 delta, int24 maxDelta);
    error InvalidSignature();
    error SignatureExpired(uint256 deadline);
    error DeadlineTooFar();
    error RenounceDisabled();
    error NonceUsed(address agent, uint256 nonce);
    error ExactOutputNotSupported();
    error InvalidAgent();
    error InvalidBreakerParams();

    event TrustedRouterUpdated(address indexed router, bool allowed);
    event AgentPolicyUpdated(address indexed agent, bytes32 indexed ensNode, uint128 maxSwapAmount, uint128 dailyLimit);
    event AgentPruned(address indexed agent, bytes32 indexed ensNode);
    event NonceCancelled(address indexed agent, uint256 nonce);
    event AgentSwapAllowed(address indexed agent, PoolId indexed poolId, uint256 amount);
    event BreakerParamsUpdated(int24 maxTickDelta, uint64 windowSec);
    event VolatilityAnchorReset(PoolId indexed poolId, int24 tick);

    constructor(IPoolManager _poolManager, address _initialOwner, int24 _maxTickDelta, uint64 _volWindow)
        BaseHook(_poolManager)
        Ownable(_initialOwner)
        EIP712("AgentGuardHook", "1")
    {
        _setBreakerParams(_maxTickDelta, _volWindow);
    }

    function getHookPermissions() public pure override returns (Hooks.Permissions memory p) {
        p.beforeSwap = true;
        p.afterSwap = true;
    }

    // ---------------------------------------------------------------- admin

    function setTrustedRouter(address router, bool allowed) external onlyOwner {
        trustedRouters[router] = allowed;
        emit TrustedRouterUpdated(router, allowed);
    }

    function setAgentPolicy(
        address agent,
        bytes32 ensNode,
        uint128 maxSwapAmount,
        uint128 dailyLimit,
        bool guardianOverride
    ) external onlyOwner {
        if (agent == address(0)) revert InvalidAgent();
        AgentPolicy storage p = agentPolicies[agent];
        if (p.pruned) revert AgentAlreadyPruned(agent);
        p.authorized = true;
        p.guardianOverride = guardianOverride;
        p.maxSwapAmount = maxSwapAmount;
        p.dailyLimit = dailyLimit;
        p.ensNode = ensNode;
        emit AgentPolicyUpdated(agent, ensNode, maxSwapAmount, dailyLimit);
    }

    function pruneAgent(address agent) external onlyOwner {
        AgentPolicy storage p = agentPolicies[agent];
        p.authorized = false;
        p.pruned = true;
        emit AgentPruned(agent, p.ensNode);
    }

    function setBreakerParams(int24 maxTickDelta, uint64 windowSec) external onlyOwner {
        _setBreakerParams(maxTickDelta, windowSec);
    }

    /// @notice Escape hatch: re-anchor the pool's volatility window to the current tick (e.g. after a real price move).
    function resetVolatilityAnchor(PoolKey calldata key) external onlyOwner {
        PoolId poolId = key.toId();
        (, int24 tick,,) = poolManager.getSlot0(poolId);
        lastTick[poolId] = tick;
        lastTickTimestamp[poolId] = uint64(block.timestamp);
        emit VolatilityAnchorReset(poolId, tick);
    }

    /// @dev Renouncing would make pruning/revoking impossible forever.
    function renounceOwnership() public override onlyOwner {
        revert RenounceDisabled();
    }

    function isAuthorized(address agent) external view returns (bool) {
        return agentPolicies[agent].authorized;
    }

    /// @notice Lets an agent revoke a signed-but-unused authorization (e.g. a leaked hookData) by burning its nonce.
    function cancelNonce(uint256 nonce) external {
        usedNonces[msg.sender][nonce] = true;
        emit NonceCancelled(msg.sender, nonce);
    }

    // ---------------------------------------------------------------- hooks

    function _beforeSwap(address sender, PoolKey calldata key, SwapParams calldata params, bytes calldata hookData)
        internal
        override
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        if (!trustedRouters[sender]) revert UntrustedRouter(sender);

        // Exact-output (amountSpecified > 0) would make the cap apply to the output token, so it is rejected.
        int256 spec = params.amountSpecified;
        if (spec > 0) revert ExactOutputNotSupported();

        PoolId poolId = key.toId();
        address agent = _verifyAgent(sender, poolId, params, hookData);
        AgentPolicy storage p = agentPolicies[agent];
        if (!p.authorized) revert AgentNotAuthorized(agent);

        uint256 amt = uint256(-spec);
        if (amt > p.maxSwapAmount) revert AgentCapExceeded(agent, amt, p.maxSwapAmount);

        uint128 spent = p.dailySpent;
        if (block.timestamp >= uint256(p.windowStart) + DAILY_WINDOW) {
            spent = 0;
            p.windowStart = uint64(block.timestamp);
        }
        uint256 projected = uint256(spent) + amt;
        if (projected > p.dailyLimit) revert DailyLimitExceeded(agent, projected, p.dailyLimit);
        p.dailySpent = uint128(projected);

        // Open a new volatility window if none is running; afterSwap enforces against its anchor.
        // An expired window is re-based only if the price is still within the limit of the old anchor,
        // so sustained drift cannot walk the baseline (owner can call resetVolatilityAnchor).
        uint64 ts = lastTickTimestamp[poolId];
        if (ts == 0 || block.timestamp - ts > volatilityWindowSec) {
            (, int24 tick,,) = poolManager.getSlot0(poolId);
            int24 drift = tick - lastTick[poolId];
            if (ts == 0 || (drift < 0 ? -drift : drift) <= maxTickDeltaPerWindow) {
                lastTick[poolId] = tick;
                lastTickTimestamp[poolId] = uint64(block.timestamp);
            }
        }

        emit AgentSwapAllowed(agent, poolId, amt);
        return (BaseHook.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
    }

    function _afterSwap(
        address,
        PoolKey calldata key,
        SwapParams calldata params,
        BalanceDelta swapDelta,
        bytes calldata hookData
    )
        internal
        override
        returns (bytes4, int128)
    {
        PoolId poolId = key.toId();
        (, int24 tick,,) = poolManager.getSlot0(poolId);

        int24 delta = tick - lastTick[poolId];
        int24 absDelta = delta < 0 ? -delta : delta;
        // The agent was authenticated by its signature in beforeSwap of this same swap, so it is only decoded here.
        (address agent,,,) = abi.decode(hookData, (address, uint256, uint256, bytes));
        if (absDelta > maxTickDeltaPerWindow && !agentPolicies[agent].guardianOverride) {
            revert VolatilityCircuitBreakerActive(delta, maxTickDeltaPerWindow);
        }

        // beforeSwap reserved the signed amount; give back the part of the input that was not filled.
        // Same tx as the charge, so the daily window cannot have rolled over in between.
        int128 filled = params.zeroForOne ? swapDelta.amount0() : swapDelta.amount1();
        uint256 used = filled < 0 ? uint256(uint128(-filled)) : 0;
        uint256 reserved = uint256(-params.amountSpecified);
        if (reserved > used) {
            AgentPolicy storage p = agentPolicies[agent];
            uint256 refund = reserved - used;
            p.dailySpent = refund >= p.dailySpent ? 0 : p.dailySpent - uint128(refund);
        }
        return (BaseHook.afterSwap.selector, 0);
    }

    function _verifyAgent(address router, PoolId poolId, SwapParams calldata params, bytes calldata hookData)
        internal
        returns (address agent)
    {
        uint256 deadline;
        uint256 nonce;
        bytes memory signature;
        (agent, deadline, nonce, signature) = abi.decode(hookData, (address, uint256, uint256, bytes));
        if (block.timestamp > deadline) revert SignatureExpired(deadline);
        if (deadline > block.timestamp + MAX_SIGNATURE_VALIDITY) revert DeadlineTooFar();

        bytes32 digest = _hashTypedDataV4(
            keccak256(
                abi.encode(
                    SWAP_AUTH_TYPEHASH,
                    agent,
                    router,
                    PoolId.unwrap(poolId),
                    params.zeroForOne,
                    params.amountSpecified,
                    params.sqrtPriceLimitX96,
                    nonce,
                    deadline
                )
            )
        );
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, signature);
        if (err != ECDSA.RecoverError.NoError || signer != agent) revert InvalidSignature();

        if (usedNonces[agent][nonce]) revert NonceUsed(agent, nonce);
        usedNonces[agent][nonce] = true;
    }

    function _setBreakerParams(int24 maxTickDelta, uint64 windowSec) internal {
        if (maxTickDelta < 1 || maxTickDelta > 10000 || windowSec < 1 || windowSec > 1 days) {
            revert InvalidBreakerParams();
        }
        maxTickDeltaPerWindow = maxTickDelta;
        volatilityWindowSec = windowSec;
        emit BreakerParamsUpdated(maxTickDelta, windowSec);
    }
}
