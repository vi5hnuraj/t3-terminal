import {
  AlertTriangle,
  BadgeCheck,
  CircleDollarSign,
  Play,
  RotateCcw,
  Scale,
  ShieldCheck
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  watchDashboardChain,
  type DashboardChainUpdate,
  type DashboardEnv
} from "./chain.js";

type Scenario = "honest" | "bad" | "confidential";
type StageState = "idle" | "active" | "done" | "bad";
type FeedItem = { tool: string; detail: string; tone?: "good" | "bad" };
type BuyerActivity = {
  tool: string;
  phase: "started" | "completed" | "failed";
  detail: string;
};
type SpecDiffLike = {
  deliveredOk?: boolean;
  verdict?: string;
  missingTerms?: string[];
};
type ReputationLike = {
  score?: number;
  principal?: { volume?: string | number } | null;
};
type TransactionItem = {
  paymentId: string;
  status: string;
  event: string;
  mode: Scenario;
  responseHash?: string;
  verdict?: string;
  updatedAt: string;
};
type LocalDemoResponse = {
  ok: boolean;
  source: string;
  mode: Scenario;
  paymentId: string;
  status: string;
  outcome?: { status?: string };
  attester: {
    deliveredOk: boolean;
    attestation: string;
    specHash?: string;
    responseHash?: string;
    engine?: string;
    reason?: string;
    answers?: Record<string, boolean>;
  };
      verification?: {
      backend: string;
      result: string;
      receiptHash: string;
      receiptType?: string;
      signed?: boolean;
      verifierDid?: string;
      answers?: Record<string, boolean>;
    };
  identity?: {
    buyerDid: string;
    sellerDid: string;
    verifierDid: string;
    ownerDid: string;
  };
  run: {
    inspection?: { responseHash?: string; specDiff?: SpecDiffLike };
    reputation?: ReputationLike;
    buyerReputation?: ReputationLike;
    activity?: BuyerActivity[];
  };
};
type MetricsResponse = {
  schemaVersion: 2;
  generatedAt: string;
  environment: string;
  source: string;
  adoption: {
    verifiedWallets: number;
    registeredUserDids: number;
    activeAgents: number;
    revokedAgents: number;
    activeUserDids: number;
    activeUserDidsWindowDays: number;
    activeUserDidsInWindow: number;
    genuineUsers: number;
    successfulAgentOperations: number;
    failedAgentOperations: number;
    tenantAdminOperations: number;
    tenantAdminSessionInitOperations: number;
    agentCreditsConsumedBaseUnits: number;
    agentCreditsUnknownOperations: number;
    tenantAdminCreditsConsumedBaseUnits: number;
    tenantAdminCreditsUnknownOperations: number;
    excludedEvents: { demo: number; localTest: number; audit: number; legacy: number };
  };
  demo: {
    events: number;
    escrowsReleased: number;
    escrowsRefunded: number;
    confidentialVerificationsRun: number;
    excludedFromAdoption: boolean;
  };
  legacy: {
    events: number;
    uniqueDids: number;
    t3CreditsConsumedAsRecorded: number;
    excludedFromAdoption: boolean;
  };
  operations: { t3CreditsUnit: string };
};
type AuthState = {
  walletAddress: string;
  csrfToken: string;
  identityType: string;
};
type AgentInfo = {
  agentDid: string;
  status: string;
  keyId: string;
  createdAt: string;
  t3Backend: string;
};
type AgentCheckResult = {
  ok: boolean;
  operationId: string;
  agentDid: string;
  result: Record<string, unknown>;
  credit: { source: string; delta: number | null; confidence: string };
  activity: { seqNo: number | null; hash: string | null; actorVerified: boolean };
  purpose: string;
  note: string;
};
declare global {
  interface Window {
    ethereum?: {
      request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
    };
  }
}
export type PanelState = {
  mode: Scenario;
  paymentId: string;
  buyerScore: number;
  sellerScore: number;
  principalScore: number;
  buyerVolume: string;
  sellerVolume: string;
  status: string;
  verdict: string;
  responseHash: string;
  feed: FeedItem[];
  transactions: TransactionItem[];
  verification?: LocalDemoResponse["verification"];
};

const initialState: PanelState = {
  mode: "honest",
  paymentId: "0x...",
  buyerScore: 400,
  sellerScore: 400,
  principalScore: 400,
  buyerVolume: "0",
  sellerVolume: "0",
  status: "ready",
  verdict: "pending",
  responseHash: "0x...",
  feed: [],
  transactions: []
};

export function App() {
  const [state, setState] = useState<PanelState>(initialState);
  const [running, setRunning] = useState(false);
  const [metrics, setMetrics] = useState<MetricsResponse>();
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [agent, setAgent] = useState<AgentInfo | null>(null);
  const [notice, setNotice] = useState<string>("");
  const [checkResult, setCheckResult] = useState<AgentCheckResult | null>(null);
  const [shareLink, setShareLink] = useState<string>("");

  const stages = useMemo(() => buildStages(state), [state]);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const response = await fetch(`${demoApiBaseUrl()}/metrics`);
        if (!response.ok) return;
        const next = (await response.json()) as MetricsResponse;
        if (!cancelled) setMetrics(next);
      } catch {
        // Metrics panel stays at its last value when the demo API is down.
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const me = await fetch(`${demoApiBaseUrl()}/me`, { credentials: "include" });
        if (me.ok) {
          const body = (await me.json()) as {
            user: { walletAddress: string; identityType: string };
            agent: AgentInfo | null;
          };
          const csrf = await fetch(`${demoApiBaseUrl()}/auth/csrf`, {
            method: "POST",
            credentials: "include"
          });
          if (csrf.ok) {
            const csrfBody = (await csrf.json()) as { csrfToken?: string };
            if (csrfBody.csrfToken && !cancelled) {
              setAuth({
                walletAddress: body.user.walletAddress,
                csrfToken: csrfBody.csrfToken,
                identityType: body.user.identityType
              });
              setAgent(body.agent);
            }
          }
        }
      } catch {
        // Not signed in when the API is down.
      } finally {
        if (!cancelled) setAuthChecked(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function signIn() {
    setNotice("");
    if (!window.ethereum) {
      setNotice("No browser wallet found. Install a wallet extension to sign in.");
      return;
    }
    try {
      const accounts = (await window.ethereum.request({ method: "eth_requestAccounts" })) as string[];
      const address = accounts[0];
      if (!address) throw new Error("no wallet account");
      const nonceResponse = await fetch(`${demoApiBaseUrl()}/auth/nonce`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address, chainId: AUTH_CHAIN_ID })
      });
      const nonceBody = (await nonceResponse.json()) as { message?: string; error?: string };
      if (!nonceResponse.ok || !nonceBody.message) {
        throw new Error(nonceBody.error ?? "sign-in nonce failed");
      }
      const signature = (await window.ethereum.request({
        method: "personal_sign",
        params: [nonceBody.message, address]
      })) as string;
      const verifyResponse = await fetch(`${demoApiBaseUrl()}/auth/verify`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address, signature })
      });
      const verifyBody = (await verifyResponse.json()) as {
        user?: { walletAddress: string; identityType: string };
        csrfToken?: string;
        error?: string;
      };
      if (!verifyResponse.ok || !verifyBody.user || !verifyBody.csrfToken) {
        throw new Error(verifyBody.error ?? "sign-in failed");
      }
      setAuth({
        walletAddress: verifyBody.user.walletAddress,
        csrfToken: verifyBody.csrfToken,
        identityType: verifyBody.user.identityType
      });
      const me = await fetch(`${demoApiBaseUrl()}/me`, { credentials: "include" });
      if (me.ok) setAgent(((await me.json()) as { agent: AgentInfo | null }).agent);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "sign-in failed");
    }
  }

  async function signOut() {
    if (!auth) return;
    try {
      await fetch(`${demoApiBaseUrl()}/auth/logout`, {
        method: "POST",
        credentials: "include",
        headers: { "x-csrf-token": auth.csrfToken }
      });
    } catch {
      // Ignore network errors on sign out.
    }
    setAuth(null);
    setAgent(null);
    setCheckResult(null);
    setShareLink("");
  }

  async function provisionAgent() {
    if (!auth) return;
    setNotice("");
    try {
      const response = await fetch(`${demoApiBaseUrl()}/agent/provision`, {
        method: "POST",
        credentials: "include",
        headers: { "x-csrf-token": auth.csrfToken }
      });
      const body = (await response.json()) as {
        agent?: AgentInfo;
        reused?: boolean;
        error?: string;
        purpose?: string;
      };
      if (!response.ok || !body.agent) throw new Error(body.error ?? "agent provisioning failed");
      setAgent(body.agent);
      setNotice(body.purpose ?? "Agent linked to this verified wallet.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "agent provisioning failed");
    }
  }

  async function runAgentCheck() {
    if (!auth) return;
    setNotice("");
    setCheckResult(null);
    try {
      const response = await fetch(`${demoApiBaseUrl()}/agent/check`, {
        method: "POST",
        credentials: "include",
        headers: { "x-csrf-token": auth.csrfToken }
      });
      const body = (await response.json()) as AgentCheckResult & {
        error?: string;
        reason?: string;
        purpose?: string;
      };
      if (!response.ok) {
        setNotice(`Agent check failed: ${body.reason ?? body.error ?? "unknown error"}`);
        return;
      }
      setCheckResult(body);
      setNotice(body.purpose);
    } catch {
      setNotice("Agent check failed");
    }
  }

  useEffect(
    () =>
      watchDashboardChain(
        viteEnv(),
        (update) => setState((current) => applyChainUpdate(current, update)),
        (error) => console.error(error)
      ),
    []
  );

  async function run(mode: Scenario) {
    if (!auth) {
      setNotice("Sign in with a wallet before running a demo preset.");
      return;
    }
    setRunning(true);
    setState({ ...initialState, mode, status: "running" });

    try {
      const localDemo = await runLocalDemo(mode, auth.csrfToken, (activity) => {
        if (activity.phase === "started") return;
        setState((current) => ({
          ...current,
          feed: [...current.feed, activityFeedItem(activity)]
        }));
      });
      if (localDemo === "unauthorized") {
        setAuth(null);
        setNotice("Session expired. Sign in again.");
        setState({ ...initialState, mode, status: "ready" });
      } else if (localDemo) {
        setState(localDemo);
      } else {
        setState((current) => ({
          ...current,
          status: "ready",
          feed: [
            ...current.feed,
            { tool: "demo_api", detail: "demo API unavailable — run `pnpm demo:web-api`", tone: "bad" }
          ]
        }));
      }
    } finally {
      setRunning(false);
    }
  }

  async function shareProof() {
    if (state.status !== "released" && state.status !== "refunded") return;
    let text = fallbackShareText(state);
    try {
      const response = await fetch(`${demoApiBaseUrl()}/proof/${state.paymentId}`, {
        credentials: "include"
      });
      if (response.ok) {
        const proof = (await response.json()) as { shareText?: string };
        if (proof.shareText) text = proof.shareText;
      }
    } catch {
      // Fall back to public fields already shown in the dashboard.
    }
    window.open(
      `https://twitter.com/intent/tweet?text=${encodeURIComponent(text)}`,
      "_blank",
      "noopener,noreferrer"
    );
  }

  async function createShareLink() {
    if (!auth || (state.status !== "released" && state.status !== "refunded")) return;
    setShareLink("");
    try {
      const response = await fetch(`${demoApiBaseUrl()}/proof/${state.paymentId}/share`, {
        method: "POST",
        credentials: "include",
        headers: { "x-csrf-token": auth.csrfToken }
      });
      const body = (await response.json()) as { path?: string; error?: string };
      if (!response.ok || !body.path) {
        setNotice(body.error ?? "could not create share link");
        return;
      }
      const link = `${demoApiBaseUrl() || window.location.origin}${body.path}`;
      setShareLink(link);
      setNotice("Share link created. Anyone with the link can read this proof until it expires.");
    } catch {
      setNotice("could not create share link");
    }
  }

  async function revokeShareLinks() {
    if (!auth) return;
    setShareLink("");
    try {
      const response = await fetch(`${demoApiBaseUrl()}/proof/${state.paymentId}/share/revoke`, {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": auth.csrfToken
        },
        body: JSON.stringify({})
      });
      const body = (await response.json()) as { revoked?: number; error?: string };
      if (!response.ok) {
        setNotice(body.error ?? "could not revoke share links");
        return;
      }
      setNotice(`Revoked ${body.revoked ?? 0} active share link(s).`);
    } catch {
      setNotice("could not revoke share links");
    }
  }

  return (
    <main className="min-h-screen bg-[var(--bg)] text-[var(--ink)]">
      <div className="mx-auto flex min-h-screen w-full max-w-[1440px] flex-col gap-4 px-4 py-4">
        <header className="topbar">
          <div className="brandMark" aria-hidden="true">
            <Scale size={22} />
          </div>
          <div>
            <h1>T3 Terminal</h1>
            <p>Agent payment escrow on Arc</p>
          </div>
          <div className="actions">
            <button onClick={() => void run("honest")} disabled={running} title="Run honest path">
              <Play size={17} />
              Honest
            </button>
            <button onClick={() => void run("bad")} disabled={running} title="Run bad delivery">
              <AlertTriangle size={17} />
              Bad
            </button>
            <button
              onClick={() => void run("confidential")}
              disabled={running}
              title="Run hash-bound confidential verification (T3 settlement verdict disabled)"
            >
              <ShieldCheck size={17} />
              Confidential
            </button>
            <button onClick={() => setState(initialState)} disabled={running} title="Reset">
              <RotateCcw size={17} />
            </button>
            {auth ? (
              <button onClick={() => void signOut()} title={`Sign out ${auth.walletAddress}`}>
                Verified wallet {auth.walletAddress.slice(0, 6)}...{auth.walletAddress.slice(-4)} · Sign out
              </button>
            ) : (
              <button onClick={() => void signIn()} disabled={!authChecked} title="Sign in with a wallet signature">
                Sign in with wallet
              </button>
            )}
          </div>
        </header>

        {notice ? (
          <div className="metricsPanel" role="status">
            <span>{notice}</span>
          </div>
        ) : null}

        <section className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <div className="metricsPanel">
            <div className="firehoseHeader">
              <h2>T3 agent (mock default; live is approval-gated)</h2>
              <span>{agent ? agent.status : auth ? "not provisioned" : "sign in first"}</span>
            </div>
            <p style={{ fontSize: 12, opacity: 0.8 }}>
              A verified wallet proves control of a wallet key. It is not proof of a person.
            </p>
            {agent ? (
              <div className="evidenceGrid">
                <Metric label="agent DID" value={shortHash(agent.agentDid)} />
                <Metric label="status" value={agent.status} />
                <Metric label="backend" value={agent.t3Backend} />
              </div>
            ) : null}
            <div className="actions" style={{ marginTop: 8 }}>
              <button onClick={() => void provisionAgent()} disabled={!auth || agent?.status === "active"}>
                {agent?.status === "active" ? "Agent exists" : "Create my T3 agent"}
              </button>
              <button onClick={() => void runAgentCheck()} disabled={!auth || agent?.status !== "active"}>
                Run fixed-rule vault check
              </button>
            </div>
            {checkResult ? (
              <div className="evidenceGrid" style={{ marginTop: 8 }}>
                <Metric
                  label="result"
                  value={
                    typeof checkResult.result?.ok === "boolean"
                      ? String(checkResult.result.ok)
                      : "received (response shape unconfirmed)"
                  }
                />
                <Metric label="actor verified" value={String(checkResult.activity.actorVerified)} />
                <Metric
                  label="credit usage"
                  value={
                    checkResult.credit.delta === null
                      ? "unknown"
                      : `${checkResult.credit.delta} base units (${checkResult.credit.source})`
                  }
                />
              </div>
            ) : null}
            <p style={{ fontSize: 12, opacity: 0.8 }}>
              The vault check runs fixed rules against the existing tenant vault record. It does not
              verify your identity. It is not KYC. It is not a settlement verdict.
            </p>
          </div>

          <div className="metricsPanel">
            <div className="firehoseHeader">
              <h2>Adoption metrics (schema v2)</h2>
              <span>{metrics ? metrics.environment : "loading"}</span>
            </div>
            <div className="evidenceGrid">
              <Metric label="Verified wallets" value={String(metrics?.adoption.verifiedWallets ?? 0)} />
              <Metric label="Registered user DIDs" value={String(metrics?.adoption.registeredUserDids ?? 0)} />
              <Metric label="Active user DIDs" value={String(metrics?.adoption.activeUserDids ?? 0)} />
              <Metric label="Genuine users" value={String(metrics?.adoption.genuineUsers ?? 0)} />
              <Metric
                label="Agent ops ok / failed"
                value={`${metrics?.adoption.successfulAgentOperations ?? 0} / ${metrics?.adoption.failedAgentOperations ?? 0}`}
              />
              <Metric label="Tenant admin ops" value={String(metrics?.adoption.tenantAdminOperations ?? 0)} />
              <Metric
                label="Agent credits"
                value={
                  metrics?.adoption.agentCreditsUnknownOperations
                    ? `unknown (${metrics.adoption.agentCreditsUnknownOperations} ops)`
                    : creditsText(metrics?.adoption.agentCreditsConsumedBaseUnits ?? 0)
                }
              />
              <Metric
                label="Tenant credits"
                value={
                  metrics?.adoption.tenantAdminCreditsUnknownOperations
                    ? `unknown (${metrics.adoption.tenantAdminCreditsUnknownOperations} ops)`
                    : creditsText(metrics?.adoption.tenantAdminCreditsConsumedBaseUnits ?? 0)
                }
              />
              <Metric
                label="Excluded demo / local-test / audit / legacy"
                value={`${metrics?.adoption.excludedEvents.demo ?? 0} / ${metrics?.adoption.excludedEvents.localTest ?? 0} / ${metrics?.adoption.excludedEvents.audit ?? 0} / ${metrics?.adoption.excludedEvents.legacy ?? 0}`}
              />
            </div>
            <p style={{ fontSize: 12, opacity: 0.8 }}>
              Legacy metrics file is kept unchanged and excluded from genuine adoption metrics.
            </p>
          </div>

          <div className="metricsPanel">
            <div className="firehoseHeader">
              <h2>Demo totals</h2>
              <span>{metrics ? metrics.source : "loading"}</span>
            </div>
            <div className="evidenceGrid">
              <Metric label="Demo events" value={String(metrics?.demo.events ?? 0)} />
              <Metric label="Escrows released" value={String(metrics?.demo.escrowsReleased ?? 0)} />
              <Metric label="Escrows refunded" value={String(metrics?.demo.escrowsRefunded ?? 0)} />
              <Metric
                label="Confidential checks"
                value={String(metrics?.demo.confidentialVerificationsRun ?? 0)}
              />
              <Metric label="Legacy events (excluded)" value={String(metrics?.legacy.events ?? 0)} />
              <Metric label="Legacy unique DIDs (excluded)" value={String(metrics?.legacy.uniqueDids ?? 0)} />
            </div>
          </div>
        </section>

        <section className="grid flex-1 grid-cols-1 gap-4 lg:grid-cols-[minmax(260px,0.9fr)_minmax(420px,1.35fr)_minmax(260px,0.9fr)]">
          <AgentPane
            title="Buyer agent"
            subtitle="buyer-principal.eth"
            score={state.buyerScore}
            volume={state.buyerVolume}
            icon={<ShieldCheck size={19} />}
            accent="teal"
          />

          <section className="lane">
            <div className="laneHeader">
              <div>
                <h2>Escrow lane</h2>
                <p>{shortHash(state.paymentId)}</p>
              </div>
              <StatusPill mode={state.mode} status={state.status} />
            </div>

            <div className="pipeline">
              {stages.map((stage) => (
                <div className={`stage ${stage.state}`} key={stage.label}>
                  <div className="stageDot" />
                  <span>{stage.label}</span>
                </div>
              ))}
            </div>

            <div className="settlementVisual" aria-label="settlement state">
              <div className="agentNode buyerNode">
                <ShieldCheck size={22} />
              </div>
              <div className={`flowLine ${state.status}`} />
              <div className="escrowNode">
                <CircleDollarSign size={34} />
              </div>
              <div className={`flowLine ${state.status}`} />
              <div className="agentNode sellerNode">
                <BadgeCheck size={22} />
              </div>
            </div>

            <div className="evidenceGrid">
              <Metric label="verdict" value={state.verdict} />
              <Metric label="response hash" value={shortHash(state.responseHash)} />
              <Metric label="principal score" value={String(state.principalScore)} />
            </div>

            {state.verification ? (
              <div className="evidenceGrid">
                <Metric label="verifier" value={state.verification.backend} />
                <Metric label="result" value={state.verification.result} />
                <Metric
                  label="receipt (unsigned)"
                  value={shortHash(state.verification.receiptHash)}
                />
              </div>
            ) : null}

            <div className="actions" style={{ marginTop: 12 }}>
              <button
                onClick={() => void shareProof()}
                disabled={state.status !== "released" && state.status !== "refunded"}
                title="Share proof text on X"
              >
                Share Proof on X
              </button>
              <button
                onClick={() => void createShareLink()}
                disabled={!auth || (state.status !== "released" && state.status !== "refunded")}
                title="Create an explicit share token for this proof"
              >
                Create share link
              </button>
              <button
                onClick={() => void revokeShareLinks()}
                disabled={!auth || (state.status !== "released" && state.status !== "refunded")}
                title="Revoke all active share links for this proof"
              >
                Revoke share links
              </button>
            </div>
            {shareLink ? (
              <p style={{ fontSize: 12, wordBreak: "break-all" }}>
                Share link: <code>{shareLink}</code>
              </p>
            ) : null}

            <TransactionFirehose transactions={state.transactions} />

            <div className="feed">
              {state.feed.length === 0 ? (
                <div className="emptyFeed">Awaiting tool calls</div>
              ) : (
                state.feed.map((item, index) => (
                  <div className={`feedRow ${item.tone ?? ""}`} key={`${item.tool}-${index}`}>
                    <code>{item.tool}</code>
                    <span>{item.detail}</span>
                  </div>
                ))
              )}
            </div>
          </section>

          <AgentPane
            title="Seller agent"
            subtitle="data-oracle.eth"
            score={state.sellerScore}
            volume={state.sellerVolume}
            icon={<BadgeCheck size={19} />}
            accent={state.status === "refunded" ? "coral" : "teal"}
          />
        </section>
      </div>
    </main>
  );
}

const AUTH_CHAIN_ID = 5_042_002;

async function runLocalDemo(
  mode: Scenario,
  csrfToken: string,
  onActivity: (activity: BuyerActivity) => void
): Promise<PanelState | "unauthorized" | undefined> {
  const idempotencyKey = newRunId();
  const activityAbort = new AbortController();

  try {
    const created = await fetch(`${demoApiBaseUrl()}/runs`, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
      body: JSON.stringify({ preset: mode })
    });
    if (created.status === 401) return "unauthorized";
    if (!created.ok) return undefined;
    const { runId } = (await created.json()) as { runId: string };
    const ready = openActivityStream(runId, onActivity, activityAbort.signal);
    await waitForReady(ready);

    const response = await fetch(`${demoApiBaseUrl()}/runs/${runId}/demo`, {
      method: "POST",
      credentials: "include",
      headers: {
        "x-csrf-token": csrfToken,
        "x-idempotency-key": idempotencyKey
      }
    });
    if (response.status === 401) return "unauthorized";
    if (!response.ok) return undefined;
    return panelFromLocalDemo((await response.json()) as LocalDemoResponse);
  } catch {
    return undefined;
  } finally {
    activityAbort.abort();
  }
}

function openActivityStream(
  runId: string,
  onActivity: (activity: BuyerActivity) => void,
  signal: AbortSignal
): Promise<void> {
  let markReady: () => void = () => undefined;
  const ready = new Promise<void>((resolveReady) => {
    markReady = resolveReady;
  });

  void (async () => {
    try {
      const response = await fetch(
        `${demoApiBaseUrl()}/runs/${encodeURIComponent(runId)}/activity`,
        { credentials: "include", signal }
      );
      if (!response.ok || !response.body) return;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const eventName = frame
            .split("\n")
            .find((line) => line.startsWith("event:"))
            ?.slice("event:".length)
            .trim();
          const data = frame
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice("data:".length).trim())
            .join("\n");
          if (eventName === "ready") markReady();
          if (eventName === "activity" && data) {
            onActivity(JSON.parse(data) as BuyerActivity);
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch {
      // Stream closes when the run ends or the request is aborted.
    } finally {
      markReady();
    }
  })();

  return ready;
}

function waitForReady(ready: Promise<void>): Promise<void> {
  return new Promise((resolveReady) => {
    const timeout = window.setTimeout(resolveReady, 750);
    void ready.then(() => {
      window.clearTimeout(timeout);
      resolveReady();
    });
  });
}

function panelFromLocalDemo(result: LocalDemoResponse): PanelState {
  const specDiff = result.run.inspection?.specDiff;
  const sellerRep = result.run.reputation;
  const buyerRep = result.run.buyerReputation;
  const status = result.outcome?.status ?? "held";

  return {
    mode: result.mode,
    paymentId: result.paymentId,
    buyerScore: buyerRep?.score ?? 400,
    sellerScore: sellerRep?.score ?? 400,
    principalScore: sellerRep?.score ?? 400,
    buyerVolume: volumeText(buyerRep?.principal?.volume),
    sellerVolume: volumeText(sellerRep?.principal?.volume),
    status,
    verdict: specDiff?.verdict ?? (result.attester.deliveredOk ? "meets-spec" : "does-not-meet-spec"),
    responseHash: result.run.inspection?.responseHash ?? "0x...",
    feed: [
      ...(result.run.activity ?? [])
        .filter((activity) => activity.phase !== "started")
        .map(activityFeedItem),
      ...(result.verification
        ? [
            {
              tool: "verifier.local_check",
              detail: `hash-bound ${result.verification.result} - unsigned receipt ${shortHash(result.verification.receiptHash)}`,
              tone: result.verification.result === "passed" ? ("good" as const) : ("bad" as const)
            }
          ]
        : [])
    ],
    verification: result.verification,
    transactions: upsertTransaction([], {
      paymentId: result.paymentId,
      status,
      event: "demo.result",
      mode: result.mode,
      responseHash: result.run.inspection?.responseHash,
      verdict: specDiff?.verdict ?? (result.attester.deliveredOk ? "meets-spec" : "does-not-meet-spec"),
      updatedAt: timeLabel()
    })
  };
}

function AgentPane(props: {
  title: string;
  subtitle: string;
  score: number;
  volume: string;
  icon: React.ReactNode;
  accent: "teal" | "coral";
}) {
  return (
    <aside className={`agentPane ${props.accent}`}>
      <div className="agentHeader">
        <div className="agentAvatar">{props.icon}</div>
        <div>
          <h2>{props.title}</h2>
          <p>{props.subtitle}</p>
        </div>
      </div>
      <div className="scoreBlock">
        <span>score</span>
        <strong>{props.score}</strong>
      </div>
      <div className="compactRows">
        <Metric label="volume" value={props.volume} />
        <Metric label="ENS" value={props.score >= 450 ? "trusted" : "standard"} />
      </div>
    </aside>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="metric">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function TransactionFirehose({ transactions }: { transactions: TransactionItem[] }) {
  return (
    <section className="firehose">
      <div className="firehoseHeader">
        <h2>Transaction firehose</h2>
        <span>{transactions.length} tracked</span>
      </div>
      {transactions.length === 0 ? (
        <div className="emptyFeed">Waiting for Arc escrow events</div>
      ) : (
        <div className="firehoseRows">
          {transactions.map((transaction) => (
            <div className={`firehoseRow ${transaction.status}`} key={transaction.paymentId}>
              <div>
                <strong>{shortHash(transaction.paymentId)}</strong>
                <span>{transaction.event}</span>
              </div>
              <div>
                <code>{transaction.status}</code>
                <span>{transaction.verdict ?? "pending"}</span>
              </div>
              <div>
                <span>{transaction.responseHash ? shortHash(transaction.responseHash) : "no response yet"}</span>
                <small>{transaction.updatedAt}</small>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function StatusPill({ mode, status }: { mode: Scenario; status: string }) {
  const label = status === "refunded" ? "coral t3-terminal" : status === "released" ? "teal release" : status;
  return <div className={`statusPill ${mode} ${status}`}>{label}</div>;
}

function buildStages(state: PanelState): { label: string; state: StageState }[] {
  const disputed = state.status === "refunded" || state.status === "disputed";
  const released = state.status === "released";
  const resolved = state.status === "refunded" || released;

  return [
    { label: "Held", state: state.paymentId !== "0x..." ? "done" : "idle" },
    { label: "Delivered", state: state.responseHash !== "0x..." ? "done" : "idle" },
    { label: "Disputed", state: disputed ? (state.status === "refunded" ? "bad" : "active") : "idle" },
    { label: "Resolved", state: resolved ? (state.status === "refunded" ? "bad" : "done") : "idle" }
  ];
}

function shortHash(value: string): string {
  if (value.length <= 14) return value;
  return `${value.slice(0, 8)}...${value.slice(-6)}`;
}

function volumeText(value: string | number | undefined): string {
  return value === undefined ? "0" : String(value);
}

function demoApiBaseUrl(): string {
  // Default is same-origin: Vite proxies the API routes in development, and
  // production serves the built site and API from one origin.
  return viteEnv().VITE_T3_TERMINAL_DEMO_API_URL ?? "";
}

function activityFeedItem(activity: BuyerActivity): FeedItem {
  return {
    tool: activity.tool,
    detail: activity.detail,
    tone:
      activity.phase === "failed" || activity.tool === "t3-terminal_dispute"
        ? "bad"
        : activity.tool === "t3-terminal_release"
          ? "good"
          : undefined
  };
}

function newRunId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
}

function creditsText(baseUnits: number): string {
  return (baseUnits / 1_000_000).toFixed(4);
}

function fallbackShareText(state: PanelState): string {
  const settled = state.status === "released" || state.status === "refunded";
  return [
    `T3 Terminal ${settled ? "settled" : "recorded"} a delivery on Arc: ${state.verdict} (${state.status}).`,
    `deal ${shortHash(state.paymentId)}`,
    state.verification?.verifierDid
      ? `verified by ${state.verification.verifierDid.slice(0, 16)}...${state.verification.verifierDid.slice(-6)}`
      : "",
    "@terminal3io"
  ]
    .filter(Boolean)
    .join(" | ");
}

export function applyChainUpdate(current: PanelState, update: DashboardChainUpdate): PanelState {
  const tone = update.status === "refunded" ? "bad" : update.status === "released" ? "good" : undefined;
  const verdict =
    update.deliveredOk === undefined
      ? current.verdict
      : update.deliveredOk
        ? "meets-spec"
        : "does-not-meet-spec";

  return {
    ...current,
    mode: update.status === "refunded" ? "bad" : current.mode,
    paymentId: update.paymentId,
    buyerScore: update.buyerScore ?? current.buyerScore,
    sellerScore: update.sellerScore ?? current.sellerScore,
    principalScore: update.principalScore ?? current.principalScore,
    buyerVolume: update.buyerVolume ?? current.buyerVolume,
    sellerVolume: update.sellerVolume ?? current.sellerVolume,
    status: update.status,
    verdict,
    responseHash: update.responseHash ?? current.responseHash,
    feed: [
      ...current.feed,
      {
        tool: `chain.${update.event}`,
        detail: `Arc confirmed ${update.status}`,
        tone
      }
    ],
    transactions: upsertTransaction(current.transactions, {
      paymentId: update.paymentId,
      status: update.status,
      event: update.event,
      mode: update.status === "refunded" ? "bad" : current.mode,
      responseHash: update.responseHash,
      verdict,
      updatedAt: timeLabel()
    })
  };
}

function upsertTransaction(transactions: TransactionItem[], next: TransactionItem): TransactionItem[] {
  const existing = transactions.filter(
    (transaction) => transaction.paymentId.toLowerCase() !== next.paymentId.toLowerCase()
  );
  return [next, ...existing].slice(0, 40);
}

function timeLabel(): string {
  return new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function viteEnv(): DashboardEnv {
  return (import.meta as ImportMeta & { env?: DashboardEnv }).env ?? {};
}
