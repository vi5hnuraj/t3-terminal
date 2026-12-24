import { readFile, writeFile } from "node:fs/promises";
import {
  T3nClient,
  setEnvironment,
  loadWasmComponent,
  resolveTrustAnchor,
  eth_get_address,
  metamask_sign,
  createEthAuthInput,
  TenantClient,
  getNodeUrl,
  toBaseUnits,
  getContractVersion,
  fanOutGrant,
  invoke,
  type BoundGrant,
  createOrgDataClientFromSession,
} from "@terminal3/t3n-sdk";

// UNSAFE / NON-AUTHORITATIVE: this quickstart script calls the raw T3 SDK and
// bypasses T3 Terminal approval gates. It is not part of the trusted T3 Terminal
// authorization boundary. Ordinary execution is blocked before any SDK call,
// credential use, or mutation. Two explicit signals are required to run it.
if (
  process.env.T3_TERMINAL_ENABLE_UNSAFE_QUICKSTART !== "1" ||
  !process.argv.includes("--unsafe-i-understand-this-bypasses-t3-terminal-gates")
) {
  console.error(
    "quickstart.ts is disabled: it is not part of T3 Terminal and can mutate live T3 state. " +
      "Use the approval-gated operator workflow in @t3-terminal/agents. " +
      "To run this unsafe local experiment anyway, set T3_TERMINAL_ENABLE_UNSAFE_QUICKSTART=1 " +
      "and pass --unsafe-i-understand-this-bypasses-t3-terminal-gates."
  );
  process.exit(1);
}

setEnvironment("testnet");

const ENV_PATH = ".env";
const hasFlag = (flag: string) => process.argv.includes(flag);

async function readEnvLines(): Promise<string[]> {
  try {
    return (await readFile(ENV_PATH, "utf8")).split(/\r?\n/);
  } catch {
    return [];
  }
}

async function saveEnv(updates: Record<string, string>): Promise<void> {
  const lines = await readEnvLines();
  for (const [key, value] of Object.entries(updates)) {
    const idx = lines.findIndex((line) => line.startsWith(`${key}=`));
    const next = `${key}=${value}`;
    if (idx >= 0) lines[idx] = next;
    else lines.push(next);
  }
  await writeFile(ENV_PATH, `${lines.join("\n").replace(/\n+$/, "")}\n`, { mode: 0o600 });
}

const T3N_API_KEY = process.env.T3N_API_KEY;
if (!T3N_API_KEY) {
  throw new Error("T3N_API_KEY is not set. Put it in my-t3n-app/.env and rerun with --env-file=.env.");
}

const wasmComponent = await loadWasmComponent();
const address = eth_get_address(T3N_API_KEY);
const t3n = new T3nClient({
  trustAnchor: await resolveTrustAnchor("testnet"),
  wasmComponent,
  handlers: { EthSign: metamask_sign(address, undefined, T3N_API_KEY) },
});
await t3n.handshake();
const did = await t3n.authenticate(createEthAuthInput(address));
const tenantDid = did.value;
console.log("Connected as:", tenantDid);

const tenant = new TenantClient({ t3n, baseUrl: getNodeUrl(), tenantDid });
await tenant.tenant.me();
console.log("TenantClient ready.");

// Organisation: reuse saved ORG_DID, else an existing org from myOrgs(), else create once.
let orgDid = process.env.ORG_DID;
if (!orgDid) {
  const existingOrgs = await t3n.myOrgs();
  if (existingOrgs.length > 0) {
    orgDid = existingOrgs[0].value;
    console.log("Reusing organisation", orgDid);
  } else {
    orgDid = (await t3n.createOrganisation("T3 Terminal")).value;
    console.log("Created organisation", orgDid);
  }
  await saveEnv({ ORG_DID: orgDid });
}

// Agent: reuse saved AGENT_DID, else list org agents before creating one.
let agentDid = process.env.AGENT_DID;
let agentApiKey = process.env.AGENT_API_KEY;
const orgData = createOrgDataClientFromSession(t3n, getNodeUrl());
if (!agentDid) {
  const { agents } = await orgData.listAgents({ orgDid });
  const existingAgent = agents.find((a) => a.name === "T3 Terminal Vault Agent") ?? agents[0];
  if (existingAgent) {
    agentDid = existingAgent.did;
    if (!agentApiKey) {
      throw new Error(`Agent ${agentDid} already exists but AGENT_API_KEY is not saved. Restore it in .env before rerunning.`);
    }
    await saveEnv({ AGENT_DID: agentDid });
    console.log("Reusing agent", agentDid);
  } else {
    const agent = await t3n.createAgent(orgDid, "T3 Terminal Vault Agent");
    agentDid = agent.agentDid.value;
    agentApiKey = agent.apiKey;
    await saveEnv({ AGENT_DID: agentDid, AGENT_API_KEY: agentApiKey });
    console.log("Created agent", agentDid, "(API key saved to .env)");
  }
} else if (!agentApiKey) {
  throw new Error("AGENT_DID is saved but AGENT_API_KEY is missing from .env.");
}

// Fund once.
if (process.env.AGENT_FUNDED !== "1") {
  await t3n.fundAgent(agentDid, toBaseUnits(5));
  await saveEnv({ AGENT_FUNDED: "1" });
  console.log(`Funded ${agentDid} with 5 credits`);
} else {
  console.log("Agent already funded (skipping)");
}

const { agents } = await orgData.listAgents({ orgDid });
console.log("Agents:", agents.map((a) => `${a.name} (${a.did})`));

const balance = await t3n.getBalance();
console.log("Your balance:", balance.available, "base units (about", Number(balance.available) / 1_000_000, "credits)");

const tenantId = tenantDid.slice("did:t3n:".length);
const CONTRACT_TAIL = "vault";
const CONTRACT_VERSION = "0.1.0";
const contractName = `z:${tenantId}:${CONTRACT_TAIL}`;
const WASM_PATH = "../agent-vault-starter/target/wasm32-wasip2/release/agent_vault_starter.wasm";

if (hasFlag("--register")) {
  let contractId = process.env.CONTRACT_ID ? Number(process.env.CONTRACT_ID) : undefined;
  if (contractId !== undefined) {
    console.log(`${contractName} already registered, CONTRACT_ID=${contractId}`);
  } else {
    try {
      const result = await tenant.contracts.register({
        tail: CONTRACT_TAIL,
        version: CONTRACT_VERSION,
        wasm: await readFile(WASM_PATH),
      });
      contractId = result.contract_id;
      await saveEnv({
        CONTRACT_ID: String(contractId),
        CONTRACT_TAIL,
        CONTRACT_VERSION,
        CONTRACT_NAME: contractName,
      });
      console.log(`registered ${contractName} as contract id ${contractId} — saved CONTRACT_ID=${contractId}`);
    } catch (err) {
      if (!/not higher than current version/i.test(String((err as Error).message))) throw err;
      console.log(`${contractName} ${CONTRACT_VERSION} is already registered.`);
    }
  }

  if (contractId !== undefined) {
    const acl = { writers: { only: [contractId] }, readers: { only: [contractId] } };
    try {
      await tenant.maps.create({ tail: "vault", visibility: "private", ...acl });
      console.log(`created map z:${tenantId}:vault for contract id ${contractId}`);
    } catch (err) {
      if (!/already.?exists/i.test(String((err as Error).message))) throw err;
      await tenant.maps.update("vault", acl);
      console.log(`map z:${tenantId}:vault already existed — now granted to contract id ${contractId}`);
    }
  }
}

if (hasFlag("--store")) {
  const contractVersion = await getContractVersion(getNodeUrl(), contractName);
  const customer = JSON.parse(await readFile("customer.json", "utf8"));
  const stored = await t3n.executeAndDecode({
    contract_id: contractName,
    contract_version: contractVersion,
    function_name: "store",
    input: customer,
  });
  console.log("store:", JSON.stringify(stored));
}

if (hasFlag("--grant")) {
  await t3n.updateMemberDelegation(
    fanOutGrant<BoundGrant>(
      {
        grantee: agentDid,
        contract_id: contractName,
        scopes: [],
        allowed_hosts: [],
      },
      ["check"],
    ),
  );
  console.log(`granted ${agentDid} -> ${contractName}:check`);
}

if (hasFlag("--check")) {
  const contractVersion = await getContractVersion(getNodeUrl(), contractName);
  const result = await invoke({
    baseUrl: getNodeUrl(),
    apiKey: agentApiKey!,
    request: {
      contract_id: contractName,
      contract_version: contractVersion,
      function_name: "check",
      pii_did: tenantDid,
      input: {
        rules: {
          min_age: 18,
          residency_in: ["GB", "IE"],
          kyc_verified: true,
          id_not_expired: true,
          min_monthly_income_cents: 300000,
          account_open_min_months: 12,
        },
      },
    },
  });
  console.log("check:", JSON.stringify(result));
}

if (hasFlag("--try-store")) {
  const contractVersion = await getContractVersion(getNodeUrl(), contractName);
  try {
    await invoke({
      baseUrl: getNodeUrl(),
      apiKey: agentApiKey!,
      request: {
        contract_id: contractName,
        contract_version: contractVersion,
        function_name: "store",
        pii_did: tenantDid,
        input: {},
      },
    });
    console.log("unexpected: store succeeded");
  } catch (err) {
    console.log("store refused, as expected:", (err as Error).message);
  }
}

if (hasFlag("--log")) {
  const page = await t3n.getActivityLog({ limit: 20, custom: { vault_op: "check" } });
  for (const e of page.entries) {
    console.log(e.caller_type, e.actor, "for", e.on_behalf_of, e.function, e.outcome, e.custom);
  }
}
