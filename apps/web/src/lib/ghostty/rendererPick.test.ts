import { expect, test } from "bun:test";
import { autoRenderer, forcedRenderer, pickRenderer, probeGpu, storedChoice } from "./rendererPick.ts";

test.each([
  ["ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)", "dom"],
  ["Google SwiftShader", "dom"],
  ["llvmpipe (LLVM 15.0.7, 256 bits)", "dom"],
  ["ANGLE (Mesa, llvmpipe (LLVM 17.0.6 256 bits), OpenGL 4.5)", "dom"],
  ["softpipe", "dom"],
  ["lavapipe (LLVM 16.0.6, 256 bits)", "dom"],
  ["ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)", "dom"],
  ["ANGLE (NVIDIA, NVIDIA GeForce RTX 3080 Direct3D11 vs_5_0 ps_5_0, D3D11)", "webgl2"],
  ["ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)", "webgl2"],
  ["Apple GPU", "webgl2"],
  ["Mali-G78", "webgl2"],
  ["Adreno (TM) 740", "webgl2"],
  ["Mesa Intel(R) UHD Graphics 620 (KBL GT2)", "webgl2"],
] as const)("%s draws with %s", (renderer, kind) => {
  expect(pickRenderer({ renderer })).toBe(kind);
});

test("no WebGL2, or one that names no renderer, keeps the DOM", () => {
  expect(pickRenderer({ renderer: null })).toBe("dom");
  expect(pickRenderer({ renderer: " " })).toBe("dom");
});

test("a forced renderer wins over the GPU either way", () => {
  expect(pickRenderer({ renderer: "Google SwiftShader" }, "webgl2")).toBe("webgl2");
  expect(pickRenderer({ renderer: "Apple GPU" }, "dom")).toBe("dom");
});

test("Auto draws with WebGL2 on a desktop with a real GPU, and with DOM on a touch screen or after the context was lost", () => {
  const gpu = { renderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)" };
  expect(autoRenderer(gpu, { desktop: true, lost: false })).toEqual({ kind: "webgl2" });
  // a phone or a tablet keeps DOM until a real phone is measured: nothing asked for WebGL2, so no reason is shown
  expect(autoRenderer(gpu, { desktop: false, lost: false })).toEqual({ kind: "dom" });
  expect(autoRenderer({ renderer: "Google SwiftShader" }, { desktop: true, lost: false })).toEqual({ kind: "dom" });
  expect(autoRenderer({ renderer: null }, { desktop: true, lost: false })).toEqual({ kind: "dom" });
  // the context was lost again and again this session: DOM, and the pane says why, whatever the GPU's name (a session
  // that lost its context makes no context to read it)
  expect(autoRenderer(gpu, { desktop: true, lost: true })).toEqual({ kind: "dom", reason: "context-lost" });
  expect(autoRenderer({ renderer: null }, { desktop: true, lost: true })).toEqual({ kind: "dom", reason: "context-lost" });
  expect(autoRenderer({ renderer: null }, { desktop: false, lost: true })).toEqual({ kind: "dom" });
});

test("the GPU is named only by the unmasked renderer: a browser that hides it gives no name, so Auto keeps DOM", () => {
  const UNMASKED = 0x9246, RENDERER = 0x1f01;
  const context = (unmasked: boolean, names: Record<number, string>) => ({
    RENDERER,
    getExtension: (name: string) => (unmasked && name === "WEBGL_debug_renderer_info" ? { UNMASKED_RENDERER_WEBGL: UNMASKED } : null),
    getParameter: (which: number) => names[which] ?? null,
  }) as unknown as WebGL2RenderingContext;
  expect(probeGpu(context(true, { [UNMASKED]: "ANGLE (Apple, ANGLE Metal Renderer: Apple M1)", [RENDERER]: "WebKit WebGL" }))).toEqual({ renderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M1)" });
  // the masked name is generic: it would pass a software GPU as a real one
  expect(probeGpu(context(false, { [RENDERER]: "WebKit WebGL" }))).toEqual({ renderer: null });
  expect(pickRenderer(probeGpu(context(false, { [RENDERER]: "WebKit WebGL" })))).toBe("dom");
  expect(probeGpu(null)).toEqual({ renderer: null });
});

test("the stored choice is read as Settings writes it (JSON) or as the old switch did (plain)", () => {
  expect(storedChoice(JSON.stringify("dom"))).toBe("dom");
  expect(storedChoice(JSON.stringify("webgl2"))).toBe("webgl2");
  expect(storedChoice(JSON.stringify("auto"))).toBe("auto");
  expect(storedChoice("webgl2")).toBe("webgl2");
  expect(storedChoice(null)).toBe("auto");
  expect(storedChoice("{")).toBe("auto");
});

test("the switch reads the address first, then the stored choice, and ignores anything else", () => {
  expect(forcedRenderer("?renderer=webgl2", "dom")).toBe("webgl2");
  expect(forcedRenderer("?pane=1", "dom")).toBe("dom");
  expect(forcedRenderer("", "webgl2")).toBe("webgl2");
  expect(forcedRenderer("?renderer=canvas", null)).toBeNull();
  // an address value that names no renderer is ignored, not taken over the stored choice
  expect(forcedRenderer("?renderer=canvas", JSON.stringify("dom"))).toBe("dom");
  expect(forcedRenderer("", "auto")).toBeNull();
});
