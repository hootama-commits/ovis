/**
 * Stops a process only while it is still the one a registration recorded (process-owner.ts ProcessBirth), through a
 * handle bound to that process, never by its number alone: on Linux a pidfd, opened first, its process's start time read
 * after, and the signal sent through it. A process that took the pid after the pidfd was opened fails the check, and one
 * that took it before can only be the process the pidfd names, which the check then refuses. Other platforms have no such
 * handle here and are refused (`unsupported`); a bridge on Windows is stopped the same way through a process handle
 * (bridge-proof.ts stopRegisteredBridge).
 */
import { dlopen, FFIType, read } from "bun:ffi";
import { readProcessBirth, type ProcessBirth } from "./process-owner.ts";

const SYS_PIDFD_OPEN = 434;
const SYS_PIDFD_SEND_SIGNAL = 424;
const ESRCH = 3;
const SIGTERM = 15;

export type PinnedStop = "stopped" | "gone" | "another" | "unsupported";

export function stopPinned(pid: number, birth: ProcessBirth): PinnedStop {
  if (process.platform !== "linux" || birth.platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 0) return "unsupported";
  const libc = dlopen("libc.so.6", {
    syscall: { args: [FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64], returns: FFIType.i64 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
    __errno_location: { args: [], returns: FFIType.ptr },
  });
  try {
    const errno = (): number => { const at = libc.symbols.__errno_location(); return at === null ? -1 : read.i32(at, 0); };
    const fd = Number(libc.symbols.syscall(SYS_PIDFD_OPEN, pid, 0, 0, 0));
    if (fd < 0) return errno() === ESRCH ? "gone" : "unsupported";
    try {
      // read only now that the pidfd holds the process: its start time tells whether it is still the one recorded
      const reading = readProcessBirth(pid);
      if (reading.state === "absent") return "gone";
      if (reading.state !== "identified" || reading.birth.platform !== birth.platform || reading.birth.value !== birth.value) return "another";
      if (Number(libc.symbols.syscall(SYS_PIDFD_SEND_SIGNAL, fd, SIGTERM, 0, 0)) === 0) return "stopped";
      return errno() === ESRCH ? "gone" : "another";
    } finally {
      libc.symbols.close(fd);
    }
  } finally {
    libc.close();
  }
}
