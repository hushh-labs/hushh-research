import { use, useSyncExternalStore } from "react";
import { StepLoadingContext } from "@/lib/progress/step-progress-context";
import { normalizeStaticExportPathname, ROUTES } from "@/lib/navigation/routes";
import { isRefreshing, subscribeRefreshing } from "@/lib/progress/refresh-activity";

export type AgentEdgeState = "starting" | "online" | "error";

/** Why the agent cannot be reached, from the two real signals that say so. */
export type AgentFault = "not_responding" | "setup_failed";

/** Plain subtitle copy for each fault, reused from the existing surfaces. */
export const AGENT_FAULT_TEXT: Readonly<Record<AgentFault, string>> = {
  not_responding: "Not responding",
  setup_failed: "Setup did not finish",
};

/**
 * The fault the agent is in right now, or `null`.
 *
 * `livePresence` is the pod's own answer to the most recent wake; `"awake"`
 * outranks a stale deployment row, so a pod that just answered is never shown
 * as broken.
 */
export function resolveAgentFault(input: {
  livePresence: string | null;
  deploymentState: string | null;
}): AgentFault | null {
  if (input.livePresence === "awake") return null;
  if (input.livePresence === "gone") return "not_responding";
  if (input.deploymentState === "failed") return "setup_failed";
  return null;
}

/** Connection verdict. A streaming pod is online even while the rim shows work. */
export function resolveAgentEdgeState(input: {
  /** Puppy One has its own surface and never draws this edge. */
  isPuppySurface: boolean;
  /** Signed in, vault unlocked and a fresh owner token: One can be reached at all. */
  hasAgentAccess: boolean;
  /** A start or reconnect that is actively under way. */
  isConfirmedStart: boolean;
  /** A wake probe, reconnect, or start is pending without a final awake verdict yet. */
  isPendingWake: boolean;
  fault: AgentFault | null;
  livePresence: string | null;
  isStreaming: boolean;
  /** A turn, tool or memory save is running without streamed output yet. */
  isBusy: boolean;
}): AgentEdgeState | null {
  if (input.isPuppySurface || !input.hasAgentAccess) return null;
  // Active start/reconnect outranks an earlier fault and rides the warm amber trail.
  if (input.isConfirmedStart) return "starting";
  // Red is reserved strictly for confirmed fatal faults (setup_failed or gone).
  if (input.fault) return "error";
  // Connecting/checking/waking/reconnecting shows the warm amber trail, never red.
  if (input.isPendingWake) return "starting";
  if (input.isStreaming) return "online";
  if (input.livePresence === "unknown") return "starting";
  return input.isBusy ? null : "online";
}

/** Shell screens whose title has no pill behind it. This is a look, not a refresh sign. */
export function hasPlainTopTitle(pathname: string): boolean {
  return pathname === ROUTES.ONE_HOME || pathname === ROUTES.CONNECT || pathname === ROUTES.ONE_FEED;
}
/** The top bar's name for it until it drops its own rim. */
export const hasShellHeaderRim = hasPlainTopTitle;

/** Only Chat shows a refresh on its header. Every other screen uses the line at the top. */
export function hasHeaderRim(pathname: string | null): boolean {
  const path = normalizeStaticExportPathname(pathname ?? "");
  return path === ROUTES.HOME || path === ROUTES.AGENT;
}

const inactive = () => false;
const noSubscription = () => () => {};
const hidden = () => document.hidden;
function subscribeVisibility(change: () => void) {
  document.addEventListener("visibilitychange", change);
  return () => document.removeEventListener("visibilitychange", change);
}

export function useAgentRimState({
  active = false,
  fault = false,
  enabled = true,
  includeRefresh = false,
  connection,
}: {
  active?: boolean;
  fault?: boolean;
  enabled?: boolean;
  includeRefresh?: boolean;
  connection?: AgentEdgeState | null;
}): AgentEdgeState | "settled" | null {
  const watchRefresh = enabled && includeRefresh;
  const refreshing = useSyncExternalStore(
    watchRefresh ? subscribeRefreshing : noSubscription,
    watchRefresh ? isRefreshing : inactive,
    inactive,
  );
  const taskActive = watchRefresh && use(StepLoadingContext);
  const working = enabled && (active || refreshing || taskActive || connection === "starting");
  const paused = useSyncExternalStore(
    working ? subscribeVisibility : noSubscription,
    working ? hidden : inactive,
    inactive,
  );
  if (!enabled || paused) return null;
  if (fault || connection === "error") return "error";
  if (working) return "starting";
  // The settled edge fades via CSS. Reopened rows start transparent without a timer.
  return connection ?? "settled";
}
