// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IPrincipalVerifier} from "./Reputation.sol";

contract WalletPrincipalVerifier is IPrincipalVerifier {
    uint256 private constant SECP256K1_HALF_ORDER =
        0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    address public immutable owner;
    address public reputation;

    event ReputationBound(address indexed reputation);

    error NotOwner();
    error ReputationAlreadyBound();
    error NotReputation();

    constructor() {
        owner = msg.sender;
    }

    function bindReputation(address _reputation) external {
        if (msg.sender != owner) revert NotOwner();
        if (reputation != address(0)) revert ReputationAlreadyBound();

        reputation = _reputation;
        emit ReputationBound(_reputation);
    }

    function verifyPrincipal(address agent, bytes32 principalId, bytes calldata encodedProof)
        external
        view
        returns (bool)
    {
        if (msg.sender != reputation) revert NotReputation();

        (address sponsor, bytes memory signature) = abi.decode(encodedProof, (address, bytes));
        if (principalId != principalIdFor(sponsor)) return false;

        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19Ethereum Signed Message:\n32", registrationHash(agent, principalId)
            )
        );
        return _recover(digest, signature) == sponsor;
    }

    function principalIdFor(address sponsor) public pure returns (bytes32) {
        return keccak256(abi.encodePacked(sponsor));
    }

    function registrationHash(address agent, bytes32 principalId) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                "T3_TERMINAL_PRINCIPAL_REGISTRATION", block.chainid, reputation, agent, principalId
            )
        );
    }

    function _recover(bytes32 digest, bytes memory signature) private pure returns (address) {
        if (signature.length != 65) return address(0);

        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(signature, 32))
            s := mload(add(signature, 64))
            v := byte(0, mload(add(signature, 96)))
        }
        if (uint256(s) > SECP256K1_HALF_ORDER || (v != 27 && v != 28)) return address(0);
        return ecrecover(digest, v, r, s);
    }
}
