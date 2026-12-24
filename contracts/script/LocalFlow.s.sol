// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {T3TerminalEscrow} from "../src/T3TerminalEscrow.sol";
import {IReputation} from "../src/interfaces/IReputation.sol";
import {IERC3009} from "../src/interfaces/IERC3009.sol";
import {Reputation} from "../src/Reputation.sol";
import {IT3TerminalEscrow, Verifier} from "../src/Verifier.sol";
import {MockUSDC} from "../test/mocks/MockUSDC.sol";
import {MockWorldIdVerifier} from "../test/mocks/MockWorldIdVerifier.sol";

interface Vm {
    function prank(address sender) external;
}

contract LocalFlow {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address internal constant BUYER = address(0xB0B);
    address internal constant SELLER = address(0xA11CE);
    address internal constant REPORTER = address(0xC0FFEE);
    uint128 internal constant AMOUNT = 25_000_000;
    uint64 internal constant WINDOW = 1 hours;

    event FlowStatus(
        bytes32 indexed happyId, bytes32 indexed badId, uint8 happyStatus, uint8 badStatus
    );
    event FlowBalances(uint256 buyerBalance, uint256 sellerBalance, uint256 escrowBalance);
    event FlowReputation(uint64 sellerWon, uint64 sellerLost, uint64 buyerWon, uint64 buyerLost);

    function run() external {
        MockUSDC token = new MockUSDC();
        MockWorldIdVerifier worldId = new MockWorldIdVerifier();
        Reputation rep = new Reputation(worldId);
        Verifier verifier = new Verifier(REPORTER, REPORTER);
        T3TerminalEscrow escrow = new T3TerminalEscrow(
            IERC3009(address(token)), address(verifier), IReputation(address(rep))
        );

        rep.bindEscrow(address(escrow));
        verifier.bindEscrow(IT3TerminalEscrow(address(escrow)));
        token.mint(BUYER, 1_000_000_000);

        vm.prank(BUYER);
        rep.registerAgent(BUYER, keccak256("buyer-principal"), hex"01");
        vm.prank(SELLER);
        rep.registerAgent(SELLER, keccak256("seller-principal"), hex"02");

        bytes32 happyId = _open(escrow, "happy");
        vm.prank(SELLER);
        escrow.markDelivered(happyId, keccak256("csv rows"));
        vm.prank(BUYER);
        escrow.release(happyId);

        bytes32 badId = _open(escrow, "bad");
        vm.prank(SELLER);
        escrow.markDelivered(badId, keccak256("junk"));
        vm.prank(BUYER);
        escrow.dispute(badId);
        vm.prank(REPORTER);
        verifier.onReport(_metadata(REPORTER), abi.encode(badId, false, hex"feedface"));

        (,,,,,, T3TerminalEscrow.Status happyStatus) = escrow.deals(happyId);
        (,,,,,, T3TerminalEscrow.Status badStatus) = escrow.deals(badId);
        (uint64 sellerWon, uint64 sellerLost,) = rep.agentRep(SELLER);
        (uint64 buyerWon, uint64 buyerLost,) = rep.agentRep(BUYER);

        emit FlowStatus(happyId, badId, uint8(happyStatus), uint8(badStatus));
        emit FlowBalances(
            token.balanceOf(BUYER), token.balanceOf(SELLER), token.balanceOf(address(escrow))
        );
        emit FlowReputation(sellerWon, sellerLost, buyerWon, buyerLost);
    }

    function _open(T3TerminalEscrow escrow, string memory salt) internal returns (bytes32 id) {
        bytes32 dealSalt = keccak256(bytes(salt));
        uint256 validAfter = block.timestamp - 1;
        uint256 validBefore = block.timestamp + 1 days;
        bytes32 specHash = keccak256("fresh csv with ten nyc price rows");
        id = escrow.computeDealId(
            BUYER, SELLER, AMOUNT, WINDOW, specHash, validAfter, validBefore, dealSalt
        );
        escrow.open(
            T3TerminalEscrow.OpenRequest({
                id: id,
                salt: dealSalt,
                seller: SELLER,
                amount: AMOUNT,
                window: WINDOW,
                specHash: specHash,
                buyer: BUYER,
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
        return abi.encodePacked(keccak256("local-workflow"), bytes10("t3terminal"), author);
    }
}
