// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "./interfaces/IERC20.sol";
import {IERC3009} from "./interfaces/IERC3009.sol";
import {IReputation} from "./interfaces/IReputation.sol";

contract T3TerminalEscrow {
    enum Status {
        None,
        Held,
        Released,
        Refunded,
        Disputed
    }

    struct Deal {
        address buyer;
        address seller;
        uint128 amount;
        uint64 deadline;
        bytes32 specHash;
        bytes32 responseHash;
        Status status;
    }

    struct OpenRequest {
        bytes32 id;
        bytes32 salt;
        address seller;
        uint128 amount;
        uint64 window;
        bytes32 specHash;
        address buyer;
        uint256 validAfter;
        uint256 validBefore;
        bytes32 nonce;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    IERC3009 public immutable token;
    address public immutable verifier;
    IReputation public immutable rep;

    mapping(bytes32 => Deal) public deals;

    event Opened(
        bytes32 indexed id,
        address indexed buyer,
        address indexed seller,
        uint256 amount,
        bytes32 specHash
    );
    event Delivered(bytes32 indexed id, bytes32 responseHash);
    event Released(bytes32 indexed id);
    event Disputed(bytes32 indexed id);
    event Resolved(bytes32 indexed id, bool deliveredOk);

    error BadState();
    error NotBuyer();
    error NotSeller();
    error NotVerifier();
    error WindowOpen();
    error WindowClosed();
    error TransferFailed();
    error InvalidAuthorization();

    constructor(IERC3009 _token, address _verifier, IReputation _rep) {
        token = _token;
        verifier = _verifier;
        rep = _rep;
    }

    function open(OpenRequest calldata request) external {
        if (deals[request.id].status != Status.None) revert BadState();
        if (
            request.nonce != request.id
                || request.id
                    != computeDealId(
                        request.buyer,
                        request.seller,
                        request.amount,
                        request.window,
                        request.specHash,
                        request.validAfter,
                        request.validBefore,
                        request.salt
                    )
        ) revert InvalidAuthorization();

        token.receiveWithAuthorization(
            request.buyer,
            address(this),
            request.amount,
            request.validAfter,
            request.validBefore,
            request.nonce,
            request.v,
            request.r,
            request.s
        );

        deals[request.id] = Deal({
            buyer: request.buyer,
            seller: request.seller,
            amount: request.amount,
            deadline: uint64(block.timestamp) + request.window,
            specHash: request.specHash,
            responseHash: bytes32(0),
            status: Status.Held
        });

        emit Opened(
            request.id, request.buyer, request.seller, request.amount, request.specHash
        );
    }

    function computeDealId(
        address buyer,
        address seller,
        uint128 amount,
        uint64 window,
        bytes32 specHash,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 salt
    ) public pure returns (bytes32) {
        return keccak256(
            abi.encode(buyer, seller, amount, window, specHash, validAfter, validBefore, salt)
        );
    }

    function markDelivered(bytes32 id, bytes32 responseHash) external {
        Deal storage d = deals[id];
        if (msg.sender != d.seller) revert NotSeller();
        if (d.status != Status.Held) revert BadState();

        d.responseHash = responseHash;
        emit Delivered(id, responseHash);
    }

    function release(bytes32 id) external {
        Deal storage d = deals[id];
        if (d.status != Status.Held) revert BadState();
        if (block.timestamp < d.deadline && msg.sender != d.buyer) revert WindowOpen();

        d.status = Status.Released;
        _payout(d.seller, d.amount);
        rep.record(d.seller, true, d.amount);
        rep.record(d.buyer, true, d.amount);
        emit Released(id);
    }

    function dispute(bytes32 id) external {
        Deal storage d = deals[id];
        if (msg.sender != d.buyer) revert NotBuyer();
        if (d.status != Status.Held) revert BadState();
        if (block.timestamp >= d.deadline) revert WindowClosed();

        d.status = Status.Disputed;
        emit Disputed(id);
    }

    function resolve(bytes32 id, bool deliveredOk) external {
        if (msg.sender != verifier) revert NotVerifier();

        Deal storage d = deals[id];
        if (d.status != Status.Disputed) revert BadState();

        if (deliveredOk) {
            d.status = Status.Released;
            _payout(d.seller, d.amount);
        } else {
            d.status = Status.Refunded;
            _payout(d.buyer, d.amount);
        }

        rep.record(d.seller, deliveredOk, d.amount);
        rep.record(d.buyer, !deliveredOk, d.amount);
        emit Resolved(id, deliveredOk);
    }

    function _payout(address to, uint256 amount) internal {
        if (!IERC20(address(token)).transfer(to, amount)) revert TransferFailed();
    }
}
