// When a process started, for scripts/check.ts's claims: a pid with its start tells a run from a later process given the same pid.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const BOOT_ID = "/proc/sys/kernel/random/boot_id";
let bootId: string | null | undefined;

function readBootId(path: string): string | null {
  try { return readFileSync(path, "utf8").trim() || null; }
  catch { return null; }
}

/** A Linux process's state letter and start in clock ticks since boot (/proc/<pid>/stat, fields 3 and 22), or null when it cannot be read. */
export function procStat(pid: number): { state: string; ticks: string } | null {
  let stat: string;
  try { stat = readFileSync(`/proc/${pid}/stat`, "utf8"); }
  catch { return null; }
  // the command name before the fields is in parentheses and may hold spaces or parentheses itself
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return fields[0] && fields[19] ? { state: fields[0], ticks: fields[19] } : null;
}

/**
 * When a process started, as this system names it, or null when that cannot be read (the process is
 * gone, /proc hides it, or the system has no way to say). With the pid it tells a claim's run from a
 * process that was given the same pid later, after a crash or a reboot. Linux: the boot id and the
 * start time in clock ticks since boot (/proc/<pid>/stat, field 22). macOS: ps's start time.
 */
export function processStart(pid: number, platform: NodeJS.Platform = process.platform, bootIdPath = BOOT_ID): string | null {
  if (platform === "linux") {
    const boot = bootIdPath === BOOT_ID ? (bootId ??= readBootId(BOOT_ID)) : readBootId(bootIdPath);
    const stat = procStat(pid);
    return boot && stat ? `${boot}:${stat.ticks}` : null;
  }
  if (platform === "darwin") {
    // one clock and one language whoever asks: ps writes the start in the caller's TZ and locale
    const ps = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
    const started = ps.status === 0 ? ps.stdout.trim() : "";
    return started || null;
  }
  return null;
}
