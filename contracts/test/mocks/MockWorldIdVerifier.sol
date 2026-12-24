// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IPrincipalVerifier} from "../../src/Reputation.sol";

contract MockWorldIdVerifier is IPrincipalVerifier {
    bool public valid = true;

    function setValid(bool _valid) external {
        valid = _valid;
    }

    function verifyPrincipal(address, bytes32, bytes calldata) external view returns (bool) {
        return valid;
    }
}
