import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editHcConfig, withHistoryMb } from "./hc-config.ts";

describe("withHistoryMb", () => {
  it("writes history_mb = 10 first where the file sets none, and leaves every other line as it was", () => {
    expect(withHistoryMb("")).toBe("history_mb = 10\n");
    const theirs = "# my hc\nshell = [\"fish\"]\n\n[machines.box]\nhistory_mb = 3\n";
    expect(withHistoryMb(theirs)).toBe(`history_mb = 10\n${theirs}`);
    // a line that only looks like the key, inside a multiline string, is the string's
    const quoted = "notes_text = \"\"\"\nhistory_mb = 3\n\"\"\"\n";
    expect(withHistoryMb(quoted)).toBe(`history_mb = 10\n${quoted}`);
  });

  it("keeps a byte order mark first and the file's own line ending", () => {
    expect(withHistoryMb("\uFEFFnotes = false\n")).toBe("\uFEFFhistory_mb = 10\nnotes = false\n");
    expect(withHistoryMb("notes = false\r\nshell = [\"nu\"]")).toBe("history_mb = 10\r\nnotes = false\r\nshell = [\"nu\"]");
  });

  it("leaves a history_mb the person set, in any form, at any value", () => {
    for (const theirs of [
      "history_mb = 3\n",
      "  \"history_mb\" = 50\nshell = [\"zsh\"]",
      "notes = false\n'history_mb'=0.5\n[x]\ny = 1\n",
      "\uFEFFhistory_mb = 2\r\n",
      "\"\\u0068istory_mb\" = 3\n",
      // after a multiline value whose lines start like a table
      "shell_note = \"\"\"\n[not a table]\n\"\"\"\nhistory_mb = 7\n",
      // a root key of that name that is a table: a second history_mb would make the file invalid
      "history_mb.extra = 3\n",
      "[history_mb]\nx = 1\n",
    ]) expect(withHistoryMb(theirs)).toBe(theirs);
  });

  it("leaves a file that is not TOML as it is", () => {
    expect(withHistoryMb("history_mb = \n= broken")).toBe("history_mb = \n= broken");
    expect(withHistoryMb("[unclosed\n")).toBe("[unclosed\n");
  });
});

describe("editHcConfig", () => {
  const dir = mkdtempSync(join(tmpdir(), "ovis-hc-config-"));
  const path = join(dir, "herdr-core", "config.toml");
  afterEach(() => rmSync(join(dir, "herdr-core"), { recursive: true, force: true }));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("makes the file where there is none, and keeps the mode of one that is there", () => {
    editHcConfig(path, withHistoryMb);
    expect(readFileSync(path, "utf8")).toBe("history_mb = 10\n");
    writeFileSync(path, "notes = false\n");
    // 0640: what a new file gets under neither the usual umask (022, 002) nor a strict one (077)
    chmodSync(path, 0o640);
    editHcConfig(path, withHistoryMb);
    expect([readFileSync(path, "utf8"), statSync(path).mode & 0o777]).toEqual(["history_mb = 10\nnotes = false\n", 0o640]);
  });

  it("leaves a save made while it was editing as that save left it", () => {
    editHcConfig(path, () => "notes = false\n");
    editHcConfig(path, (text) => {
      writeFileSync(path, "history_mb = 2\nnotes = false\n");
      return withHistoryMb(text);
    });
    expect(readFileSync(path, "utf8")).toBe("history_mb = 2\nnotes = false\n");
    // a change of mode alone is a save too
    chmodSync(path, 0o644);
    editHcConfig(path, (text) => {
      chmodSync(path, 0o600);
      return `${text}# more\n`;
    });
    expect([readFileSync(path, "utf8"), statSync(path).mode & 0o777]).toEqual(["history_mb = 2\nnotes = false\n", 0o600]);
    // the partial a stopped edit staged is gone
    expect(readdirSync(join(dir, "herdr-core"))).toEqual(["config.toml"]);
  });

  it("edits the file a linked settings file points to, and keeps the link; a link to nothing is left alone", () => {
    const dotfiles = join(dir, "dotfiles");
    mkdirSync(dotfiles, { recursive: true });
    mkdirSync(join(dir, "herdr-core"), { recursive: true });
    writeFileSync(join(dotfiles, "hc.toml"), "notes = false\n");
    symlinkSync(join(dotfiles, "hc.toml"), path);
    editHcConfig(path, withHistoryMb);
    expect([lstatSync(path).isSymbolicLink(), readFileSync(join(dotfiles, "hc.toml"), "utf8"), readdirSync(dotfiles)])
      .toEqual([true, "history_mb = 10\nnotes = false\n", ["hc.toml"]]);
    rmSync(path);
    symlinkSync(join(dotfiles, "gone.toml"), path);
    editHcConfig(path, withHistoryMb);
    expect([lstatSync(path).isSymbolicLink(), readdirSync(dotfiles)]).toEqual([true, ["hc.toml"]]);
    rmSync(dotfiles, { recursive: true, force: true });
  });

  it("throws a read that fails, rather than taking the file for one it may not edit", () => {
    mkdirSync(path, { recursive: true });
    expect(() => editHcConfig(path, withHistoryMb)).toThrow(/EISDIR|illegal operation on a directory/);
  });

  it("leaves a file that is not UTF-8 as it is, and leaves no partial file behind", () => {
    editHcConfig(path, () => "notes = false\n");
    const bytes = Buffer.from([0x23, 0x20, 0xff, 0x0a, ...Buffer.from("notes = false\n")]);
    writeFileSync(path, bytes);
    editHcConfig(path, withHistoryMb);
    expect(readFileSync(path).equals(bytes)).toBe(true);
    expect(readdirSync(join(dir, "herdr-core"))).toEqual(["config.toml"]);
  });
});
