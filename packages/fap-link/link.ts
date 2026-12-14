/**
 * The Link: the four functions every FAP caller reaches a host through (hello, call, subscribe, close), and the
 * JSON-RPC frames its pipe route carries, one object per line. Types only: this package holds no code and no
 * dependency, so the host's bridge and the web client name one contract and neither imports the other.
 *
 * Written from the public FAP spec, sisyphuslabs/fap at 4a91ea6 (MIT): docs/protocol/link.mdx ("A link is four
 * functions", "Pipe frames"), events.mdx and schema/ops.json. The host that answers runs in a process of its own;
 * none of its code is here. Where the wire wants a positive integer, the type says number and the comment says so.
 */

export type Json = null | boolean | number | string | readonly Json[] | JsonObject;
export interface JsonObject { readonly [key: string]: Json }

/** What a call or a stream can be stopped by: an AbortSignal in a browser and in Bun, named here without either's types. */
export interface StopSignal {
  readonly aborted: boolean;
  addEventListener(type: "abort", listener: () => void, options?: { readonly once?: boolean }): void;
  removeEventListener(type: "abort", listener: () => void): void;
}

/** The link version this contract states. A caller offers versions; the host answers the one it speaks. */
export type LinkVersion = 1;

export type AccessCeiling = "read" | "operate" | "full";
export type PresetCeiling = "read-only" | "accept-edits" | "auto" | "full-access";

export interface Hello {
  readonly link: LinkVersion;
  /** Every op the host answers; a call to any other is refused before it is sent. */
  readonly ops: readonly string[];
  readonly access: AccessCeiling;
  readonly preset_ceiling: PresetCeiling;
  /** Absent from a host older than the host id. */
  readonly host_id?: string;
  /** The event vocabularies its streams serve; absent means vocabulary 1 alone. */
  readonly vocabularies?: readonly EventVocabulary[];
  readonly skill_head?: string;
}

/** What `hello` answers for a host from before the handshake. */
export interface LegacyHello { readonly legacy: true }

/** The error codes of the registry (schema/ops.json `errors`). */
export type ErrorCode =
  | "invalid_arguments" | "not_found" | "ambiguous_target" | "scope_denied" | "alias_taken" | "name_conflict"
  | "model_not_found" | "model_ambiguous" | "thinking_level_unsupported" | "message_too_large" | "cursor_stale"
  | "idempotency_conflict" | "unsupported" | "closed" | "harness_unavailable" | "device_unavailable"
  | "expected_turn_mismatch" | "driver_changed" | "writes_held" | "already_answered" | "approval_unavailable";

/** A refusal or failure; `details.reason` narrows the code. */
export interface FapError {
  readonly code: ErrorCode;
  readonly message: string;
  /** The call that fixes the problem. */
  readonly next_action?: string;
  readonly details?: JsonObject;
}

/** A call's answer: the op's own fields beside `kind: "ok"`, or the error. */
export type Result<T extends JsonObject = JsonObject> =
  | (T & { readonly kind: "ok"; readonly warning?: string })
  | { readonly kind: "error"; readonly error: FapError };

/** Whether a thread is named by its whole id (`exact`) or by a name or unique prefix (`bare`). */
export type Selector = "exact" | "bare";

export type EventVocabulary = 1 | 2;

export interface SubscribeParams {
  readonly thread: string;
  /** Start at this `seq` (zero or more): one more than the last `seq` seen resumes a lost stream. */
  readonly from_seq?: number;
  readonly from_turn?: string;
  /** Replay the events already stored. */
  readonly replay?: boolean;
  /** End with `idle` once no runner holds the thread. */
  readonly until_idle?: boolean;
  /** Reach every workspace's threads, not only the caller's. */
  readonly all_scope?: boolean;
  readonly vocabulary?: EventVocabulary;
  readonly signal?: StopSignal;
}

/** A subscription's first value: the events after it start after `seq`. */
export interface Cursor { readonly kind: "cursor"; readonly seq: number }

interface Stored { readonly seq: number; readonly turn_id: string; readonly at: string }

/** Vocabulary 1, and the turn lines vocabulary 2 keeps. */
export type ThreadEvent =
  | (Stored & { readonly kind: "turn_started"; readonly model: string })
  | (Stored & { readonly kind: "tool"; readonly name: string; readonly content: string; readonly failed?: boolean })
  | (Stored & { readonly kind: "assistant"; readonly text: string })
  | (Stored & { readonly kind: "steered"; readonly steer_id: string })
  | (Stored & { readonly kind: "turn_ended"; readonly status: "success" | "error" | "canceled" | "interrupted" | "lost" | `_${string}`; readonly response: string; readonly error?: string })
  | { readonly kind: "idle" };

/**
 * Vocabulary 2's entity lines, each with the fields schema/events.json requires of its kind. A value starting with `_`
 * in an enumerated field is an extension (events.mdx), so each such field also takes one.
 */
interface EntityBase extends Stored { readonly v: 2 }

export interface MessageLine extends EntityBase { readonly kind: "message"; readonly _meta?: JsonObject; readonly message_id: string; readonly role: "user" | "assistant" | "thought" | "system" | `_${string}`; readonly content?: readonly { readonly type: string; readonly [field: string]: Json }[]; readonly name?: string; }
export interface MessageChunkLine extends EntityBase { readonly kind: "message_chunk"; readonly _meta?: JsonObject; readonly message_id: string; readonly role: "user" | "assistant" | "thought" | "system" | `_${string}`; readonly content: { readonly type: string; readonly [field: string]: Json }; }
export interface PeerMessageLine extends EntityBase { readonly kind: "peer_message"; readonly _meta?: JsonObject; readonly message_id: string; readonly sender?: string; readonly recipient?: string; readonly sender_message_id?: string; readonly recipient_message_id?: string; readonly content?: readonly { readonly type: string; readonly [field: string]: Json }[]; }
export interface PeerMessageChunkLine extends EntityBase { readonly kind: "peer_message_chunk"; readonly _meta?: JsonObject; readonly message_id: string; readonly content: { readonly type: string; readonly [field: string]: Json }; }
export interface ToolCallLine extends EntityBase { readonly kind: "tool_call"; readonly _meta?: JsonObject; readonly tool_call_id: string; readonly name?: string; readonly title?: string; readonly tool_kind?: string; readonly status?: "pending" | "in_progress" | "paused" | "completed" | "failed" | "cancelled" | `_${string}`; readonly agent_status?: string; readonly content?: readonly { readonly type: string; readonly [field: string]: Json }[]; readonly locations?: readonly Json[]; readonly raw_input?: Json; readonly raw_output?: Json; readonly parent_tool_call_id?: string; readonly capabilities?: JsonObject; }
export interface ToolCallChunkLine extends EntityBase { readonly kind: "tool_call_chunk"; readonly _meta?: JsonObject; readonly tool_call_id: string; readonly content: { readonly type: string; readonly [field: string]: Json }; }
export interface TerminalLine extends EntityBase { readonly kind: "terminal"; readonly _meta?: JsonObject; readonly terminal_id: string; readonly command?: string; readonly cwd?: string; readonly output?: string; readonly exit_status?: JsonObject; readonly size?: JsonObject; readonly truncated?: boolean; readonly capabilities?: JsonObject; }
export interface TerminalChunkLine extends EntityBase { readonly kind: "terminal_chunk"; readonly _meta?: JsonObject; readonly terminal_id: string; readonly data: string; }
export interface PlanLine extends EntityBase { readonly kind: "plan"; readonly _meta?: JsonObject; readonly plan_id: string; readonly entries?: readonly Json[]; readonly markdown?: string; readonly path?: string; readonly plan_meta?: JsonObject; }
export interface PlanRemovedLine extends EntityBase { readonly kind: "plan_removed"; readonly _meta?: JsonObject; readonly plan_id: string; }
export interface StateLine extends EntityBase { readonly kind: "state"; readonly _meta?: JsonObject; readonly state: string; readonly stop_reason?: string; readonly background?: readonly Json[]; readonly usage?: JsonObject; readonly error?: JsonObject; }
export interface InfoLine extends EntityBase { readonly kind: "info"; readonly _meta?: JsonObject; readonly title?: string; readonly updated_at?: string; readonly [detail: string]: Json | undefined }
export interface UsageLine extends EntityBase { readonly kind: "usage"; readonly _meta?: JsonObject; readonly input_tokens?: number; readonly output_tokens?: number; readonly thinking_tokens?: number; readonly cache_read_tokens?: number; readonly cache_write_tokens?: number; readonly total_tokens?: number; readonly context_used?: number; readonly context_size?: number; readonly cost?: JsonObject; }
export interface NoticeLine extends EntityBase { readonly kind: "notice"; readonly _meta?: JsonObject; readonly severity: "info" | "warning" | "error" | `_${string}`; readonly title: string; readonly description?: string; }
export interface ConfigLine extends EntityBase { readonly kind: "config"; readonly _meta?: JsonObject; readonly options: readonly Json[]; }
export interface CommandsLine extends EntityBase { readonly kind: "commands"; readonly _meta?: JsonObject; readonly commands: readonly Json[]; }
export interface CompactionLine extends EntityBase { readonly kind: "compaction"; readonly _meta?: JsonObject; readonly compaction_id: string; readonly status?: string; readonly summary?: string; readonly error?: string; readonly tokens_before?: number; readonly tokens_after?: number; readonly trigger?: string; readonly reason?: string; }
export interface CompactionChunkLine extends EntityBase { readonly kind: "compaction_chunk"; readonly _meta?: JsonObject; readonly compaction_id: string; readonly content: { readonly type: string; readonly [field: string]: Json }; }
export interface SubagentLine extends EntityBase { readonly kind: "subagent"; readonly _meta?: JsonObject; readonly thread: string; readonly parent_turn_id?: string; readonly tool_call_id?: string; readonly native_id?: string; readonly title?: string; readonly description?: string; readonly agent_type?: string; readonly cwd?: string; readonly additional_directories?: readonly Json[]; readonly state?: "running" | "requires_action" | "idle" | "completed" | "failed" | "cancelled" | "unknown" | `_${string}`; readonly state_snapshot?: JsonObject; readonly request_id?: string; readonly orphaned?: boolean; readonly capabilities?: JsonObject; }
export interface RequestLine extends EntityBase { readonly kind: "request"; readonly _meta?: JsonObject; readonly request_id: string; readonly request_kind: string; readonly approval_kind?: "command" | "file_change" | "permission" | "question" | "other" | `_${string}`; readonly title: string; readonly description?: string; readonly subject?: JsonObject; readonly options?: readonly Json[]; readonly schema?: JsonObject; readonly url?: string; readonly digest?: string; readonly unshowable?: JsonObject; readonly blocking: boolean; readonly deadline?: string; readonly fallback?: JsonObject; }
export interface RequestResolvedLine extends EntityBase { readonly kind: "request_resolved"; readonly _meta?: JsonObject; readonly request_id: string; readonly outcome: "answered" | "declined" | "cancelled" | "timed_out" | "auto" | `_${string}`; readonly answer?: Json; readonly by?: JsonObject; }
export interface ReplayCompleteLine extends EntityBase { readonly kind: "replay_complete"; readonly _meta?: JsonObject; }
export interface OtherLine extends EntityBase { readonly kind: "other"; readonly _meta?: JsonObject; readonly update?: JsonObject; readonly event?: JsonObject; }

/** A kind this contract does not list: another host's, or a newer one's. A subscriber keeps it and passes it on. */
export interface UnknownLine extends EntityBase { readonly kind: string; readonly [field: string]: Json | undefined }

export type EntityLine =
  | MessageLine
  | MessageChunkLine
  | PeerMessageLine
  | PeerMessageChunkLine
  | ToolCallLine
  | ToolCallChunkLine
  | TerminalLine
  | TerminalChunkLine
  | PlanLine
  | PlanRemovedLine
  | StateLine
  | InfoLine
  | UsageLine
  | NoticeLine
  | ConfigLine
  | CommandsLine
  | CompactionLine
  | CompactionChunkLine
  | SubagentLine
  | RequestLine
  | RequestResolvedLine
  | ReplayCompleteLine
  | OtherLine
  | UnknownLine;

export type Delivered = Cursor | ThreadEvent | EntityLine;

/** The four functions. After `close()` every call, `hello` and subscription is refused `device_unavailable`, reason `link_closed`. */
export interface Link {
  hello(): Promise<Hello | LegacyHello>;
  call(op: string, params: Json, limits?: { readonly signal?: StopSignal }): Promise<Result>;
  /** Yields the cursor first, then the thread's events. */
  subscribe(params: SubscribeParams): AsyncIterable<Delivered>;
  close(): Promise<void>;
}

// The pipe frames: JSON-RPC 2.0, one object per line. Ids are positive integers that increase on a pipe and are
// never reused; a subscription is known by its request's id. A line that is none of these, a key a frame does not
// list, an id that does not increase, a frame before `hello` or a second `hello` makes the host close the pipe.

export interface HelloRequest {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly method: "hello";
  /** Non-empty, each a positive integer: a caller may offer versions this contract does not state. */
  readonly params: { readonly versions: readonly [number, ...number[]] };
}

/** The ops that carry `env_given` (and may carry `env`); no other op does. */
export type EnvGivenOp = "thread_create" | "thread_send" | "thread_interrupt" | "harnesses" | "models" | "thread_receipt";
/** The ops that name a thread, with `thread_create` and `thread_receipt`: each carries `selector`. */
export type SelectorOp =
  | "thread_create" | "thread_receipt" | "thread_send" | "thread_interrupt" | "thread_retract" | "thread_set_model"
  | "thread_set_reasoning" | "thread_close" | "thread_read" | "thread_rename" | "request_answer" | "thread_config_get"
  | "thread_config_set" | "entity_cancel";

type CallFields<Op extends string> =
  & { readonly op: Op; readonly params: JsonObject }
  & (Op extends EnvGivenOp ? { readonly env_given: boolean; readonly env?: { readonly [name: string]: string } } : { readonly env_given?: never; readonly env?: never })
  & (Op extends SelectorOp ? { readonly selector: Selector } : { readonly selector?: never });

/** A call of a registry op: its `env_given` and `selector` are there exactly where the spec requires them. */
export type CallParams = { [Op in EnvGivenOp | SelectorOp]: CallFields<Op> }[EnvGivenOp | SelectorOp] | CallFields<"hello" | "fleet_local" | "thread_list" | "sessions" | "session_delete" | "account_login" | "account_logout" | "fleet" | "devices" | "install">;

export interface CallRequest { readonly jsonrpc: "2.0"; readonly id: number; readonly method: "call"; readonly params: CallParams }

export interface SubscribeRequest {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly method: "subscribe";
  readonly params: Omit<SubscribeParams, "signal"> & { readonly selector?: Selector };
}

export interface CloseRequest { readonly jsonrpc: "2.0"; readonly id: number; readonly method: "close"; readonly params: Record<string, never> }

export type LinkRequest = HelloRequest | CallRequest | SubscribeRequest | CloseRequest;

/** Tops a subscription's window up by `n` (a positive integer): a caller grants 64 and tops up when 32 are left. */
export interface CreditNotification { readonly jsonrpc: "2.0"; readonly method: "credit"; readonly params: { readonly sub: number; readonly n: number } }
/** Drops a call's answer (not its work), or ends a subscription with no `end`. */
export interface CancelNotification { readonly jsonrpc: "2.0"; readonly method: "cancel"; readonly params: { readonly id: number } }

export type CallerFrame = LinkRequest | CreditNotification | CancelNotification;

export interface EventNotification { readonly jsonrpc: "2.0"; readonly method: "event"; readonly params: { readonly sub: number; readonly event: Delivered } }
export interface EndNotification { readonly jsonrpc: "2.0"; readonly method: "end"; readonly params: { readonly sub: number; readonly error?: FapError } }

interface Reply<R> { readonly jsonrpc: "2.0"; readonly id: number; readonly result: R; readonly error?: never }
/** On the wire `link` is whatever the host speaks: a caller reads a version it does not speak and refuses it. */
export type HelloReply = Reply<Omit<Hello, "link"> & { readonly link: number; readonly kind?: never }>;
export type CallReply = Reply<Result>;
export type SubscribeReply = Reply<{ readonly sub: number; readonly kind?: never }>;
export type CloseReply = Reply<Record<string, never>>;

/**
 * 1: the request failed on the host with an error of its own. 2: the host read it after its goodbye and ran none of
 * it; send it once more on a fresh pipe. 3: `hello` offered no version the host speaks, which it lists.
 */
export type ErrorReply = { readonly jsonrpc: "2.0"; readonly id: number; readonly result?: never } & (
  | { readonly error: { readonly code: 1 | 2; readonly message: string; readonly data?: JsonObject } }
  | { readonly error: { readonly code: 3; readonly message: string; readonly data: { readonly versions: readonly number[] } } }
);

export type HostFrame = HelloReply | CallReply | SubscribeReply | CloseReply | ErrorReply | EventNotification | EndNotification;
