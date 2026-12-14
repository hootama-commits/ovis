import { afterEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeName } from "../../../packages/protocol/machines.ts";
import { createServer } from "../index.ts";
import { runtimeService } from "./runtime-choice.ts";

let cleanup = () => {};
afterEach(() => {
  cleanup();
  cleanup = () => {};
});

/** a read of the PC's default that starts only once something asks for its answer, and answers when the test says */
function laterRead() {
  let started = 0;
  let answer: (runtime: RuntimeName) => void = () => {};
  const answered = new Promise<RuntimeName>((resolve) => { answer = resolve; });
  const read: PromiseLike<RuntimeName> = { then: (ok, fail) => { started += 1; return answered.then(ok, fail); } };
  return { read, answer, answered, started: () => started };
}

function serverOn(accepted: () => boolean) {
  const stateDir = mkdtempSync(join(tmpdir(), "ovis-runtime-default-"));
  const later = laterRead();
  const service = runtimeService({ stateDir, port: 7, serving: "herdr", source: "saved", detected: later.read, env: { HOME: stateDir, PATH: join(stateDir, "empty") }, core: () => undefined, restart: () => {}, platform: "linux", managed: true, systemAppDirs: [], accepted });
  const startedBeforeListen = later.started();
  const server = createServer({ port: 0, hostname: "127.0.0.1", token: "runtime-default", stateDir, runtimeService: service, launchAccepted: accepted });
  cleanup = () => {
    void server.stop();
    rmSync(stateDir, { recursive: true, force: true });
  };
  return { later, service, startedBeforeListen };
}

it("reads the default only once the server listens and its launcher has taken it", async () => {
  let accepted = false;
  const { later, service, startedBeforeListen } = serverOn(() => accepted);
  expect(startedBeforeListen).toBe(0);
  // listening, but its launcher has not checked it yet
  expect(later.started()).toBe(0);
  expect(service.facts().default_runtime).toBeUndefined();
  accepted = true;
  // what index.ts does on the launcher's bridge-accepted
  service.up?.();
  service.up?.();
  expect(later.started()).toBe(1);
  later.answer("herdr-core");
  await later.answered;
  expect(service.facts().default_runtime).toBe("herdr-core");
});

it("reads the default once a server that no launcher runs listens", () => {
  const { later, startedBeforeListen } = serverOn(() => true);
  expect(startedBeforeListen).toBe(0);
  expect(later.started()).toBe(1);
});
