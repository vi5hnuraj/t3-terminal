# CRE workflow

This workflow listens for `Disputed(bytes32)` on Arc Testnet, reads the
escrowed `specHash` and `responseHash`, calls the Confidential HTTP attester
with those expected hashes plus the evidence URIs, and writes a CRE report
through the configured Chainlink forwarder to `Verifier.onReport`.
Deploy `Verifier` with the Arc forwarder address in `CRE_FORWARDER_ADDRESS`
and the workflow account address in `CRE_WORKFLOW_OWNER_ADDRESS`.

Run the local evidence and attester service:

```bash
pnpm --filter @t3-terminal/cre attester
```

Run locally:

```bash
pnpm cre:check
cp cre/config.example.json cre/config.json
cp cre/secrets.yaml.example cre/secrets.yaml
export T3_TERMINAL_ATTESTER_API_KEY=...
cre workflow simulate cre -T staging-settings --evm-tx-hash "$DISPUTE_TX_HASH"
```

Deploy after simulation passes:

```bash
cre workflow deploy cre -T production-settings
```
