import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export type LiquidSlot = "sidebar" | "panel" | "topbar" | "overlay" | "app" | "theme";
export type LiquidLayoutMode = "chat" | "split" | "app";

export interface LiquidShell {
  title?: string;
  heading?: string;
  theme_css?: string;
  layout_mode?: LiquidLayoutMode;
  right_pane_width?: number;
  sidebar_open?: boolean;
  active_app_id?: string;
}

export interface LiquidExt {
  id: string;
  name: string;
  description?: string;
  slot: LiquidSlot;
  enabled: boolean;
  version: number;
  html?: string;
  css?: string;
  js?: string;
  tool_name?: string;
  tool_description?: string;
  tool_schema?: Record<string, unknown>;
  tool_code?: string;
  updated_at_ms: number;
}

export interface BrowserError {
  ext_id: string;
  message: string;
  source?: string;
  at_ms: number;
}

export interface LiquidState {
  revision: number;
  shell: LiquidShell;
  extensions: LiquidExt[];
  kv: Record<string, unknown>;
  errors: BrowserError[];
}

export const EMPTY_LIQUID_STATE: LiquidState = {
  revision: 0,
  shell: {},
  extensions: [],
  kv: {},
  errors: [],
};

export interface BridgeActions {
  onSend: (prompt: string) => void;
  onKvSet: (key: string, value: unknown) => void;
  onKvDelete: (key: string) => void;
  onApply: (patch: Record<string, unknown>) => void;
  onError: (extId: string, message: string, source?: string) => void;
}

function escapeCloseTag(code: string, tag: string): string {
  const re = new RegExp("</" + tag, "gi");
  return code.replace(re, "<\\/" + tag);
}

export function buildWidgetSrcDoc(ext: LiquidExt, initialKv: Record<string, unknown>): string {
  const safeKv = escapeCloseTag(JSON.stringify(initialKv ?? {}), "script");
  const safeExtId = JSON.stringify(ext.id);
  const safeCss = escapeCloseTag(ext.css ?? "", "style");
  const safeJs = escapeCloseTag(ext.js ?? "", "script");
  const compact = ext.slot === "topbar";

  const bridgeScript = [
    "(function(){",
    "  var EXT_ID = " + safeExtId + ";",
    "  var _kv = " + safeKv + ";",
    "  var _watchers = [];",
    "  function emitWatchers(){",
    "    for (var i = 0; i < _watchers.length; i++) {",
    "      try { _watchers[i](_kv); } catch (e) { reportErr(e && e.message || String(e), 'watch'); }",
    "    }",
    "  }",
    "  function reportErr(message, source){",
    "    try {",
    "      window.parent.postMessage({ __nc: 'error', ext_id: EXT_ID, message: String(message || 'Error'), source: source || 'widget' }, '*');",
    "    } catch (_) {}",
    "  }",
    "  window.onerror = function(msg, src, line, col, err){",
    "    reportErr((err && err.message) || msg, (src ? src + ':' : '') + (line || 0) + ':' + (col || 0));",
    "    return true;",
    "  };",
    "  window.addEventListener('unhandledrejection', function(ev){",
    "    var r = ev && ev.reason;",
    "    reportErr((r && r.message) || r || 'Unhandled promise rejection', 'promise');",
    "    if (ev && ev.preventDefault) ev.preventDefault();",
    "  });",
    "  window.addEventListener('message', function(ev){",
    "    var d = ev && ev.data;",
    "    if (d && d.__nc === 'state' && d.kv && typeof d.kv === 'object') {",
    "      _kv = d.kv;",
    "      emitWatchers();",
    "    }",
    "  });",
    "  window.nc = {",
    "    extId: EXT_ID,",
    "    state: {",
    "      get: function(key){ return key === undefined ? _kv : _kv[key]; },",
    "      set: function(key, val){",
    "        _kv = Object.assign({}, _kv);",
    "        _kv[key] = val;",
    "        emitWatchers();",
    "        window.parent.postMessage({ __nc: 'kv_set', ext_id: EXT_ID, key: String(key), value: val }, '*');",
    "      },",
    "      delete: function(key){",
    "        _kv = Object.assign({}, _kv);",
    "        delete _kv[key];",
    "        emitWatchers();",
    "        window.parent.postMessage({ __nc: 'kv_delete', ext_id: EXT_ID, key: String(key) }, '*');",
    "      },",
    "      watch: function(fn){",
    "        if (typeof fn !== 'function') return function(){};",
    "        _watchers.push(fn);",
    "        try { fn(_kv); } catch (e) { reportErr(e && e.message || String(e), 'watch'); }",
    "        return function(){ _watchers = _watchers.filter(function(w){ return w !== fn; }); };",
    "      }",
    "    },",
    "    send: function(prompt){",
    "      window.parent.postMessage({ __nc: 'send', ext_id: EXT_ID, prompt: String(prompt || '') }, '*');",
    "    },",
    "    apply: function(patch){",
    "      window.parent.postMessage({ __nc: 'apply', ext_id: EXT_ID, patch: patch || {} }, '*');",
    "    }",
    "  };",
    "})();",
  ].join("\n");

  const baseCss = compact
    ? "html,body{margin:0;padding:0;height:100%;overflow:hidden;background:transparent;color:inherit;font-family:ui-sans-serif,-apple-system,system-ui,sans-serif;font-size:12px;display:flex;align-items:center;}*{box-sizing:border-box;}"
    : "html,body{margin:0;padding:0;height:100%;background:transparent;color-scheme:light dark;font-family:ui-sans-serif,-apple-system,system-ui,'Segoe UI',sans-serif;font-size:13px;line-height:1.45;}@media(prefers-color-scheme:dark){body{color:#ececec;}}@media(prefers-color-scheme:light){body{color:#0d0d0d;}}*{box-sizing:border-box;}button,input,textarea,select{font:inherit;}";

  return (
    "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"color-scheme\" content=\"light dark\">" +
    "<style>" + baseCss + "\n" + safeCss + "</style>" +
    "</head><body>" +
    (ext.html ?? "") +
    "<script>" + bridgeScript + "</script>" +
    (safeJs ? "<script>" + safeJs + "</script>" : "") +
    "</body></html>"
  );
}

export function LiquidFrame(props: {
  ext: LiquidExt;
  kv: Record<string, unknown>;
  actions: BridgeActions;
  style?: React.CSSProperties;
  className?: string;
}) {
  const { ext, kv, actions, style, className } = props;
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const kvRef = useRef(kv);
  kvRef.current = kv;

  // Only rebuild srcDoc when the extension code/version itself changes, never on KV updates.
  const srcDoc = useMemo(
    () => buildWidgetSrcDoc(ext, kvRef.current),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ext.id, ext.version, ext.html, ext.css, ext.js, ext.slot],
  );

  // Sync live KV updates into the running iframe without reloading it.
  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (win) {
      win.postMessage({ __nc: "state", kv }, "*");
    }
  }, [kv]);

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (!iframeRef.current || ev.source !== iframeRef.current.contentWindow) return;
      const d = ev.data;
      if (!d || typeof d !== "object" || typeof d.__nc !== "string") return;
      if (d.__nc === "send" && typeof d.prompt === "string" && d.prompt.trim()) {
        actionsRef.current.onSend(d.prompt.trim());
      } else if (d.__nc === "kv_set" && typeof d.key === "string") {
        actionsRef.current.onKvSet(d.key, d.value);
      } else if (d.__nc === "kv_delete" && typeof d.key === "string") {
        actionsRef.current.onKvDelete(d.key);
      } else if (d.__nc === "apply" && d.patch && typeof d.patch === "object") {
        actionsRef.current.onApply(d.patch as Record<string, unknown>);
      } else if (d.__nc === "error") {
        actionsRef.current.onError(
          String(d.ext_id || ext.id),
          String(d.message || "Widget error"),
          typeof d.source === "string" ? d.source : undefined,
        );
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [ext.id]);

  return (
    <iframe
      ref={iframeRef}
      className={className}
      data-liquid-ext={ext.id}
      data-liquid-slot={ext.slot}
      onLoad={() => {
        iframeRef.current?.contentWindow?.postMessage({ __nc: "state", kv: kvRef.current }, "*");
      }}
      sandbox="allow-scripts allow-forms"
      srcDoc={srcDoc}
      style={{ border: 0, width: "100%", height: "100%", display: "block", ...style }}
      title={ext.name}
    />
  );
}

export function LiquidThemeStyle(props: { state: LiquidState }) {
  const css = useMemo(() => {
    const parts: string[] = [];
    if (props.state.shell.theme_css) parts.push(props.state.shell.theme_css);
    for (const ext of props.state.extensions) {
      if (ext.enabled && ext.slot === "theme" && ext.css) {
        parts.push(ext.css);
      }
    }
    return parts.join("\n");
  }, [props.state.shell.theme_css, props.state.extensions]);

  if (!css) return null;
  return <style id="nc-liquid-theme">{css}</style>;
}

export function LiquidTopbarWidgets(props: {
  extensions: LiquidExt[];
  kv: Record<string, unknown>;
  actions: BridgeActions;
}) {
  if (props.extensions.length === 0) return null;
  return (
    <>
      {props.extensions.map((ext) => (
        <div
          key={ext.id}
          data-liquid-topbar={ext.id}
          style={{
            height: 28,
            minWidth: 88,
            maxWidth: 220,
            borderRadius: 999,
            border: "1px solid var(--border)",
            background: "var(--bubble)",
            overflow: "hidden",
            display: "inline-flex",
            alignItems: "center",
            padding: "0 8px",
          }}
          title={ext.description || ext.name}
        >
          <LiquidFrame
            actions={props.actions}
            ext={ext}
            kv={props.kv}
            style={{ height: 26, width: "100%", minWidth: 72 }}
          />
        </div>
      ))}
    </>
  );
}

export function LiquidSidebarWidgets(props: {
  extensions: LiquidExt[];
  kv: Record<string, unknown>;
  actions: BridgeActions;
}) {
  if (props.extensions.length === 0) return null;
  return (
    <div
      data-liquid-slot-container="sidebar"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 8,
        marginTop: 8,
        paddingTop: 8,
        borderTop: "1px solid var(--border)",
      }}
    >
      {props.extensions.map((ext) => (
        <div
          key={ext.id}
          style={{
            borderRadius: 12,
            border: "1px solid var(--border)",
            background: "var(--bg)",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              fontSize: 11,
              fontWeight: 600,
              color: "var(--muted)",
              padding: "6px 10px 4px",
              borderBottom: "1px solid var(--border)",
              display: "flex",
              justifyContent: "space-between",
            }}
          >
            <span>{ext.name}</span>
          </div>
          <LiquidFrame
            actions={props.actions}
            ext={ext}
            kv={props.kv}
            style={{ height: 180, width: "100%" }}
          />
        </div>
      ))}
    </div>
  );
}

export function LiquidRightPanel(props: {
  extensions: LiquidExt[];
  kv: Record<string, unknown>;
  actions: BridgeActions;
  width: number;
  onWidthChange: (width: number) => void;
  onClose: () => void;
}) {
  const [activeId, setActiveId] = useState<string>(props.extensions[0]?.id ?? "");
  const dragging = useRef(false);

  useEffect(() => {
    if (!props.extensions.some((e) => e.id === activeId)) {
      setActiveId(props.extensions[0]?.id ?? "");
    }
  }, [props.extensions, activeId]);

  const startResize = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      dragging.current = true;
      const onMove = (mv: MouseEvent) => {
        if (!dragging.current) return;
        const w = Math.max(260, Math.min(860, window.innerWidth - mv.clientX));
        props.onWidthChange(w);
      };
      const onUp = () => {
        dragging.current = false;
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [props],
  );

  const activeExt = props.extensions.find((e) => e.id === activeId) ?? props.extensions[0];
  if (!activeExt) return null;

  return (
    <aside
      data-liquid-panel="true"
      style={{
        width: props.width,
        minWidth: 260,
        maxWidth: "70vw",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        borderLeft: "1px solid var(--border, #e5e5e5)",
        background: "var(--bg, #ffffff)",
        color: "var(--text, #0d0d0d)",
        position: "relative",
        flex: "none",
      }}
    >
      <div
        onMouseDown={startResize}
        style={{
          position: "absolute",
          left: -3,
          top: 0,
          bottom: 0,
          width: 6,
          cursor: "col-resize",
          zIndex: 10,
        }}
        title="Drag to resize panel"
      />
      <div
        style={{
          height: 52,
          padding: "0 12px",
          display: "flex",
          alignItems: "center",
          gap: 6,
          borderBottom: "1px solid var(--border, #e5e5e5)",
          flex: "none",
        }}
      >
        {props.extensions.length === 1 ? (
          <span style={{ fontWeight: 600, fontSize: 14, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {activeExt.name}
          </span>
        ) : (
          <div style={{ display: "flex", gap: 4, flex: 1, overflowX: "auto" }}>
            {props.extensions.map((ext) => (
              <button
                key={ext.id}
                onClick={() => setActiveId(ext.id)}
                style={{
                  fontSize: 12,
                  padding: "4px 10px",
                  borderRadius: 999,
                  border: "1px solid var(--border, #e5e5e5)",
                  background: ext.id === activeExt.id ? "var(--bubble, #f4f4f4)" : "transparent",
                  color: "inherit",
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
                type="button"
              >
                {ext.name}
              </button>
            ))}
          </div>
        )}
        <button
          onClick={props.onClose}
          style={{
            background: "none",
            border: "1px solid var(--border, #e5e5e5)",
            borderRadius: 8,
            color: "inherit",
            cursor: "pointer",
            fontSize: 12,
            padding: "3px 8px",
          }}
          title="Hide right panel"
          type="button"
        >
          ✕
        </button>
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>
        <LiquidFrame actions={props.actions} ext={activeExt} kv={props.kv} />
      </div>
    </aside>
  );
}

export function LiquidOverlayWidgets(props: {
  extensions: LiquidExt[];
  kv: Record<string, unknown>;
  actions: BridgeActions;
}) {
  const [minimized, setMinimized] = useState(false);
  if (props.extensions.length === 0) return null;
  return (
    <div
      data-liquid-overlay="true"
      style={{
        position: "fixed",
        right: 16,
        bottom: 16,
        zIndex: 40,
        display: "flex",
        flexDirection: "column",
        gap: 8,
        width: minimized ? "auto" : 320,
        maxWidth: "calc(100vw - 32px)",
      }}
    >
      {props.extensions.map((ext) => (
        <div
          key={ext.id}
          style={{
            borderRadius: 14,
            border: "1px solid var(--border, #e5e5e5)",
            background: "var(--bg, #ffffff)",
            boxShadow: "0 8px 28px rgba(0,0,0,0.18)",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              padding: "6px 10px",
              fontSize: 12,
              fontWeight: 600,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              borderBottom: minimized ? "none" : "1px solid var(--border, #e5e5e5)",
            }}
          >
            <span>{ext.name}</span>
            <button
              onClick={() => setMinimized((m) => !m)}
              style={{ background: "none", border: 0, cursor: "pointer", color: "inherit", fontSize: 12 }}
              type="button"
            >
              {minimized ? "▲" : "▼"}
            </button>
          </div>
          {!minimized && (
            <LiquidFrame actions={props.actions} ext={ext} kv={props.kv} style={{ height: 220 }} />
          )}
        </div>
      ))}
    </div>
  );
}

export function LiquidAppCanvas(props: {
  ext: LiquidExt;
  kv: Record<string, unknown>;
  actions: BridgeActions;
  revision: number;
  hasPanels: boolean;
  onModeChange: (mode: LiquidLayoutMode) => void;
  onUndo: () => void;
}) {
  return (
    <div
      data-liquid-app={props.ext.id}
      style={{
        height: "100%",
        width: "100%",
        display: "flex",
        flexDirection: "column",
        background: "var(--bg, #ffffff)",
        color: "var(--text, #0d0d0d)",
      }}
    >
      <div
        style={{
          height: 52,
          padding: "0 14px",
          display: "flex",
          alignItems: "center",
          gap: 8,
          borderBottom: "1px solid var(--border, #e5e5e5)",
          flex: "none",
        }}
      >
        <span style={{ fontWeight: 600, fontSize: 15 }}>{props.ext.name}</span>
        <div style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
          <button
            onClick={() => props.onModeChange("chat")}
            style={{
              fontSize: 12,
              padding: "4px 10px",
              borderRadius: 999,
              border: "1px solid var(--border, #e5e5e5)",
              background: "transparent",
              color: "inherit",
              cursor: "pointer",
            }}
            type="button"
          >
            ← Back to Chat
          </button>
          {props.hasPanels && (
            <button
              onClick={() => props.onModeChange("split")}
              style={{
                fontSize: 12,
                padding: "4px 10px",
                borderRadius: 999,
                border: "1px solid var(--border, #e5e5e5)",
                background: "transparent",
                color: "inherit",
                cursor: "pointer",
              }}
              type="button"
            >
              Split
            </button>
          )}
          {props.revision > 0 && (
            <button
              onClick={props.onUndo}
              style={{
                fontSize: 12,
                padding: "4px 10px",
                borderRadius: 999,
                border: "1px solid var(--border, #e5e5e5)",
                background: "var(--bubble, #f4f4f4)",
                color: "inherit",
                cursor: "pointer",
              }}
              type="button"
            >
              Liquid rev #{props.revision} · Undo
            </button>
          )}
        </div>
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>
        <LiquidFrame actions={props.actions} ext={props.ext} kv={props.kv} />
      </div>
    </div>
  );
}
