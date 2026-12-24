import assert from "node:assert/strict";
import test from "node:test";
import { decodeFunctionData, namehash } from "viem";
import {
  buildRegisterSubnameCall,
  buildReputationTextRecords,
  buildRevokeTrustedSubnameCall,
  t3TerminalTextKeys,
  isWrappedName,
  nameWrapperAbi,
  splitSubname,
  trustedBadgeName
} from "../src/index.js";

test("builds T3 Terminal ENS text records", () => {
  const records = buildReputationTextRecords({
    score: 475,
    won: 3,
    lost: 1,
    volume: 25_000_000n,
    x402Endpoint: "https://x402.example",
    principal: "principal.eth"
  });

  assert.deepEqual(Object.keys(records).sort(), [...t3TerminalTextKeys].sort());
  assert.equal(records["t3-terminal.score"], "475");
  assert.equal(records["t3-terminal.volume"], "25000000");
  assert.equal(records["agent.principal"], "principal.eth");
});

test("splits full ENS subnames into label and parent", () => {
  assert.deepEqual(splitSubname("data-oracle.agents.t3-terminal.eth"), {
    name: "data-oracle.agents.t3-terminal.eth",
    label: "data-oracle",
    parentName: "agents.t3-terminal.eth"
  });
  assert.throws(() => splitSubname("t3-terminal.eth"), /expected a full ENS subname/);
});

test("builds wrapped subname registration calls", () => {
  const call = buildRegisterSubnameCall({
    nameWrapper: "0x0000000000000000000000000000000000000001",
    name: "alice.people.t3-terminal.eth",
    owner: "0x0000000000000000000000000000000000000002",
    resolver: "0x0000000000000000000000000000000000000003",
    ttl: 60n,
    fuses: 0,
    expiry: 1_800_000_000n
  });

  assert.equal(call.to, "0x0000000000000000000000000000000000000001");
  const decoded = decodeFunctionData({ abi: nameWrapperAbi, data: call.data });
  assert.equal(decoded.functionName, "setSubnodeRecord");
  assert.deepEqual(decoded.args, [
    namehash("people.t3-terminal.eth"),
    "alice",
    "0x0000000000000000000000000000000000000002",
    "0x0000000000000000000000000000000000000003",
    60n,
    0,
    1_800_000_000n
  ]);
});

test("builds trust badge names and revoke calls", () => {
  assert.equal(trustedBadgeName("data-oracle", "agents.t3-terminal.eth"), "trusted.data-oracle.agents.t3-terminal.eth");

  const call = buildRevokeTrustedSubnameCall({
    nameWrapper: "0x0000000000000000000000000000000000000001",
    parentName: "data-oracle.agents.t3-terminal.eth",
    label: "trusted"
  });

  assert.equal(call.to, "0x0000000000000000000000000000000000000001");
  const decoded = decodeFunctionData({ abi: nameWrapperAbi, data: call.data });
  assert.equal(decoded.functionName, "setRecord");
  assert.deepEqual(decoded.args, [
    namehash("trusted.data-oracle.agents.t3-terminal.eth"),
    "0x0000000000000000000000000000000000000000",
    "0x0000000000000000000000000000000000000000",
    0n
  ]);
});

test("checks wrapped badge state by full name", async () => {
  let call: { functionName?: string; args?: readonly unknown[] } | undefined;
  const client = {
    readContract: async (input: { functionName?: string; args?: readonly unknown[] }) => {
      call = input;
      return true;
    }
  };

  assert.equal(
    await isWrappedName(
      client as never,
      "0x0000000000000000000000000000000000000001",
      "trusted.data-oracle.agents.t3-terminal.eth"
    ),
    true
  );
  assert.equal(call?.functionName, "isWrapped");
  assert.deepEqual(call?.args, [namehash("trusted.data-oracle.agents.t3-terminal.eth")]);
});
