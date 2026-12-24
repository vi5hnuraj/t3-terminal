// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IT3TerminalEscrow {
    function resolve(bytes32 id, bool deliveredOk) external;
}

interface IERC165 {
    function supportsInterface(bytes4 interfaceId) external view returns (bool);
}

interface IReceiver is IERC165 {
    function onReport(bytes calldata metadata, bytes calldata report) external;
}

contract Verifier is IReceiver {
    address public immutable owner;
    address public immutable forwarder;
    address public immutable expectedWorkflowOwner;
    IT3TerminalEscrow public escrow;

    event EscrowBound(address indexed escrow);
    event ReportSubmitted(bytes32 indexed id, bool deliveredOk, bytes32 attestationHash);

    error NotOwner();
    error NotForwarder();
    error InvalidWorkflowOwner(address received, address expected);
    error InvalidMetadata();
    error EscrowAlreadyBound();
    error EscrowNotBound();
    error EmptyAttestation();

    constructor(address _forwarder, address _expectedWorkflowOwner) {
        owner = msg.sender;
        forwarder = _forwarder;
        expectedWorkflowOwner = _expectedWorkflowOwner;
    }

    function bindEscrow(IT3TerminalEscrow _escrow) external {
        if (msg.sender != owner) revert NotOwner();
        if (address(escrow) != address(0)) revert EscrowAlreadyBound();

        escrow = _escrow;
        emit EscrowBound(address(_escrow));
    }

    function onReport(bytes calldata metadata, bytes calldata report) external {
        if (msg.sender != forwarder) revert NotForwarder();
        address workflowOwner = _workflowOwner(metadata);
        if (workflowOwner != expectedWorkflowOwner) {
            revert InvalidWorkflowOwner(workflowOwner, expectedWorkflowOwner);
        }

        (bytes32 id, bool deliveredOk, bytes memory attestation) =
            abi.decode(report, (bytes32, bool, bytes));
        _submitReport(id, deliveredOk, attestation);
    }

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return
            interfaceId == type(IReceiver).interfaceId || interfaceId == type(IERC165).interfaceId;
    }

    function _submitReport(bytes32 id, bool deliveredOk, bytes memory attestation) internal {
        if (address(escrow) == address(0)) revert EscrowNotBound();
        if (attestation.length == 0) revert EmptyAttestation();

        emit ReportSubmitted(id, deliveredOk, keccak256(attestation));
        escrow.resolve(id, deliveredOk);
    }

    function _workflowOwner(bytes memory metadata) internal pure returns (address workflowOwner) {
        if (metadata.length != 62) revert InvalidMetadata();

        assembly {
            workflowOwner := shr(mul(12, 8), mload(add(metadata, 74)))
        }
    }
}
