// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IPrincipalVerifier} from "./Reputation.sol";

interface IWorldIdV4Verifier {
    function verify(
        uint256 nullifier,
        uint256 action,
        uint64 rpId,
        uint256 nonce,
        uint256 signalHash,
        uint64 expiresAtMin,
        uint64 issuerSchemaId,
        uint256 credentialGenesisIssuedAtMin,
        uint256[5] calldata zeroKnowledgeProof
    ) external view;
}

contract WorldIdVerifierAdapter is IPrincipalVerifier {
    IWorldIdV4Verifier public immutable verifier;
    uint256 public immutable action;
    uint64 public immutable rpId;
    address public immutable owner;
    address public reputation;

    mapping(uint256 => bool) public nullifierUsed;

    event ReputationBound(address indexed reputation);
    event WorldIdVerified(address indexed agent, bytes32 indexed principalId, uint256 nullifier);

    error NotOwner();
    error ReputationAlreadyBound();
    error NotReputation();
    error InvalidProofContext();
    error NullifierUsed();

    constructor(IWorldIdV4Verifier _verifier, uint256 _action, uint64 _rpId) {
        verifier = _verifier;
        action = _action;
        rpId = _rpId;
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
        returns (bool)
    {
        if (msg.sender != reputation) revert NotReputation();

        (
            uint256 nullifier,
            uint256 proofAction,
            uint64 proofRpId,
            uint256 nonce,
            uint256 signalHash,
            uint64 expiresAtMin,
            uint64 issuerSchemaId,
            uint256 credentialGenesisIssuedAtMin,
            uint256[5] memory proof
        ) = abi.decode(
            encodedProof,
            (uint256, uint256, uint64, uint256, uint256, uint64, uint64, uint256, uint256[5])
        );

        if (
            proofAction != action || proofRpId != rpId
                || signalHash != expectedSignalHash(agent, principalId)
                || expiresAtMin < block.timestamp / 60
        ) {
            return false;
        }
        if (nullifierUsed[nullifier]) revert NullifierUsed();

        try verifier.verify(
            nullifier,
            proofAction,
            proofRpId,
            nonce,
            signalHash,
            expiresAtMin,
            issuerSchemaId,
            credentialGenesisIssuedAtMin,
            proof
        ) {
            nullifierUsed[nullifier] = true;
            emit WorldIdVerified(agent, principalId, nullifier);
            return true;
        } catch {
            return false;
        }
    }

    function expectedSignalHash(address agent, bytes32 principalId) public pure returns (uint256) {
        return uint256(keccak256(abi.encodePacked(agent, principalId))) >> 8;
    }
}
