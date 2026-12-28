// Pure Web Platform TypeScript contracts for nanocode-blood (nanocode-ts parity).
// Zero Node or Cloudflare imports. Erasable TypeScript syntax (Node 24 native compatible).

export type WireProvider = "Anthropic" | "OpenAiResponses" | "OpenAiChat" | "Gemini";

export type Provider =
  | WireProvider
  | "anthropic"
  | "openai"
  | "openai-responses"
  | "openai-chat"
  | "codex"
  | "gemini"
  | "google"
  | "vertex"
  | "bedrock"
  | "openrouter"
  | "xai"
  | "deepseek"
  | "mistral"
  | "groq"
  | "together"
  | "fireworks"
  | (string & {});

/**
 * Resolves a logical provider + model pair to one of the four wire protocols
 * implemented by the Blood engine core.
 */
export function resolveWireProvider(provider: Provider, model = ""): WireProvider {
  if (
    provider === "Anthropic" ||
    provider === "OpenAiResponses" ||
    provider === "OpenAiChat" ||
    provider === "Gemini"
  ) {
    return provider;
  }
  const p = provider.trim().toLowerCase();
  const m = model.trim().toLowerCase();

  const base = m.slice(m.lastIndexOf("/") + 1);
  const isAnthropicModel =
    base.startsWith("claude") || base.startsWith("opus") || base.startsWith("sonnet") ||
    base.startsWith("haiku") || base.startsWith("fable") || base.startsWith("mythos");
  const isOpenAiModel =
    base.startsWith("gpt-") || base.startsWith("o1") || base.startsWith("o3") ||
    base.startsWith("o4") || base.startsWith("codex") || base.includes("-codex");

  if (p === "antigravity") return "Gemini";
  if (p === "claude") return isOpenAiModel ? "OpenAiResponses" : "Anthropic";
  if (p === "codex") return isAnthropicModel ? "Anthropic" : "OpenAiResponses";
  if (p === "anthropic" || p === "bedrock") {
    return "Anthropic";
  }
  if (p === "openai-responses" || p === "openai_responses" || p === "responses") {
    return "OpenAiResponses";
  }
  if (
    p === "openai-chat" ||
    p === "openai_chat" ||
    p === "chat" ||
    p === "openrouter" ||
    p === "xai" ||
    p === "deepseek" ||
    p === "mistral" ||
    p === "groq" ||
    p === "together" ||
    p === "fireworks"
  ) {
    return "OpenAiChat";
  }
  if (p === "gemini" || p === "google" || p === "vertex") {
    return "Gemini";
  }
  if (p === "openai") {
    if (
      m.startsWith("gpt-4") ||
      m.startsWith("gpt-3") ||
      m.includes("chat-completions")
    ) {
      return "OpenAiChat";
    }
    return "OpenAiResponses";
  }

  // Fallback by model family prefix when provider string is custom or empty.
  if (m.includes("claude")) return "Anthropic";
  if (m.includes("gemini")) return "Gemini";
  if (
    m.startsWith("gpt-5") ||
    m.startsWith("gpt-6") ||
    m.startsWith("o1") ||
    m.startsWith("o3") ||
    m.startsWith("o4") ||
    m.includes("codex")
  ) {
    return "OpenAiResponses";
  }
  return "OpenAiChat";
}

export function defaultBaseUrl(wire: WireProvider): string {
  switch (wire) {
    case "Anthropic":
      return "https://api.anthropic.com";
    case "OpenAiResponses":
    case "OpenAiChat":
      return "https://api.openai.com/v1";
    case "Gemini":
      return "https://generativelanguage.googleapis.com/v1beta";
  }
}

export type EffectClass = "None" | "Idempotent" | "External";

export type GateKind = "Effect" | "Reply" | "Compaction" | "AtRisk";

export interface TurnGate {
  seq: number;
  turn_id: number | string;
  kind: GateKind;
  effect_class?: EffectClass;
  key?: string;
  step?: number;
  epoch?: number;
  created_at_ms?: number;
  payload?: Uint8Array | string | Record<string, unknown>;
  payload_json?: string;
  digest?: string;
  at_risk_calls?: Array<{
    call_id: string;
    tool_name: string;
    effect_class?: EffectClass;
  }>;
}

export interface GateRecord {
  seq: number;
  turn_id: number | string;
  kind: string;
  key: string;
  payload_json: string;
  effect_class?: EffectClass;
}

export interface Head {
  thread_id?: string;
  epoch: number;
  head_seq: number;
  turn_id: number;
  compacted_through_seq?: number;
  checkpoint_digest?: string;
  template_hash?: string;
  deleted?: boolean;
  updated_at_ms: number;
}

export interface Header {
  name: string;
  value: string;
}

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
}

export interface ToolDef {
  name: string;
  description: string;
  input_schema_json: string;
  effect_class?: EffectClass;
}

export interface ToolCall {
  id: string;
  name: string;
  input_json: string;
  effect_class?: EffectClass;
}

export interface EngineConfig {
  provider: WireProvider;
  model: string;
  base_url?: string;
  system_prompt?: string;
  tools?: ToolDef[];
  max_tokens?: number;
  max_steps?: number;
  max_retries?: number;
  context_window_tokens?: number;
  compact_at_percent?: number;
  compact_to_percent?: number;
  tool_output_token_limit?: number;
  user_message_token_limit?: number;
  prompt_caching?: boolean;
  stream?: boolean;
  code_mode?: boolean;
  watchdog_lease_ms?: number;
}

export interface Command {
  kind: string;
  id?: string;
  text?: string;
  role?: string;
  agent_id?: number;
  now_ms?: number;
}

export interface Completion {
  kind: string;
  op_id?: number;
  call_id?: string;
  agent_id?: number;
  status?: number;
  body?: string;
  retry_after_ms?: number;
  error?: string;
  is_error?: boolean;
  now_ms?: number;
}

export interface DriveEnvelope {
  mode: "command" | "complete" | "poll" | (string & {});
  config?: Partial<EngineConfig>;
  command?: Command;
  completion?: Completion;
}

export interface HostToolContext {
  callId: string;
  turnId?: string;
  epoch?: number;
  signal?: AbortSignal;
}

export interface HostToolResult {
  body: string;
  isError?: boolean;
  effect_class?: EffectClass;
  digest?: string;
}

export interface HostTool {
  name: string;
  description: string;
  input_schema_json?: string;
  input_schema?: Record<string, unknown>;
  effect_class?: EffectClass;
  is_code_mode?: boolean;
  execute?: (input: unknown, ctx: HostToolContext) => Promise<HostToolResult> | HostToolResult;
}

export type HostOpKind =
  | "persist"
  | "http"
  | "tool"
  | "wait"
  | "alarm"
  | "emit"
  | "done"
  | "spawn_subagent"
  | "subagent_message"
  | "close_subagent";

export interface HostOp {
  kind: HostOpKind | (string & {});
  op_id: number;
  url: string;
  method: string;
  headers: Header[];
  body: string;
  stream: boolean;
  call_id: string;
  tool_name: string;
  tool_input: string;
  is_code_mode: boolean;
  effect_class?: EffectClass;
  delay_ms: number;
  alarm_ms: number;
  clear_alarm: boolean;
  records: GateRecord[];
  event_type: string;
  text: string;
  agent_id: number;
  usage?: Usage;
  gate_kind?: GateKind;
}

export type TurnStatus =
  | "completed"
  | "failed"
  | "cancelled"
  | "queued"
  | "running"
  | "yielded"
  | "at_risk";

export type RecoveryAction =
  | "none"
  | "idle"
  | "resumed"
  | "marked_uncertain"
  | "replayed_idempotent"
  | "drained_queue"
  | "crash_loop_quarantined"
  | "yielded";

export interface RecoveryOutcome {
  action: RecoveryAction;
  phase?: string;
  turn_id?: number | string;
  active_prompt_id?: string;
  epoch?: number;
  head_seq?: number;
  uncertain_call_ids: string[];
  replayed_call_ids?: string[];
  queued_prompts?: number;
  pending_tools?: number;
  at_risk?: boolean;
  crash_count?: number;
  summary?: string;
}

export interface TurnReport {
  turn_id: string;
  prompt_id?: string;
  status: TurnStatus;
  reply: string;
  error?: string;
  provider?: WireProvider;
  model?: string;
  steps: number;
  usage: Usage;
  epoch?: number;
  head_seq?: number;
  recovery?: RecoveryOutcome;
  tool_calls?: Array<{
    call_id: string;
    tool_name: string;
    effect_class?: EffectClass;
    is_error?: boolean;
    uncertain?: boolean;
  }>;
  started_at_ms: number;
  finished_at_ms: number;
  duration_ms: number;
}

export interface ResumeSummary {
  phase: string;
  turn_id?: number;
  next_seq?: number;
  step_count?: number;
  active_prompt_id?: string;
  queued_count?: number;
  steer_count?: number;
  pending_tool_count?: number;
  pending_tool_ids?: string[];
  uncertain_count?: number;
  message_count?: number;
  has_summary?: boolean;
  last_reply?: string;
  provider?: string;
  model?: string;
  total_usage?: Usage;
  [key: string]: unknown;
}

export type SqlValue = null | number | string | Uint8Array | ArrayBuffer;

export interface SqlCursor<T extends Record<string, SqlValue> = Record<string, SqlValue>> {
  toArray?: () => T[];
  raw?: () => Iterable<SqlValue[]>;
  columnNames?: string[];
  one?: () => T;
  [Symbol.iterator]?: () => Iterator<T>;
}

export interface SqlHost {
  exec<T extends Record<string, SqlValue> = Record<string, SqlValue>>(
    query: string,
    ...bindings: SqlValue[]
  ): SqlCursor<T>;
  transactionSync?<T>(fn: () => T): T;
}

export interface BlobPutResult {
  digest: string;
  key: string;
  size: number;
  existed: boolean;
}

export interface BlobStore {
  put(data: Uint8Array | ArrayBuffer | string, contentType?: string): Promise<BlobPutResult>;
  get(digest: string): Promise<Uint8Array | null>;
  head(digest: string): Promise<{ size: number; contentType?: string } | null>;
  delete(digest: string): Promise<boolean>;
  keyFor(digest: string): string;
}

export type BoardTaskStatus =
  | "pending"
  | "ready"
  | "claimed"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "blocked";

export interface BoardTask {
  id: string;
  title: string;
  description?: string;
  status: BoardTaskStatus;
  priority?: number;
  deps: string[];
  lease_owner?: string;
  lease_epoch?: number;
  lease_expires_ms?: number;
  result?: string;
  error?: string;
  metadata_json?: string;
  created_at_ms?: number;
  updated_at_ms?: number;
}

export type BoardCommand =
  | {
      kind: "create" | "add_task";
      id?: string;
      title: string;
      description?: string;
      deps?: string[];
      priority?: number;
      metadata_json?: string;
      now_ms?: number;
    }
  | {
      kind: "claim" | "lease";
      task_id?: string;
      owner: string;
      ttl_ms?: number;
      now_ms?: number;
    }
  | {
      kind: "heartbeat" | "renew";
      task_id: string;
      owner: string;
      epoch: number;
      ttl_ms?: number;
      now_ms?: number;
    }
  | {
      kind: "complete" | "done";
      task_id: string;
      owner?: string;
      epoch?: number;
      result?: string;
      now_ms?: number;
    }
  | {
      kind: "fail";
      task_id: string;
      owner?: string;
      epoch?: number;
      error: string;
      requeue?: boolean;
      now_ms?: number;
    }
  | {
      kind: "cancel" | "release" | "requeue";
      task_id: string;
      owner?: string;
      epoch?: number;
      reason?: string;
      now_ms?: number;
    }
  | {
      kind: "get";
      task_id: string;
      now_ms?: number;
    }
  | {
      kind: "list" | "ready" | "status";
      status?: BoardTaskStatus;
      now_ms?: number;
    }
  | {
      kind: string;
      [key: string]: unknown;
    };

export interface BoardReply {
  ok: boolean;
  error?: string;
  task?: BoardTask;
  tasks?: BoardTask[];
  epoch?: number;
  counts?: Record<string, number>;
  [key: string]: unknown;
}

export interface VfsEntry {
  path: string;
  kind: "file" | "dir";
  size: number;
  digest?: string;
  mtime_ms?: number;
}

export type VfsCommand =
  | {
      kind: "read";
      path: string;
      offset?: number;
      limit?: number;
    }
  | {
      kind: "write";
      path: string;
      content?: string;
      bytes_base64?: string;
      digest?: string;
      now_ms?: number;
    }
  | {
      kind: "edit";
      path: string;
      old_string: string;
      new_string: string;
      replace_all?: boolean;
      now_ms?: number;
    }
  | {
      kind: "delete" | "rm";
      path: string;
      recursive?: boolean;
      now_ms?: number;
    }
  | {
      kind: "stat" | "exists";
      path: string;
    }
  | {
      kind: "list" | "ls";
      path?: string;
      recursive?: boolean;
    }
  | {
      kind: "mkdir";
      path: string;
      now_ms?: number;
    }
  | {
      kind: "rename" | "mv" | "copy" | "cp";
      from: string;
      to: string;
      now_ms?: number;
    }
  | {
      kind: "glob";
      pattern: string;
      path?: string;
    }
  | {
      kind: "grep";
      pattern: string;
      path?: string;
      limit?: number;
    }
  | {
      kind: "snapshot" | "diff";
      [key: string]: unknown;
    }
  | {
      kind: string;
      [key: string]: unknown;
    };

export interface VfsReply {
  ok: boolean;
  error?: string;
  path?: string;
  content?: string;
  bytes_base64?: string;
  digest?: string;
  size?: number;
  exists?: boolean;
  kind?: "file" | "dir";
  entries?: VfsEntry[];
  matches?: Array<{ path: string; line?: number; text?: string }>;
  [key: string]: unknown;
}
