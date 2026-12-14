// How scripts/check.ts ends a step's process group: the signal, the grace, SIGKILL, and what it found.
export const END_GRACE_MS = 5_000;
export const OUTPUT_DRAIN_GRACE_MS = 2_000;

export const KILL_GRACE_MS = 2_000;
const GROUP_POLL_MS = 50;

/**
 * What ending a step's process group found. `gone` is proved only by "no such process" (ESRCH);
 * `surviving` is a group with a process left after SIGKILL and its grace, or one that could not be
 * asked (EPERM: a process that may not be signalled is still there); `error` is a signal that could
 * not be sent.
 */
export interface GroupOutcome {
  pgid: number;
  result: "gone" | "surviving" | "error";
  signals: NodeJS.Signals[];
  cause: string | null;
}

export interface GroupSeams {
  kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

export const errorText = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException).code;
  const message = error instanceof Error ? error.message : String(error);
  return code && !message.includes(code) ? `${code}: ${message}` : message;
};

export async function endGroup(
  group: number,
  signal: NodeJS.Signals,
  { kill = (pid, sent) => { process.kill(pid, sent); }, now = Date.now, wait }: GroupSeams = {},
): Promise<GroupOutcome> {
  const signals: NodeJS.Signals[] = [];
  let cause: string | null = null;
  const outcome = (result: GroupOutcome["result"]): GroupOutcome => ({ pgid: group, result, signals, cause: result === "gone" ? null : cause });
  const noSuchProcess = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ESRCH";
  const send = (sent: NodeJS.Signals): "sent" | "gone" | "failed" => {
    signals.push(sent);
    try { kill(-group, sent); return "sent"; }
    catch (error) {
      if (noSuchProcess(error)) return "gone";
      cause = `${sent} could not be sent: ${errorText(error)}`;
      return "failed";
    }
  };
  const emptied = async (ms: number): Promise<boolean> => {
    for (const deadline = now() + ms; ;) {
      try { kill(-group, 0); }
      catch (error) {
        if (noSuchProcess(error)) return true;
        cause = `the group could not be probed: ${errorText(error)}`;
      }
      if (now() > deadline) return false;
      if (wait) await wait(GROUP_POLL_MS);
      else await new Promise((resolve) => setTimeout(resolve, GROUP_POLL_MS));
    }
  };
  const first = send(signal);
  if (first !== "sent") return outcome(first === "gone" ? "gone" : "error");
  if (await emptied(END_GRACE_MS)) return outcome("gone");
  const killed = send("SIGKILL");
  if (killed !== "sent") return outcome(killed === "gone" ? "gone" : "error");
  if (await emptied(KILL_GRACE_MS)) return outcome("gone");
  cause = `still running after SIGKILL${cause ? ` (${cause})` : ""}`;
  return outcome("surviving");
}

export function describeGroup(outcome: GroupOutcome): string {
  return `step process group ${outcome.pgid} did not end: ${outcome.cause ?? outcome.result} (sent ${outcome.signals.join(", ")})`;
}
