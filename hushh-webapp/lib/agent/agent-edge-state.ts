/**
 * The state the One identity pill's border carries in the chat header.
 *
 * The border is the only status mark beside the agent's name: a warm trail
 * while a confirmed start runs, a still green edge once the agent answers, and
 * a still error edge when the agent cannot be reached or its setup failed. The
 * subtitle under the name always says the same thing in words, so the state is
 * never carried by colour alone.
 *
 * Every input is an observation the workspace already holds. Nothing here
 * starts a timer or guesses: an error is shown only when the wake route said
 * the agent is gone, or the deployment itself reported a failed setup, and it
 * clears as soon as a fresh observation replaces that verdict.
 */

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

export function resolveAgentEdgeState(input: {
  /** Puppy One has its own surface and never draws this edge. */
  isPuppySurface: boolean;
  /** Signed in, vault unlocked and a fresh owner token: One can be reached at all. */
  hasAgentAccess: boolean;
  /** A start that is really under way (not a slow probe still waiting for a verdict). */
  isConfirmedStart: boolean;
  /** A wake probe or start is pending without a verdict yet. */
  isPendingWake: boolean;
  fault: AgentFault | null;
  livePresence: string | null;
  isStreaming: boolean;
  /** A turn, tool or memory save is running without streamed output yet. */
  isBusy: boolean;
}): AgentEdgeState | null {
  if (input.isPuppySurface || !input.hasAgentAccess) return null;
  // A new start is the recovery attempt, so it outranks an earlier fault.
  if (input.isConfirmedStart) return "starting";
  if (input.fault) return "error";
  if (input.isPendingWake) return null;
  if (input.isStreaming) return "online";
  if (input.livePresence === "unknown") return null;
  return input.isBusy ? null : "online";
}
