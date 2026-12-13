import type {
  CapabilitySetupState,
  CapabilityStatus,
} from "@/lib/services/capability-setup-state-service";

/**
 * Consumer-facing presentation of a {@link CapabilityStatus}.
 *
 * Copy here is in One's voice and deliberately plain — no system nouns (no
 * "vault", "token", "OAuth", "PKM"). The visual `tone` maps to neutral emphasis
 * levels, NOT colored tile chrome (the premium card model forbids tinting outer
 * chrome to signal state — emphasis comes from copy + elevation).
 */
export type CapabilityStatusTone = "ready" | "action" | "attention" | "muted";

export interface CapabilityStatusDisplay {
  /** Short, capability-specific next-action label. */
  label: string;
  tone: CapabilityStatusTone;
  /** Whether tapping the tile should route into a setup action vs just open it. */
  isActionable: boolean;
}

const STATE_TONE: Record<CapabilitySetupState, CapabilityStatusTone> = {
  unknown: "muted",
  blocked: "action",
  "not-started": "action",
  "in-progress": "action",
  completed: "ready",
  skipped: "muted",
  "needs-attention": "attention",
};

/**
 * Map a resolved capability status to consumer-facing display.
 *
 * `pendingCount` is woven into the `needs-attention` label so the user sees the
 * exact number to review. `blocked` renders an honest, plain-language reason
 * rather than a misleading "Setup needed".
 */
export function getCapabilityStatusDisplay(
  status: CapabilityStatus,
  options?: {
    isExploreOnly?: boolean;
    /** The next action authored by the capability's setup copy. */
    actionLabel?: string;
    /** The next action after a partially completed setup. */
    resumeActionLabel?: string;
  },
): CapabilityStatusDisplay {
  const tone = STATE_TONE[status.state];
  const isExploreOnly = options?.isExploreOnly === true;
  const actionLabel = options?.actionLabel;
  const resumeActionLabel = options?.resumeActionLabel ?? actionLabel;

  switch (status.state) {
    case "completed":
      // Explore-only capabilities are "set up" by looking once, so a completed
      // one reads "Explored" rather than "Ready" — it was never configured, it
      // was explored.
      return {
        label: isExploreOnly ? "Explored" : "Ready",
        tone,
        isActionable: false,
      };
    case "skipped":
      return { label: actionLabel ?? "Set up later", tone, isActionable: false };
    case "not-started":
      // Location gets a specific "Set up location" CTA (clearer than "Set up").
      return {
        label: isExploreOnly
          ? "Explore"
          : status.id === "location"
            ? "Set up location"
            : (actionLabel ?? "Set up"),
        tone,
        isActionable: true,
      };
    case "in-progress":
      return {
        label: isExploreOnly ? "Explore" : (resumeActionLabel ?? "Continue"),
        tone,
        isActionable: true,
      };
    case "needs-attention":
      return {
        label:
          status.pendingCount > 0
            ? `${status.pendingCount} to review`
            : "Needs a look",
        tone,
        isActionable: true,
      };
    case "blocked":
      return {
        label: blockedLabel(status, actionLabel),
        tone,
        isActionable: true,
      };
    case "unknown":
    default:
      return {
        // A vault-dependent setup step is deliberately available before a
        // vault exists. Keep its capability action visible instead of replacing
        // every row with the same prerequisite copy.
        label: status.requiresUnlock ? (actionLabel ?? "Set up") : "Preparing…",
        tone,
        isActionable: Boolean(actionLabel),
      };
  }
}

/**
 * Whether a capability's icon should render at full color (vs. greyscale)
 * wherever it appears. Deliberately separate from {@link CapabilityStatusTone}:
 * that tone drives label/action emphasis and already has other states (e.g.
 * `"needs-attention"`) mapped away from `"muted"` for reasons unrelated to
 * whether the capability is actually set up. This is a narrower, purely
 * visual question -- only a genuinely `"completed"` capability is "onboarded".
 * A capability with no resolvable status (not tracked by setup state at all)
 * is treated as onboarded so untracked roster tiles keep rendering as they
 * always have.
 */
export function isCapabilityOnboarded(status: CapabilityStatus | undefined): boolean {
  if (!status) return true;
  return status.state === "completed";
}

function blockedLabel(status: CapabilityStatus, actionLabel?: string): string {
  switch (status.prerequisite) {
    case "vault":
      return actionLabel ?? "Set up";
    case "oauth":
      return actionLabel ?? "Connect";
    case "auth":
      return "Sign in to set up";
    default:
      return "Set up";
  }
}
