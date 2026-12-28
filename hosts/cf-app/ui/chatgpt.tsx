import { Config } from "nanocode-ts/client";
import { ChatGpt, type CloneModel } from "nds/clones";
import { useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { createBloodTransport } from "./transport.ts";

const MODELS: readonly CloneModel[] = [
  { id: "claude-opus-4-6", label: "nanocode-blood · Opus 4.6", detail: "446 KB WASM · MWS GateLog" },
  { id: "gpt-6.2-sol", label: "nanocode-blood · GPT-6.2 Sol", detail: "Codex Responses wire · 0 imports" },
  { id: "gemini-3-flash", label: "nanocode-blood · Gemini 3 Flash", detail: "Vertex WIF / Gemini wire" },
];

const PROMPTS = [
  "Run a Code Mode cell to inspect the workspace VFS and grep for nanocode",
  "Benchmark 100 durable MWS turns inside this Durable Object SQLite",
  "Simulate an abrupt DO eviction mid-Bash tool and prove 0-replay recovery",
  "Create a 3-task Board DAG, fence a stale epoch, and unblock downstream tasks",
];

function App() {
  const [model, setModel] = useState(MODELS[0]!.id);
  const modelRef = useRef(model);
  modelRef.current = model;

  const sessionMap = useRef<Map<string, string>>(new Map());

  const config = useMemo(() => {
    let ref: Config.Config | null = null;
    const transport = createBloodTransport({
      getModel: () => modelRef.current,
      getSessionId: () => {
        const cid = ref?.getState().conversation || "default";
        let sid = sessionMap.current.get(cid);
        if (!sid) {
          sid = "chat-" + cid.slice(0, 12) + "-" + Math.random().toString(36).slice(2, 6);
          sessionMap.current.set(cid, sid);
        }
        return sid;
      },
    });
    ref = Config.create({
      revealMs: 0,
      history: { key: "nanocode-blood-chatgpt", limit: 30 },
      transport,
    });
    return ref;
  }, []);

  return (
    <ChatGpt
      config={config}
      footer={
        <span>
          nanocode-blood · 446 KB zero-import Blood WASM · Cloudflare Durable Objects SQLite ·{" "}
          <a href="https://github.com/nanocodexyz/nanocode-blood" rel="noreferrer" target="_blank">
            GitHub
          </a>
        </span>
      }
      heading="What can I help with?"
      picker={{
        models: MODELS,
        current: model,
        choose: (id) => setModel(id),
      }}
      prompts={PROMPTS}
      title="nanocode-blood"
      warm={() => {
        void fetch("/api/health").catch(() => {});
      }}
    />
  );
}

createRoot(document.getElementById("root")!).render(<App />);
