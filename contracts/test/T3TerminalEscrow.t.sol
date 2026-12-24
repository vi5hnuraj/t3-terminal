// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {T3TerminalEscrow} from "../src/T3TerminalEscrow.sol";
import {IReputation} from "../src/interfaces/IReputation.sol";
import {IERC3009} from "../src/interfaces/IERC3009.sol";
import {Reputation} from "../src/Reputation.sol";
import {IT3TerminalEscrow, IReceiver, Verifier} from "../src/Verifier.sol";
import {TestBase} from "./TestBase.sol";
import {MockUSDC} from "./mocks/MockUSDC.sol";
import {MockWorldIdVerifier} from "./mocks/MockWorldIdVerifier.sol";

contract T3TerminalEscrowTest is TestBase {
    uint128 internal constant AMOUNT = 25_000_000;
    uint64 internal constant WINDOW = 1 hours;

    address internal buyer = address(0xB0B);
    address internal seller = address(0xA11CE);
    address internal forwarder = address(0xF04A4D);
    address internal workflowOwner = address(0xC1A0);
    address internal attacker = address(0xBAD);

    bytes32 internal buyerPrincipal = keccak256("buyer-principal");
    bytes32 internal sellerPrincipal = keccak256("seller-principal");
    bytes32 internal specHash = keccak256("fresh csv with ten nyc price rows");
    bytes32 internal goodResponseHash = keccak256("csv rows");
    bytes32 internal badResponseHash = keccak256("junk");

    MockUSDC internal token;
    MockWorldIdVerifier internal worldId;
    Reputation internal rep;
    Verifier internal verifier;
    T3TerminalEscrow internal escrow;

    function setUp() public {
        token = new MockUSDC();
        worldId = new MockWorldIdVerifier();
        rep = new Reputation(worldId);
        verifier = new Verifier(forwarder, workflowOwner);
        escrow = new T3TerminalEscrow(
            IERC3009(address(token)), address(verifier), IReputation(address(rep))
        );

        rep.bindEscrow(address(escrow));
        verifier.bindEscrow(IT3TerminalEscrow(address(escrow)));

        token.mint(buyer, 1_000_000_000);

        vm.prank(buyer);
        rep.registerAgent(buyer, buyerPrincipal, hex"01");
        vm.prank(seller);
        rep.registerAgent(seller, sellerPrincipal, hex"02");
    }

    function testHappyPathEarlyReleasePaysSellerAndRecordsBothSides() public {
        bytes32 id = _open("happy");

        vm.prank(seller);
        escrow.markDelivered(id, goodResponseHash);

        vm.prank(buyer);
        escrow.release(id);

        assertEq(token.balanceOf(seller), AMOUNT, "seller paid");
        assertEq(token.balanceOf(address(escrow)), 0, "escrow empty");
        _assertStatus(id, T3TerminalEscrow.Status.Released);
        _assertRep(seller, 1, 0, AMOUNT);
        _assertRep(buyer, 1, 0, AMOUNT);
        _assertPrincipalRep(sellerPrincipal, 1, 0, AMOUNT);
        _assertPrincipalRep(buyerPrincipal, 1, 0, AMOUNT);
    }

    function testAnyoneCanReleaseOnlyAfterWindow() public {
        bytes32 id = _open("timed-release");

        vm.prank(attacker);
        vm.expectRevert(T3TerminalEscrow.WindowOpen.selector);
        escrow.release(id);

        vm.warp(block.timestamp + WINDOW);
        vm.prank(attacker);
        escrow.release(id);

        assertEq(token.balanceOf(seller), AMOUNT, "seller paid");
        _assertStatus(id, T3TerminalEscrow.Status.Released);
    }

    function testDisputeUpheldClawsBackBuyerAndRecordsSellerLoss() public {
        bytes32 id = _open("bad-delivery");

        vm.prank(seller);
        escrow.markDelivered(id, badResponseHash);
        vm.prank(buyer);
        escrow.dispute(id);

        vm.prank(forwarder);
        verifier.onReport(_metadata(workflowOwner), abi.encode(id, false, hex"feedface"));

        assertEq(token.balanceOf(buyer), 1_000_000_000, "buyer refunded");
        assertEq(token.balanceOf(seller), 0, "seller unpaid");
        _assertStatus(id, T3TerminalEscrow.Status.Refunded);
        _assertRep(seller, 0, 1, AMOUNT);
        _assertRep(buyer, 1, 0, AMOUNT);
        _assertPrincipalRep(sellerPrincipal, 0, 1, AMOUNT);
        _assertPrincipalRep(buyerPrincipal, 1, 0, AMOUNT);
    }

    function testDisputeRejectedPaysSellerAndRecordsBuyerLoss() public {
        bytes32 id = _open("acceptable-delivery");

        vm.prank(seller);
        escrow.markDelivered(id, goodResponseHash);
        vm.prank(buyer);
        escrow.dispute(id);

        vm.prank(forwarder);
        verifier.onReport(_metadata(workflowOwner), abi.encode(id, true, hex"c0ffee"));

        assertEq(token.balanceOf(seller), AMOUNT, "seller paid");
        _assertStatus(id, T3TerminalEscrow.Status.Released);
        _assertRep(seller, 1, 0, AMOUNT);
        _assertRep(buyer, 0, 1, AMOUNT);
    }

    function testForwarderReportResolvesDispute() public {
        bytes32 id = _open("cre-report");

        vm.prank(seller);
        escrow.markDelivered(id, badResponseHash);
        vm.prank(buyer);
        escrow.dispute(id);

        vm.prank(forwarder);
        verifier.onReport(_metadata(workflowOwner), abi.encode(id, false, hex"feedface"));

        _assertStatus(id, T3TerminalEscrow.Status.Refunded);
        _assertRep(seller, 0, 1, AMOUNT);
        assertTrue(verifier.supportsInterface(type(IReceiver).interfaceId), "receiver interface");
    }

    function testNonForwarderCannotSubmitCreReport() public {
        bytes32 id = _open("forged-cre-report");

        vm.prank(buyer);
        escrow.dispute(id);
        vm.prank(attacker);
        vm.expectRevert(Verifier.NotForwarder.selector);
        verifier.onReport(hex"", abi.encode(id, false, hex"feedface"));

        _assertStatus(id, T3TerminalEscrow.Status.Disputed);
    }

    function testWrongWorkflowOwnerCannotSubmitCreReport() public {
        bytes32 id = _open("wrong-cre-owner");

        vm.prank(buyer);
        escrow.dispute(id);
        vm.prank(forwarder);
        vm.expectRevert(
            abi.encodeWithSelector(Verifier.InvalidWorkflowOwner.selector, attacker, workflowOwner)
        );
        verifier.onReport(_metadata(attacker), abi.encode(id, false, hex"feedface"));

        _assertStatus(id, T3TerminalEscrow.Status.Disputed);
    }

    function testVerifierHasNoDirectReporterBypass() public {
        (bool ok,) = address(verifier)
            .call(
                abi.encodeWithSignature(
                    "submitReport(bytes32,bool,bytes)", keccak256("bypass"), false, hex"feedface"
                )
            );

        assertFalse(ok, "direct reporter selector absent");
    }

    function testPrincipalInheritanceViaStartingTrust() public {
        bytes32 id = _open("principal-score");

        vm.prank(buyer);
        escrow.release(id);

        address nextAgent = address(0xBEEF);
        vm.prank(nextAgent);
        rep.registerAgent(nextAgent, buyerPrincipal, hex"03");

        assertTrue(
            rep.startingTrust(nextAgent) > rep.startingTrust(attacker), "principal boosts trust"
        );
        assertEq(
            rep.startingTrust(nextAgent),
            rep.startingTrust(buyer),
            "same principal inherits same starting trust"
        );
    }

    function testNonVerifierAndNonBuyerCannotMoveHeldFunds() public {
        bytes32 id = _open("held-safety");

        vm.prank(attacker);
        vm.expectRevert(T3TerminalEscrow.NotVerifier.selector);
        escrow.resolve(id, false);

        vm.prank(attacker);
        vm.expectRevert(T3TerminalEscrow.NotBuyer.selector);
        escrow.dispute(id);

        vm.prank(attacker);
        vm.expectRevert(T3TerminalEscrow.WindowOpen.selector);
        escrow.release(id);

        assertEq(token.balanceOf(address(escrow)), AMOUNT, "funds still held");
        assertEq(token.balanceOf(buyer), 1_000_000_000 - AMOUNT, "buyer debited once");
        assertEq(token.balanceOf(seller), 0, "seller unpaid");
    }

    function testNoAdminDrainSelector() public {
        bytes32 id = _open("no-drain");

        (bool ok,) = address(escrow)
            .call(abi.encodeWithSignature("drain(address,uint256)", attacker, AMOUNT));

        assertFalse(ok, "drain selector absent");
        assertEq(token.balanceOf(address(escrow)), AMOUNT, "funds still held");
        _assertStatus(id, T3TerminalEscrow.Status.Held);
    }

    function testOpenRejectsMismatchedAuthorizationNonce() public {
        bytes32 id = keccak256("mismatched-id");

        vm.expectRevert(T3TerminalEscrow.InvalidAuthorization.selector);
        escrow.open(
            T3TerminalEscrow.OpenRequest({
                id: id,
                salt: keccak256("mismatched-id-salt"),
                seller: seller,
                amount: AMOUNT,
                window: WINDOW,
                specHash: specHash,
                buyer: buyer,
                validAfter: block.timestamp - 1,
                validBefore: block.timestamp + 1 days,
                nonce: keccak256("different-nonce"),
                v: 27,
                r: bytes32(0),
                s: bytes32(0)
            })
        );

        assertEq(token.balanceOf(address(escrow)), 0, "escrow remains empty");
        assertEq(token.balanceOf(buyer), 1_000_000_000, "buyer not debited");
    }

    function testOpenRejectsAlteredSignedDealTerms() public {
        bytes32 salt = keccak256("bound-deal-salt");
        uint256 validAfter = block.timestamp - 1;
        uint256 validBefore = block.timestamp + 1 days;
        bytes32 id = escrow.computeDealId(
            buyer, seller, AMOUNT, WINDOW, specHash, validAfter, validBefore, salt
        );

        vm.expectRevert(T3TerminalEscrow.InvalidAuthorization.selector);
        escrow.open(
            T3TerminalEscrow.OpenRequest({
                id: id,
                salt: salt,
                seller: attacker,
                amount: AMOUNT,
                window: WINDOW,
                specHash: specHash,
                buyer: buyer,
                validAfter: validAfter,
                validBefore: validBefore,
                nonce: id,
                v: 27,
                r: bytes32(0),
                s: bytes32(0)
            })
        );

        assertEq(token.balanceOf(address(escrow)), 0, "escrow remains empty");
        assertEq(token.balanceOf(buyer), 1_000_000_000, "buyer not debited");
    }

    function _open(string memory salt) internal returns (bytes32 id) {
        bytes32 dealSalt = keccak256(bytes(salt));
        uint256 validAfter = block.timestamp - 1;
        uint256 validBefore = block.timestamp + 1 days;
        id = escrow.computeDealId(
            buyer, seller, AMOUNT, WINDOW, specHash, validAfter, validBefore, dealSalt
        );
        escrow.open(
            T3TerminalEscrow.OpenRequest({
                id: id,
                salt: dealSalt,
                seller: seller,
                amount: AMOUNT,
                window: WINDOW,
                specHash: specHash,
                buyer: buyer,
                validAfter: validAfter,
                validBefore: validBefore,
                nonce: id,
                v: 27,
                r: bytes32(0),
                s: bytes32(0)
            })
        );
    }

    function _metadata(address author) internal pure returns (bytes memory) {
        return abi.encodePacked(keccak256("workflow-id"), bytes10("t3terminal"), author);
    }

    function _assertStatus(bytes32 id, T3TerminalEscrow.Status expected) internal view {
        (,,,,,, T3TerminalEscrow.Status status) = escrow.deals(id);
        assertEq(uint256(status), uint256(expected), "status");
    }

    function _assertRep(address agent, uint64 won, uint64 lost, uint128 volume) internal view {
        (uint64 actualWon, uint64 actualLost, uint128 actualVolume) = rep.agentRep(agent);
        assertEq(actualWon, won, "agent won");
        assertEq(actualLost, lost, "agent lost");
        assertEq(actualVolume, volume, "agent volume");
    }

    function _assertPrincipalRep(bytes32 principal, uint64 won, uint64 lost, uint128 volume)
        internal
        view
    {
        (uint64 actualWon, uint64 actualLost, uint128 actualVolume) = rep.principalRep(principal);
        assertEq(actualWon, won, "principal won");
        assertEq(actualLost, lost, "principal lost");
        assertEq(actualVolume, volume, "principal volume");
    }
}
