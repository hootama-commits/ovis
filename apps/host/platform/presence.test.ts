import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { holdPresence, PresenceUnsafe } from "./presence.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "ovis-presence-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function connectAndRead(path: string): Promise<{ opened: boolean; bytes: number }> {
  const ended = Promise.withResolvers<{ opened: boolean; bytes: number }>();
  let bytes = 0;
  let opened = false;
  await Bun.connect({
    unix: path,
    socket: {
      open() { opened = true; },
      data(_socket, chunk) { bytes += chunk.byteLength; },
      close() { ended.resolve({ opened, bytes }); },
      error() { ended.resolve({ opened, bytes }); },
    },
  });
  return ended.promise;
}

describe.skipIf(process.platform === "win32")("herdr-core's presence at its address", () => {
  it("is a socket of its owner's alone that ends every connection without a byte", async () => {
    const path = join(folder(), "herdr-core.sock");
    const presence = await holdPresence(path);
    cleanups.push(() => presence.stop());
    expect(statSync(path).isSocket()).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await connectAndRead(path)).toEqual({ opened: true, bytes: 0 });
  });

  it("refuses a second presence while the first is there, and replaces a socket file a killed server left", async () => {
    const dir = folder();
    const live = join(dir, "herdr-core.sock");
    const first = await holdPresence(live);
    cleanups.push(() => first.stop());
    await expect(holdPresence(live)).rejects.toThrow(/still listening/);

    const dead = join(dir, "dead.sock");
    const gone = Bun.spawn([process.execPath, "-e", `Bun.listen({ unix: ${JSON.stringify(dead)}, socket: { data() {} } }); console.log("up")`], { stdout: "pipe" });
    cleanups.push(async () => { gone.kill("SIGKILL"); await gone.exited; });
    await gone.stdout.getReader().read();
    gone.kill("SIGKILL");
    await gone.exited;
    expect(existsSync(dead)).toBe(true);
    const replaced = await holdPresence(dead);
    cleanups.push(() => replaced.stop());
    expect(await connectAndRead(dead)).toEqual({ opened: true, bytes: 0 });
  });

  it("answers nothing to a request either", async () => {
    const path = join(folder(), "herdr-core.sock");
    const presence = await holdPresence(path);
    cleanups.push(() => presence.stop());
    const ended = Promise.withResolvers<number>();
    let bytes = 0;
    await Bun.connect({
      unix: path,
      socket: {
        open(socket) { socket.write('{"id":"1","method":"ping","params":{}}\n'); },
        data(_socket, chunk) { bytes += chunk.byteLength; },
        close() { ended.resolve(bytes); },
        error() { ended.resolve(bytes); },
      },
    });
    expect(await ended.promise).toBe(0);
  });

  it("removes nothing at the address that is not a socket of this user's, and leaves it as it was", async () => {
    const path = join(folder(), "herdr-core.sock");
    writeFileSync(path, "kept");
    await expect(holdPresence(path)).rejects.toBeInstanceOf(PresenceUnsafe);
    expect(readFileSync(path, "utf8")).toBe("kept");
  });

  it("removes only the socket it bound: a stop that comes late leaves a later presence's alone", async () => {
    const path = join(folder(), "herdr-core.sock");
    const first = await holdPresence(path);
    first.stop();
    const second = await holdPresence(path);
    cleanups.push(() => second.stop());
    first.stop();
    expect(statSync(path).isSocket()).toBe(true);
    expect(await connectAndRead(path)).toEqual({ opened: true, bytes: 0 });
  });

  it("leaves no file once stopped", async () => {
    const path = join(folder(), "herdr-core.sock");
    const presence = await holdPresence(path);
    presence.stop();
    expect(existsSync(path)).toBe(false);
  });
});
