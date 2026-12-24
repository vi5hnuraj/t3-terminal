import type { Address, Hex, WalletClient } from "viem";

export type ReceiveWithAuthorizationMessage = {
  from: Address;
  to: Address;
  value: bigint;
  validAfter: bigint;
  validBefore: bigint;
  nonce: Hex;
};

export type ReceiveWithAuthorizationSignature = ReceiveWithAuthorizationMessage & {
  v: number;
  r: Hex;
  s: Hex;
};

export async function signReceiveWithAuthorization(input: {
  wallet: WalletClient;
  token: Address;
  tokenName: string;
  tokenVersion: string;
  chainId: number;
  message: ReceiveWithAuthorizationMessage;
}): Promise<ReceiveWithAuthorizationSignature> {
  const account = input.wallet.account;
  if (!account) throw new Error("wallet account required");

  const signature = await input.wallet.signTypedData({
    account,
    domain: {
      name: input.tokenName,
      version: input.tokenVersion,
      chainId: input.chainId,
      verifyingContract: input.token
    },
    types: {
      ReceiveWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" }
      ]
    },
    primaryType: "ReceiveWithAuthorization",
    message: input.message
  });
  const { r, s, v } = splitSignature(signature);
  return { ...input.message, r, s, v };
}

export function splitSignature(signature: Hex): { r: Hex; s: Hex; v: number } {
  if (!/^0x[a-fA-F0-9]{130}$/.test(signature)) throw new Error("expected 65-byte signature");

  const r = `0x${signature.slice(2, 66)}` as Hex;
  const s = `0x${signature.slice(66, 130)}` as Hex;
  let v = Number.parseInt(signature.slice(130, 132), 16);
  if (v < 27) v += 27;
  return { r, s, v };
}
