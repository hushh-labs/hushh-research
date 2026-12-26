"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { DEFAULT_ONE_NAME, normalizeOneName } from "@/lib/agent/one-name-preference";
import { saveOneName } from "@/lib/agent/one-name-preference-writer";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import {
  PreVaultUserStateService as State,
  type OneChatOnboardingState,
  type PreVaultUserState,
} from "@/lib/services/pre-vault-user-state-service";
import { localCalendarDate, pickDailyTip } from "./chat-onboarding-progress";

export function isFirstChat(state: PreVaultUserState | null | undefined) {
  const progress = state?.oneChatOnboarding;
  return state?.setupCompleted === true && progress?.firstChat === true && progress.status === "in_progress" &&
    progress.skipped.includes("focus") && progress.skipped.includes("tone") &&
    !progress.answered.length && !progress.skipped.includes("name");
}

type Input = {
  userId?: string;
  vaultKey: string | null;
  vaultOwnerToken: string | null;
  isVaultUnlocked: boolean;
  displayName: string;
};

type Session = {
  owner: string;
  epoch: number;
  state: PreVaultUserState | null;
  accepted: boolean;
  firstReplyId?: string;
  busy: boolean;
  error: boolean;
  retry?: ReturnType<typeof setTimeout>;
};

export type ChatOnboardingController = ReturnType<typeof useChatOnboarding>;

/** No plaintext preference cache. Only the server can issue a new-owner marker. */
export function useChatOnboarding({ userId, vaultKey, vaultOwnerToken, isVaultUnlocked, displayName }: Input) {
  const owner = isVaultUnlocked && vaultKey && vaultOwnerToken ? userId : undefined;
  const current = useRef<Session | null>(null);
  const [, refresh] = useState(0);
  const active = useCallback((session: Session) =>
    current.current === session && isVaultSessionEpochCurrent(session.epoch), []);
  const publish = useCallback(() => refresh((value) => value + 1), []);

  const persist = useCallback(function persist(session: Session, progress: OneChatOnboardingState, attempt = 0) {
    if (!active(session)) return;
    void State.syncOneChatOnboarding(session.owner, progress).catch(() => {
      if (active(session) && attempt < 3) {
        session.retry = setTimeout(() => persist(session, progress, attempt + 1), 500 * 2 ** attempt);
      }
    });
  }, [active]);

  const settle = useCallback((session: Session, chosen: boolean) => {
    if (!active(session) || !isFirstChat(session.state) || !session.state) return;
    const progress: OneChatOnboardingState = {
      version: 1, status: "completed", answered: chosen ? ["name"] : [],
      skipped: chosen ? ["focus", "tone"] : ["name", "focus", "tone"],
      completedOn: localCalendarDate(), tipDismissedOn: null,
    };
    session.state = { ...session.state, oneChatOnboarding: progress };
    publish();
    persist(session, progress);
  }, [active, persist, publish]);

  useLayoutEffect(() => {
    if (!owner) return;
    const session: Session = {
      owner, epoch: snapshotVaultSessionEpoch(), state: State.getCachedBootstrapState(owner),
      accepted: false, busy: false, error: false,
    };
    current.current = session;
    publish();
    // Cold mounts share the in-flight authentication bootstrap.
    if (!session.state) {
      void State.bootstrapState(owner).then((state) => {
        if (!active(session)) return;
        session.state = state;
        if (session.accepted) settle(session, false);
        publish();
      }).catch(() => undefined);
    }
    return () => {
      current.current = null;
      clearTimeout(session.retry);
    };
  }, [active, owner, publish, settle, vaultKey, vaultOwnerToken]);

  const session = current.current;
  const live = session && session.owner === owner && active(session) ? session : null;
  // Read the already-warm marker on the first render. Flipping from false to
  // true after mount would restart the workspace's consent reconciliation.
  const state = live?.state ?? (owner && !session ? State.getCachedBootstrapState(owner) : null);
  const pending = Boolean(owner && !live?.accepted && isFirstChat(state) && displayName === DEFAULT_ONE_NAME);
  async function choose(value: string) {
    const live = current.current;
    const name = normalizeOneName(value);
    if (!name || !pending || !live || live.owner !== owner || !active(live) || live.busy || live.accepted) return;
    live.busy = true;
    live.error = false;
    publish();
    const saved = name === DEFAULT_ONE_NAME || await saveOneName({
      userId: live.owner, vaultKey, vaultOwnerToken, name, surface: "chat",
      firstChoice: true, isCurrent: () => active(live),
    }).catch(() => false);
    if (!active(live)) return;
    live.busy = false;
    live.error = !saved;
    if (saved) settle(live, true);
    publish();
  }
  return {
    pending, choose, busy: Boolean(live?.busy), error: Boolean(live?.error),
    capabilities: state?.setupCapabilityIds,
    // Keep only the bubble ID for Try again, scoped to this unlocked owner.
    isFirstReplyRetry(messageId?: string) {
      return Boolean(messageId && live && active(live) && displayName === DEFAULT_ONE_NAME &&
        live.firstReplyId === messageId);
    },
    acceptTask(messageId?: string) {
      const session = current.current;
      if (!session || session.owner !== owner || !active(session) || session.accepted) return;
      const asked = pending && isFirstChat(session.state);
      if (asked) session.firstReplyId = messageId;
      session.accepted = true;
      settle(session, false);
      return asked;
    },
    dailyTip: pickDailyTip(live?.state?.oneChatOnboarding ?? null, localCalendarDate()),
    dismissDailyTip() {
      const live = current.current;
      if (!live?.state?.oneChatOnboarding || live.owner !== owner || !active(live)) return;
      const progress = { ...live.state.oneChatOnboarding, tipDismissedOn: localCalendarDate() };
      live.state = { ...live.state, oneChatOnboarding: progress };
      persist(live, progress);
      publish();
    },
  };
}
