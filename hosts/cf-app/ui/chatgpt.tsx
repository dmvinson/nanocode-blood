import { Config, Plans } from "nanocode-ts/client";
import { ChatGpt, type CloneMenuItem, type CloneModel } from "nds/clones";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { createRealTransport, getOrCreateVisitorId, type ProviderId } from "./transport.ts";

interface ModelEntry extends CloneModel {
  provider: ProviderId;
}

const MODELS: readonly ModelEntry[] = [
  {
    id: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
    provider: "workers-ai",
    label: "DeepSeek V4.1 Flash",
    detail: "Free · Cloudflare Workers AI",
  },
  { id: "gpt-6.3-astra", provider: "codex", label: "GPT-6.3 Astra", detail: "Your ChatGPT plan" },
  { id: "gpt-6.2-sol", provider: "codex", label: "GPT-6.2 Sol", detail: "Your ChatGPT plan" },
  { id: "gpt-6-luna", provider: "codex", label: "GPT-6 Luna", detail: "Your ChatGPT plan" },
  { id: "claude-opus-5-5", provider: "claude", label: "Claude Opus 5.5", detail: "Your Claude plan" },
  { id: "claude-sonnet-5-5", provider: "claude", label: "Claude Sonnet 5.5", detail: "Your Claude plan" },
  { id: "claude-haiku-5-5", provider: "claude", label: "Claude Haiku 5.5", detail: "Your Claude plan" },
  { id: "claude-opus-4-6", provider: "claude", label: "Claude Opus 4.6", detail: "Your Claude plan" },
  { id: "gemini-4-neon", provider: "antigravity", label: "Gemini 4 Neon", detail: "Your Antigravity plan" },
];

const PROMPTS = [
  "Write a TypeScript LRU cache to src/lru.ts and run unit tests in exec",
  "Use exec to compute the first 25 prime numbers and verify their sum",
  "Write a tiny markdown parser in src/md.ts and test it via Bash and exec",
  "Explain how Minimum-Write-Set GateLog keeps durability near zero overhead",
];

type PlanProvider = "codex" | "claude" | "antigravity";
const PLAN_LABEL: Record<PlanProvider, string> = {
  codex: "ChatGPT",
  claude: "Claude",
  antigravity: "Antigravity",
};

function App() {
  const visitorId = useMemo(() => getOrCreateVisitorId(), []);
  const plansClient = useMemo(
    () =>
      Plans.create({
        url: "/plans",
        headers: () => ({ "x-nanocode-visitor": visitorId }),
      }),
    [visitorId],
  );

  const [modelId, setModelId] = useState(MODELS[0]!.id);
  const currentModel = MODELS.find((m) => m.id === modelId) ?? MODELS[0]!;
  const modelRef = useRef(currentModel);
  modelRef.current = currentModel;

  const [status, setStatus] = useState<Plans.Status | null>(null);
  const [pending, setPending] = useState<Plans.SignIn | null>(null);
  const [codeInput, setCodeInput] = useState("");
  const [planBusy, setPlanBusy] = useState(false);
  const [planErr, setPlanErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const refreshPlans = useCallback(async () => {
    try {
      const s = await plansClient.status();
      setStatus(s);
    } catch {}
  }, [plansClient]);

  useEffect(() => {
    void refreshPlans();
  }, [refreshPlans]);

  // Poll ChatGPT device-code login automatically while pending
  const codexPending = pending?.provider === "codex" ? status?.codex ?? pending.status : null;
  useEffect(() => {
    if (!codexPending || codexPending.state !== "pending") return;
    const ms = Math.max(1500, codexPending.poll_after_ms || 3000);
    const t = setTimeout(() => {
      void plansClient
        .status()
        .then((next) => {
          setStatus(next);
          if (next.codex.state !== "pending") setPending(null);
        })
        .catch((e) => setPlanErr(e instanceof Error ? e.message : String(e)));
    }, ms);
    return () => clearTimeout(t);
  }, [codexPending, plansClient]);

  const startSignIn = useCallback(
    async (provider: PlanProvider) => {
      setPlanBusy(true);
      setPlanErr(null);
      setCodeInput("");
      try {
        const res = await plansClient.signIn(provider);
        setPending(res);
        if (res.provider === "codex") {
          setStatus((cur) => (cur ? { ...cur, codex: res.status } : cur));
        }
      } catch (e) {
        setPlanErr(e instanceof Error ? e.message : String(e));
      } finally {
        setPlanBusy(false);
      }
    },
    [plansClient],
  );

  const completeSignIn = useCallback(
    async (provider: "claude" | "antigravity", code: string) => {
      setPlanBusy(true);
      setPlanErr(null);
      try {
        const resp = await fetch("/plans/" + provider + "/complete", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-nanocode-visitor": visitorId,
          },
          body: JSON.stringify({ code: code.trim() }),
        });
        const data = (await resp.json()) as Record<string, unknown>;
        if (!resp.ok) throw new Error(String(data.error || "Sign-in failed"));
        await refreshPlans();
        setPending(null);
        setCodeInput("");
      } catch (e) {
        setPlanErr(e instanceof Error ? e.message : String(e));
      } finally {
        setPlanBusy(false);
      }
    },
    [refreshPlans, visitorId],
  );

  const signOut = useCallback(
    async (provider: PlanProvider) => {
      setPlanBusy(true);
      setPlanErr(null);
      try {
        await plansClient.signOut(provider);
        await refreshPlans();
      } catch (e) {
        setPlanErr(e instanceof Error ? e.message : String(e));
      } finally {
        setPlanBusy(false);
      }
    },
    [plansClient, refreshPlans],
  );

  const sessionMap = useRef<Map<string, string>>(new Map());
  const startSignInRef = useRef(startSignIn);
  startSignInRef.current = startSignIn;

  const config = useMemo(() => {
    let ref: Config.Config | null = null;
    const transport = createRealTransport({
      visitorId,
      getModel: () => ({ id: modelRef.current.id, provider: modelRef.current.provider }),
      getSessionId: () => {
        const cid = ref?.getState().conversation || "default";
        let sid = sessionMap.current.get(cid);
        if (!sid) {
          sid = "s_" + cid.slice(0, 12) + "_" + Math.random().toString(36).slice(2, 6);
          sessionMap.current.set(cid, sid);
        }
        return sid;
      },
      getHistory: () => {
        const entries = ref?.getState().entries ?? [];
        const out: Array<{ role: "user" | "assistant"; content: string }> = [];
        for (const e of entries) {
          if (e.kind === "prompt" && "text" in e && typeof e.text === "string") {
            out.push({ role: "user", content: e.text });
          } else if (e.kind === "text" && "text" in e && typeof e.text === "string") {
            out.push({ role: "assistant", content: e.text });
          }
        }
        return out.slice(-16);
      },
      onAuthRequired: (p) => void startSignInRef.current(p),
    });
    ref = Config.create({
      revealMs: 0,
      history: { key: "nanocode-blood-real-chat", limit: 30 },
      transport,
    });
    return ref;
  }, [visitorId]);

  const isConnected = (p: PlanProvider) => status?.[p]?.state === "authenticated";

  const chooseModel = (id: string) => {
    const target = MODELS.find((m) => m.id === id);
    setModelId(id);
    if (target && target.provider !== "workers-ai" && !isConnected(target.provider)) {
      void startSignIn(target.provider);
    }
  };

  const menu: CloneMenuItem[] = (["codex", "claude", "antigravity"] as const).map((p) => {
    const conn = isConnected(p);
    return {
      label: conn ? PLAN_LABEL[p] + " connected" : "Sign in with " + PLAN_LABEL[p],
      detail: conn ? "Click to sign out" : "Use your " + PLAN_LABEL[p] + " subscription",
      onClick: () => void (conn ? signOut(p) : startSignIn(p)),
    };
  });

  const panel = pending ? (
    <div
      style={{
        margin: "0 auto 10px",
        maxWidth: 680,
        width: "100%",
        padding: "12px 16px",
        borderRadius: 16,
        border: "1px solid var(--border)",
        background: "var(--code)",
        fontSize: 13,
      }}
    >
      {pending.provider === "codex" && codexPending?.state === "pending" ? (
        <div>
          <div style={{ fontWeight: 600, marginBottom: 4 }}>Sign in with your ChatGPT plan</div>
          <div style={{ color: "var(--muted)", marginBottom: 8 }}>
            Open ChatGPT device login and enter this code. Your credential stays sealed in your Durable Object SQLite.
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <code
              style={{
                fontSize: 16,
                fontWeight: 700,
                letterSpacing: "0.08em",
                padding: "4px 10px",
                borderRadius: 8,
                background: "var(--bubble)",
              }}
            >
              {codexPending.user_code}
            </code>
            <a
              href={codexPending.verification_url}
              rel="noreferrer"
              target="_blank"
              style={{
                padding: "5px 10px",
                borderRadius: 8,
                background: "var(--send)",
                color: "var(--send-text)",
                textDecoration: "none",
                fontWeight: 500,
              }}
            >
              Open ChatGPT ↗
            </a>
            <button
              onClick={() => {
                void navigator.clipboard?.writeText(codexPending.user_code).then(() => setCopied(true));
              }}
              style={{ padding: "5px 10px", borderRadius: 8, border: "1px solid var(--border)", background: "none", cursor: "pointer" }}
              type="button"
            >
              {copied ? "Copied" : "Copy code"}
            </button>
            <button
              onClick={() => setPending(null)}
              style={{ padding: "5px 10px", borderRadius: 8, border: "1px solid var(--border)", background: "none", cursor: "pointer" }}
              type="button"
            >
              Cancel
            </button>
            <span style={{ color: "var(--muted)" }}>{planErr ?? "Waiting for approval…"}</span>
          </div>
        </div>
      ) : pending.provider === "claude" || pending.provider === "antigravity" ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (codeInput.trim()) void completeSignIn(pending.provider, codeInput);
          }}
        >
          <div style={{ fontWeight: 600, marginBottom: 4 }}>
            Sign in with your {PLAN_LABEL[pending.provider]} plan
          </div>
          <div style={{ color: "var(--muted)", marginBottom: 8 }}>
            Open {PLAN_LABEL[pending.provider]}, approve sign-in, then paste the returned code or callback URL below.
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <a
              href={pending.authorization_url}
              rel="noreferrer"
              target="_blank"
              style={{
                padding: "5px 10px",
                borderRadius: 8,
                background: "var(--send)",
                color: "var(--send-text)",
                textDecoration: "none",
                fontWeight: 500,
              }}
            >
              Open {PLAN_LABEL[pending.provider]} ↗
            </a>
            <input
              autoComplete="off"
              onChange={(e) => setCodeInput(e.target.value)}
              placeholder={pending.provider === "claude" ? "Paste code#state" : "Paste callback URL or code"}
              style={{
                flex: 1,
                minWidth: 180,
                padding: "5px 10px",
                borderRadius: 8,
                border: "1px solid var(--border)",
                background: "var(--bg)",
                color: "var(--text)",
              }}
              value={codeInput}
            />
            <button
              disabled={planBusy || !codeInput.trim()}
              style={{
                padding: "5px 12px",
                borderRadius: 8,
                border: 0,
                background: "var(--send)",
                color: "var(--send-text)",
                cursor: "pointer",
                opacity: planBusy || !codeInput.trim() ? 0.5 : 1,
              }}
              type="submit"
            >
              Connect
            </button>
            <button
              onClick={() => setPending(null)}
              style={{ padding: "5px 10px", borderRadius: 8, border: "1px solid var(--border)", background: "none", cursor: "pointer" }}
              type="button"
            >
              Cancel
            </button>
          </div>
          {planErr && <div style={{ color: "var(--danger)", marginTop: 6 }}>{planErr}</div>}
        </form>
      ) : null}
    </div>
  ) : null;

  const actions = (
    <div style={{ display: "flex", gap: 6, marginLeft: "auto", marginRight: 6 }}>
      {(["codex", "claude", "antigravity"] as const).map((p) => {
        const conn = isConnected(p);
        return (
          <button
            key={p}
            onClick={() => void (conn ? signOut(p) : startSignIn(p))}
            style={{
              fontSize: 12,
              padding: "4px 10px",
              borderRadius: 999,
              border: "1px solid var(--border)",
              background: conn ? "var(--bubble)" : "none",
              color: conn ? "var(--text)" : "var(--muted)",
              cursor: "pointer",
            }}
            title={conn ? "Connected · click to sign out" : "Sign in with " + PLAN_LABEL[p]}
            type="button"
          >
            {conn ? "✓ " + PLAN_LABEL[p] : PLAN_LABEL[p]}
          </button>
        );
      })}
    </div>
  );

  return (
    <ChatGpt
      actions={actions}
      config={config}
      footer={
        <span>
          nanocode-blood · Blood WASM + Cloudflare DO SQLite ·{" "}
          <a href="https://github.com/nanocodexyz/nanocode-blood" rel="noreferrer" target="_blank">
            GitHub
          </a>
        </span>
      }
      heading="What can I help with?"
      menu={menu}
      panel={panel}
      picker={{
        models: MODELS.map((m) => ({
          id: m.id,
          label: m.label,
          detail:
            m.provider === "workers-ai"
              ? m.detail
              : isConnected(m.provider)
                ? "✓ Connected · " + m.detail
                : "Sign in · " + m.detail,
        })),
        current: currentModel.id,
        choose: chooseModel,
      }}
      prompts={PROMPTS}
      title="nanocode-blood"
    />
  );
}

createRoot(document.getElementById("root")!).render(<App />);
