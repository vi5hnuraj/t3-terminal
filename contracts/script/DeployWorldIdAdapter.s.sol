// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IWorldIdV4Verifier, WorldIdVerifierAdapter} from "../src/WorldIdVerifierAdapter.sol";

interface Vm {
    function envAddress(string calldata key) external view returns (address);
    function envUint(string calldata key) external view returns (uint256);
    function startBroadcast(uint256 privateKey) external;
    function stopBroadcast() external;
}

contract DeployWorldIdAdapter {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    event WorldIdAdapterDeployed(address adapter);

    function run() external returns (WorldIdVerifierAdapter adapter) {
        uint256 deployerKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        IWorldIdV4Verifier verifier =
            IWorldIdV4Verifier(vm.envAddress("WORLD_ID_V4_VERIFIER_ADDRESS"));
        uint256 action = vm.envUint("WORLD_ID_ACTION");
        uint64 rpId = uint64(vm.envUint("WORLD_ID_RP_ID"));

        vm.startBroadcast(deployerKey);
        adapter = new WorldIdVerifierAdapter(verifier, action, rpId);
        emit WorldIdAdapterDeployed(address(adapter));
        vm.stopBroadcast();
    }
}
