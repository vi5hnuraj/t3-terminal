// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Reputation} from "../src/Reputation.sol";
import {WorldIdVerifierAdapter} from "../src/WorldIdVerifierAdapter.sol";
import {TestBase} from "./TestBase.sol";
import {MockWorldIdV4Verifier} from "./mocks/MockWorldIdV4Verifier.sol";

contract WorldIdVerifierAdapterTest is TestBase {
    uint256 internal constant ACTION = uint256(keccak256("t3-terminal-register-agent"));
    uint64 internal constant RP_ID = 42;

    address internal agent = address(0xA11CE);
    bytes32 internal principalId = keccak256("seller-principal");

    MockWorldIdV4Verifier internal worldId;
    WorldIdVerifierAdapter internal adapter;
    Reputation internal rep;

    function setUp() public {
        worldId = new MockWorldIdV4Verifier();
        adapter = new WorldIdVerifierAdapter(worldId, ACTION, RP_ID);
        rep = new Reputation(adapter);
        adapter.bindReputation(address(rep));
    }

    function testRegistersAgentWithBoundWorldIdProof() public {
        bytes memory proof = _proof(123);

        vm.prank(agent);
        rep.registerAgent(agent, principalId, proof);

        assertEq(uint256(rep.principalOf(agent)), uint256(principalId), "principal");
        assertTrue(adapter.nullifierUsed(123), "nullifier used");
    }

    function testRejectsProofWithWrongSignal() public {
        bytes memory proof = _proofWithSignal(123, 999);

        vm.prank(agent);
        vm.expectRevert(Reputation.InvalidProof.selector);
        rep.registerAgent(agent, principalId, proof);
    }

    function testRejectsReusedNullifier() public {
        bytes memory proof = _proof(123);

        vm.prank(agent);
        rep.registerAgent(agent, principalId, proof);

        vm.prank(agent);
        vm.expectRevert(WorldIdVerifierAdapter.NullifierUsed.selector);
        rep.registerAgent(agent, principalId, proof);
    }

    function testRejectsVerifierFailure() public {
        worldId.setValid(false);
        bytes memory proof = _proof(123);

        vm.prank(agent);
        vm.expectRevert(Reputation.InvalidProof.selector);
        rep.registerAgent(agent, principalId, proof);
    }

    function _proof(uint256 nullifier) internal view returns (bytes memory) {
        return _proofWithSignal(nullifier, adapter.expectedSignalHash(agent, principalId));
    }

    function _proofWithSignal(uint256 nullifier, uint256 signalHash)
        internal
        view
        returns (bytes memory)
    {
        uint256[5] memory proof = [uint256(1), uint256(2), uint256(3), uint256(4), uint256(5)];
        return abi.encode(
            nullifier,
            ACTION,
            RP_ID,
            uint256(9),
            signalHash,
            uint64(block.timestamp / 60 + 60),
            uint64(7),
            uint256(0),
            proof
        );
    }
}
