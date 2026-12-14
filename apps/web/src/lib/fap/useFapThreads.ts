import { useCallback, useEffect, useRef, useState } from "react";
import type { JsonObject } from "../../../../../packages/fap-link/link.ts";
import { getTransport, type Transport } from "../transport.ts";
import {
  LinkUnavailableError,
  createAgentsApi,
  type AgentsApi,
  type FapLink,
  type LinkUnavailable,
  type OvisClient,
} from "./link.ts";
import { transportLinkSupport, type LinkSupportHandle } from "./support.ts";
import type { FapConnectionStatus } from "./useFapThread.ts";

export interface FapThreadSummary {
  readonly id: string;
  readonly title: string;
  readonly harness?: string | undefined;
  readonly status?: string | undefined;
  readonly cwd?: string | undefined;
  readonly model?: string | undefined;
  readonly updatedAt?: string | undefined;
}

export interface CreateFapThreadInput {
  readonly harness?: string | undefined;
  readonly cwd?: string | undefined;
  readonly name?: string | undefined;
}

export interface UseFapThreadsOptions {
  readonly bootId: string;
  readonly harness?: string | undefined;
  readonly cwd?: string | undefined;
  /** Whether this PC's terminal socket is up, asked when the link needs it (a probe), never sampled earlier. */
  readonly terminalConnected?: (() => boolean) | undefined;
  readonly transport?: Transport | undefined;
  readonly support?: LinkSupportHandle | undefined;
  readonly client?: OvisClient | undefined;
}

export interface UseFapThreadsResult {
  readonly connectionStatus: FapConnectionStatus;
  readonly unavailable?: LinkUnavailable | undefined;
  readonly readOnly: boolean;
  readonly threads: readonly FapThreadSummary[];
  readonly harnesses: readonly string[];
  readonly loading: boolean;
  readonly creating: boolean;
  readonly error?: string | undefined;
  readonly refresh: () => Promise<void>;
  readonly createThread: (
    input?: CreateFapThreadInput,
  ) => Promise<{ readonly threadId: string; readonly harness?: string | undefined } | undefined>;
  readonly clearError: () => void;
  readonly retry: () => void;
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function parseFapThreadList(result: JsonObject): FapThreadSummary[] {
  const rawList = result["threads"] ?? result["items"] ?? result["data"];
  if (!Array.isArray(rawList)) return [];
  const out: FapThreadSummary[] = [];
  const seen = new Set<string>();

  for (const item of rawList) {
    if (typeof item === "string") {
      const id = nonEmptyString(item);
      if (id === undefined || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, title: id });
      continue;
    }
    if (!isRecord(item)) continue;
    const id = nonEmptyString(item["thread"]) ?? nonEmptyString(item["thread_id"]) ?? nonEmptyString(item["id"]);
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    const title =
      nonEmptyString(item["name"]) ??
      nonEmptyString(item["title"]) ??
      nonEmptyString(item["label"]) ??
      id;
    const harness = nonEmptyString(item["harness"]) ?? nonEmptyString(item["agent"]);
    const status = nonEmptyString(item["status"]) ?? nonEmptyString(item["state"]);
    const cwd = nonEmptyString(item["cwd"]) ?? nonEmptyString(item["dir"]) ?? nonEmptyString(item["workspace"]);
    const model = nonEmptyString(item["model"]);
    const updatedAt =
      nonEmptyString(item["updated_at"]) ??
      nonEmptyString(item["at"]) ??
      nonEmptyString(item["created_at"]);
    out.push({ id, title, harness, status, cwd, model, updatedAt });
  }

  return out;
}

export function parseOfferedHarnesses(result: JsonObject): string[] {
  const rawList = result["harnesses"] ?? result["items"] ?? result["data"];
  const found: string[] = [];
  if (Array.isArray(rawList)) {
    for (const entry of rawList) {
      if (typeof entry === "string") {
        found.push(entry);
      } else if (isRecord(entry)) {
        const name =
          nonEmptyString(entry["name"]) ??
          nonEmptyString(entry["id"]) ??
          nonEmptyString(entry["harness"]);
        if (name !== undefined) found.push(name);
      }
    }
  }
  return uniqueStrings(found);
}

/** The harnesses the host confirms; none confirmed means none offered (a thread is then created on the host's default). */
export function parseFapHarnessList(result: JsonObject): string[] {
  return parseOfferedHarnesses(result);
}

const connectedAlways = (): boolean => true;

/**
 * React hook for discovering and creating local FAP agent threads via `transportLinkSupport`.
 * Used when `FapThreadView` is opened without a specific `threadId` (e.g., `?fap=1`).
 */
export function useFapThreads(options: UseFapThreadsOptions): UseFapThreadsResult {
  const {
    bootId,
    harness: preferredHarness,
    terminalConnected = connectedAlways,
    transport,
    support,
    client,
  } = options;

  const [connectionStatus, setConnectionStatus] = useState<FapConnectionStatus>("connecting");
  const [unavailable, setUnavailable] = useState<LinkUnavailable | undefined>(undefined);
  const [readOnly, setReadOnly] = useState(false);
  const [threads, setThreads] = useState<readonly FapThreadSummary[]>([]);
  const [harnesses, setHarnesses] = useState<readonly string[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);

  const agentsRef = useRef<AgentsApi | undefined>(undefined);
  const offeredOpsRef = useRef<readonly string[]>([]);
  const harnessesRef = useRef<readonly string[]>([]);
  const activeSupportRef = useRef<LinkSupportHandle | undefined>(undefined);
  const readOnlyRef = useRef(true);
  const terminalConnectedRef = useRef(terminalConnected);
  terminalConnectedRef.current = terminalConnected;

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    let ownedLink: FapLink | undefined;

    agentsRef.current = undefined;
    offeredOpsRef.current = [];
    // each connection offers its own harnesses: none carried from a previous host or attempt
    harnessesRef.current = [];
    setHarnesses([]);
    readOnlyRef.current = true;
    setConnectionStatus("connecting");
    setUnavailable(undefined);
    setReadOnly(false);
    setLoading(true);
    setError(undefined);

    const activeTransport = transport ?? getTransport();
    const activeSupport =
      support ??
      transportLinkSupport(
        activeTransport,
        () => terminalConnectedRef.current(),
      );
    activeSupportRef.current = activeSupport;

    void (async () => {
      let agentsApi: AgentsApi;
      let activeLink: FapLink;
      let offeredOps: readonly string[] = [];
      let isReadOnly = true;

      if (client !== undefined) {
        const link = client.fapLink();
        activeLink = link;
        try {
          const hello = await link.hello(controller.signal);
          if (cancelled || controller.signal.aborted) return;
          isReadOnly = hello.access !== "operate";
          readOnlyRef.current = isReadOnly;
          setReadOnly(isReadOnly);
          offeredOps = hello.ops;
        } catch (err) {
          if (cancelled || controller.signal.aborted) return;
          setUnavailable(err instanceof LinkUnavailableError ? err.why : { reason: "lost" });
          setConnectionStatus("unavailable");
          setLoading(false);
          setError(err instanceof Error ? err.message : "Failed to connect.");
          return;
        }
        agentsApi = client.agents;
      } else {
        let result: Awaited<ReturnType<LinkSupportHandle["connect"]>>;
        try {
          result = await activeSupport.connect(bootId, {
            signal: controller.signal,
          });
        } catch (err) {
          if (cancelled || controller.signal.aborted) return;
          setUnavailable(err instanceof LinkUnavailableError ? err.why : { reason: "lost" });
          setConnectionStatus("unavailable");
          setLoading(false);
          return;
        }
        if (cancelled || controller.signal.aborted) {
          if ("link" in result) void result.link.close();
          return;
        }
        if ("unavailable" in result) {
          setUnavailable(result.unavailable);
          setConnectionStatus("unavailable");
          setLoading(false);
          return;
        }
        ownedLink = result.link;
        activeLink = result.link;
        try {
          const hello = await result.link.hello(controller.signal);
          if (cancelled || controller.signal.aborted) {
            void result.link.close();
            return;
          }
          isReadOnly = hello.access !== "operate";
          readOnlyRef.current = isReadOnly;
          setReadOnly(isReadOnly);
          offeredOps = hello.ops;
        } catch (err) {
          if (cancelled || controller.signal.aborted) {
            void result.link.close();
            return;
          }
          setUnavailable(err instanceof LinkUnavailableError ? err.why : { reason: "lost" });
          setConnectionStatus("unavailable");
          setLoading(false);
          void result.link.close();
          return;
        }
        agentsApi = createAgentsApi(() => result.link);
      }

      if (cancelled || controller.signal.aborted) return;
      agentsRef.current = agentsApi;
      offeredOpsRef.current = offeredOps;
      setConnectionStatus("connected");

      void activeLink.ended.then((why) => {
        if (cancelled || controller.signal.aborted) return;
        agentsRef.current = undefined;
        setUnavailable(why);
        setConnectionStatus("unavailable");
        setLoading(false);
      });

      const tasks: Promise<void>[] = [];

      if (offeredOps.length === 0 || offeredOps.includes("thread_list")) {
        tasks.push(
          agentsApi
            .list(isReadOnly ? { signal: controller.signal } : { all_scope: true, signal: controller.signal })
            .then((listResult) => {
              if (cancelled || controller.signal.aborted) return;
              setThreads(parseFapThreadList(listResult));
            })
            .catch((err) => {
              if (cancelled || controller.signal.aborted) return;
              setError(err instanceof Error && err.message.length > 0 ? err.message : "Failed to list threads.");
            }),
        );
      }

      if (offeredOps.includes("harnesses")) {
        tasks.push(
          agentsApi
            .harnesses({ signal: controller.signal })
            .then((harnessesResult) => {
              if (cancelled || controller.signal.aborted) return;
              const parsed = parseFapHarnessList(harnessesResult);
              harnessesRef.current = parsed;
              setHarnesses(parsed);
            })
            .catch(() => undefined),
        );
      }

      await Promise.all(tasks);
      if (!cancelled && !controller.signal.aborted) setLoading(false);
    })();

    return () => {
      cancelled = true;
      controller.abort();
      agentsRef.current = undefined;
      if (ownedLink !== undefined) {
        void ownedLink.close();
      }
    };
  }, [bootId, transport, support, client, attempt]);

  const refresh = useCallback(async (): Promise<void> => {
    const api = agentsRef.current;
    if (api === undefined) return;
    setLoading(true);
    setError(undefined);
    try {
      const result = await api.list(readOnlyRef.current ? {} : { all_scope: true });
      setThreads(parseFapThreadList(result));
    } catch (err) {
      setError(err instanceof Error && err.message.length > 0 ? err.message : "Failed to refresh threads.");
    } finally {
      setLoading(false);
    }
  }, []);

  const createThread = useCallback(
    async (
      input?: CreateFapThreadInput,
    ): Promise<{ readonly threadId: string; readonly harness?: string | undefined } | undefined> => {
      const api = agentsRef.current;
      if (api === undefined || readOnlyRef.current) return undefined;
      setCreating(true);
      setError(undefined);
      try {
        const offeredPreferred =
          preferredHarness !== undefined && harnessesRef.current.includes(preferredHarness)
            ? preferredHarness
            : undefined;
        const asked = nonEmptyString(input?.harness);
        // only a harness the host listed is asked for; with none listed the host's own default is used
        if (asked !== undefined && !harnessesRef.current.includes(asked)) {
          setError("That agent is not offered on this PC.");
          return undefined;
        }
        const harnessChoice = asked ?? nonEmptyString(offeredPreferred);
        const cwdChoice = nonEmptyString(input?.cwd);
        const nameChoice = nonEmptyString(input?.name);
        const created = await api.create({
          ...(harnessChoice !== undefined ? { harness: harnessChoice } : {}),
          ...(cwdChoice !== undefined ? { cwd: cwdChoice } : {}),
          ...(nameChoice !== undefined ? { name: nameChoice } : {}),
        });
        const createdHarness =
          nonEmptyString(created.result["harness"]) ?? harnessChoice;
        return { threadId: created.thread.id, harness: createdHarness };
      } catch (err) {
        setError(err instanceof Error && err.message.length > 0 ? err.message : "Failed to create thread.");
        return undefined;
      } finally {
        setCreating(false);
      }
    },
    [preferredHarness],
  );

  const clearError = useCallback(() => {
    setError(undefined);
  }, []);

  const retry = useCallback(() => {
    activeSupportRef.current?.reset(bootId);
    setAttempt((current) => current + 1);
  }, [bootId]);

  return {
    connectionStatus,
    unavailable,
    readOnly,
    threads,
    harnesses,
    loading,
    creating,
    error,
    refresh,
    createThread,
    clearError,
    retry,
  };
}
