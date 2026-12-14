import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { GhosttyEngine } from "./engine.ts";
import { GhosttyModule, type GhosttyExports } from "./module.ts";
import { EnginePool, TERMINALS_PER_ENGINE, type EngineLease } from "./pool.ts";

const wasm = await WebAssembly.compile(await Bun.file(join(import.meta.dir, "ghostty-vt.wasm")).arrayBuffer());

class FakeModule {
  trap: unknown = null;
  onTrap: ((trap: unknown) => void) | null = null;
  constructor(readonly id: number, readonly bytes = 1024 * id) {}
  /** what engine.ts does when a call traps: record it, then tell the owner in the same call */
  trapNow(trap = new Error("trapped")): void {
    this.trap = trap;
    this.onTrap?.(trap);
  }
}

function counted(capacity?: number) {
  const loaded: FakeModule[] = [];
  const pool = new EnginePool<FakeModule>({
    instantiate: async () => {
      const module = new FakeModule(loaded.length + 1);
      loaded.push(module);
      return module;
    },
    bytes: (module) => module.bytes,
    ...(capacity === undefined ? {} : { capacity }),
  });
  return { pool, loaded };
}

const ids = (leases: readonly EngineLease<FakeModule>[]) => leases.map((lease) => lease.module.id);
const many = (pool: EnginePool<FakeModule>, count: number) => Promise.all(Array.from({ length: count }, () => pool.acquire()));
const lost = (lease: EngineLease<FakeModule>) => new Promise<unknown>((resolve) => lease.onLost(resolve));

test("eight terminals share one instance and a ninth starts a second", async () => {
  const { pool, loaded } = counted();
  const leases = [];
  for (let i = 0; i < TERMINALS_PER_ENGINE; i++) leases.push(await pool.acquire());
  expect(loaded.length).toBe(1);
  leases.push(await pool.acquire());
  expect(loaded.length).toBe(2);
  expect(ids(leases)).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 2]);
});

test("terminals opened in one tick fill one instance before the next", async () => {
  const { pool, loaded } = counted();
  const leases = await many(pool, 17);
  expect(loaded.length).toBe(3);
  expect([1, 2, 3].map((id) => ids(leases).filter((each) => each === id).length)).toEqual([8, 8, 1]);
});

test("a closed terminal's seat goes to the next one, and releasing twice frees one seat", async () => {
  const { pool, loaded } = counted();
  const leases = await many(pool, 8);
  leases[3]!.release();
  leases[3]!.release();
  expect((await pool.acquire()).module.id).toBe(1);
  expect(loaded.length).toBe(1);
  await pool.acquire();
  expect(loaded.length).toBe(2);
});

test("a new seat goes to the fullest instance with room, so a sparse one can empty", async () => {
  const { pool } = counted();
  const leases = await many(pool, 12);
  for (const lease of leases.slice(0, 6)) lease.release();
  expect(pool.stats().map((each) => each.terminals)).toEqual([2, 4]);
  expect((await pool.acquire()).module.id).toBe(2);
});

test("a trap tells every terminal on that instance, and no other", async () => {
  const { pool, loaded } = counted();
  const leases = await many(pool, 12);
  const heard: number[] = [];
  leases.forEach((lease, i) => lease.onLost(() => heard.push(i)));
  const done = lost(leases[11]!);
  loaded[1]!.trapNow();
  expect(heard).toEqual([]);
  await done;
  expect(heard).toEqual([8, 9, 10, 11]);
  expect(loaded[0]!.trap).toBeNull();
});

test("a lease that subscribes after its instance was lost still hears it, once, unless it was released", async () => {
  const { pool, loaded } = counted();
  const [late, gone] = await many(pool, 2);
  loaded[0]!.trapNow();
  await Promise.resolve();
  gone!.release();
  const heard: string[] = [];
  late!.onLost(() => heard.push("late"));
  gone!.onLost(() => heard.push("gone"));
  await lost(late!);
  expect(heard).toEqual(["late"]);
});

test("a lease given back by its first loss listener hears no more", async () => {
  const { pool, loaded } = counted();
  const [lease, other] = await many(pool, 2);
  const heard: string[] = [];
  lease!.onLost(() => { heard.push("first"); lease!.release(); });
  lease!.onLost(() => heard.push("second"));
  const told = lost(other!);
  loaded[0]!.trapNow();
  await told;
  expect(heard).toEqual(["first"]);
});

test("a seat asked for alone is reported alone, also in a pool of one seat per instance", async () => {
  const { pool } = counted(1);
  await pool.acquire();
  await pool.acquire({ alone: true });
  expect(pool.stats().map((each) => each.alone)).toEqual([false, true]);
});

test("a listener that throws is reported, and the other terminals still hear the loss", async () => {
  const { pool, loaded } = counted();
  const [first, second] = await many(pool, 2);
  const reported = spyOn(globalThis, "reportError").mockImplementation(() => {});
  try {
    const broken = new Error("listener broke");
    first!.onLost(() => { throw broken; });
    const heard = lost(second!);
    loaded[0]!.trapNow();
    await heard;
    expect(reported).toHaveBeenCalledWith(broken);
  } finally {
    reported.mockRestore();
  }
});

test("a trapped instance is never handed out again, and goes with its last terminal", async () => {
  const { pool, loaded } = counted();
  const leases = await many(pool, 12);
  loaded[1]!.trapNow();
  expect(pool.stats().map((each) => each.lost)).toEqual([false, true]);
  const restarted = [];
  for (const lease of leases.slice(8)) { lease.release(); restarted.push(await pool.acquire()); }
  expect(ids(restarted)).toEqual([3, 3, 3, 3]);
  expect(ids(leases.slice(0, 8))).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
  expect(pool.stats().map((each) => each.lost)).toEqual([false, false]);
});

test("the pane that trapped takes an alone seat that no other terminal joins", async () => {
  const { pool, loaded } = counted();
  const culprit = await pool.acquire({ alone: true });
  expect(culprit.module.id).toBe(1);
  const others = await many(pool, 3);
  expect(ids(others)).toEqual([2, 2, 2]);
  expect(pool.stats().map(({ terminals, alone }) => ({ terminals, alone }))).toEqual([{ terminals: 1, alone: true }, { terminals: 3, alone: false }]);
  culprit.release();
  expect(pool.stats()).toHaveLength(1);
  expect(loaded).toHaveLength(2);
});

test("an instance that traps while a terminal waits for it sends that terminal to the next", async () => {
  let resolveFirst: ((module: FakeModule) => void) | undefined;
  const made: FakeModule[] = [];
  const pool = new EnginePool<FakeModule>({
    instantiate: () => {
      const module = new FakeModule(made.length + 1);
      made.push(module);
      return module.id === 1 ? new Promise((resolve) => { resolveFirst = resolve; }) : Promise.resolve(module);
    },
  });
  const waiting = pool.acquire();
  made[0]!.trap = new Error("trapped while loading");
  resolveFirst!(made[0]!);
  expect((await waiting).module.id).toBe(2);
  expect(pool.stats()).toHaveLength(1);
});

test("a failed load is not kept: the next terminal loads again", async () => {
  let fail = true;
  const pool = new EnginePool<FakeModule>({
    instantiate: async () => {
      if (fail) throw new Error("fetch failed");
      return new FakeModule(1);
    },
  });
  await expect(pool.acquire()).rejects.toThrow("fetch failed");
  expect(pool.stats()).toHaveLength(0);
  fail = false;
  expect((await pool.acquire()).module.id).toBe(1);
});

test("an emptied healthy instance is kept only while no other healthy one is, and reports its size", async () => {
  const { pool } = counted();
  const leases = await many(pool, 9);
  expect(pool.stats().map((each) => each.bytes)).toEqual([1024, 2048]);
  for (const lease of leases.slice(0, 8)) lease.release();
  expect(pool.stats().map((each) => each.bytes)).toEqual([2048]);
  leases[8]!.release();
  expect(pool.stats()).toEqual([{ terminals: 0, alone: false, bytes: 2048, lost: false }]);
});

test("on the real engine, nine terminals make two instances and a trap tells only the eight of its instance", async () => {
  let armed = false;
  let made = 0;
  const pool = new EnginePool<GhosttyModule>({
    instantiate: async () => {
      made++;
      const instance = new WebAssembly.Instance(wasm, {});
      if (made > 1) return new GhosttyModule(instance);
      const exports = instance.exports as unknown as GhosttyExports;
      // the first instance traps once armed, as engine.test.ts fakes a trap
      return new GhosttyModule({
        ...exports,
        ghostty_terminal_vt_write: (terminal: number, ptr: number, len: number) => {
          if (armed) throw new WebAssembly.RuntimeError("unreachable");
          exports.ghostty_terminal_vt_write(terminal, ptr, len);
        },
      });
    },
    bytes: (module) => module.exports.memory.buffer.byteLength,
  });
  const leases = await Promise.all(Array.from({ length: 9 }, () => pool.acquire()));
  expect(made).toBe(2);
  expect(pool.stats().map((each) => each.terminals)).toEqual([8, 1]);
  expect(leases[8]!.module).not.toBe(leases[0]!.module);
  const engines = leases.map((lease) => new GhosttyEngine(lease.module, 20, 4, { widths: "xterm", images: false, events: {} }));
  const heard = new Set<number>();
  leases[8]!.onLost(() => heard.add(8));
  const told = Promise.all(leases.slice(0, 8).map((lease, i) => new Promise<void>((resolve) => lease.onLost(() => { heard.add(i); resolve(); }))));
  armed = true;
  expect(() => engines[3]!.write(new TextEncoder().encode("x"))).toThrow(WebAssembly.RuntimeError);
  await told;
  expect([...heard].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  engines[8]!.write(new TextEncoder().encode("still drawing"));
  expect(engines[8]!.frame(() => {})).toBe(true);
  expect(pool.stats().map((each) => each.lost)).toEqual([true, false]);
  const next = await Promise.all(Array.from({ length: 8 }, () => pool.acquire()));
  expect(next.every((lease) => lease.module !== leases[0]!.module && lease.module.trap === null)).toBe(true);
  for (const lease of leases.slice(0, 7)) lease.release();
  expect(pool.stats()[0]!.lost).toBe(true);
  leases[7]!.release();
  expect(pool.stats().some((each) => each.lost)).toBe(false);
  engines[8]!.dispose();
});

test("an owner whose trap listener throws changes nothing about the trap: it is reported, and the call still throws the trap", () => {
  const exports = new WebAssembly.Instance(wasm, {}).exports as unknown as GhosttyExports;
  const module = new GhosttyModule({ ...exports, ghostty_terminal_vt_write: () => { throw new WebAssembly.RuntimeError("unreachable"); } });
  const broken = new Error("the owner broke");
  module.onTrap = () => { throw broken; };
  const reported = spyOn(globalThis, "reportError").mockImplementation(() => {});
  try {
    const engine = new GhosttyEngine(module, 20, 4, { widths: "xterm", images: false, events: {} });
    expect(() => engine.write(new TextEncoder().encode("x"))).toThrow(WebAssembly.RuntimeError);
    expect(module.trap).toBeInstanceOf(WebAssembly.RuntimeError);
    expect(reported).toHaveBeenCalledWith(broken);
  } finally {
    reported.mockRestore();
  }
});

test("a capacity of one is the tui's rule: every terminal on its own instance", async () => {
  const { pool, loaded } = counted(1);
  const leases = await many(pool, 3);
  expect(ids(leases)).toEqual([1, 2, 3]);
  loaded[1]!.trapNow();
  const heard = await lost(leases[1]!);
  expect(heard).toBe(loaded[1]!.trap);
  expect(loaded.filter((module) => module.trap)).toHaveLength(1);
});
