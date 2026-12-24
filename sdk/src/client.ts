import { readT3TerminalTextRecords, trustedBadgeName } from "@t3-terminal/ens";
import type { PaymentRequirements } from "@x402/core/types";
import { toHex, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { ChainT3TerminalClient, type ChainClientOptions } from "./chainClient.js";
import { signReceiveWithAuthorization } from "./eip3009.js";
import { hashDealAuthorization, hashResponse, hashSpec } from "./hash.js";
import { decodeT3TerminalOffer, encodeT3TerminalPayment } from "./payment.js";
import type {
  DealSnapshot,
  DealStatus,
  DeliveryInspection,
  DiscoveryResult,
  PurchaseResult,
  RegisterAgentInput,
  RepCounters,
  ReputationSnapshot,
  SpecDiff
} from "./types.js";

const DEFAULT_BUYER = "0x0000000000000000000000000000000000000b0b" as Address;
const DEFAULT_SELLER = "0x00000000000000000000000000000000000a11ce" as Address;
const DEFAULT_PRICE = 25_000_000n;

export type PaymentSigningOptions = {
  wallet: WalletClient;
  escrow: Address;
  token: Address;
  tokenName: string;
  tokenVersion: string;
  chainId: number;
  validAfter?: bigint;
  validBefore?: bigint;
};

export type EnsDiscoveryOptions = {
  publicClient: PublicClient;
  resolver: Address;
  sellerName: string;
};

export type ClientOptions = {
  buyerAgent?: Address;
  sellerAgent?: Address;
  sellerPrice?: bigint;
  sellerBaseUrl?: string;
  evidenceBaseUrl?: string;
  evidenceApiKey?: string;
  fetchDelivery?: boolean;
  payment?: PaymentSigningOptions;
  chain?: ChainClientOptions;
  ens?: EnsDiscoveryOptions;
};

export type DisputeResult = {
  paymentId: Hex;
  status: DealStatus;
  deliveredOk?: boolean;
  reason: string;
  txHash?: Hex;
};

export class T3TerminalClient {
  private readonly deals = new Map<Hex, DealSnapshot>();
  private readonly agentRep = new Map<string, RepCounters>();
  private readonly principalRep = new Map<string, RepCounters>();
  private readonly principalOf = new Map<string, string>();
  private readonly buyerAgent: Address;
  private readonly sellerAgent: Address;
  private readonly sellerPrice: bigint;
  private readonly sellerBaseUrl: string;
  private readonly evidenceBaseUrl?: string;
  private readonly evidenceApiKey?: string;
  private readonly fetchDelivery: boolean;
  private readonly payment?: PaymentSigningOptions;
  private readonly chain?: ChainT3TerminalClient;
  private readonly chainReads: boolean;
  private readonly ens?: EnsDiscoveryOptions;

  constructor(options: ClientOptions = {}) {
    this.buyerAgent = options.payment
      ? walletAddress(options.payment.wallet)
      : options.buyerAgent ?? DEFAULT_BUYER;
    this.sellerAgent = options.sellerAgent ?? DEFAULT_SELLER;
    this.sellerPrice = options.sellerPrice ?? DEFAULT_PRICE;
    this.sellerBaseUrl = options.sellerBaseUrl ?? "http://localhost:4021";
    this.evidenceBaseUrl = options.evidenceBaseUrl;
    this.evidenceApiKey = options.evidenceApiKey;
    this.fetchDelivery = options.fetchDelivery ?? true;
    this.payment = options.payment;
    this.chain = options.chain ? new ChainT3TerminalClient(options.chain) : undefined;
    this.chainReads = Boolean(options.chain?.publicClient);
    this.ens = options.ens;
    this.principalOf.set(this.sellerAgent.toLowerCase(), "data-oracle.eth");
    this.principalOf.set(this.buyerAgent.toLowerCase(), "buyer-principal.eth");
  }

  async discover(query: string, minReputation = 0): Promise<DiscoveryResult[]> {
    const ensDiscovery = await this.readEnsDiscovery();
    const reputation = ensDiscovery?.score ?? (await this.reputationScoreFor(this.sellerAgent));
    if (reputation < minReputation) return [];

    return [
      {
        endpoint: ensDiscovery?.endpoint ?? demoEndpoint(query, this.sellerBaseUrl),
        price: this.sellerPrice,
        sellerAgent: this.sellerAgent,
        reputation,
        trustBadge: ensDiscovery?.trustBadge ?? (reputation >= 450 ? "trusted.data-oracle.eth" : undefined)
      }
    ];
  }

  async purchase(
    endpoint: string,
    spec: unknown,
    maxPrice: bigint,
    windowSeconds = 3_600
  ): Promise<PurchaseResult> {
    if (maxPrice < this.sellerPrice) throw new Error("maxPrice below seller price");

    const now = Math.floor(Date.now() / 1000);
    const specHash = hashSpec(spec);
    const dealSalt = randomBytes32();
    const validAfter = this.payment?.validAfter ?? 0n;
    const validBefore =
      this.payment?.validBefore ?? BigInt(now + Math.max(windowSeconds, 60) + 3_600);
    const paymentId = hashDealAuthorization({
      buyer: this.buyerAgent,
      seller: this.sellerAgent,
      amount: this.sellerPrice,
      window: BigInt(windowSeconds),
      specHash,
      validAfter,
      validBefore,
      salt: dealSalt
    });
    const response = await this.loadDelivery(
      endpoint,
      paymentId,
      dealSalt,
      spec,
      this.sellerPrice,
      validAfter,
      validBefore,
      windowSeconds
    );
    const responseHash = hashResponse(response);
    await this.publishEvidence(paymentId, spec, response);

    this.deals.set(paymentId, {
      paymentId,
      endpoint,
      spec,
      specHash,
      response,
      responseHash,
      buyerAgent: this.buyerAgent,
      sellerAgent: this.sellerAgent,
      amount: this.sellerPrice,
      deadline: now + windowSeconds,
      status: "held"
    });

    return { paymentId, status: "held" };
  }

  async inspectDelivery(paymentId: Hex): Promise<DeliveryInspection> {
    const deal = this.requireDeal(paymentId);
    return {
      specHash: deal.specHash,
      responseHash: deal.responseHash,
      response: deal.response,
      specDiff: evaluateDelivery(deal.spec, deal.response)
    };
  }

  async dispute(
    paymentId: Hex,
    reason: string,
    evidenceUri?: string
  ): Promise<DisputeResult> {
    const deal = this.deals.get(paymentId);
    if (!deal && !this.chain) throw new Error(`unknown paymentId ${paymentId}`);
    if (deal && deal.status !== "held") throw new Error(`deal is ${deal.status}`);

    const inspection = deal ? await this.inspectDelivery(paymentId) : undefined;
    const deliveredOk = inspection?.specDiff.deliveredOk;
    const formattedReason = evidenceUri ? `${reason} (${evidenceUri})` : reason;

    if (this.chain) {
      const txHash = (await this.chain.dispute(paymentId)) as Hex;
      if (deal) deal.status = "disputed";
      return {
        paymentId,
        status: "disputed",
        deliveredOk,
        reason: formattedReason,
        txHash
      };
    }

    if (!deal) throw new Error(`unknown paymentId ${paymentId}`);
    deal.status = "disputed";

    if (deliveredOk) {
      deal.status = "released";
      this.record(deal.sellerAgent, true, deal.amount);
      this.record(deal.buyerAgent, false, deal.amount);
    } else {
      deal.status = "refunded";
      this.record(deal.sellerAgent, false, deal.amount);
      this.record(deal.buyerAgent, true, deal.amount);
    }

    return {
      paymentId,
      status: deal.status,
      deliveredOk,
      reason: formattedReason
    };
  }

  async release(paymentId: Hex): Promise<PurchaseResult> {
    const deal = this.deals.get(paymentId);
    if (!deal && !this.chain) throw new Error(`unknown paymentId ${paymentId}`);
    if (deal && deal.status !== "held") throw new Error(`deal is ${deal.status}`);

    if (this.chain) {
      const txHash = (await this.chain.release(paymentId)) as Hex;
      if (deal) deal.status = "released";
      return { paymentId, status: "released", txHash };
    }

    if (!deal) throw new Error(`unknown paymentId ${paymentId}`);
    deal.status = "released";
    this.record(deal.sellerAgent, true, deal.amount);
    this.record(deal.buyerAgent, true, deal.amount);
    return { paymentId, status: deal.status };
  }

  async getStatus(paymentId: Hex): Promise<DealSnapshot> {
    if (this.chain && this.chainReads) {
      const chainDeal = await this.chain.getStatus(paymentId);
      const local = this.deals.get(paymentId);
      return local
        ? {
            ...chainDeal,
            endpoint: local.endpoint,
            spec: local.spec,
            response: local.response,
            responseHash: chainDeal.responseHash ?? local.responseHash
          }
        : chainDeal;
    }

    return { ...this.requireDeal(paymentId) };
  }

  async getReputation(subject: string): Promise<ReputationSnapshot> {
    const agent = this.resolveAgent(subject);
    if (agent && this.chain && this.chainReads) {
      return { ...(await this.chain.getReputation(agent)), subject };
    }
    const ensReputation = agent ? undefined : await this.readEnsReputation(subject);
    if (ensReputation) return ensReputation;

    const agentCounters = agent ? this.getAgentRep(agent) : undefined;
    const principalId = agent ? this.principalOf.get(agent.toLowerCase()) : subject;
    const principalCounters = principalId ? this.getPrincipalRep(principalId) : undefined;
    const score = agent ? this.scoreFor(agent) : scoreFrom(principalCounters, true);

    return {
      subject,
      score,
      agent: agentCounters,
      principal: principalCounters,
      principalId,
      trustBadge: score >= 450 ? `trusted.${principalId ?? "agent"}` : undefined
    };
  }

  async registerAgent(input: RegisterAgentInput): Promise<{ agent: Address; principalId: Hex }> {
    if (input.principalProof === "0x") throw new Error("principalProof required");
    if (this.chain) {
      await this.chain.registerAgent(input.agent, input.principalId, input.principalProof);
    }
    this.principalOf.set(input.agent.toLowerCase(), input.principalId);
    this.getPrincipalRep(input.principalId);
    return { agent: input.agent, principalId: input.principalId };
  }

  private async loadDelivery(
    endpoint: string,
    paymentId: Hex,
    dealSalt: Hex,
    spec: unknown,
    amount: bigint,
    validAfter: bigint,
    validBefore: bigint,
    windowSeconds: number
  ): Promise<unknown> {
    if (!this.fetchDelivery) return demoDelivery(endpoint);

    try {
      const first = await fetch(endpoint, {
        headers: {
          "x-t3-terminal-payment-id": paymentId,
          "x-t3-terminal-deal-salt": dealSalt,
          "x-t3-terminal-spec-hash": hashSpec(spec)
        }
      });
      const response =
        first.status === 402
          ? await fetch(endpoint, {
              headers: await this.paidHeaders(
                paymentId,
                dealSalt,
                spec,
                amount,
                validAfter,
                validBefore,
                acceptedRequirement(first, {
                  paymentId,
                  dealSalt,
                  specHash: hashSpec(spec),
                  amount,
                  seller: this.sellerAgent,
                  windowSeconds,
                  escrow: this.payment?.escrow,
                  asset: this.payment?.token,
                  network: this.payment ? `eip155:${this.payment.chainId}` : undefined
                })
              )
            })
          : first;

      if (!response.ok) {
        throw new Error(`delivery request failed ${response.status}: ${endpoint}`);
      }
      return readBody(response);
    } catch (error) {
      if (this.payment || this.chain) throw error;
      return demoDelivery(endpoint);
    }
  }

  private async paidHeaders(
    paymentId: Hex,
    dealSalt: Hex,
    spec: unknown,
    amount: bigint,
    validAfter: bigint,
    validBefore: bigint,
    accepted: PaymentRequirements
  ): Promise<Record<string, string>> {
    const payment = await this.paymentHeader(paymentId, amount, validAfter, validBefore, accepted);
    const headers: Record<string, string> = {
      "x-payment": payment ?? "demo-settlement",
      "x-t3-terminal-payment-id": paymentId,
      "x-t3-terminal-deal-salt": dealSalt,
      "x-t3-terminal-spec-hash": hashSpec(spec)
    };
    if (payment) headers["payment-signature"] = payment;
    return headers;
  }

  private async paymentHeader(
    paymentId: Hex,
    amount: bigint,
    validAfter: bigint,
    validBefore: bigint,
    accepted: PaymentRequirements
  ): Promise<string | undefined> {
    if (!this.payment) return undefined;

    const authorization = await signReceiveWithAuthorization({
      wallet: this.payment.wallet,
      token: this.payment.token,
      tokenName: this.payment.tokenName,
      tokenVersion: this.payment.tokenVersion,
      chainId: this.payment.chainId,
      message: {
        from: walletAddress(this.payment.wallet),
        to: this.payment.escrow,
        value: amount,
        validAfter,
        validBefore,
        nonce: paymentId
      }
    });
    return encodeT3TerminalPayment(authorization, accepted);
  }

  private async publishEvidence(paymentId: Hex, spec: unknown, response: unknown): Promise<void> {
    if (!this.evidenceBaseUrl) return;

    await Promise.all([
      putJson(`${this.evidenceBaseUrl}/spec/${paymentId}`, spec, this.evidenceApiKey),
      putJson(`${this.evidenceBaseUrl}/response/${paymentId}`, response, this.evidenceApiKey)
    ]);
  }

  private requireDeal(paymentId: Hex): DealSnapshot {
    const deal = this.deals.get(paymentId);
    if (!deal) throw new Error(`unknown paymentId ${paymentId}`);
    return deal;
  }

  private resolveAgent(subject: string): Address | undefined {
    if (subject.startsWith("0x")) return subject as Address;
    if (subject === "data-oracle.eth" || subject === "trusted.data-oracle.eth") {
      return this.sellerAgent;
    }
    if (subject === "buyer-principal.eth") return this.buyerAgent;
    return undefined;
  }

  private record(agent: Address, won: boolean, amount: bigint): void {
    applyRep(this.getAgentRep(agent), won, amount);
    const principal = this.principalOf.get(agent.toLowerCase());
    if (principal) applyRep(this.getPrincipalRep(principal), won, amount);
  }

  private getAgentRep(agent: Address): RepCounters {
    const key = agent.toLowerCase();
    const existing = this.agentRep.get(key);
    if (existing) return existing;
    const counters = { won: 0, lost: 0, volume: 0n };
    this.agentRep.set(key, counters);
    return counters;
  }

  private getPrincipalRep(principalId: string): RepCounters {
    const existing = this.principalRep.get(principalId);
    if (existing) return existing;
    const counters = { won: 0, lost: 0, volume: 0n };
    this.principalRep.set(principalId, counters);
    return counters;
  }

  private scoreFor(agent: Address): number {
    const principal = this.principalOf.get(agent.toLowerCase());
    return scoreFrom(principal ? this.getPrincipalRep(principal) : undefined, Boolean(principal));
  }

  private async reputationScoreFor(agent: Address): Promise<number> {
    if (this.chain && this.chainReads) return (await this.chain.getReputation(agent)).score;
    return this.scoreFor(agent);
  }

  private async readEnsDiscovery(): Promise<
    { score: number; endpoint?: string; trustBadge?: string } | undefined
  > {
    if (!this.ens) return undefined;

    const records = await readT3TerminalTextRecords(
      this.ens.publicClient,
      this.ens.resolver,
      this.ens.sellerName
    );
    const score = Number.parseInt(records["t3-terminal.score"] || "0", 10);
    const [label, ...parentParts] = this.ens.sellerName.split(".");
    return {
      score: Number.isFinite(score) ? score : 0,
      endpoint: records["agent.x402"] || undefined,
      trustBadge:
        score >= 450 && label && parentParts.length > 0
          ? trustedBadgeName(label, parentParts.join("."))
          : undefined
    };
  }

  private async readEnsReputation(subject: string): Promise<ReputationSnapshot | undefined> {
    if (!this.ens || !isEnsName(subject)) return undefined;

    const records = await readT3TerminalTextRecords(this.ens.publicClient, this.ens.resolver, subject);
    const score = numberRecord(records["t3-terminal.score"]);
    const counters = {
      won: numberRecord(records["t3-terminal.disputes.won"]),
      lost: numberRecord(records["t3-terminal.disputes.lost"]),
      volume: bigintRecord(records["t3-terminal.volume"])
    };
    const principalId = records["agent.principal"] || undefined;
    const principalRecord = Boolean(principalId?.startsWith("0x") && !records["agent.x402"]);

    return {
      subject,
      score,
      agent: principalRecord ? undefined : counters,
      principal: principalRecord ? counters : undefined,
      principalId,
      trustBadge: ensTrustBadge(subject, score)
    };
  }
}

export function createT3TerminalClient(options?: ClientOptions): T3TerminalClient {
  return new T3TerminalClient(options);
}

export function evaluateDelivery(spec: unknown, response: unknown): SpecDiff {
  const responseText = JSON.stringify(response ?? "").toLowerCase();
  const specText = JSON.stringify(spec ?? "").toLowerCase();
  const terms = [...new Set(specText.match(/[a-z0-9]{4,}/g) ?? [])].slice(0, 12);
  const missingTerms = terms.filter((term) => !responseText.includes(term));
  const junk = /junk|empty|unavailable|error|failed/.test(responseText);
  const deliveredOk = Boolean(response) && !junk && missingTerms.length <= Math.max(1, terms.length / 2);

  return {
    deliveredOk,
    verdict: deliveredOk ? "meets-spec" : "does-not-meet-spec",
    missingTerms,
    notes: deliveredOk
      ? ["response covers enough of the stated spec"]
      : ["response misses core spec terms or contains a failure marker"]
  };
}

function applyRep(rep: RepCounters, won: boolean, amount: bigint): void {
  if (won) rep.won += 1;
  else rep.lost += 1;
  rep.volume += amount;
}

function acceptedRequirement(response: Response, expected: {
  paymentId: Hex;
  dealSalt: Hex;
  specHash: Hex;
  amount: bigint;
  seller: Address;
  windowSeconds: number;
  escrow?: Address;
  asset?: Address;
  network?: string;
}): PaymentRequirements {
  const header = response.headers.get("payment-required");
  if (!header) throw new Error("seller omitted PAYMENT-REQUIRED");
  const accepted = decodeT3TerminalOffer(header).accepts[0];
  if (!accepted) throw new Error("seller returned no payment requirements");
  const mismatches = [
    accepted.scheme !== "t3-terminal" && "scheme",
    accepted.amount !== expected.amount.toString() && "amount",
    accepted.extra.paymentId !== expected.paymentId && "paymentId",
    accepted.extra.dealSalt !== expected.dealSalt && "dealSalt",
    accepted.extra.specHash !== expected.specHash && "specHash",
    String(accepted.extra.seller).toLowerCase() !== expected.seller.toLowerCase() && "seller",
    accepted.extra.disputeWindow !== expected.windowSeconds && "disputeWindow",
    expected.escrow &&
      accepted.payTo.toLowerCase() !== expected.escrow.toLowerCase() &&
      "payTo",
    expected.asset && accepted.asset.toLowerCase() !== expected.asset.toLowerCase() && "asset",
    expected.network && accepted.network !== expected.network && "network"
  ].filter((value): value is string => typeof value === "string");
  if (mismatches.length > 0) {
    throw new Error(`seller returned mismatched payment requirements: ${mismatches.join(", ")}`);
  }
  return accepted;
}

function scoreFrom(rep: RepCounters | undefined, verified: boolean): number {
  const base = verified ? 400 : 100;
  if (!rep) return base;

  const score = base + rep.won * 50 + Number(rep.volume / 1_000_000n) - rep.lost * 125;
  return Math.max(0, Math.min(1000, score));
}

async function readBody(response: Response): Promise<unknown> {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) return response.json();
  return response.text();
}

async function putJson(url: string, body: unknown, apiKey?: string): Promise<void> {
  const response = await fetch(url, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {})
    },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(`evidence write failed ${response.status}: ${url}`);
}

function numberRecord(value: string): number {
  const parsed = Number.parseInt(value || "0", 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function bigintRecord(value: string): bigint {
  try {
    return BigInt(value || "0");
  } catch {
    return 0n;
  }
}

function ensTrustBadge(name: string, score: number): string | undefined {
  const [label, ...parentParts] = name.split(".");
  return score >= 450 && label && parentParts.length > 0
    ? trustedBadgeName(label, parentParts.join("."))
    : undefined;
}

function isEnsName(value: string): boolean {
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(value);
}

function demoDelivery(endpoint: string): unknown {
  if (endpoint.includes("bad")) {
    return { status: "error", body: "junk response with no requested data" };
  }

  return {
    format: "csv",
    market: "nyc",
    rows: [
      { borough: "Manhattan", price: 725000 },
      { borough: "Brooklyn", price: 615000 },
      { borough: "Queens", price: 515000 }
    ]
  };
}

function demoEndpoint(query: string, sellerBaseUrl: string): string {
  return query.includes("bad")
    ? `${sellerBaseUrl}/data?mode=bad`
    : `${sellerBaseUrl}/data?mode=good`;
}

function walletAddress(wallet: WalletClient): Address {
  const account = wallet.account;
  if (!account) throw new Error("wallet account required");
  return (typeof account === "string" ? account : account.address) as Address;
}

function randomBytes32(): Hex {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return toHex(bytes);
}
