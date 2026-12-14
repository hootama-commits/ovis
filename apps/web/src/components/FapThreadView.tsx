import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ArrowLeft, Plus, RefreshCw, Square } from "lucide-react";

import "./FapThreadView.css";

import { isImeComposingKey } from "../lib/ime.ts";
import {
  formatRequestSubject,
  isApprovalBlocked,
  isDeclineRequestOption,
  useFapThread,
  type FapPlanItem,
  type FapRequestAnswerInput,
  type FapRequestItem,
  type FapUsageSnapshot,
  type LinkUnavailable,
  type UseFapThreadOptions,
} from "../lib/fap/useFapThread.ts";
import { useFapThreads } from "../lib/fap/useFapThreads.ts";

export interface FapThreadViewProps extends Omit<UseFapThreadOptions, "threadId" | "bootId"> {
  readonly threadId?: string | undefined;
  /** This PC's server lifetime, once its health has said it: undefined until then. */
  readonly bootId?: string | undefined;
  readonly cwd?: string | undefined;
  readonly className?: string | undefined;
  readonly onSwitchToTerminal?: (() => void) | undefined;
  readonly onThreadChange?: ((threadId: string | undefined, harness?: string) => void) | undefined;
  /** The PC the agent link runs threads on, named so a launch from another PC's pane says where it lands. */
  readonly hostName?: string | undefined;
}

function formatCompactCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
}

function formatUsageLabel(usage: FapUsageSnapshot): { summary: string; cost?: string | undefined } {
  const parts: string[] = [];
  if (usage.contextUsed !== undefined && usage.contextSize !== undefined && usage.contextSize > 0) {
    const pct = Math.round((usage.contextUsed / usage.contextSize) * 100);
    parts.push(`${formatCompactCount(usage.contextUsed)} / ${formatCompactCount(usage.contextSize)} (${pct}%)`);
  } else if (usage.totalTokens !== undefined) {
    parts.push(`${formatCompactCount(usage.totalTokens)} tok`);
  } else if (usage.inputTokens !== undefined || usage.outputTokens !== undefined) {
    const total = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
    parts.push(`${formatCompactCount(total)} tok`);
  }
  const cost = usage.costUsd !== undefined ? `$${usage.costUsd.toFixed(usage.costUsd < 0.01 ? 4 : 3)}` : undefined;
  return { summary: parts.join(" · "), cost };
}

function describeUnavailable(why: LinkUnavailable | undefined): { title: string; body: string; detail?: string | undefined } {
  if (why === undefined) {
    return {
      title: "Agent link unavailable",
      body: "Structured agent mode is unavailable on this host. Your existing terminal and chat views remain available.",
    };
  }
  const detail = "detail" in why ? why.detail : undefined;
  switch (why.reason) {
    case "not_offered":
      return {
        title: "Structured agent mode not offered on this host",
        body: "This PC's Ovis host does not expose the structured agent bridge yet. Existing terminal and chat views remain available.",
      };
    case "not_installed":
      return {
        title: "Agent bridge not installed on this host",
        body: "Install or enable the agent bridge on this PC to use the structured agent view. Existing terminal and chat views remain available.",
        detail,
      };
    case "runtime_missing":
      return {
        title: "Agent runtime missing on this host",
        body: "The required agent runtime was not found on this PC. Existing terminal and chat views remain available.",
        detail,
      };
    case "app_outdated":
      return {
        title: "App update required",
        body: "This host speaks a newer agent protocol version than this browser client. Reload or update the app, or continue using the terminal view.",
      };
    case "link_version":
    case "link_serve_missing":
      return {
        title: "Host agent bridge update required",
        body: "The agent bridge on this PC speaks an incompatible protocol version. Update it on the host, or continue using the terminal view.",
        detail,
      };
    case "bad_command":
    case "start_failed":
    case "hello_failed":
    case "lost":
    case "closed":
      return {
        title: "Agent link disconnected",
        body: "Could not reach the structured agent link on this host right now. Existing terminal and chat views remain available.",
        detail,
      };
  }
}

function roleLabel(role: string): string {
  switch (role) {
    case "user":
      return "You";
    case "assistant":
      return "Assistant";
    case "thought":
      return "Thought";
    case "system":
      return "System";
    default:
      return role;
  }
}

function PlanPanel({ plan }: { readonly plan: FapPlanItem }) {
  const completed = plan.entries.filter((entry) => entry.status === "completed").length;
  const total = plan.entries.length;
  const label = total > 0 ? `Plan (${completed}/${total})` : "Plan";

  return (
    <details className="fap-plan" open>
      <summary className="fap-plan-summary">{label}</summary>
      {plan.entries.length > 0 ? (
        <ul className="fap-plan-list">
          {plan.entries.map((entry) => (
            <li key={entry.id} className="fap-plan-entry" data-status={entry.status}>
              <span aria-hidden="true">
                {entry.status === "completed" ? "[x]" : entry.status === "in_progress" ? "[~]" : "[ ]"}
              </span>
              <span>{entry.text}</span>
            </li>
          ))}
        </ul>
      ) : (
        plan.markdown !== undefined && <p className="fap-message-body">{plan.markdown}</p>
      )}
    </details>
  );
}

function RequestCard({
  request,
  disabled,
  onAnswer,
}: {
  readonly request: FapRequestItem;
  readonly disabled: boolean;
  readonly onAnswer: (shown: FapRequestItem, answer: FapRequestAnswerInput) => Promise<void>;
}) {
  const [textAnswer, setTextAnswer] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const formattedSubject = formatRequestSubject(request.subject);
  const approvalBlocked = isApprovalBlocked(request);

  const submitOption = async (optionId: string) => {
    setSubmitting(true);
    try {
      await onAnswer(request, optionId);
    } finally {
      setSubmitting(false);
    }
  };

  const submitText = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = textAnswer.trim();
    if (trimmed.length === 0 || approvalBlocked) return;
    setSubmitting(true);
    try {
      await onAnswer(request, { answer: { text: trimmed } });
      setTextAnswer("");
    } finally {
      setSubmitting(false);
    }
  };

  const isDisabled = disabled || submitting;
  const isQuestion = request.approvalKind === "question" || request.options.length === 0;

  return (
    <section className="fap-request-card" aria-label={request.title} data-request-id={request.requestId}>
      <div className="fap-request-head">
        <span className="fap-request-kind">{request.approvalKind ?? request.requestKind}</span>
        <span className="fap-request-title">{request.title}</span>
        {request.digest !== undefined && (
          <span className="fap-request-digest" data-testid="fap-request-digest">
            {request.digest}
          </span>
        )}
      </div>
      {request.description !== undefined && <p className="fap-request-desc">{request.description}</p>}
      {formattedSubject !== undefined && (
        <pre className="fap-request-subject" data-testid="fap-request-subject">
          {formattedSubject}
        </pre>
      )}
      {approvalBlocked && (
        <p className="fap-request-warning" role="status" data-testid="fap-request-unshowable">
          Cannot approve: request details could not be shown.
        </p>
      )}
      {request.options.length > 0 && (
        <div className="fap-request-options">
          {request.options.map((option) => {
            const optionBlocked = approvalBlocked && !isDeclineRequestOption(option);
            return (
              <button
                key={option.id}
                type="button"
                className="fap-btn"
                disabled={isDisabled || optionBlocked}
                onClick={() => void submitOption(option.id)}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      )}
      {isQuestion && (
        <form className="fap-request-form" onSubmit={(event) => void submitText(event)}>
          <input
            type="text"
            className="fap-request-input"
            aria-label={`Answer for ${request.title}`}
            placeholder="Type your response..."
            value={textAnswer}
            disabled={isDisabled || approvalBlocked}
            onChange={(event) => setTextAnswer(event.target.value)}
          />
          <button
            type="submit"
            className="fap-btn fap-btn-primary"
            disabled={isDisabled || approvalBlocked || textAnswer.trim().length === 0}
          >
            Submit
          </button>
        </form>
      )}
    </section>
  );
}

function FapUnavailableCard({
  why,
  onRetry,
  onSwitchToTerminal,
}: {
  readonly why: LinkUnavailable | undefined;
  readonly onRetry: () => void;
  readonly onSwitchToTerminal?: (() => void) | undefined;
}) {
  const info = describeUnavailable(why);
  return (
    <section className="fap-unavailable" role="status" data-testid="fap-unavailable">
      <h2 className="fap-unavailable-title">{info.title}</h2>
      <p className="fap-unavailable-body">{info.body}</p>
      {info.detail !== undefined && <p className="fap-unavailable-detail">{info.detail}</p>}
      <div className="fap-unavailable-actions">
        <button type="button" className="fap-btn" onClick={onRetry}>
          Retry
        </button>
        {onSwitchToTerminal !== undefined && (
          <button type="button" className="fap-btn fap-btn-primary" onClick={onSwitchToTerminal}>
            Open Terminal View
          </button>
        )}
      </div>
    </section>
  );
}

interface FapThreadLauncherProps extends Omit<FapThreadViewProps, "threadId" | "onThreadChange" | "bootId"> {
  readonly bootId: string;
  readonly onSelectThread: (threadId: string, harness?: string, offeredHarnesses?: readonly string[]) => void;
}

function FapThreadLauncher({
  className,
  hostName,
  cwd: initialCwd,
  harness: initialHarness,
  onSwitchToTerminal,
  onSelectThread,
  bootId,
  terminalConnected,
  transport,
  support,
  client,
}: FapThreadLauncherProps) {
  const directory = useFapThreads({
    bootId,
    harness: initialHarness,
    cwd: initialCwd,
    terminalConnected,
    transport,
    support,
    client,
  });

  const [selectedHarness, setSelectedHarness] = useState<string>(() =>
    initialHarness !== undefined && directory.harnesses.includes(initialHarness)
      ? initialHarness
      : (directory.harnesses[0] ?? ""),
  );
  const [harnessTouched, setHarnessTouched] = useState(false);
  const [cwdTouched, setCwdTouched] = useState(false);
  const [cwdInput, setCwdInput] = useState<string>(initialCwd ?? "");

  useEffect(() => {
    if (harnessTouched) return;
    if (initialHarness !== undefined && directory.harnesses.includes(initialHarness)) {
      if (selectedHarness !== initialHarness) setSelectedHarness(initialHarness);
    } else if (directory.harnesses.length > 0 && !directory.harnesses.includes(selectedHarness)) {
      setSelectedHarness(directory.harnesses[0]!);
    }
  }, [directory.harnesses, harnessTouched, initialHarness, selectedHarness]);

  useEffect(() => {
    if (cwdTouched) return;
    setCwdInput(initialCwd ?? "");
  }, [cwdTouched, initialCwd]);

  const statusTag = directory.connectionStatus;
  const statusLabel =
    directory.connectionStatus === "unavailable"
      ? "Unavailable"
      : directory.connectionStatus === "connecting"
        ? "Connecting..."
        : "Connected";

  // the choices are the host's: nothing is created before its list arrives
  const createDisabled =
    directory.connectionStatus !== "connected" || directory.readOnly || directory.creating || directory.loading;

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (createDisabled) return;
    // with no harness listed, the host creates on its own default
    const chosenHarness = directory.harnesses.includes(selectedHarness) ? selectedHarness : directory.harnesses[0];
    const created = await directory.createThread({
      harness: chosenHarness,
      cwd: cwdInput.trim().length > 0 ? cwdInput.trim() : undefined,
    });
    if (created !== undefined) {
      onSelectThread(created.threadId, created.harness, directory.harnesses);
    }
  };

  return (
    <div className={className ? `fap-thread ${className}` : "fap-thread"} data-testid="fap-launcher">
      <header className="fap-header">
        <div className="fap-header-identity">
          <span className="fap-thread-title">{`Agent Link on ${hostName ?? "this PC"}`}</span>
          <span className="fap-status-pill" data-status={statusTag}>
            {statusLabel}
          </span>
        </div>

        <div className="fap-header-controls">
          {directory.connectionStatus === "connected" && (
            <button
              type="button"
              className="fap-btn"
              disabled={directory.loading}
              onClick={() => void directory.refresh()}
            >
              <RefreshCw size={13} aria-hidden="true" />
              <span>{directory.loading ? "Refreshing..." : "Refresh"}</span>
            </button>
          )}
          {onSwitchToTerminal !== undefined && (
            <button
              type="button"
              className="fap-btn"
              data-testid="fap-close-btn"
              onClick={onSwitchToTerminal}
            >
              <ArrowLeft size={13} aria-hidden="true" />
              <span>Back to Terminals</span>
            </button>
          )}
        </div>
      </header>

      {directory.readOnly && (
        <div className="fap-banner fap-banner-readonly" role="status" data-testid="fap-readonly-banner">
          <span>Read-only session: creating new agent threads is disabled.</span>
        </div>
      )}

      {directory.error !== undefined && (
        <div className="fap-banner fap-banner-error" role="alert">
          <span>{directory.error}</span>
          <button type="button" className="fap-banner-action" onClick={directory.clearError}>
            Dismiss
          </button>
        </div>
      )}

      <main className="fap-timeline">
        {directory.connectionStatus === "unavailable" ? (
          <FapUnavailableCard
            why={directory.unavailable}
            onRetry={directory.retry}
            onSwitchToTerminal={onSwitchToTerminal}
          />
        ) : (
          <div className="fap-launcher-body">
            <form
              className="fap-launcher-create"
              data-testid="fap-create-form"
              onSubmit={(event) => void handleCreate(event)}
            >
              <label className="fap-picker">
                <span>Harness</span>
                <select
                  className="fap-select"
                  aria-label="Harness"
                  data-testid="fap-harness-select"
                  value={selectedHarness}
                  disabled={createDisabled}
                  onChange={(event) => {
                    setHarnessTouched(true);
                    setSelectedHarness(event.target.value);
                  }}
                >
                  {directory.harnesses.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              </label>

              <label className="fap-launcher-cwd">
                <span className="fap-picker">Directory</span>
                <input
                  type="text"
                  className="fap-request-input"
                  aria-label="Working directory"
                  data-testid="fap-cwd-input"
                  placeholder="Optional working directory"
                  value={cwdInput}
                  disabled={createDisabled}
                  onChange={(event) => {
                    setCwdTouched(true);
                    setCwdInput(event.target.value);
                  }}
                />
              </label>

              <button
                type="submit"
                className="fap-btn fap-btn-primary"
                data-testid="fap-new-thread-btn"
                disabled={createDisabled}
              >
                <Plus size={13} aria-hidden="true" />
                <span>{directory.creating ? "Creating..." : "New Thread"}</span>
              </button>
            </form>

            <section className="fap-launcher-list" aria-label="Agent threads" data-testid="fap-thread-list">
              <div className="fap-launcher-list-head">
                <h2 className="fap-launcher-heading">Threads</h2>
                <span className="fap-launcher-count">{directory.threads.length}</span>
              </div>

              {directory.loading && directory.threads.length === 0 ? (
                <div className="fap-empty">
                  {directory.connectionStatus === "connecting" ? "Connecting to agent link..." : "Loading threads..."}
                </div>
              ) : directory.threads.length === 0 ? (
                <div className="fap-empty">No active agent threads yet. Create one above to start.</div>
              ) : (
                <div className="fap-thread-rows">
                  {directory.threads.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className="fap-thread-row"
                      data-testid="fap-thread-item"
                      data-thread-id={item.id}
                      onClick={() => onSelectThread(item.id, item.harness, directory.harnesses)}
                    >
                      <div className="fap-thread-row-main">
                        <span className="fap-thread-row-title">{item.title}</span>
                        {item.cwd !== undefined && <span className="fap-thread-row-cwd">{item.cwd}</span>}
                      </div>
                      <div className="fap-thread-row-meta">
                        {item.harness !== undefined && <span className="fap-harness-badge">{item.harness}</span>}
                        {item.status !== undefined && (
                          <span className="fap-status-pill" data-status={item.status}>
                            {item.status}
                          </span>
                        )}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}
      </main>
    </div>
  );
}

interface FapActiveThreadViewProps extends UseFapThreadOptions {
  readonly className?: string | undefined;
  readonly initialDraft: string;
  readonly onDraftChange: (threadId: string, value: string) => void;
  /** The revision of the thread's kept draft now, for a send to name the draft it sent. */
  readonly draftRevision: (threadId: string) => number | undefined;
  /** Clears the thread's kept draft only if it is still that revision; true when it did. */
  readonly clearDraftIf: (threadId: string, revision: number | undefined) => boolean;
  readonly onSwitchToTerminal?: (() => void) | undefined;
  readonly onBackToThreads?: (() => void) | undefined;
}

function FapActiveThreadView({
  className,
  initialDraft,
  onDraftChange,
  draftRevision,
  clearDraftIf,
  onSwitchToTerminal,
  onBackToThreads,
  ...options
}: FapActiveThreadViewProps) {
  const thread = useFapThread(options);
  const { state } = thread;
  const [draft, setDraft] = useState(initialDraft);
  const [sending, setSending] = useState(false);

  const draftRef = useRef(draft);
  draftRef.current = draft;
  const composingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const updateDraft = useCallback(
    (next: string | ((current: string) => string)) => {
      const resolved = typeof next === "function" ? next(draftRef.current) : next;
      draftRef.current = resolved;
      onDraftChange(options.threadId, resolved);
      if (mountedRef.current) {
        setDraft(resolved);
      }
    },
    [onDraftChange, options.threadId],
  );

  const writesDisabled = thread.connectionStatus !== "connected" || thread.readOnly;
  const isWorking = state.turnStatus === "running" || state.interrupting;
  const statusTag =
    thread.connectionStatus === "unavailable"
      ? "unavailable"
      : state.interrupting
        ? "interrupting"
        : state.turnStatus === "running"
          ? "running"
          : thread.connectionStatus;
  const statusLabel =
    thread.connectionStatus === "unavailable"
      ? "Unavailable"
      : state.interrupting
        ? "Interrupting..."
        : state.turnStatus === "running"
          ? "Running"
          : thread.connectionStatus === "connecting"
            ? "Connecting..."
            : "Idle";

  const usageDisplay = state.usage !== undefined ? formatUsageLabel(state.usage) : undefined;
  const messagesById = new Map(state.messages.map((item) => [item.id, item]));
  const toolCallsById = new Map(state.toolCalls.map((item) => [item.id, item]));
  const noticesById = new Map(state.notices.map((item) => [item.id, item]));

  const handleSend = async (event?: FormEvent) => {
    event?.preventDefault();
    const trimmed = draftRef.current.trim();
    if (trimmed.length === 0 || writesDisabled || sending) return;
    const sentRevision = draftRevision(options.threadId);
    setSending(true);
    try {
      const sent = await thread.send(trimmed);
      // text typed while the send was out (here, or in this thread reopened since) is the person's next message,
      // even if it reads the same: only the draft that was sent is cleared
      if (sent && clearDraftIf(options.threadId, sentRevision) && mountedRef.current) {
        draftRef.current = "";
        setDraft("");
      }
    } finally {
      if (mountedRef.current) setSending(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposingKey(event, composingRef.current)) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSend();
    }
  };

  return (
    <div className={className ? `fap-thread ${className}` : "fap-thread"} data-testid="fap-thread-view">
      <header className="fap-header">
        <div className="fap-header-identity">
          {onBackToThreads !== undefined && (
            <button
              type="button"
              className="fap-btn fap-btn-compact"
              data-testid="fap-threads-back-btn"
              onClick={onBackToThreads}
            >
              <ArrowLeft size={13} aria-hidden="true" />
              <span>Threads</span>
            </button>
          )}
          {options.harness !== undefined && <span className="fap-harness-badge">{options.harness}</span>}
          <span className="fap-thread-title">{state.title ?? options.threadId}</span>
          <span className="fap-status-pill" data-status={statusTag}>
            {statusLabel}
          </span>
        </div>

        <div className="fap-header-controls">
          <label className="fap-picker">
            <span>Model</span>
            <select
              className="fap-select"
              aria-label="Model"
              value={state.config.model ?? ""}
              disabled={writesDisabled || state.config.availableModels.length === 0}
              onChange={(event) => void thread.setModel(event.target.value)}
            >
              {state.config.availableModels.length === 0 ? (
                <option value="">Default</option>
              ) : (
                state.config.availableModels.map((modelOption) => (
                  <option key={modelOption} value={modelOption}>
                    {modelOption}
                  </option>
                ))
              )}
            </select>
          </label>

          <label className="fap-picker">
            <span>Reasoning</span>
            <select
              className="fap-select"
              aria-label="Reasoning"
              value={state.config.reasoning ?? ""}
              disabled={writesDisabled || state.config.availableReasoning.length === 0}
              onChange={(event) => void thread.setReasoning(event.target.value)}
            >
              {state.config.reasoning === undefined && <option value="">Default</option>}
              {state.config.availableReasoning.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
            </select>
          </label>

          {usageDisplay !== undefined && (usageDisplay.summary.length > 0 || usageDisplay.cost !== undefined) && (
            <span className="fap-usage-badge" data-testid="fap-usage-badge">
              {usageDisplay.summary.length > 0 && <span>{usageDisplay.summary}</span>}
              {usageDisplay.cost !== undefined && <span className="fap-usage-cost">{usageDisplay.cost}</span>}
            </span>
          )}

          {onSwitchToTerminal !== undefined && (
            <button
              type="button"
              className="fap-btn fap-btn-compact"
              data-testid="fap-close-btn"
              onClick={onSwitchToTerminal}
            >
              Back to Terminals
            </button>
          )}
        </div>
      </header>

      <main className="fap-timeline">
        {thread.connectionStatus === "unavailable" ? (
          <FapUnavailableCard
            why={thread.unavailable}
            onRetry={thread.retry}
            onSwitchToTerminal={onSwitchToTerminal}
          />
        ) : (
          <>
            {state.plans.map((plan) => (
              <PlanPanel key={plan.id} plan={plan} />
            ))}

            {state.subagents.length > 0 && (
              <section className="fap-subagents" aria-label="Subagents">
                {state.subagents.map((subagent) => (
                  <div key={subagent.id} className="fap-subagent-row" data-subagent-id={subagent.id}>
                    <div className="fap-subagent-meta">
                      <span className="fap-subagent-title">{subagent.title}</span>
                      {subagent.description !== undefined && (
                        <span className="fap-subagent-desc">{subagent.description}</span>
                      )}
                    </div>
                    <span className="fap-subagent-state" data-state={subagent.state}>
                      {subagent.state}
                    </span>
                    {subagent.cancellable && (
                      <button
                        type="button"
                        className="fap-btn"
                        disabled={writesDisabled}
                        onClick={() => void thread.cancelEntity(subagent.id, "subagent")}
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                ))}
              </section>
            )}

            {state.timeline.length === 0 && state.pendingRequests.length === 0 && (
              <div className="fap-empty">
                {thread.connectionStatus === "connecting" ? "Connecting to agent thread..." : "No events yet."}
              </div>
            )}

            {state.timeline.map((entry) => {
              if (entry.kind === "message") {
                const message = messagesById.get(entry.id);
                if (message === undefined) return null;
                return (
                  <article key={`msg-${message.id}`} className="fap-message" data-role={message.role}>
                    <div className="fap-message-head">
                      <span>{message.name ?? roleLabel(message.role)}</span>
                      {message.streaming && <span className="fap-message-streaming">Streaming...</span>}
                    </div>
                    <p className="fap-message-body">{message.text}</p>
                  </article>
                );
              }

              if (entry.kind === "tool_call") {
                const tool = toolCallsById.get(entry.id);
                if (tool === undefined) return null;
                return (
                  <details key={`tool-${tool.id}`} className="fap-tool-call" data-tool-status={tool.status}>
                    <summary className="fap-tool-head">
                      <span className="fap-tool-name">{tool.name}</span>
                      {tool.title !== undefined && <span className="fap-tool-title">{tool.title}</span>}
                      <span className="fap-tool-status" data-status={tool.status}>
                        {tool.status}
                      </span>
                    </summary>
                    {tool.outputText.length > 0 && <pre className="fap-tool-output">{tool.outputText}</pre>}
                  </details>
                );
              }

              const notice = noticesById.get(entry.id);
              if (notice === undefined) return null;
              return (
                <div key={`notice-${notice.id}`} className="fap-notice" data-severity={notice.severity} role="status">
                  <strong>{notice.title}</strong>
                  {notice.description !== undefined && <span> — {notice.description}</span>}
                </div>
              );
            })}

            {state.pendingRequests.map((request) => (
              <RequestCard
                key={request.requestId}
                request={request}
                disabled={writesDisabled}
                onAnswer={thread.answerRequest}
              />
            ))}
          </>
        )}
      </main>

      <footer className="fap-composer">
        {thread.readOnly && (
          <div className="fap-banner fap-banner-readonly" role="status" data-testid="fap-readonly-banner">
            <span>Read-only session: sending messages and changing settings are disabled.</span>
          </div>
        )}

        {thread.actionError !== undefined && (
          <div className="fap-banner fap-banner-error" role="alert">
            <span>{thread.actionError}</span>
            <button type="button" className="fap-banner-action" onClick={thread.clearError}>
              Dismiss
            </button>
          </div>
        )}

        <form className="fap-composer-row" onSubmit={(event) => void handleSend(event)}>
          <textarea
            className="fap-composer-input"
            aria-label="Message"
            placeholder={
              thread.readOnly
                ? "Read-only session"
                : "Send a message to the agent..."
            }
            value={draft}
            disabled={writesDisabled}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={(event) => {
              composingRef.current = false;
              updateDraft(event.currentTarget.value);
            }}
            onChange={(event) => updateDraft(event.target.value)}
            onKeyDown={handleKeyDown}
          />
          {isWorking && (
            <button
              type="button"
              className="fap-btn fap-btn-stop"
              disabled={state.interrupting || writesDisabled}
              onClick={() => void thread.interrupt()}
            >
              <Square size={12} aria-hidden="true" />
              <span>{state.interrupting ? "Interrupting..." : "Stop"}</span>
            </button>
          )}
          <button
            type="submit"
            className="fap-btn fap-btn-primary"
            disabled={writesDisabled || sending || draft.trim().length === 0}
          >
            Send
          </button>
        </form>
      </footer>
    </div>
  );
}

/** The boot drafts are filed under before the PC's health has named one. */
const PENDING_BOOT = "";

/** Unsent drafts by thread, filed under the host lifetime they were typed on. */
interface DraftShelf {
  readonly drafts: Map<string, { readonly text: string; readonly revision: number }>;
  boot: string;
  /** Moves only on a host restart: the thread view starts over on the new lifetime. */
  epoch: number;
  /** One count for every edit of every draft, so a revision is never reused. */
  revisions: number;
}

function draftKey(shelf: DraftShelf, threadId: string): string {
  return `${shelf.boot}\u0000${threadId}`;
}

/**
 * Learns the host lifetime: the first one named takes the drafts typed while it was unknown (the same PC, which had
 * not said its id yet); a later, different one is a restart, which keeps nothing from before.
 */
function fileDraftsUnder(shelf: DraftShelf, bootId: string | undefined): void {
  if (bootId === undefined || bootId === PENDING_BOOT || bootId === shelf.boot) return;
  if (shelf.boot === PENDING_BOOT) {
    for (const [key, draft] of [...shelf.drafts]) {
      shelf.drafts.delete(key);
      shelf.drafts.set(`${bootId}${key}`, draft);
    }
  } else {
    shelf.epoch += 1;
  }
  shelf.boot = bootId;
}

/**
 * Coexisting structured Agent Surface component rendering either a thread directory + 1-click
 * launcher (when `threadId` is omitted, e.g. `?fap=1`) or a live V2 thread timeline with
 * instant model/reasoning pickers, usage badge, subagent cancellation, V2 approval/question
 * request cards, and optimistic interrupt controls.
 */
export function FapThreadView({
  threadId,
  harness,
  cwd,
  className,
  onSwitchToTerminal,
  onThreadChange,
  hostName,
  bootId,
  ...rest
}: FapThreadViewProps) {
  const [syncedProp, setSyncedProp] = useState<{
    readonly id?: string | undefined;
    readonly harness?: string | undefined;
  }>(() => ({ id: threadId, harness }));
  const [selected, setSelected] = useState<{ readonly id?: string | undefined; readonly harness?: string | undefined }>(
    () => ({ id: threadId, harness }),
  );
  const [openedFromLauncher, setOpenedFromLauncher] = useState(threadId === undefined);
  const shelfRef = useRef<DraftShelf>({ drafts: new Map(), boot: PENDING_BOOT, epoch: 0, revisions: 0 });
  const shelf = shelfRef.current;
  fileDraftsUnder(shelf, bootId);
  /** The harnesses the launcher's host listed, good only for that host lifetime. */
  const offeredHarnessesRef = useRef<{ readonly epoch: number; readonly list: readonly string[] } | undefined>(undefined);

  if (syncedProp.id !== threadId || syncedProp.harness !== harness) {
    setSyncedProp({ id: threadId, harness });
    setSelected({ id: threadId, harness });
  }

  const activeThreadId = selected.id;
  const activeHarness = selected.harness ?? harness;

  const handleDraftChange = useCallback((targetThreadId: string, value: string) => {
    const current = shelfRef.current;
    current.revisions += 1;
    if (value.length === 0) {
      current.drafts.delete(draftKey(current, targetThreadId));
    } else {
      current.drafts.set(draftKey(current, targetThreadId), { text: value, revision: current.revisions });
    }
  }, []);

  const draftRevision = useCallback(
    (targetThreadId: string) => shelfRef.current.drafts.get(draftKey(shelfRef.current, targetThreadId))?.revision,
    [],
  );

  const clearDraftIf = useCallback((targetThreadId: string, revision: number | undefined) => {
    const current = shelfRef.current;
    const key = draftKey(current, targetThreadId);
    if (revision === undefined || current.drafts.get(key)?.revision !== revision) return false;
    current.drafts.delete(key);
    return true;
  }, []);

  const handleSelectThread = useCallback(
    (nextThreadId: string, nextHarness?: string, offeredHarnesses?: readonly string[]) => {
      if (offeredHarnesses !== undefined) {
        offeredHarnessesRef.current = { epoch: shelfRef.current.epoch, list: offeredHarnesses };
      }
      const resolvedHarness = nextHarness ?? harness;
      setOpenedFromLauncher(true);
      setSelected({ id: nextThreadId, harness: resolvedHarness });
      onThreadChange?.(nextThreadId, resolvedHarness);
    },
    [harness, onThreadChange],
  );

  const handleBackToThreads = useCallback(() => {
    setSelected({ id: undefined, harness });
    onThreadChange?.(undefined, harness);
  }, [harness, onThreadChange]);

  if (activeThreadId === undefined) {
    return (
      <FapThreadLauncher
        {...rest}
        bootId={shelf.boot}
        hostName={hostName}
        harness={activeHarness}
        cwd={cwd}
        className={className}
        onSwitchToTerminal={onSwitchToTerminal}
        onSelectThread={handleSelectThread}
      />
    );
  }

  return (
    <FapActiveThreadView
      key={`${shelf.epoch}\u0000${activeThreadId}`}
      {...rest}
      bootId={shelf.boot}
      threadId={activeThreadId}
      harness={activeHarness}
      offeredHarnesses={offeredHarnessesRef.current?.epoch === shelf.epoch ? offeredHarnessesRef.current.list : undefined}
      initialDraft={shelf.drafts.get(draftKey(shelf, activeThreadId))?.text ?? ""}
      onDraftChange={handleDraftChange}
      draftRevision={draftRevision}
      clearDraftIf={clearDraftIf}
      className={className}
      onSwitchToTerminal={onSwitchToTerminal}
      onBackToThreads={openedFromLauncher || onThreadChange !== undefined ? handleBackToThreads : undefined}
    />
  );
}
