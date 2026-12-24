// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {T3TerminalEscrow} from "../src/T3TerminalEscrow.sol";
import {IReputation} from "../src/interfaces/IReputation.sol";
import {IERC3009} from "../src/interfaces/IERC3009.sol";
import {IPrincipalVerifier, Reputation} from "../src/Reputation.sol";
import {IT3TerminalEscrow, Verifier} from "../src/Verifier.sol";
import {WalletPrincipalVerifier} from "../src/WalletPrincipalVerifier.sol";

interface IPrincipalVerifierBinder {
    function bindReputation(address reputation) external;
}

interface Vm {
    function envAddress(string calldata key) external view returns (address);
    function envOr(string calldata key, address defaultValue) external view returns (address);
    function envUint(string calldata key) external view returns (uint256);
    function startBroadcast(uint256 privateKey) external;
    function stopBroadcast() external;
}

contract Deploy {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    event Deployed(address escrow, address reputation, address verifier, address principalVerifier);

    function run() external returns (T3TerminalEscrow escrow, Reputation rep, Verifier verifier) {
        uint256 deployerKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        IERC3009 token = IERC3009(vm.envAddress("ARC_USDC_ADDRESS"));
        address forwarder = vm.envAddress("CRE_FORWARDER_ADDRESS");
        address workflowOwner = vm.envAddress("CRE_WORKFLOW_OWNER_ADDRESS");
        address configuredPrincipalVerifier = vm.envOr("PRINCIPAL_VERIFIER_ADDRESS", address(0));

        vm.startBroadcast(deployerKey);
        IPrincipalVerifier principalVerifier = configuredPrincipalVerifier == address(0)
            ? IPrincipalVerifier(address(new WalletPrincipalVerifier()))
            : IPrincipalVerifier(configuredPrincipalVerifier);
        rep = new Reputation(principalVerifier);
        verifier = new Verifier(forwarder, workflowOwner);
        escrow = new T3TerminalEscrow(token, address(verifier), IReputation(address(rep)));
        rep.bindEscrow(address(escrow));
        try IPrincipalVerifierBinder(address(principalVerifier)).bindReputation(address(rep)) {}
            catch {}
        verifier.bindEscrow(IT3TerminalEscrow(address(escrow)));
        emit Deployed(address(escrow), address(rep), address(verifier), address(principalVerifier));
        vm.stopBroadcast();
    }
}
