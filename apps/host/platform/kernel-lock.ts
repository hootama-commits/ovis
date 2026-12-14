/**
 * A lock the kernel holds and frees, with nothing on disk to replace or remove: a unix socket bound at an abstract
 * name (Linux), or a named mutex (Windows). Its holder dies, and the lock is free. What the lock guards and how it is
 * named is the caller's (herdr-core/core-lock.ts); this file only takes it.
 */
import { dlopen, FFIType } from "bun:ffi";

/** The lock could not be taken for a reason other than another holder: the caller refuses to go on without it. */
export class KernelLockFailed extends Error {}

const reason = (error: unknown): string => (error as NodeJS.ErrnoException)?.code ?? (error instanceof Error ? error.message : String(error));

/** A unix socket bound at `\0name`: the kernel takes the name back when the socket closes, with its process at the latest. */
export function abstractSocketLock(name: string): (() => void) | null {
  let listener: Bun.UnixSocketListener<undefined>;
  try { listener = Bun.listen({ unix: `\0${name}`, socket: { open: (socket) => { socket.end(); }, data: () => {} } }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") return null;
    throw new KernelLockFailed(`@${name} could not be bound (${reason(error)})`);
  }
  // the lock is no reason for the process to stay up
  listener.unref();
  return () => listener.stop(true);
}

const WAIT_OBJECT_0 = 0, WAIT_ABANDONED = 0x80, WAIT_TIMEOUT = 0x102;
/** the mutexes this process holds: a mutex is its owning thread's again at every wait, so a second take here is refused here */
const heldMutexes = new Set<string>();

/** A named mutex owned by this thread: Windows abandons it, and the next waiter gets it, when its holder ends. */
export function namedMutexLock(name: string): (() => void) | null {
  if (heldMutexes.has(name)) return null;
  const { symbols: kernel } = dlopen("kernel32.dll", {
    CreateMutexW: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.u64 },
    WaitForSingleObject: { args: [FFIType.u64, FFIType.u32], returns: FFIType.u32 },
    ReleaseMutex: { args: [FFIType.u64], returns: FFIType.i32 },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
    GetLastError: { args: [], returns: FFIType.u32 },
  });
  const handle = kernel.CreateMutexW(null, 0, Buffer.from(`${name}\0`, "utf16le"));
  if (handle === 0n) throw new KernelLockFailed(`${name} could not be made (error ${kernel.GetLastError()})`);
  const waited = kernel.WaitForSingleObject(handle, 0);
  if (waited === WAIT_OBJECT_0 || waited === WAIT_ABANDONED) {
    heldMutexes.add(name);
    return () => {
      heldMutexes.delete(name);
      kernel.ReleaseMutex(handle);
      kernel.CloseHandle(handle);
    };
  }
  const error = kernel.GetLastError();
  kernel.CloseHandle(handle);
  if (waited === WAIT_TIMEOUT) return null;
  throw new KernelLockFailed(`${name} could not be taken (wait ${waited}, error ${error})`);
}
