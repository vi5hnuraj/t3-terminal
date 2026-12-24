import {
  decodePaymentRequiredHeader,
  decodePaymentSignatureHeader,
  encodePaymentSignatureHeader
} from "@x402/core/http";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import type { Address, Hex } from "viem";
import type { ReceiveWithAuthorizationSignature } from "./eip3009.js";

export type T3TerminalPaymentAuthorization = {
  buyer: Address;
  validAfter: bigint;
  validBefore: bigint;
  nonce: Hex;
  v: number;
  r: Hex;
  s: Hex;
};

type SerializedPaymentAuthorization = {
  buyer: Address;
  validAfter: string;
  validBefore: string;
  nonce: Hex;
  v: number;
  r: Hex;
  s: Hex;
};

export function encodeT3TerminalPayment(
  authorization: ReceiveWithAuthorizationSignature,
  accepted: PaymentRequirements
): string {
  return encodePaymentSignatureHeader({
    x402Version: 2,
    accepted,
    payload: {
      authorization: serializeAuthorization(authorization)
    }
  });
}

export function decodeT3TerminalPayment(value: string): T3TerminalPaymentAuthorization {
  const parsed = parsePayment(value);
  const v = Number(parsed.v);
  if (!Number.isInteger(v)) throw new Error("invalid payment v");

  return {
    buyer: asAddress(parsed.buyer),
    validAfter: asBigInt(parsed.validAfter),
    validBefore: asBigInt(parsed.validBefore),
    nonce: asBytes32(parsed.nonce),
    v,
    r: asBytes32(parsed.r),
    s: asBytes32(parsed.s)
  };
}

export function decodeT3TerminalOffer(value: string): PaymentRequired {
  return decodePaymentRequiredHeader(value);
}

function parsePayment(value: string): Partial<SerializedPaymentAuthorization> {
  try {
    const payload = decodePaymentSignatureHeader(value);
    return payload.payload.authorization as Partial<SerializedPaymentAuthorization>;
  } catch {
    try {
      return JSON.parse(value) as Partial<SerializedPaymentAuthorization>;
    } catch {
      return JSON.parse(decodeBase64(value)) as Partial<SerializedPaymentAuthorization>;
    }
  }
}

function serializeAuthorization(
  authorization: ReceiveWithAuthorizationSignature
): SerializedPaymentAuthorization {
  return {
    buyer: authorization.from,
    validAfter: authorization.validAfter.toString(),
    validBefore: authorization.validBefore.toString(),
    nonce: authorization.nonce,
    v: authorization.v,
    r: authorization.r,
    s: authorization.s
  };
}

function asAddress(value: unknown): Address {
  if (typeof value !== "string" || !/^0x[a-fA-F0-9]{40}$/.test(value)) {
    throw new Error("invalid payment buyer");
  }
  return value as Address;
}

function asHex(value: unknown): Hex {
  if (typeof value !== "string" || !/^0x[a-fA-F0-9]+$/.test(value)) {
    throw new Error("invalid payment hex");
  }
  return value as Hex;
}

function asBytes32(value: unknown): Hex {
  const hex = asHex(value);
  if (hex.length !== 66) throw new Error("invalid payment bytes32");
  return hex;
}

function asBigInt(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  throw new Error("invalid payment bigint");
}

function decodeBase64(value: string): string {
  if (typeof globalThis.atob === "function") return globalThis.atob(value);
  return Buffer.from(value, "base64").toString("utf8");
}
