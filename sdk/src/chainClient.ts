import type { Address, Hex, PublicClient, WalletClient } from "viem";
import { t3TerminalEscrowAbi, reputationAbi } from "./abi.js";
import type { ReceiveWithAuthorizationSignature } from "./eip3009.js";
import { readDeal, readReputation } from "./onchain.js";

export type ChainClientOptions = {
  wallet: WalletClient;
  publicClient?: PublicClient;
  escrow: Address;
  reputation: Address;
};

export class ChainT3TerminalClient {
  private readonly wallet: WalletClient;
  private readonly publicClient?: PublicClient;
  private readonly escrow: Address;
  private readonly reputation: Address;

  constructor(options: ChainClientOptions) {
    this.wallet = options.wallet;
    this.publicClient = options.publicClient;
    this.escrow = options.escrow;
    this.reputation = options.reputation;
  }

  async open(input: {
    paymentId: Hex;
    dealSalt: Hex;
    seller: Address;
    amount: bigint;
    windowSeconds: bigint;
    specHash: Hex;
    authorization: ReceiveWithAuthorizationSignature;
  }) {
    return this.wallet.writeContract({
      address: this.escrow,
      abi: t3TerminalEscrowAbi,
      functionName: "open",
      chain: this.wallet.chain ?? null,
      account: this.wallet.account ?? null,
      args: [
        {
          id: input.paymentId,
          salt: input.dealSalt,
          seller: input.seller,
          amount: input.amount,
          window: input.windowSeconds,
          specHash: input.specHash,
          buyer: input.authorization.from,
          validAfter: input.authorization.validAfter,
          validBefore: input.authorization.validBefore,
          nonce: input.authorization.nonce,
          v: input.authorization.v,
          r: input.authorization.r,
          s: input.authorization.s
        }
      ]
    });
  }

  async markDelivered(paymentId: Hex, responseHash: Hex) {
    return this.wallet.writeContract({
      address: this.escrow,
      abi: t3TerminalEscrowAbi,
      functionName: "markDelivered",
      chain: this.wallet.chain ?? null,
      account: this.wallet.account ?? null,
      args: [paymentId, responseHash]
    });
  }

  async release(paymentId: Hex) {
    return this.wallet.writeContract({
      address: this.escrow,
      abi: t3TerminalEscrowAbi,
      functionName: "release",
      chain: this.wallet.chain ?? null,
      account: this.wallet.account ?? null,
      args: [paymentId]
    });
  }

  async dispute(paymentId: Hex) {
    return this.wallet.writeContract({
      address: this.escrow,
      abi: t3TerminalEscrowAbi,
      functionName: "dispute",
      chain: this.wallet.chain ?? null,
      account: this.wallet.account ?? null,
      args: [paymentId]
    });
  }

  async registerAgent(agent: Address, principalId: Hex, principalProof: Hex) {
    return this.wallet.writeContract({
      address: this.reputation,
      abi: reputationAbi,
      functionName: "registerAgent",
      chain: this.wallet.chain ?? null,
      account: this.wallet.account ?? null,
      args: [agent, principalId, principalProof]
    });
  }

  async getStatus(paymentId: Hex) {
    if (!this.publicClient) throw new Error("publicClient required");
    return readDeal(this.publicClient, this.escrow, paymentId);
  }

  async getReputation(subject: Address) {
    if (!this.publicClient) throw new Error("publicClient required");
    return readReputation(this.publicClient, this.reputation, subject);
  }
}
