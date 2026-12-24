import {
  ConfidentialHTTPClient,
  EVMClient,
  Runner,
  encodeCallMsg,
  handler,
  httpRequest,
  json,
  logTriggerConfig,
  ok,
  prepareReportRequest,
  type EVMLog,
  type Runtime
} from "@chainlink/cre-sdk";
import {
  bytesToHex,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  parseAbi,
  parseAbiParameters,
  toBytes,
  type Address,
  type Hex
} from "viem";
import { z } from "zod";
import { evidenceUri } from "./evidence.js";

const configSchema = z.object({
  escrowAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  verifierAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  attesterUrl: z.string().regex(/^https:\/\/.+/),
  evidenceBaseUrl: z.string().regex(/^https:\/\/.+/),
  owner: z.string().default(""),
  secretNamespace: z.string().default("main")
});

type Config = z.output<typeof configSchema>;
type RawConfig = z.input<typeof configSchema>;

const evm = new EVMClient(EVMClient.SUPPORTED_CHAIN_SELECTORS["arc-testnet"]);
const confidentialHttp = new ConfidentialHTTPClient();
const disputedTopic = keccak256(toBytes("Disputed(bytes32)"));
const reportParameters = parseAbiParameters("bytes32 id, bool deliveredOk, bytes attestation");
const escrowReadAbi = parseAbi([
  "function deals(bytes32) view returns (address buyer,address seller,uint128 amount,uint64 deadline,bytes32 specHash,bytes32 responseHash,uint8 status)"
]);

type AttesterVerdict = {
  deliveredOk: boolean;
  attestation: Hex;
  reason?: string;
};

function onDisputed(runtime: Runtime<Config>, log: EVMLog) {
  const id = topicToBytes32(log.topics[1]);
  const hashes = readDealHashes(runtime, id);
  const verdict = callAttester(runtime, id, hashes);
  const payload = encodeAbiParameters(reportParameters, [id, verdict.deliveredOk, verdict.attestation]);
  const report = runtime.report(prepareReportRequest(payload)).result();

  evm.writeReport(runtime, {
    receiver: runtime.config.verifierAddress as Address,
    report
  }).result();

  runtime.log(`resolved ${id}: deliveredOk=${verdict.deliveredOk}`);
  return {
    id,
    deliveredOk: verdict.deliveredOk,
    reason: verdict.reason ?? ""
  };
}

function callAttester(
  runtime: Runtime<Config>,
  id: Hex,
  hashes: { specHash: Hex; responseHash: Hex }
): AttesterVerdict {
  const response = confidentialHttp
    .sendRequest(runtime, {
      request: httpRequest({
        url: runtime.config.attesterUrl,
        method: "POST",
        headers: {
          Authorization: "Bearer {{.attesterApiKey}}",
          "content-type": "application/json"
        },
        body: {
          paymentId: id,
          specUri: evidenceUri(runtime.config.evidenceBaseUrl, "spec", id),
          responseUri: evidenceUri(runtime.config.evidenceBaseUrl, "response", id),
          expectedSpecHash: hashes.specHash,
          expectedResponseHash: hashes.responseHash
        }
      }),
      vaultDonSecrets: [
        {
          key: "attesterApiKey",
          namespace: runtime.config.secretNamespace,
          owner: runtime.config.owner
        }
      ]
    })
    .result();

  if (!ok(response)) throw new Error(`attester failed: ${response.statusCode}`);
  return parseVerdict(json(response));
}

function readDealHashes(runtime: Runtime<Config>, id: Hex): { specHash: Hex; responseHash: Hex } {
  const data = encodeFunctionData({ abi: escrowReadAbi, functionName: "deals", args: [id] });
  const reply = evm
    .callContract(runtime, {
      call: encodeCallMsg({
        from: runtime.config.verifierAddress as Address,
        to: runtime.config.escrowAddress as Address,
        data
      })
    })
    .result();
  const result = decodeFunctionResult({
    abi: escrowReadAbi,
    functionName: "deals",
    data: bytesToHex(reply.data)
  });

  return { specHash: result[4], responseHash: result[5] };
}

function initWorkflow(config: Config) {
  return [
    handler(
      evm.logTrigger(
        logTriggerConfig({
          addresses: [config.escrowAddress as Hex],
          topics: [[disputedTopic]],
          confidence: "SAFE"
        })
      ),
      onDisputed
    )
  ];
}

export async function main() {
  const runner = await Runner.newRunner<Config, RawConfig>({ configSchema });
  await runner.run(initWorkflow);
}

function parseVerdict(value: unknown): AttesterVerdict {
  const parsed = z
    .object({
      deliveredOk: z.boolean(),
      attestation: z.string().regex(/^0x[a-fA-F0-9]+$/),
      reason: z.string().optional()
    })
    .parse(value);

  return {
    deliveredOk: parsed.deliveredOk,
    attestation: parsed.attestation as Hex,
    reason: parsed.reason
  };
}

function topicToBytes32(topic: Uint8Array | undefined): Hex {
  const hex = bytesToHex(topic ?? new Uint8Array());
  if (hex.length !== 66) throw new Error("missing dispute id topic");
  return hex as Hex;
}
