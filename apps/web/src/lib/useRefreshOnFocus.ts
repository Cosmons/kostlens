import { useEffect, useRef } from "react";

/**
 * Reloads a read-only screen when the tab comes back to the front.
 *
 * The problem it solves is not freshness for its own sake. A cost dashboard is
 * left open: someone checks the morning's spend, switches to their editor, and
 * comes back after lunch to numbers from three hours ago with nothing on screen
 * saying so. Stale is worse here than absent, because the whole product is the
 * claim that its figures are right.
 *
 * POLLING was the obvious alternative and it is the wrong one. The data is not
 * live at the source: the SDK batches, the OpenTelemetry exporter batches, the
 * provider sync runs on a timer. A number refreshing every thirty seconds would
 * repaint the same value nearly every time while promising a liveness that does
 * not exist, and it would spend server work on tabs nobody is looking at.
 *
 * Coming back to the tab is the moment the staleness actually matters, and it
 * is free: nothing runs while the tab is hidden.
 *
 * READ-ONLY screens only. On a form, refetching would overwrite what the person
 * is in the middle of typing, which is a worse bug than the one being fixed.
 *
 * The delay guard is not a nicety either. Alt-tabbing away and straight back is
 * a normal way to use a computer, and without it every one of those round trips
 * fires the six requests behind an Overview.
 */
const MIN_STALE_MS = 60_000;

export function useRefreshOnFocus(reload: () => void, enabled = true): void {
  const lastRun = useRef(Date.now());
  // The callback is rebuilt on every render by its owner; keeping it in a ref
  // means the listener is attached once instead of being torn down and
  // reattached on each pass.
  const latest = useRef(reload);
  latest.current = reload;

  useEffect(() => {
    if (!enabled) return;
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastRun.current < MIN_STALE_MS) return;
      lastRun.current = Date.now();
      latest.current();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [enabled]);
}
