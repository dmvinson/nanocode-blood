import type { Transport } from "nanocode-ts/client";

export interface BloodTransportOptions {
  getModel: () => string;
  getSessionId: () => string;
}

export function createBloodTransport(opts: BloodTransportOptions): Transport.Transport {
  let controller: AbortController | null = null;

  return {
    async cancel() {
      controller?.abort();
      controller = null;
    },

    async send({ prompt, push, signal }) {
      const sid = opts.getSessionId();
      const model = opts.getModel();
      const ac = new AbortController();
      controller = ac;
      const onAbort = () => ac.abort(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });

      const tClient0 = performance.now();

      try {
        const res = await fetch("/api/session/" + encodeURIComponent(sid) + "/codemode", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt, model }),
          signal: ac.signal,
        });

        if (!res.ok || !res.body) {
          throw new Error("HTTP " + res.status + ": " + (await res.text()));
        }

        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        let sawTurn = false;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });

          let sep: number;
          while ((sep = buf.indexOf("\n\n")) !== -1) {
            const raw = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            let eventType = "message";
            let dataStr = "";
            for (const line of raw.split("\n")) {
              if (line.startsWith("event:")) eventType = line.slice(6).trim();
              else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
            }
            if (!dataStr) continue;
            const payload = JSON.parse(dataStr);

            if (eventType === "reasoning") {
              push({ type: "reasoning", item: payload.item || "r0", delta: payload.delta });
            } else if (eventType === "tool_start") {
              push({
                type: "tool_start",
                call_id: payload.call_id,
                name: payload.name,
                args: payload.args ?? {},
              });
            } else if (eventType === "tool_end") {
              push({
                type: "tool_end",
                call_id: payload.call_id,
                name: payload.name,
                status: payload.is_error ? "failed" : "completed",
                result: payload.result,
                duration_ns: payload.duration_ns ?? Math.round((performance.now() - tClient0) * 1e6),
              });
            } else if (eventType === "text") {
              push({ type: "text", item: payload.item || "answer", delta: payload.delta });
            } else if (eventType === "turn") {
              sawTurn = true;
              const rttMs = Math.round((performance.now() - tClient0) * 10) / 10;
              if (payload.footer) {
                const tick = String.fromCharCode(96);
                push({
                  type: "text",
                  item: "answer",
                  delta: "\n\n" + tick + payload.footer.replace("{rtt}", rttMs + " ms") + tick,
                });
              }
              push({ type: "turn", status: payload.status || "completed" });
            }
          }
        }

        if (!sawTurn) {
          push({ type: "turn", status: "completed" });
        }
      } finally {
        signal.removeEventListener("abort", onAbort);
        if (controller === ac) controller = null;
      }
    },
  };
}
