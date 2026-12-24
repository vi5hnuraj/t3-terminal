import { createHash } from "node:crypto";
import { canonicalJson } from "./approvalGate.js";

export type DelegationGrant = {
  grantee: string;
  contract_id: string;
  function: string;
  scopes: unknown[];
  version_req?: string;
  allowed_hosts?: string[];
  [key: string]: unknown;
};

export type DelegationDocument = {
  grants: DelegationGrant[];
  discover_dids: string[];
  [key: string]: unknown;
};

export type GrantTriple = Pick<DelegationGrant, "grantee" | "contract_id" | "function">;

export type DelegationVerification = {
  ok: boolean;
  reasons: string[];
  expected: DelegationDocument;
  actual: DelegationDocument;
};

export const VAULT_GRANT_VERSION_REQ = "0.1.0";

/** The exact grant row approved for the wallet agent: check only, no data scopes, no egress hosts. */
export function buildCheckGrant(input: {
  agentDid: string;
  contractId: string;
  versionReq?: string;
}): DelegationGrant {
  return {
    grantee: input.agentDid,
    contract_id: input.contractId,
    version_req: input.versionReq ?? VAULT_GRANT_VERSION_REQ,
    scopes: [],
    allowed_hosts: [],
    function: "check"
  };
}

function sameTriple(a: GrantTriple, b: GrantTriple): boolean {
  return a.grantee === b.grantee && a.contract_id === b.contract_id && a.function === b.function;
}

function grantKey(grant: DelegationGrant): string {
  return canonicalJson(grant);
}

function normalizeDocument(document: unknown): DelegationDocument {
  const candidate = (document ?? {}) as Partial<DelegationDocument>;
  return {
    ...candidate,
    grants: Array.isArray(candidate.grants) ? candidate.grants : [],
    discover_dids: Array.isArray(candidate.discover_dids) ? candidate.discover_dids : []
  };
}

/**
 * Expected full document after one read-merge-write grant. Existing rows with
 * the same (grantee, contract_id, function) triple are replaced; every other
 * row and discover_dids are preserved exactly.
 */
export function expectedDocumentAfterGrant(
  before: DelegationDocument,
  grant: DelegationGrant
): DelegationDocument {
  const source = normalizeDocument(before);
  let replaced = false;
  const grants = source.grants.map((row) => {
    if (!sameTriple(row, grant)) return row;
    replaced = true;
    return grant;
  });
  if (!replaced) grants.push(grant);
  return { ...source, grants, discover_dids: [...source.discover_dids] };
}

export function hashDelegationDocument(document: DelegationDocument): string {
  return createHash("sha256").update(canonicalJson(normalizeDocument(document))).digest("hex");
}

function multiset(values: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

function sameMultiset(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const counts = multiset(a);
  for (const value of b) {
    const left = counts.get(value) ?? 0;
    if (left === 0) return false;
    counts.set(value, left - 1);
  }
  return [...counts.values()].every((count) => count === 0);
}

function documentExtras(document: DelegationDocument): Record<string, unknown> {
  const { grants: _grants, discover_dids: _discover, ...extras } = document;
  return extras;
}

/**
 * Compare the complete delegation document before and after a grant. Any
 * changed/removed existing grant, added extra grant, changed discover_dids, or
 * changed document-level field stops the pilot.
 */
export function verifyDelegationGrant(input: {
  before: DelegationDocument;
  after: DelegationDocument;
  grant: DelegationGrant;
}): DelegationVerification {
  const before = normalizeDocument(input.before);
  const actual = normalizeDocument(input.after);
  const expected = expectedDocumentAfterGrant(before, input.grant);
  const reasons: string[] = [];

  const targetRows = actual.grants.filter((row) => sameTriple(row, input.grant));
  if (targetRows.length !== 1) {
    reasons.push(`expected exactly one target grant, found ${targetRows.length}`);
  } else if (grantKey(targetRows[0] as DelegationGrant) !== grantKey(input.grant)) {
    reasons.push("target grant row differs from the approved exact grant");
  }

  const actualOther = actual.grants.filter((row) => !sameTriple(row, input.grant)).map(grantKey);
  const expectedOther = expected.grants.filter((row) => !sameTriple(row, input.grant)).map(grantKey);
  if (!sameMultiset(actualOther, expectedOther)) {
    reasons.push("existing delegation grants changed unexpectedly");
  }

  if (!sameMultiset(actual.discover_dids, before.discover_dids)) {
    reasons.push("discover_dids changed unexpectedly");
  }

  if (canonicalJson(documentExtras(actual)) !== canonicalJson(documentExtras(before))) {
    reasons.push("delegation document-level fields changed unexpectedly");
  }

  return { ok: reasons.length === 0, reasons, expected, actual };
}
