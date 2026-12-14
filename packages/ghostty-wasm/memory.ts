/**
 * One engine's way into its module's memory: the scratch block it keeps its small structs in, views over the
 * module's buffer (made again whenever the memory grows), and the buffers and handles it takes. The engine and the
 * parts that read rows, search and encode input for it (rows.ts, search.ts, input.ts) share the engine's one.
 */
import type { GhosttyExports, GhosttyModule } from "./module.ts";

/**
 * Where the engine keeps its small structs in its scratch block (bytes from its start), each placed once
 * so that no two calls in one operation share a spot.
 */
export const AT = {
  frameIterator: 16, frameCells: 24, frameY: 32, frameView: 40, frameColor: 64, frameStyle: 96, palette: 128, graphemeOut: 240,
  grapheme: 256, scroll: 512, mode: 1000, cursor: 1024, mouseSize: 1056, mousePosition: 1096, outLen: 1104, outPtr: 1108,
  string: 1112, selectionBuffer: 1120, point: 1136, refStart: 1160, refEnd: 1168, coordinate: 1176, selection: 1184,
  selectOptions: 1208, formatOptions: 1232, scrollbar: 1256, handle: 1280, encoded: 1296, keyText: 1424,
} as const;
export const SCRATCH_BYTES = 1536;

export function check(result: number, what: string): void {
  if (result !== 0) throw new Error(`ghostty-vt: ${what} failed (${result})`);
}

export class EngineMemory {
  readonly x: GhosttyExports;
  readonly e: GhosttyModule["enums"];
  readonly f: GhosttyModule["fields"];
  readonly bit: GhosttyModule["bit"];
  readonly scratch: number;
  private dvBuf: ArrayBufferLike | null = null;
  private dvCache!: DataView;
  private u32Cache!: Uint32Array;

  /** `strict` is a screen's engine: it refuses a buffer the module had no room for (allocate) */
  constructor(readonly module: GhosttyModule, private readonly strict: boolean) {
    this.x = module.exports;
    this.e = module.enums;
    this.f = module.fields;
    this.bit = module.bit;
    this.scratch = this.allocate(SCRATCH_BYTES, "the engine's scratch block");
  }

  /**
   * A buffer in the module's memory. The module answers 0 when it has no room: a screen's engine refuses then,
   * instead of writing over the module's own memory at address 0; the browser's goes on as its loader always had it.
   */
  allocate(len: number, what: string): number {
    const ptr = this.x.ghostty_wasm_alloc(len);
    if (ptr === 0 && this.strict) throw new Error(`ghostty-vt: no memory for ${what} (${len} bytes)`);
    return ptr;
  }

  view(): DataView {
    const buf = this.x.memory.buffer;
    if (this.dvBuf !== buf) {
      this.dvBuf = buf;
      this.dvCache = new DataView(buf);
      this.u32Cache = new Uint32Array(buf);
    }
    return this.dvCache;
  }

  u32(): Uint32Array {
    const buf = this.x.memory.buffer;
    if (this.dvBuf !== buf) {
      this.dvBuf = buf;
      this.dvCache = new DataView(buf);
      this.u32Cache = new Uint32Array(buf);
    }
    return this.u32Cache;
  }

  handle(make: (out: number) => number, what: string): number {
    this.view().setUint32(this.scratch + AT.handle, 0, true);
    check(make(this.scratch + AT.handle), what);
    return this.view().getUint32(this.scratch + AT.handle, true);
  }
}
