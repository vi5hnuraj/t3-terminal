import {
  encodeAbiParameters,
  encodePacked,
  keccak256,
  parseAbiParameters,
  type Address,
  type Hex,
  type WalletClient
} from "viem";

const registrationParameters = parseAbiParameters(
  "string domain,uint256 chainId,address reputation,address agent,bytes32 principalId"
);
const proofParameters = parseAbiParameters("address sponsor,bytes signature");

export function walletPrincipalId(sponsor: Address): Hex {
  return keccak256(encodePacked(["address"], [sponsor]));
}

export function walletPrincipalRegistrationHash(input: {
  chainId: number;
  reputation: Address;
  agent: Address;
  principalId: Hex;
}): Hex {
  return keccak256(
    encodeAbiParameters(registrationParameters, [
      "T3_TERMINAL_PRINCIPAL_REGISTRATION",
      BigInt(input.chainId),
      input.reputation,
      input.agent,
      input.principalId
    ])
  );
}

export function encodeWalletPrincipalProof(sponsor: Address, signature: Hex): Hex {
  return encodeAbiParameters(proofParameters, [sponsor, signature]);
}

export async function signWalletPrincipalProof(input: {
  wallet: WalletClient;
  reputation: Address;
  agent: Address;
  chainId?: number;
  principalId?: Hex;
}): Promise<{ sponsor: Address; principalId: Hex; principalProof: Hex }> {
  const account = input.wallet.account;
  if (!account) throw new Error("sponsor wallet account required");

  const chainId = input.chainId ?? input.wallet.chain?.id;
  if (!chainId) throw new Error("chainId required");

  const expectedPrincipalId = walletPrincipalId(account.address);
  const principalId = input.principalId ?? expectedPrincipalId;
  if (principalId.toLowerCase() !== expectedPrincipalId.toLowerCase()) {
    throw new Error("principalId does not match sponsor wallet");
  }

  const signature = await input.wallet.signMessage({
    account,
    message: {
      raw: walletPrincipalRegistrationHash({
        chainId,
        reputation: input.reputation,
        agent: input.agent,
        principalId
      })
    }
  });

  return {
    sponsor: account.address,
    principalId,
    principalProof: encodeWalletPrincipalProof(account.address, signature)
  };
}
