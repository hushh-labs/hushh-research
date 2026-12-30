"use client";

import { useEffect } from "react";
import {
  isValidatedAuthSessionOwnerCurrent,
  snapshotValidatedAuthSessionOwner,
  type AuthSessionOwnerSnapshot,
} from "@/lib/auth/session-owner";
import type { useChatAgentWake } from "@/lib/agent/use-chat-agent-wake";

type ChatWake = ReturnType<typeof useChatAgentWake>;

/** The owner whose agent has already answered in this app session. */
let answeredOwner: AuthSessionOwnerSnapshot | null = null;

/**
 * What Chat shows about a passive check on the agent. Every return to Chat asks
 * the agent again, and an old answer runs out after a few minutes. Neither is
 * news to a person who already saw it answer, so only the first start is shown.
 * An agent that is gone, or one still being set up, always is. A message that
 * has to wait for a start reports that itself.
 */
export function useSettledChatWake(wake: ChatWake, ownerId: string | null): ChatWake {
  const awake = wake.livePresence === "awake";
  useEffect(() => {
    const owner = awake ? snapshotValidatedAuthSessionOwner() : null;
    if (owner && owner.userId === ownerId) answeredOwner = owner;
  }, [awake, ownerId]);
  const answered = Boolean(ownerId) && answeredOwner?.userId === ownerId &&
    isValidatedAuthSessionOwnerCurrent(answeredOwner!);
  if (!answered || awake || wake.livePresence === "gone" || wake.state !== "active") return wake;
  return { ...wake, isChecking: false, isWaking: false, isWarmingUp: false, livePresence: null };
}

export function __resetSettledChatWakeForTests(): void {
  answeredOwner = null;
}
