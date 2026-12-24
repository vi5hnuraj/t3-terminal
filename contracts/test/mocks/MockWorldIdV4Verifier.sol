// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IWorldIdV4Verifier} from "../../src/WorldIdVerifierAdapter.sol";

contract MockWorldIdV4Verifier is IWorldIdV4Verifier {
    bool public valid = true;
    uint256 public calls;

    error InvalidWorldIdProof();

    function setValid(bool _valid) external {
        valid = _valid;
    }

    function verify(
        uint256,
        uint256,
        uint64,
        uint256,
        uint256,
        uint64,
        uint64,
        uint256,
        uint256[5] calldata
    ) external view {
        if (!valid) revert InvalidWorldIdProof();
    }
}
