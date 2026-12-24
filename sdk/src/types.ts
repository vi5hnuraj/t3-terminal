import type { Address, Hex } from "viem";

export type { Address, Hex };

export type DealStatus = "none" | "held" | "released" | "refunded" | "disputed";

export type RepCounters = {
  won: number;
  lost: number;
  volume: bigint;
};

export type DiscoveryResult = {
  endpoint: string;
  price: bigint;
  sellerAgent: Address;
  reputation: number;
  trustBadge?: string;
};

export type PurchaseResult = {
  paymentId: Hex;
  status: DealStatus;
  txHash?: Hex;
};

export type SpecDiff = {
  deliveredOk: boolean;
  verdict: "meets-spec" | "does-not-meet-spec";
  missingTerms: string[];
  notes: string[];
};

export type DeliveryInspection = {
  specHash?: Hex;
  responseHash?: Hex;
  response?: unknown;
  specDiff: SpecDiff;
};

export type DealSnapshot = {
  paymentId: Hex;
  endpoint: string;
  spec: unknown;
  specHash: Hex;
  response?: unknown;
  responseHash?: Hex;
  buyerAgent: Address;
  sellerAgent: Address;
  amount: bigint;
  deadline: number;
  status: DealStatus;
};

export type ReputationSnapshot = {
  subject: string;
  score: number;
  agent?: RepCounters;
  principal?: RepCounters;
  principalId?: string;
  trustBadge?: string;
};

export type RegisterAgentInput = {
  agent: Address;
  principalId: Hex;
  principalProof: Hex;
};
