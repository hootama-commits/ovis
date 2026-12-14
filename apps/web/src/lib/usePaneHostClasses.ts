import { useLayoutEffect, type RefObject } from "react";

const hostClassCounts = new WeakMap<Element, Map<string, number>>();

/** Ref-counts a class on `.terminal-host` across split panes inside the same host. */
function retainHostClass(host: Element, className: string): () => void {
  let counts = hostClassCounts.get(host);
  if (!counts) {
    counts = new Map();
    hostClassCounts.set(host, counts);
  }
  const next = (counts.get(className) ?? 0) + 1;
  counts.set(className, next);
  if (next === 1) host.classList.add(className);
  return () => {
    const remaining = (counts.get(className) ?? 1) - 1;
    if (remaining <= 0) {
      counts.delete(className);
      host.classList.remove(className);
    } else {
      counts.set(className, remaining);
    }
  };
}

/** What the pane tells the canvas and its `.terminal-host`: an open find bar, a composer, a key bar. */
export function usePaneHostClasses({ stackRef, paneId, findBarShown, reportFindBar, composerMounted, hasKeyBar }: { stackRef: RefObject<HTMLDivElement | null>; paneId: string | null; findBarShown: boolean; reportFindBar: ((paneId: string, open: boolean) => void) | null; composerMounted: boolean; hasKeyBar: boolean }): void {
  useLayoutEffect(() => {
    if (!findBarShown || !reportFindBar || paneId === null) return;
    reportFindBar(paneId, true);
    return () => reportFindBar(paneId, false);
  }, [findBarShown, paneId, reportFindBar]);

  useLayoutEffect(() => {
    if (!composerMounted) return;
    const host = stackRef.current?.closest(".terminal-host");
    if (!host) return;
    return retainHostClass(host, "has-composer");
  }, [composerMounted]);

  useLayoutEffect(() => {
    if (!hasKeyBar) return;
    const host = stackRef.current?.closest(".terminal-host");
    if (!host) return;
    return retainHostClass(host, "has-key-bar");
  }, [hasKeyBar]);
}
