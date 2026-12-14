import { describe, expect, it } from "bun:test";
import { isImeComposingKey } from "./ime.ts";

describe("isImeComposingKey", () => {
  it("detects active composition, keyCode 229, and tracked composing state", () => {
    expect(isImeComposingKey({ isComposing: false, keyCode: 13 })).toBe(false);
    expect(isImeComposingKey({ nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
    expect(isImeComposingKey({ isComposing: true, keyCode: 13 })).toBe(true);
    expect(isImeComposingKey({ nativeEvent: { isComposing: true, keyCode: 13 } })).toBe(true);
    expect(isImeComposingKey({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeComposingKey({ nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);
    expect(isImeComposingKey({ nativeEvent: { isComposing: false, keyCode: 13 } }, true)).toBe(true);
  });
});
