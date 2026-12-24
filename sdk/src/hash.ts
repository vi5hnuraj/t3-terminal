import {
  encodeAbiParameters,
  keccak256,
  parseAbiParameters,
  toBytes,
  type Address,
  type Hex
} from "viem";

const dealIdParameters = parseAbiParameters(
  "address buyer,address seller,uint128 amount,uint64 window,bytes32 specHash,uint256 validAfter,uint256 validBefore,bytes32 salt"
);

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;

  const input = value as Record<string, unknown>;
  return `{${Object.keys(input)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(input[key])}`)
    .join(",")}}`;
}

export function hashSpec(spec: unknown): Hex {
  return keccak256(toBytes(canonicalJson(spec)));
}

export function hashResponse(response: unknown): Hex {
  return keccak256(toBytes(canonicalJson(response)));
}

export function hashDealAuthorization(input: {
  buyer: Address;
  seller: Address;
  amount: bigint;
  window: bigint;
  specHash: Hex;
  validAfter: bigint;
  validBefore: bigint;
  salt: Hex;
}): Hex {
  return keccak256(
    encodeAbiParameters(dealIdParameters, [
      input.buyer.toLowerCase() as Address,
      input.seller.toLowerCase() as Address,
      input.amount,
      input.window,
      input.specHash,
      input.validAfter,
      input.validBefore,
      input.salt
    ])
  );
}
