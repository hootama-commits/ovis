import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** A config is a short TOML document, not an unbounded log. */
export const MAX_CONFIG_BYTES = 1024 * 1024;

/**
 * herdr's config.toml, as herdr resolves it (`herdr --help`): HERDR_CONFIG_PATH, else herdr/ under
 * XDG_CONFIG_HOME when it is set (on Windows too, as for its sockets), else under %APPDATA% on
 * Windows and ~/.config elsewhere.
 */
export function herdrConfigPath(env: Record<string, string | undefined> = process.env, platform: NodeJS.Platform = process.platform, home = homedir()): string {
  if (env["HERDR_CONFIG_PATH"]) return env["HERDR_CONFIG_PATH"];
  const root = env["XDG_CONFIG_HOME"] || (platform === "win32" ? env["APPDATA"] || join(home, "AppData", "Roaming") : join(home, ".config"));
  return join(root, "herdr", "config.toml");
}

/** Line-start BOMs outside strings are config markers; inside multiline strings they are value data. */
function normalizeConfigBom(text: string): string {
  let quote: string | null = null;
  return text.split("\n").map((line) => {
    const normalized = quote === null && line.startsWith("\uFEFF") ? line.slice(1) : line;
    for (let i = 0; i < normalized.length;) {
      const char = normalized[i];
      if (quote === null) {
        if (char === "#") break;
        if (char === '"' || char === "'") {
          quote = normalized.startsWith(char.repeat(3), i) ? char.repeat(3) : char;
          i += quote.length;
        } else i++;
      } else if (quote[0] === '"' && char === "\\") {
        i += 2;
      } else if (normalized.startsWith(quote, i)) {
        i += quote.length;
        // Four or five closing quotes include one or two value quotes, not a new string.
        if (quote.length === 3) while (normalized[i] === quote[0]) i++;
        quote = null;
      } else i++;
    }
    // Single-line strings cannot carry delimiter state into the next line.
    if (quote?.length === 1) quote = null;
    return normalized;
  }).join("\n");
}

/**
 * herdr's config.toml at `path`, parsed, or null when it is no regular file of a config's size, cannot
 * be read whole, or is no TOML. The opened file is checked too: a FIFO swapped in after a stat must not
 * block the server. A file that grew while being read is not taken (a later read takes it whole).
 */
export function readHerdrConfig(path: string): unknown {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return null;
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    for (let count = 1; count > 0 && length < buffer.length; length += count) count = readSync(fd, buffer, length, buffer.length - length, null);
    if (length > stat.size) return null;
    return Bun.TOML.parse(normalizeConfigBom(buffer.subarray(0, length).toString("utf8")));
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}
