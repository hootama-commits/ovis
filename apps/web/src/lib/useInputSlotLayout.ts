import { useLayoutEffect, type RefObject } from "react";

/** The input line's slot: the room it leaves the grid, the key row folded behind it, and whether it sits at the screen's bottom. */
export function useInputSlotLayout({ stackRef, inputSlot, foldKeys, keysOpen, setKeysOpen, clearModifiers, lineLast, setLineAtScreenBottom }: { stackRef: RefObject<HTMLDivElement | null>; inputSlot: HTMLDivElement | null; foldKeys: boolean; keysOpen: boolean; setKeysOpen: (open: boolean) => void; clearModifiers: () => void; lineLast: boolean; setLineAtScreenBottom: (bottom: boolean) => void }): void {
  useLayoutEffect(() => {
    const surface = stackRef.current?.querySelector(".terminal-surface");
    if (!stackRef.current || !surface || !inputSlot) return;
    const measure = () => {
      const slot = inputSlot.getBoundingClientRect();
      if (slot.width === 0) return;
      const room = slot.bottom - surface.getBoundingClientRect().top;
      inputSlot.style.setProperty("--terminal-input-room", `${Math.max(0, Math.floor(room))}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(stackRef.current);
    observer.observe(surface);
    return () => observer.disconnect();
  }, [inputSlot]);
  useLayoutEffect(() => {
    if (!foldKeys) setKeysOpen(false);
    else if (!keysOpen) clearModifiers();
  }, [foldKeys, keysOpen, clearModifiers]);
  useLayoutEffect(() => {
    if (!inputSlot || !lineLast) { setLineAtScreenBottom(false); return; }
    const place = (): void => setLineAtScreenBottom(inputSlot.getBoundingClientRect().bottom >= window.innerHeight - 1);
    place();
    const observer = new ResizeObserver(place);
    for (let node: HTMLElement | null = inputSlot.parentElement; node; node = node.parentElement) observer.observe(node);
    window.addEventListener("resize", place);
    return () => { observer.disconnect(); window.removeEventListener("resize", place); };
  }, [inputSlot, lineLast]);
}
