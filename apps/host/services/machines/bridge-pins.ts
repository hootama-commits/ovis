/**
 * The SSH bridges that have advertised the protected channel (bridge-channel.ts), kept apart from the list of PCs so nothing
 * that rewrites that list (a rename, a removal, an older release, another manager's stale copy) can lose one. Each pin is
 * keyed by who the PC is, not by its row here (remotePin): a PC removed and added again, given a new id, or listed by herdr
 * is the same PC. The store only grows, and nothing in it is ever rewritten: each pin is a file of its own in one folder,
 * created once and exclusively, so writers in any number of processes add to it at once and none can drop another's.
 *
 * How long a pin lasts follows from its key: a PC whose host keys could not be read is named by its address, and a PC
 * whose sshd host keys change (a reinstall, a key rotation) is another PC to its pins. Either way a pin is lost, never
 * passed: such a PC is reached as one never seen, by the rule for a first contact (bridge-proof.ts bridgeTransport).
 */
import { createHash } from "node:crypto";
import { ftruncateSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { privateStateFs, syncDirectory, writeAll } from "../../platform/private-state.ts";

/**
 * Who an SSH PC is, for its pins: the public host keys its sshd answers with, read over the session SSH authenticated
 * against them (the keys known_hosts holds for it), and the login. Without host keys to read (an sshd keeping them
 * elsewhere), the address it was reached at and the login: weaker, since another PC could later answer at that address.
 */
export function remoteIdentity(hostKeys: readonly string[], login: string, address: string): string {
  const keys = [...new Set(hostKeys.map((key) => key.trim()).filter(Boolean))].sort();
  return createHash("sha256").update(keys.length ? `ovis-ssh-pc/1\nkeys\n${login}\n${keys.join("\n")}` : `ovis-ssh-pc/1\naddress\n${login}\n${address}`).digest("hex");
}

/** The pin of one bridge slot of a PC: the PC (remoteIdentity) and the herdr session's socket its registration is named by. */
export function remotePin(identity: string, socketPath: string): string {
  return createHash("sha256").update(`${identity}\n${socketPath}`).digest("hex");
}

const PIN = /^[a-f0-9]{64}$/;

export class BridgePins {
  constructor(private readonly directory: string) {}

  /** Whether `pin` is in the store now. A store that cannot be read throws: it is never taken for none. */
  has(pin: string): boolean {
    try { lstatSync(this.file(pin)); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new Error(`${this.directory} cannot be read as the PCs' protected connections; fix or remove it`, { cause: error });
    }
  }

  /**
   * Adds `pin`, durably, before this returns: its file is created exclusively (O_EXCL) holding the pin, and flushed, then
   * the folders holding it are flushed (flushFolders). A file another process created first is taken only once it is
   * complete: one a writer left before writing the pin is completed here, and flushed as if this writer had made it, so
   * no pin counts as saved before it is on disk. Throws when any of it fails: nothing that needs the pin goes on.
   */
  add(pin: string): void {
    const file = this.file(pin);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    let fd: number;
    try { fd = privateStateFs.openSync(file, "wx+", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      fd = privateStateFs.openSync(file, "r+");
    }
    // the file is closed whatever happens to its write or its flush
    try {
      if (readFileSync(fd, "utf8") !== pin) { ftruncateSync(fd, 0); writeAll(fd, Buffer.from(pin), file, 0); }
      privateStateFs.fsyncSync(fd);
    } finally { privateStateFs.closeSync(fd); }
    this.flushFolders();
  }

  /**
   * Flushes the pins' folder (it holds the new file's entry) and the folder above it (it holds the pins' folder's entry,
   * new on the first pin). A flush that fails throws. On Windows the pin's own bytes are flushed (fsync is FlushFileBuffers
   * there), but its name cannot be made durable by a process that is not elevated: flushing the folder returns success and
   * writes no metadata, and only the volume root's flush does, which needs elevation
   * (https://learn.microsoft.com/en-in/answers/questions/6078290). After a power cut there, a pin saved moments before may
   * be gone, and that PC is taken for one that never advertised the channel until its bridge advertises it again.
   */
  private flushFolders(): void {
    if (process.platform === "win32") return;
    for (const folder of [this.directory, dirname(this.directory)]) {
      if (!syncDirectory(folder, process.platform).directorySynced) throw new Error(`Could not save ${folder} durably`);
    }
  }

  private file(pin: string): string {
    if (!PIN.test(pin)) throw new Error("Invalid bridge pin");
    return join(this.directory, pin);
  }
}
