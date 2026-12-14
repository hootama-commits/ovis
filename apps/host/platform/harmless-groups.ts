import { readFileSync } from "node:fs";
import { userInfo } from "node:os";

/** where Homebrew keeps what it installs, its folders group-writable by admin */
const HOMEBREW_PREFIXES = ["/opt/homebrew", "/usr/local"];

/**
 * The groups whose write access lets in nobody else: the user's own private group (with umask 002,
 * as on Debian and Ubuntu, ~/.local/bin is group-writable), and on macOS admin inside Homebrew's
 * prefixes, which Homebrew leaves group-writable by admin: whoever can change hc there can change
 * the brew the user runs already.
 */
export function harmlessGroups(platform: NodeJS.Platform = process.platform, own: () => number | null = ownGroup): (gid: number, path: string) => boolean {
  let gid: number | null | undefined;
  return (group, path) => {
    if (platform === "darwin" && group === 80) return HOMEBREW_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
    gid ??= own();
    return group === gid;
  };
}

function ownGroup(): number | null {
  const read = (file: string) => { try { return readFileSync(file, "utf8"); } catch { return null; } };
  try {
    return privateGroup(userInfo().username, process.getgid?.() ?? -1, read("/etc/group") ?? "", read("/etc/passwd") ?? "", read("/etc/nsswitch.conf") ?? "");
  } catch {
    return null;
  }
}

/**
 * The account sources whose every account /etc lists. Anything else may add members unseen: sss,
 * ldap, nis, winbind, and compat, whose `+` lines pull in NIS accounts.
 */
const LOCAL_SOURCES = new Set(["files", "systemd"]);

/**
 * `gid` when it is `user`'s private group, from /etc/group and /etc/passwd: named after them, with
 * no other member, and no other account's primary group; else null. Only when nsswitch.conf has a
 * passwd and a group line and every account line takes local files alone: a group a directory
 * service could add a member to (a missing line means the C library's default, which may) is not
 * taken on trust, nor one whose passwd could not be read.
 */
export function privateGroup(user: string, gid: number, groups: string, passwd: string, nsswitch: string): number | null {
  const databases = new Set<string>();
  for (const line of nsswitch.split("\n")) {
    const match = /^\s*(passwd|group|initgroups)\s*:(.*)$/.exec(line);
    if (!match) continue;
    databases.add(match[1]!);
    if (match[2]!.split(/\s+/).some((source) => source !== "" && !source.startsWith("[") && !LOCAL_SOURCES.has(source))) return null;
  }
  if (!databases.has("passwd") || !databases.has("group")) return null;
  if (passwd.trim() === "") return null;
  const lines = (text: string) => text.split("\n").map((line) => line.split(":")).filter((fields) => fields.length >= 4 && /^\d+$/.test(fields[2]!.trim()));
  const named = lines(groups).filter((fields) => Number(fields[2]) === gid);
  if (named.length === 0) return null;
  for (const [name, , , members] of named) {
    if (name !== user || members!.split(",").some((member) => member.trim() !== "" && member.trim() !== user)) return null;
  }
  const others = passwd.split("\n").map((line) => line.split(":")).some((fields) => fields.length >= 4 && fields[0] !== user && /^\d+$/.test(fields[3]!.trim()) && Number(fields[3]) === gid);
  return others ? null : gid;
}
