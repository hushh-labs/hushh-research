"use client";

import { useEffect, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { hasHeaderRim } from "@/lib/agent/agent-edge-state";
import { useStepProgress } from "@/lib/progress/step-progress-context";
import { isRefreshing, markVisit, subscribeRefreshing } from "@/lib/progress/refresh-activity";

/**
 * The line between the system bar and the app: something is being refreshed.
 *
 * The screen below already shows its last copy, so this is the only sign that a
 * newer one is on its way. It runs one way, left to right, and never bounces.
 * The element stays mounted and costs nothing while it is hidden. Chat, Dashboard,
 * Connect and Feed show the same signal on their header instead, never both.
 */
export function StepProgressBar() {
  const { isLoading } = useStepProgress();
  const refreshing = useSyncExternalStore(subscribeRefreshing, isRefreshing, () => false);
  const pathname = usePathname();
  const active = isLoading || refreshing;
  const onHeader = hasHeaderRim(pathname);

  useEffect(() => { markVisit(); }, [pathname]);
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === "visible") markVisit(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  return (
    <div
      className={onHeader ? "sr-only" : "app-refresh-line"}
      data-active={active && !onHeader ? "" : undefined}
      role="progressbar"
      aria-label="Refreshing"
      aria-hidden={active ? undefined : true}
    >
      <span />
    </div>
  );
}
