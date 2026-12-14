/**
 * Whether a keyboard event belongs to an active IME composition — including WebKit/Safari and
 * Android Gboard committing Enter events that arrive after `compositionend` with `keyCode === 229`.
 */
export function isImeComposingKey(
  event: {
    readonly isComposing?: boolean | undefined;
    readonly keyCode?: number | undefined;
    readonly nativeEvent?: {
      readonly isComposing?: boolean | undefined;
      readonly keyCode?: number | undefined;
    } | undefined;
  },
  composing = false,
): boolean {
  if (composing) return true;
  const native = event.nativeEvent ?? event;
  return native.isComposing === true || native.keyCode === 229;
}
