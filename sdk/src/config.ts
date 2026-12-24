import type { Address } from "viem";

export const ARC_CHAIN_ID = 5_042_002;
export const ARC_RPC_URL = "https://rpc.testnet.arc.network";
export const ARC_WS_URL = "wss://rpc.testnet.arc.network";
export const ARC_EXPLORER_URL = "https://testnet.arcscan.app";
export const ARC_USDC_ADDRESS = "0x3600000000000000000000000000000000000000" as Address;
export const ARC_EURC_ADDRESS = "0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a" as Address;

export const arcTestnet = {
  id: ARC_CHAIN_ID,
  name: "Arc Testnet",
  nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
  rpcUrls: {
    default: { http: [ARC_RPC_URL], webSocket: [ARC_WS_URL] }
  },
  blockExplorers: {
    default: { name: "Arcscan", url: ARC_EXPLORER_URL }
  },
  testnet: true
} as const;

export type T3TerminalAddresses = {
  escrow?: Address;
  reputation?: Address;
  verifier?: Address;
  usdc: Address;
  eurc: Address;
};

export function loadT3TerminalAddresses(env: NodeJS.ProcessEnv = process.env): T3TerminalAddresses {
  return {
    escrow: asAddress(env.T3_TERMINAL_ESCROW_ADDRESS),
    reputation: asAddress(env.REPUTATION_ADDRESS),
    verifier: asAddress(env.VERIFIER_ADDRESS),
    usdc: asAddress(env.ARC_USDC_ADDRESS) ?? ARC_USDC_ADDRESS,
    eurc: asAddress(env.ARC_EURC_ADDRESS) ?? ARC_EURC_ADDRESS
  };
}

function asAddress(value: string | undefined): Address | undefined {
  if (!value || !/^0x[a-fA-F0-9]{40}$/.test(value)) return undefined;
  return value as Address;
}
