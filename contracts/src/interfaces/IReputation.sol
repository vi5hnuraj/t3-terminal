// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IReputation {
    function record(address agent, bool won, uint128 amount) external;
    function startingTrust(address agent) external view returns (uint256);
}
