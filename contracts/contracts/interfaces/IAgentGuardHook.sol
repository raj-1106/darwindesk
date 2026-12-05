// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

interface IAgentGuardHook {
    function isAuthorized(address agent) external view returns (bool);
    function setTrustedRouter(address router, bool allowed) external;
    function setAgentPolicy(address agent, bytes32 ensNode, uint128 maxSwapAmount, uint128 dailyLimit, bool guardianOverride) external;
    function pruneAgent(address agent) external;
}
