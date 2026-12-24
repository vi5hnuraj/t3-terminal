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
    function addr(uint256 privateKey) external returns (address);
    function envUint(string calldata key) external view returns (uint256);
    function startBroadcast(uint256 privateKey) external;
    function stopBroadcast() external;
}

contract LocalNetwork {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    event LocalDeployed(
        address token,
        address escrow,
        address reputation,
        address verifier,
        address buyer,
        address seller,
        address reporter
    );

    function run()
        external
        returns (MockUSDC token, T3TerminalEscrow escrow, Reputation rep, Verifier verifier)
    {
        uint256 deployerKey = vm.envUint("LOCAL_DEPLOYER_PRIVATE_KEY");
        uint256 buyerKey = vm.envUint("LOCAL_BUYER_PRIVATE_KEY");
        uint256 sellerKey = vm.envUint("LOCAL_SELLER_PRIVATE_KEY");
        uint256 reporterKey = vm.envUint("LOCAL_REPORTER_PRIVATE_KEY");
        address buyer = vm.addr(buyerKey);
        address seller = vm.addr(sellerKey);
        address reporter = vm.addr(reporterKey);

        vm.startBroadcast(deployerKey);
        token = new MockUSDC();
        MockWorldIdVerifier worldId = new MockWorldIdVerifier();
        rep = new Reputation(worldId);
        verifier = new Verifier(reporter, reporter);
        escrow = new T3TerminalEscrow(
            IERC3009(address(token)), address(verifier), IReputation(address(rep))
        );
        rep.bindEscrow(address(escrow));
        verifier.bindEscrow(IT3TerminalEscrow(address(escrow)));
        token.mint(buyer, 2_000_000_000);
        vm.stopBroadcast();

        vm.startBroadcast(buyerKey);
        rep.registerAgent(buyer, keccak256("buyer-principal"), hex"01");
        vm.stopBroadcast();

        vm.startBroadcast(sellerKey);
        rep.registerAgent(seller, keccak256("seller-principal"), hex"02");
        vm.stopBroadcast();

        emit LocalDeployed(
            address(token),
            address(escrow),
            address(rep),
            address(verifier),
            buyer,
            seller,
            reporter
        );
    }
}
