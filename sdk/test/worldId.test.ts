import assert from "node:assert/strict";
import test from "node:test";
import { decodeAbiParameters, parseAbiParameters } from "viem";
import {
  encodeWorldIdV4RegistrationProof,
  worldIdAction,
  worldIdRegistrationSignalHash
} from "../src/index.js";

const agent = "0x000000000000000000000000000000000000a11c";
const principalId = "0x9999999999999999999999999999999999999999999999999999999999999999";
const params = parseAbiParameters(
  "uint256 nullifier,uint256 action,uint64 rpId,uint256 nonce,uint256 signalHash,uint64 expiresAtMin,uint64 issuerSchemaId,uint256 credentialGenesisIssuedAtMin,uint256[5] proof"
);

test("encodes World ID v4 registration proof for the verifier adapter", () => {
  const action = worldIdAction("t3-terminal-register-agent");
  const encoded = encodeWorldIdV4RegistrationProof({
    agent,
    principalId,
    nullifier: 123n,
    action,
    rpId: 42,
    nonce: 9n,
    expiresAtMin: 3_000_000,
    issuerSchemaId: 7,
    proof: [1n, 2n, 3n, 4n, 5n]
  });
  const decoded = decodeAbiParameters(params, encoded);

  assert.equal(decoded[0], 123n);
  assert.equal(decoded[1], action);
  assert.equal(decoded[2], 42n);
  assert.equal(decoded[4], worldIdRegistrationSignalHash(agent, principalId));
  assert.deepEqual(decoded[8], [1n, 2n, 3n, 4n, 5n]);
});

test("rejects World ID registration proofs with mismatched signal hash", () => {
  assert.throws(
    () =>
      encodeWorldIdV4RegistrationProof({
        agent,
        principalId,
        nullifier: 123n,
        action: worldIdAction("t3-terminal-register-agent"),
        rpId: 42,
        nonce: 9n,
        signalHash: 999n,
        expiresAtMin: 3_000_000,
        issuerSchemaId: 7,
        proof: [1n, 2n, 3n, 4n, 5n]
      }),
    /signalHash/
  );
});
