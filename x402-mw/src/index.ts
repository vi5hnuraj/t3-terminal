import { x402ResourceServer, type FacilitatorClient, type HTTPTransportContext } from "@x402/core/server";
import type {
  AssetAmount,
  Network,
  PaymentPayload,
  PaymentRequirements,
  Price,
  SchemeNetworkServer,
  SettleResponse,
  SupportedKind,
  SupportedResponse,
  VerifyResponse
} from "@x402/core/types";
import { paymentMiddleware } from "@x402/hono";
import type { Context, MiddlewareHandler, Next } from "hono";
import { serializeSignature, verifyTypedData, type Address, type Hex, type WalletClient } from "viem";
import {
  ARC_CHAIN_ID,
  ARC_USDC_ADDRESS,
  t3TerminalEscrowAbi,
  hashDealAuthorization,
  hashResponse,
  hashSpec
} from "@t3-terminal/sdk";

const T3_TERMINAL_SCHEME = "t3-terminal";
const ARC_NETWORK = `eip155:${ARC_CHAIN_ID}` as Network;

export type Eip3009Authorization = {
  buyer: Address;
  validAfter: bigint;
  validBefore: bigint;
  nonce: Hex;
  v: number;
  r: Hex;
  s: Hex;
};

export type T3Terminal402Options = {
  escrowAddress: Address;
  seller: Address;
  asset?: Address;
  assetName?: string;
  assetVersion?: string;
  chainId?: number;
  price: bigint;
  windowSeconds: number;
  specFromRequest?: (c: Context) => unknown | Promise<unknown>;
  onSettle?: (input: {
    paymentId: Hex;
    dealSalt: Hex;
    specHash: Hex;
    authorization: Eip3009Authorization;
  }) => Promise<Hex | void>;
  onDelivered?: (input: { paymentId: Hex; responseHash: Hex }) => Promise<void>;
};

export function t3Terminal402(options: T3Terminal402Options): MiddlewareHandler {
  return async (c: Context, next: Next) => {
    const spec = await (options.specFromRequest?.(c) ?? defaultSpec(c));
    const specHash = requestBytes32(c, "x-t3-terminal-spec-hash") ?? hashSpec(spec);
    const dealSalt =
      requestBytes32(c, "x-t3-terminal-deal-salt") ??
      hashResponse({
        path: c.req.path,
        specHash,
        at: c.req.header("x-t3-terminal-nonce") ?? Date.now().toString()
      });
    const paymentId = requestBytes32(c, "x-t3-terminal-payment-id") ?? dealSalt;
    const terms: DealTerms = {
      paymentId,
      dealSalt,
      specHash,
      seller: options.seller,
      amount: options.price,
      windowSeconds: options.windowSeconds
    };
    const facilitator = new T3TerminalFacilitator(options, terms);
    const server = new x402ResourceServer(facilitator).register(
      ARC_NETWORK,
      new T3TerminalEvmScheme()
    );

    server.onAfterSettle(async ({ transportContext }) => {
      if (!options.onDelivered) return;
      const response = transportContext as HTTPTransportContext | undefined;
      if (!response?.responseBody) return;
      await options.onDelivered({
        paymentId,
        responseHash: hashResponse(responseBody(response.responseBody, response.responseHeaders))
      });
    });

    const middleware = paymentMiddleware(
      {
        [`${c.req.method} ${c.req.path}`]: {
          accepts: {
            scheme: T3_TERMINAL_SCHEME,
            network: ARC_NETWORK,
            payTo: options.escrowAddress,
            price: { amount: options.price.toString(), asset: options.asset ?? ARC_USDC_ADDRESS },
            extra: {
              paymentId,
              dealSalt,
              seller: options.seller,
              disputeWindow: options.windowSeconds,
              specHash
            }
          },
          resource: c.req.url,
          description: "Escrow-backed T3 Terminal payment",
          mimeType: "application/json",
          unpaidResponseBody: async () => ({
            contentType: "application/json",
            body: { error: "payment required", paymentId, specHash }
          }),
          settlementFailedResponseBody: async (_context, result) => ({
            contentType: "application/json",
            body: {
              error: result.errorReason ?? "settlement failed",
              paymentId,
              specHash
            }
          })
        }
      },
      server
    );

    c.header("x-t3-terminal-payment-id", paymentId);
    return middleware(c, next);
  };
}

export function createEscrowSettlementHook(input: {
  walletClient: WalletClient;
  escrowAddress: Address;
  seller: Address;
  amount: bigint;
  windowSeconds: number;
}) {
  return async (settlement: {
    paymentId: Hex;
    dealSalt: Hex;
    specHash: Hex;
    authorization: Eip3009Authorization;
  }) =>
    input.walletClient.writeContract({
      address: input.escrowAddress,
      abi: t3TerminalEscrowAbi,
      functionName: "open",
      chain: input.walletClient.chain ?? null,
      account: input.walletClient.account ?? null,
      args: [
        {
          id: settlement.paymentId,
          salt: settlement.dealSalt,
          seller: input.seller,
          amount: input.amount,
          window: BigInt(input.windowSeconds),
          specHash: settlement.specHash,
          buyer: settlement.authorization.buyer,
          validAfter: settlement.authorization.validAfter,
          validBefore: settlement.authorization.validBefore,
          nonce: settlement.authorization.nonce,
          v: settlement.authorization.v,
          r: settlement.authorization.r,
          s: settlement.authorization.s
        }
      ]
    });
}

export function createEscrowDeliveryHook(input: {
  walletClient: WalletClient;
  escrowAddress: Address;
}) {
  return async (delivery: { paymentId: Hex; responseHash: Hex }) =>
    input.walletClient.writeContract({
      address: input.escrowAddress,
      abi: t3TerminalEscrowAbi,
      functionName: "markDelivered",
      chain: input.walletClient.chain ?? null,
      account: input.walletClient.account ?? null,
      args: [delivery.paymentId, delivery.responseHash]
    });
}

type DealTerms = {
  paymentId: Hex;
  dealSalt: Hex;
  specHash: Hex;
  seller: Address;
  amount: bigint;
  windowSeconds: number;
};

class T3TerminalEvmScheme implements SchemeNetworkServer {
  readonly scheme = T3_TERMINAL_SCHEME;

  async parsePrice(price: Price, _network: Network): Promise<AssetAmount> {
    if (typeof price !== "object" || !price.asset || !price.amount) {
      throw new Error("T3 Terminal payments require an explicit asset and atomic amount");
    }
    return price;
  }

  async enhancePaymentRequirements(
    paymentRequirements: PaymentRequirements,
    _supportedKind: SupportedKind,
    _facilitatorExtensions: string[]
  ): Promise<PaymentRequirements> {
    return paymentRequirements;
  }
}

class T3TerminalFacilitator implements FacilitatorClient {
  constructor(
    private readonly options: T3Terminal402Options,
    private readonly terms: DealTerms
  ) {}

  async getSupported(): Promise<SupportedResponse> {
    return {
      kinds: [{ x402Version: 2, scheme: T3_TERMINAL_SCHEME, network: ARC_NETWORK }],
      extensions: [],
      signers: { [ARC_NETWORK]: [this.options.escrowAddress] }
    };
  }

  async verify(
    paymentPayload: PaymentPayload,
    paymentRequirements: PaymentRequirements
  ): Promise<VerifyResponse> {
    if (!this.options.onSettle) {
      return { isValid: false, invalidReason: "escrow settlement unavailable" };
    }

    const authorization = parseAuthorization(paymentPayload.payload);
    if (!authorization || !requirementsMatch(paymentRequirements, this.options, this.terms)) {
      return { isValid: false, invalidReason: "invalid payment authorization" };
    }
    if (!(await authorizationIsValid(authorization, paymentRequirements, this.options))) {
      return { isValid: false, invalidReason: "invalid payment signature" };
    }
    const expectedId = hashDealAuthorization({
      buyer: authorization.buyer,
      seller: this.terms.seller,
      amount: this.terms.amount,
      window: BigInt(this.terms.windowSeconds),
      specHash: this.terms.specHash,
      validAfter: authorization.validAfter,
      validBefore: authorization.validBefore,
      salt: this.terms.dealSalt
    });
    if (authorization.nonce !== this.terms.paymentId || expectedId !== this.terms.paymentId) {
      return { isValid: false, invalidReason: "invalid payment authorization" };
    }

    return { isValid: true, payer: authorization.buyer };
  }

  async settle(
    paymentPayload: PaymentPayload,
    paymentRequirements: PaymentRequirements
  ): Promise<SettleResponse> {
    const verification = await this.verify(paymentPayload, paymentRequirements);
    const authorization = parseAuthorization(paymentPayload.payload);
    if (!verification.isValid || !authorization || !this.options.onSettle) {
      return {
        success: false,
        errorReason: verification.invalidReason ?? "invalid payment authorization",
        transaction: "",
        network: ARC_NETWORK
      };
    }

    try {
      const transaction = await this.options.onSettle({
        paymentId: this.terms.paymentId,
        dealSalt: this.terms.dealSalt,
        specHash: this.terms.specHash,
        authorization
      });
      return {
        success: true,
        payer: authorization.buyer,
        transaction: transaction ?? this.terms.paymentId,
        network: ARC_NETWORK,
        amount: this.terms.amount.toString()
      };
    } catch (error) {
      return {
        success: false,
        errorReason: error instanceof Error ? error.message : "escrow settlement failed",
        payer: authorization.buyer,
        transaction: "",
        network: ARC_NETWORK
      };
    }
  }
}

async function authorizationIsValid(
  authorization: Eip3009Authorization,
  requirements: PaymentRequirements,
  options: T3Terminal402Options
): Promise<boolean> {
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (authorization.validAfter >= now || authorization.validBefore <= now) return false;

  try {
    return await verifyTypedData({
      address: authorization.buyer,
      domain: {
        name: options.assetName ?? "USDC",
        version: options.assetVersion ?? "2",
        chainId: options.chainId ?? ARC_CHAIN_ID,
        verifyingContract: requirements.asset as Address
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
      message: {
        from: authorization.buyer,
        to: requirements.payTo as Address,
        value: BigInt(requirements.amount),
        validAfter: authorization.validAfter,
        validBefore: authorization.validBefore,
        nonce: authorization.nonce
      },
      signature: serializeSignature({
        r: authorization.r,
        s: authorization.s,
        v: BigInt(authorization.v)
      })
    });
  } catch {
    return false;
  }
}

function requirementsMatch(
  requirements: PaymentRequirements,
  options: T3Terminal402Options,
  terms: DealTerms
): boolean {
  const extra = requirements.extra;
  return (
    requirements.scheme === T3_TERMINAL_SCHEME &&
    requirements.network === ARC_NETWORK &&
    requirements.asset.toLowerCase() === (options.asset ?? ARC_USDC_ADDRESS).toLowerCase() &&
    requirements.payTo.toLowerCase() === options.escrowAddress.toLowerCase() &&
    requirements.amount === options.price.toString() &&
    extra.paymentId === terms.paymentId &&
    extra.dealSalt === terms.dealSalt &&
    extra.specHash === terms.specHash &&
    extra.seller === terms.seller &&
    extra.disputeWindow === terms.windowSeconds
  );
}

function defaultSpec(c: Context) {
  return {
    method: c.req.method,
    path: c.req.path,
    query: c.req.query()
  };
}

function requestBytes32(c: Context, name: string): Hex | undefined {
  const value = c.req.header(name);
  if (!value) return undefined;
  if (!/^0x[a-fA-F0-9]{64}$/.test(value)) throw new Error(`invalid ${name}`);
  return value as Hex;
}

function responseBody(body: Buffer, headers?: Record<string, string>): unknown {
  const text = body.toString("utf8");
  const contentType =
    Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === "content-type")?.[1] ?? "";
  if (!contentType.includes("application/json")) return text;
  return JSON.parse(text) as unknown;
}

function parseAuthorization(payload: Record<string, unknown>): Eip3009Authorization | undefined {
  try {
    const raw = payload.authorization as Record<string, unknown>;
    const v = Number(raw.v);
    if (
      typeof raw.buyer !== "string" ||
      !/^0x[a-fA-F0-9]{40}$/.test(raw.buyer) ||
      typeof raw.validAfter !== "string" ||
      typeof raw.validBefore !== "string" ||
      typeof raw.nonce !== "string" ||
      typeof raw.r !== "string" ||
      typeof raw.s !== "string" ||
      !/^0x[a-fA-F0-9]{64}$/.test(raw.nonce) ||
      !/^0x[a-fA-F0-9]{64}$/.test(raw.r) ||
      !/^0x[a-fA-F0-9]{64}$/.test(raw.s) ||
      !Number.isInteger(v)
    ) {
      return undefined;
    }
    return {
      buyer: raw.buyer as Address,
      validAfter: BigInt(raw.validAfter),
      validBefore: BigInt(raw.validBefore),
      nonce: raw.nonce as Hex,
      v,
      r: raw.r as Hex,
      s: raw.s as Hex
    };
  } catch {
    return undefined;
  }
}
