import { parseAbi } from "viem";

export const t3TerminalEscrowAbi = parseAbi([
  "function open((bytes32 id,bytes32 salt,address seller,uint128 amount,uint64 window,bytes32 specHash,address buyer,uint256 validAfter,uint256 validBefore,bytes32 nonce,uint8 v,bytes32 r,bytes32 s) request)",
  "function computeDealId(address buyer,address seller,uint128 amount,uint64 window,bytes32 specHash,uint256 validAfter,uint256 validBefore,bytes32 salt) pure returns (bytes32)",
  "function markDelivered(bytes32 id,bytes32 responseHash)",
  "function release(bytes32 id)",
  "function dispute(bytes32 id)",
  "function resolve(bytes32 id,bool deliveredOk)",
  "function deals(bytes32 id) view returns (address buyer,address seller,uint128 amount,uint64 deadline,bytes32 specHash,bytes32 responseHash,uint8 status)",
  "event Opened(bytes32 indexed id,address indexed buyer,address indexed seller,uint256 amount,bytes32 specHash)",
  "event Delivered(bytes32 indexed id,bytes32 responseHash)",
  "event Released(bytes32 indexed id)",
  "event Disputed(bytes32 indexed id)",
  "event Resolved(bytes32 indexed id,bool deliveredOk)"
]);

export const reputationAbi = parseAbi([
  "function registerAgent(address agent,bytes32 principalId,bytes principalProof)",
  "function record(address agent,bool won,uint128 amount)",
  "function startingTrust(address agent) view returns (uint256)",
  "function agentScore(address agent) view returns (uint256)",
  "function agentRep(address agent) view returns (uint64 won,uint64 lost,uint128 volume)",
  "function principalRep(bytes32 principal) view returns (uint64 won,uint64 lost,uint128 volume)",
  "function principalOf(address agent) view returns (bytes32)",
  "event Recorded(address indexed agent,bytes32 indexed principalId,bool won,uint128 amount)"
]);

export const verifierAbi = parseAbi([
  "function onReport(bytes metadata,bytes report)",
  "event ReportSubmitted(bytes32 indexed id,bool deliveredOk,bytes32 attestationHash)"
]);
