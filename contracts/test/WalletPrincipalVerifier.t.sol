// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Reputation} from "../src/Reputation.sol";
import {WalletPrincipalVerifier} from "../src/WalletPrincipalVerifier.sol";
import {TestBase} from "./TestBase.sol";

contract WalletPrincipalVerifierTest is TestBase {
    uint256 internal constant SPONSOR_KEY = 0xA11CE;
    uint256 internal constant OTHER_KEY = 0xB0B;

    address internal agent = address(0xCAFE);
    address internal sponsor;
    WalletPrincipalVerifier internal verifier;
    Reputation internal rep;

    function setUp() public {
        sponsor = vm.addr(SPONSOR_KEY);
        verifier = new WalletPrincipalVerifier();
        rep = new Reputation(verifier);
        verifier.bindReputation(address(rep));
    }

    function testRegistersAgentWithSponsorSignature() public {
        bytes32 principalId = verifier.principalIdFor(sponsor);
        bytes memory proof = _proof(SPONSOR_KEY, principalId);

        vm.prank(agent);
        rep.registerAgent(agent, principalId, proof);

        assertEq(uint256(rep.principalOf(agent)), uint256(principalId), "principal");
    }

    function testPrincipalReputationIsSharedAcrossAuthorizedAgents() public {
        bytes32 principalId = verifier.principalIdFor(sponsor);
        address nextAgent = address(0xBEEF);
        bytes memory firstProof = _proof(SPONSOR_KEY, principalId);
        bytes memory nextProof = _proofFor(SPONSOR_KEY, nextAgent, principalId);

        vm.prank(agent);
        rep.registerAgent(agent, principalId, firstProof);
        vm.prank(nextAgent);
        rep.registerAgent(nextAgent, principalId, nextProof);

        assertEq(uint256(rep.principalOf(nextAgent)), uint256(principalId), "shared principal");
    }

    function testRejectsSignatureFromWrongSponsor() public {
        bytes32 principalId = verifier.principalIdFor(sponsor);
        bytes memory proof = _proof(OTHER_KEY, principalId);

        vm.prank(agent);
        vm.expectRevert(Reputation.InvalidProof.selector);
        rep.registerAgent(agent, principalId, proof);
    }

    function testRejectsPrincipalIdThatDoesNotMatchSponsor() public {
        bytes32 principalId = keccak256("forged-principal");
        bytes memory proof = _proof(SPONSOR_KEY, principalId);

        vm.prank(agent);
        vm.expectRevert(Reputation.InvalidProof.selector);
        rep.registerAgent(agent, principalId, proof);
    }

    function _proof(uint256 sponsorKey, bytes32 principalId) internal returns (bytes memory) {
        return _proofFor(sponsorKey, agent, principalId);
    }

    function _proofFor(uint256 sponsorKey, address targetAgent, bytes32 principalId)
        internal
        returns (bytes memory)
    {
        bytes32 hash = verifier.registrationHash(targetAgent, principalId);
        bytes32 digest = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", hash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(sponsorKey, digest);
        return abi.encode(vm.addr(sponsorKey), abi.encodePacked(r, s, v));
    }
}
