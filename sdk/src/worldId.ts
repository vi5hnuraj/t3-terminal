import {
  encodeAbiParameters,
  encodePacked,
  keccak256,
  parseAbiParameters,
  toBytes,
  type Address,
  type Hex
} from "viem";

type Uintish = bigint | number | string;

export type WorldIdV4RegistrationProof = {
  agent: Address;
  principalId: Hex;
  nullifier: Uintish;
  action: Uintish;
  rpId: Uintish;
  nonce: Uintish;
  expiresAtMin: Uintish;
  issuerSchemaId: Uintish;
  credentialGenesisIssuedAtMin?: Uintish;
  signalHash?: Uintish;
  proof: readonly [Uintish, Uintish, Uintish, Uintish, Uintish];
};

const worldIdProofParameters = parseAbiParameters(
  "uint256 nullifier,uint256 action,uint64 rpId,uint256 nonce,uint256 signalHash,uint64 expiresAtMin,uint64 issuerSchemaId,uint256 credentialGenesisIssuedAtMin,uint256[5] proof"
);

export function worldIdAction(action: string): bigint {
  return BigInt(keccak256(toBytes(action)));
}

export function worldIdRegistrationSignalHash(agent: Address, principalId: Hex): bigint {
  return hashToField(encodePacked(["address", "bytes32"], [agent, principalId]));
}

export function encodeWorldIdV4RegistrationProof(input: WorldIdV4RegistrationProof): Hex {
  const expectedSignalHash = worldIdRegistrationSignalHash(input.agent, input.principalId);
  const signalHash =
    input.signalHash === undefined ? expectedSignalHash : toUint(input.signalHash, "signalHash");
  if (signalHash !== expectedSignalHash) {
    throw new Error("World ID signalHash does not bind agent and principalId");
  }

  return encodeAbiParameters(worldIdProofParameters, [
    toUint(input.nullifier, "nullifier"),
    toUint(input.action, "action"),
    toUint(input.rpId, "rpId"),
    toUint(input.nonce, "nonce"),
    signalHash,
    toUint(input.expiresAtMin, "expiresAtMin"),
    toUint(input.issuerSchemaId, "issuerSchemaId"),
    toUint(input.credentialGenesisIssuedAtMin ?? 0n, "credentialGenesisIssuedAtMin"),
    input.proof.map((item, index) => toUint(item, `proof[${index}]`)) as [
      bigint,
      bigint,
      bigint,
      bigint,
      bigint
    ]
  ]);
}

function hashToField(value: Hex): bigint {
  return BigInt(keccak256(value)) >> 8n;
}

function toUint(value: Uintish, name: string): bigint {
  const parsed = typeof value === "bigint" ? value : BigInt(value);
  if (parsed < 0n) throw new Error(`${name} must be non-negative`);
  return parsed;
}
