"use client";

import {
  isAgentAsleep,
  isAgentNotAnswering,
} from "@/lib/feed/agent-presence-policy";
import { classifyAgentRecovery } from "@/lib/feed/agent-recovery";
import { useRouter } from "next/navigation";
import { ROUTES } from "@/lib/navigation/routes";
import { useState } from "react";
import { useAuth } from "@/lib/firebase/auth-context";

import { ApiService } from "@/lib/services/api-service";
import { morphyToast as toast } from "@hushh/morphy/ui/morphy";
import { ownerCloudProvider } from "@/lib/one/owner-cloud";
import { useVault } from "@/lib/vault/vault-context";
import { useAgentDeploymentFollow } from "@/lib/feed/use-agent-deployment-follow";
import { useProactiveAgentWake } from "@/lib/feed/use-proactive-agent-wake";
import { useRotatingWakeLine } from "@/lib/agent/use-rotating-wake-line";
import { hasRecentAgentAnswer } from "@/lib/services/pod-chat-turn-transport";

/**
 * "Your Agent One" — the first place a human SEES their own sovereign agent.
 *
 * Honest by construction. It reads the flag-safe status endpoint
 * (GET /api/one/personal-agent/status), which never 404s and never claims more
 * than is true, and it renders NOTHING when it has nothing true to say.
 *
 * Provisioning has real intermediate states, so this renders all five the endpoint
 * can report: "reserved" while the agent identity is held and ready to activate,
 * "provisioning" and "connecting" while it is being stood up, "active" once the pod
 * is live, "failed" when setup did not finish.
 *
 * Anything else (an older or newer backend, a garbled payload, a network error)
 * renders nothing at all. It used to land on "reserved" in the name of failing
 * safe, but "reserved" is not neutral: it asserts that infrastructure is held and
 * ready. A person with no agent was told they had one waiting. Silence is the only
 * state that is genuinely safe to assert without evidence.
 *
 * Presence (asleep, not answering) is a separate axis from lifecycle and comes from
 * `agent-presence-policy.ts`. Asking one expression to answer both is what caused a
 * sleeping pod, the normal condition of the default tier, to read as a failure.
 */

const AGENT_STATES = [
  "reserved",
  "provisioning",
  "connecting",
  "active",
  "failed",
] as const;

type AgentState = (typeof AGENT_STATES)[number];

/**
 * One word per state. Founder directive 2026-09-02: this is a status INDICATOR, not
 * a card -- "we just need a small status indicator of asleep booting online etc".
 * The sentences this table used to carry (what a pod is, why it sleeps, where it
 * lives) were true and are now said once during setup instead of on every visit.
 */
const COPY: Record<AgentState, { badge: string }> = {
  reserved: { badge: "Reserved" },
  provisioning: { badge: "Setting up" },
  connecting: { badge: "Connecting" },
  // Clear owner-facing ready state matching Agent Chat ("Ready" when active
  // and waiting, "Online" when actively answering, "Asleep" when hibernated).
  active: { badge: "Ready" },
  failed: { badge: "Not ready" },
};

/**
 * Narrow an untrusted payload to a state this build renders, or to `null` when
 * there is nothing to render. Uses an explicit list rather than `in COPY`, so an
 * inherited key ("toString") can never be mistaken for a state.
 *
 * WHY THIS NO LONGER FAILS SAFE TO "reserved"
 *
 * It was not failing safe. "reserved" is not a neutral placeholder -- it carries
 * the sentence "Reserved and ready to activate", which is a positive claim about
 * infrastructure. A person with no agent, or with a live one whose poll happened
 * to fail, was told their identity was held and ready. That is a confident answer
 * to a question we could not answer.
 *
 * The follow hook already models the distinction correctly: it holds `null` until
 * a poll succeeds and keeps the last known value on a transient failure
 * (`use-agent-deployment-follow.ts`). Coercing that `null` here threw away the one
 * honest state and replaced it with a fabricated one. Returning `null` lets the
 * caller say nothing, which is the only thing that is true.
 */
function toAgentState(value: unknown): AgentState | null {
  return (AGENT_STATES as readonly string[]).includes(value as string)
    ? (value as AgentState)
    : null;
}

export function OneAgentPresence({ compact = false }: { compact?: boolean }) {
  const { userId } = useAuth();
  return <OneAgentPresenceForOwner userId={userId} compact={compact} />;
}

export function OneAgentPresenceForOwner({
  userId,
  compact = false,
  working = false,
}: {
  userId: string | null | undefined;
  compact?: boolean;
  working?: boolean;
}) {
  return userId ? (
    <OwnerAgentPresence key={userId} userId={userId} compact={compact} working={working} />
  ) : null;
}

function OwnerAgentPresence({
  userId,
  compact,
  working = false,
}: {
  userId: string;
  compact: boolean;
  working?: boolean;
}) {
  const [rebuilding, setRebuilding] = useState(false);
  const { vaultOwnerToken } = useVault();
  // Follows the deployment while it is in flight and stops once it settles.
  // This used to be a one-shot fetch on mount, which meant the chip froze for
  // exactly the minutes it had something to say: a person watching their agent
  // be built saw "reserved" until they reloaded the page.
  //
  // No `userId` on purpose: the Feed owns registering the deployment in the
  // background-work rail, and one owner is better than two components agreeing.
  // The chip is a reader here, not a second reporter.
  const {
    state: followed,
    health,
    cloud,
    hushhId,
    deploymentTarget,
    update,
  } = useAgentDeploymentFollow();
  const state: AgentState | null = toAgentState(followed);
  const updateBlocked = update.presentationState === "blocked";
  const alreadyServingDirectly =
    Boolean(process.env.NEXT_PUBLIC_LOCAL_SANDBOX_EDGE_URL?.trim()) ||
    hasRecentAgentAnswer();
  // Foreground wake is shared and deduplicated; a held update is not chat readiness.
  const wake = useProactiveAgentWake({
    state: updateBlocked ? null : followed as string | null,
    health,
    userId,
    enabled: !alreadyServingDirectly,
  });
  const isWaking = alreadyServingDirectly ? false : wake.isWaking;
  const isChecking = alreadyServingDirectly ? false : wake.isChecking;
  const livePresence = alreadyServingDirectly ? ("awake" as const) : wake.livePresence;
  const router = useRouter();
  const isConnectingOrWaking =
    state === "active" &&
    !updateBlocked &&
    (isWaking || isChecking || livePresence === "waking");
  const rotatingWakeLine = useRotatingWakeLine(isConnectingOrWaking);

  // Nothing known yet, so nothing claimed. Rendering the chip with a fabricated
  // state was the previous behavior and it is what made "Reserved" appear for
  // people who had no agent at all.
  if (state === null) return null;

  // An inconclusive wake supersedes the deployment snapshot, including cached healthy status.
  const copy = state === "active" && livePresence === "unknown"
    ? { badge: isChecking ? rotatingWakeLine : "Reconnecting…" }
    : COPY[state];
  // Shown ONLY when the backend sent a real verdict. It omits health rather than
  // defaulting to "healthy" (see `personal_agent.py`), and a client that invented one
  // would be making exactly the claim the backend refused to make. Absent stays absent.
  //
  // An ALLOWLIST via `isAgentNotAnswering`, not `health !== "healthy"`. The old test
  // swept up `sleeping`, which is the steady state of an economy pod and explicitly
  // not a fault, so every idle agent was reported as broken.
  const notAnswering =
    state === "active" &&
    (livePresence === "gone" ||
      (livePresence !== "awake" && isAgentNotAnswering(health)));
  // Asleep is worth SAYING rather than hiding: it is the honest reason a first turn
  // takes a moment, and a person who knows their agent sleeps reads that pause as
  // normal instead of as a stall.
  // Live answer wins over the frozen poll, in both directions: "awake" clears a
  // stale sleeping read, and nothing invents sleep the pod did not report.
  const asleep =
    state === "active" &&
    (livePresence === null || livePresence === "waking") &&
    isAgentAsleep(health);
  const waking = state === "active" && (isWaking || isChecking || livePresence === "waking");
  // A software update in flight. The previous build keeps serving throughout, so
  // this is "still yours, being refreshed", not a warning.
  const updating = state === "active" && update.inProgress && !update.failed;
  const online =
    state === "active" &&
    (livePresence === "awake" || (!livePresence && health === "healthy"));
  const label = updateBlocked ? "Update needs attention" : notAnswering
    ? "Not responding"
    : updating
      ? "Updating"
      : waking
        ? rotatingWakeLine
        : working && state === "active"
          ? "Working"
          : asleep
            ? "Asleep"
            : online
              ? "Online"
              : copy.badge;
  // Presence rides the chip's edge, exactly as on the One pill in chat
  // (`[data-agent-edge]` in globals.css): a warm amber trail while waking or
  // reconnecting, a still green edge once it answers, and a still red edge ONLY
  // for a confirmed fatal fault. Every other state has no edge. No status dot.
  const edgeState: "starting" | "online" | "error" | null =
    notAnswering || state === "failed"
      ? "error"
      : updateBlocked || updating
        ? null
        : waking || (state === "active" && livePresence === "unknown")
          ? "starting"
          : (working && state === "active") || (!asleep && online)
            ? "online"
            : null;
  const updateNote = updating
    ? "Your current work is finishing before the update is installed."
    : update.failed
      ? "The update outcome could not be verified. Check again while recovery continues."
      : update.available === true && update.offerable
        ? "An update is ready. Choose Update now in Feed when you are ready."
        : null;
  // Where it lives, kept as a tooltip rather than two more lines on the screen.
  // An Azure home has a subscription, not a project, so it is named as one.
  const whereItLives = ownerCloudProvider(deploymentTarget) === "azure"
    ? "In your own Microsoft Azure subscription"
    : cloud
    ? `In your project ${cloud.project}${cloud.region ? ` (${cloud.region})` : ""}${
        cloud.credentialMode === "user_adc"
          ? ", thinking with your own project's Vertex AI"
          : ""
      }`
    : deploymentTarget === "gcp"
      ? "Hosted by hussh, sealed to your agent's own keys"
      : undefined;
  // Repair, reachable where the failure is SHOWN. It runs through the SAME
  // shared recovery classifier the chat banner uses (they used to disagree:
  // this chip minted a new identity with no probe). Wake/reconnect preserves
  // the agent's identity and memory; a project that is gone routes to cloud
  // reconnect; only a confirmed-gone-but-reachable host earns a new-identity
  // rebuild (founder finding + north-star identity rule, 2026-08-21).
  const canRebuild = state === "failed";
  const handleRebuild = async () => {
    setRebuilding(true);
    try {
      const outcome = await classifyAgentRecovery({ podHushhId: hushhId });
      if (outcome.kind === "reconnected" || outcome.kind === "waking") {
        return; // the follow hook re-narrates; nothing minted
      }
      if (outcome.kind === "needs_reinit") {
        router.push(ROUTES.ONE_SETUP_CLOUD);
        return;
      }
      if (outcome.kind === "error") {
        toast.error(
          "Could not reach your agent just now. Try again in a moment.",
        );
        return;
      }
      // rebuildable: confirmed gone, cloud reachable -> a new identity is warranted.
      if (!vaultOwnerToken) {
        toast.error("Unlock your vault first, then press Rebuild again.");
        return;
      }
      await ApiService.provisionPersonalAgent({ vaultOwnerToken });
    } catch {
      toast.error("Could not start the rebuild. Try again in a moment.");
    } finally {
      setRebuilding(false);
    }
  };

  return (
    <section
      aria-label="Your Agent One"
      title={
        updateNote
          ? [whereItLives, updateNote].filter(Boolean).join(" · ")
          : whereItLives
      }
      data-testid="one-agent-presence"
      data-agent-state={edgeState ?? undefined}
      className={compact
        ? "one-presence-enter pointer-events-auto relative inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full px-2.5 py-1 align-middle"
        : `one-presence-enter relative inline-flex items-center gap-2 rounded-full border bg-muted/30 px-3 py-1 ${edgeState ? "border-transparent" : "border-border/60"}`}
    >
      <span aria-hidden="true" data-agent-edge="true"><span data-agent-edge-trail="true" /></span>
      <span className={compact ? "sr-only" : "text-[12px] font-medium text-muted-foreground"}>
        Agent One
      </span>
      {canRebuild && compact ? <button
        type="button"
        onClick={() => void handleRebuild()}
        disabled={rebuilding}
        aria-label="Reconnect Agent One"
        title="Reconnect Agent One"
        className="min-w-0 truncate text-[12px] text-foreground underline underline-offset-2 disabled:opacity-60"
        data-testid="one-agent-rebuild"
      >
        {rebuilding ? "Connecting…" : label}
      </button> : <span
        className="min-w-0 truncate text-[12px] text-foreground"
        data-testid="one-agent-status"
        role="status"
      >
        <span key={label} className="one-presence-label-enter inline-block max-w-full truncate align-bottom">
          {label}
        </span>
      </span>}
      {canRebuild && !compact ? (
        <button
          type="button"
          onClick={() => void handleRebuild()}
          disabled={rebuilding}
          className="ml-1 rounded-full px-2 py-0.5 text-[11px] font-medium text-amber-700 underline underline-offset-2 hover:text-amber-800 disabled:opacity-60 dark:text-amber-400"
          data-testid="one-agent-rebuild"
        >
          {rebuilding ? "Reconnecting…" : "Reconnect"}
        </button>
      ) : null}
    </section>
  );
}
