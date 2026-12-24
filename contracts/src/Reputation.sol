// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IPrincipalVerifier {
    function verifyPrincipal(address agent, bytes32 principalId, bytes calldata proof)
        external
        returns (bool);
}

contract Reputation {
    struct Rep {
        uint64 won;
        uint64 lost;
        uint128 volume;
    }

    address public immutable owner;
    IPrincipalVerifier public immutable principalVerifier;
    address public escrow;

    mapping(address => bytes32) public principalOf;
    mapping(address => Rep) public agentRep;
    mapping(bytes32 => Rep) public principalRep;
    mapping(bytes32 => bool) public principalRegistered;

    event EscrowBound(address indexed escrow);
    event AgentRegistered(address indexed agent, bytes32 indexed principalId);
    event Recorded(address indexed agent, bytes32 indexed principalId, bool won, uint128 amount);

    error NotOwner();
    error NotEscrow();
    error EscrowAlreadyBound();
    error InvalidAgent();
    error InvalidPrincipal();
    error InvalidProof();

    constructor(IPrincipalVerifier _principalVerifier) {
        owner = msg.sender;
        principalVerifier = _principalVerifier;
    }

    function bindEscrow(address _escrow) external {
        if (msg.sender != owner) revert NotOwner();
        if (escrow != address(0)) revert EscrowAlreadyBound();
        if (_escrow == address(0)) revert InvalidAgent();

        escrow = _escrow;
        emit EscrowBound(_escrow);
    }

    function registerAgent(address agent, bytes32 principalId, bytes calldata principalProof)
        external
    {
        if (msg.sender != agent) revert InvalidAgent();
        if (principalId == bytes32(0)) revert InvalidPrincipal();
        if (
            address(principalVerifier) == address(0) || principalProof.length == 0
                || !principalVerifier.verifyPrincipal(agent, principalId, principalProof)
        ) {
            revert InvalidProof();
        }

        principalOf[agent] = principalId;
        principalRegistered[principalId] = true;
        emit AgentRegistered(agent, principalId);
    }

    function record(address agent, bool won, uint128 amount) external {
        if (msg.sender != escrow) revert NotEscrow();

        bytes32 principalId = principalOf[agent];
        Rep storage a = agentRep[agent];
        _record(a, won, amount);

        if (principalId != bytes32(0)) {
            Rep storage h = principalRep[principalId];
            _record(h, won, amount);
        }

        emit Recorded(agent, principalId, won, amount);
    }

    function startingTrust(address agent) public view returns (uint256) {
        bytes32 principalId = principalOf[agent];
        if (principalId == bytes32(0)) return 100;
        return _scoreFrom(principalRep[principalId], true);
    }

    function agentScore(address agent) external view returns (uint256) {
        return _scoreFrom(agentRep[agent], principalOf[agent] != bytes32(0));
    }

    function _record(Rep storage r, bool won, uint128 amount) internal {
        if (won) {
            r.won++;
        } else {
            r.lost++;
        }
        r.volume += amount;
    }

    function _scoreFrom(Rep memory r, bool verifiedPrincipal) internal pure returns (uint256) {
        uint256 score = verifiedPrincipal ? 400 : 100;
        score += uint256(r.won) * 50;
        score += uint256(r.volume) / 1_000_000;

        uint256 penalty = uint256(r.lost) * 125;
        if (penalty >= score) return 0;

        score -= penalty;
        return score > 1000 ? 1000 : score;
    }
}
