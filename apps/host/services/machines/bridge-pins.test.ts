import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { privateStateFs } from "../../platform/private-state.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BridgePins, remoteIdentity, remotePin } from "./bridge-pins.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) { try { chmodSync(dir, 0o700); } catch {} rmSync(dir, { recursive: true, force: true }); } });
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "ovis-bridge-pins-")); dirs.push(dir); return dir; };

describe("the pins of bridges that advertised the protected channel", () => {
  it("keeps every pin a writer said it saved while another process adds pins at the same time", async () => {
    const store = join(temp(), "bridge-pins");
    const module = join(import.meta.dir, "bridge-pins.ts");
    // one writer: starts when it reads a line on stdin, so all start together; adds its pins one by one, printing
    // "saved <pin>" once add() returned and "failed <pin>" when it threw
    const writer = (tag: string) => Bun.spawn([process.execPath, "-e", `
      const { BridgePins } = await import(${JSON.stringify(module)});
      const { createHash } = await import("node:crypto");
      const pins = new BridgePins(${JSON.stringify(store)});
      for await (const _ of console) break;
      for (let i = 0; i < 100; i++) {
        const pin = createHash("sha256").update("${tag}-" + i).digest("hex");
        try { pins.add(pin); console.log("saved " + pin); } catch { console.log("failed " + pin); }
      }
    `], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    const writers = [writer("a"), writer("b"), writer("c")];
    for (const child of writers) { void child.stdin.write("go\n"); await child.stdin.end(); }
    const said = (await Promise.all(writers.map(async (child) => { const out = await new Response(child.stdout).text(); expect(await child.exited).toBe(0); return out.trim().split("\n"); }))).flat();
    const pins = new BridgePins(store);
    const saved = said.filter((line) => line.startsWith("saved ")).map((line) => line.slice(6));
    expect({ saved: saved.length, failed: said.filter((line) => line.startsWith("failed ")).length, lost: saved.filter((pin) => !pins.has(pin)).length }).toEqual({ saved: 300, failed: 0, lost: 0 });
  });

  it("completes a pin file another writer left before writing it, and flushes it before counting it saved", () => {
    const store = join(temp(), "bridge-pins");
    const pin = "d".repeat(64);
    mkdirSync(store, { mode: 0o700 });
    writeFileSync(join(store, pin), "", { mode: 0o600 });
    new BridgePins(store).add(pin);
    expect(readFileSync(join(store, pin), "utf8")).toBe(pin);
  });

  it.skipIf(process.platform === "win32")("flushes the pins' folder and the folder above it, and fails when a flush fails", () => {
    const parent = temp(), store = join(parent, "bridge-pins");
    const opened: string[] = [];
    const open = spyOn(privateStateFs, "openSync").mockImplementation(((path: string, flags: string, mode?: number) => { opened.push(path); return openSync(path, flags, mode); }) as typeof privateStateFs.openSync);
    try { new BridgePins(store).add("e".repeat(64)); } finally { open.mockRestore(); }
    // the pin's own file first, then its folder and the one above
    expect(opened).toEqual([join(store, "e".repeat(64)), store, parent]);
    // the pin's file flushes; the first folder flush fails
    const fsync = privateStateFs.fsyncSync;
    let flushes = 0;
    const failing = spyOn(privateStateFs, "fsyncSync").mockImplementation(((fd: number) => { if (flushes++ > 0) throw new Error("EIO"); fsync(fd); }) as typeof fsync);
    try { expect(() => new BridgePins(store).add("f".repeat(64))).toThrow(`Could not save ${store} durably`); } finally { failing.mockRestore(); }
  });

  it("writes the pin through however many writes it takes, and closes the file even when a write fails", () => {
    const store = join(temp(), "bridge-pins");
    const write = privateStateFs.writeSync;
    const short = spyOn(privateStateFs, "writeSync").mockImplementation(((fd: number, bytes: Uint8Array, offset: number, _length: number, position: number | null) => write(fd, bytes, offset, 1, position)) as typeof privateStateFs.writeSync);
    try { new BridgePins(store).add("a".repeat(64)); } finally { short.mockRestore(); }
    expect(readFileSync(join(store, "a".repeat(64)), "utf8")).toBe("a".repeat(64));
    const opened: number[] = [], closed: number[] = [];
    const open = privateStateFs.openSync, close = privateStateFs.closeSync;
    const spies = [
      spyOn(privateStateFs, "openSync").mockImplementation(((...args: Parameters<typeof open>) => { const fd = open(...args); opened.push(fd); return fd; }) as typeof open),
      spyOn(privateStateFs, "closeSync").mockImplementation(((fd: number) => { closed.push(fd); close(fd); }) as typeof close),
      spyOn(privateStateFs, "writeSync").mockImplementation(() => { throw new Error("EIO"); }),
    ];
    try { expect(() => new BridgePins(store).add("b".repeat(64))).toThrow("EIO"); } finally { for (const spy of spies) spy.mockRestore(); }
    expect(opened.length).toBe(1);
    expect(closed).toEqual(opened);
  });

  it("never takes a store it cannot read for none", () => {
    const path = join(temp(), "bridge-pins");
    writeFileSync(path, "not a folder");
    const pins = new BridgePins(path);
    expect(() => pins.has("a".repeat(64))).toThrow();
    expect(() => pins.add("a".repeat(64))).toThrow();
    expect(readFileSync(path, "utf8")).toBe("not a folder");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("tells a pin it could not save", () => {
    const dir = join(temp(), "read-only");
    mkdirSync(dir, { mode: 0o500 });
    expect(() => new BridgePins(join(dir, "bridge-pins")).add("a".repeat(64))).toThrow();
  });

  it("names a PC by its host keys and login, the same in any order, and a slot of it by its herdr socket", () => {
    const keys = ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA1", "ecdsa-sha2-nistp256 AAAAE2VjZHNh2"];
    const pc = remoteIdentity(keys, "fixture", "pc:22");
    expect(remoteIdentity([...keys].reverse(), "fixture", "elsewhere:2222")).toBe(pc);
    expect(remoteIdentity(keys, "another", "pc:22")).not.toBe(pc);
    // with no host keys to read, the address stands in, never matching a PC named by its keys
    expect(remoteIdentity([], "fixture", "pc:22")).not.toBe(pc);
    expect(remotePin(pc, "/home/fixture/.config/herdr/herdr.sock")).not.toBe(remotePin(pc, "/home/fixture/.config/herdr/sessions/b/herdr.sock"));
  });
});
