"use client";

import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

import { useAgentVoiceState } from "@/lib/agent/agent-voice-state";
import { useAuth } from "@/hooks/use-auth";
import {
  OneVoiceInvocationBridge,
  type OneVoiceInvocationOutcome,
  type PendingOneVoiceInvocation,
} from "@/lib/capacitor/one-voice-invocation";
import { useAgentRuntimeStateOptional } from "@/lib/agent/agent-runtime-context";
import {
  AGENT_CONVERSATION_OUTCOME_EVENT,
  AGENT_CONVERSATION_READY_EVENT,
  cancelAgentConversationRequest,
  isAgentConversationOwnerReady,
  isAgentCommandEnabled,
  requestAgentConversation,
  type AgentConversationOutcome,
} from "@/lib/agent/agent-voice-settings";
import { ROUTES } from "@/lib/navigation/routes";
import {
  buildSiriOneVoiceLoginRoute,
  resolveSiriOneVoiceHandoffState,
} from "@/lib/agent/siri-one-voice-handoff-policy";

// Force re-evaluation when vault unlocks so a waiting/blocked invocation
// can transition to dispatch without waiting for AgentRuntimeStateProvider's
// tier recomputation.
const VAULT_UNLOCK_EVENT = "vault-unlocked";

function logLifecycle(
  state: string,
  invocation: PendingOneVoiceInvocation,
  outcome?: string,
): void {
  console.info(
    `[SIRI_ONE_VOICE] state=${state} request_id=${invocation.id} source=${invocation.source} outcome=${outcome ?? "none"} duration_ms=${Math.max(0, Date.now() - invocation.createdAt)}`,
  );
}

/**
 * Metadata-only adapter from Apple's system surface to the existing Agent Bar.
 * It owns no microphone, transcript, route registry, voice model, or action.
 */
export function SiriOneVoiceHandoff(): null {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { user, loading: authLoading } = useAuth();
  const runtime = useAgentRuntimeStateOptional();
  const [pending, setPending] = useState<PendingOneVoiceInvocation | null>(
    null,
  );
  const [ownerRevision, setOwnerRevision] = useState(0);
  const [visibilityRevision, setVisibilityRevision] = useState(0);
  const readRef = useRef<{
    phase: "reading" | "waiting" | "exhausted";
    consumedId?: string;
  } | null>(null);
  const claimingRef = useRef<PendingOneVoiceInvocation | null>(null);
  const claimedRef = useRef<PendingOneVoiceInvocation | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const waitingForAuthLoggedRef = useRef<string | null>(null);

  const clearTimeoutIfNeeded = useCallback(() => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    timeoutRef.current = null;
  }, []);

  useEffect(() => () => {
    if (useAgentVoiceState.getState().siriNotice)
      useAgentVoiceState.setState({ siriNotice: null });
  }, [pathname, user?.uid]);

  const complete = useCallback(
    async (
      invocation: PendingOneVoiceInvocation,
      outcome: OneVoiceInvocationOutcome,
      reason?: AgentConversationOutcome["reason"] | "voice_disabled",
    ) => {
      clearTimeoutIfNeeded();
      if (outcome === "expired" || outcome === "handoff_timeout") {
        useAgentVoiceState.setState({ siriNotice: "expired" });
      } else if (outcome === "failed") {
        useAgentVoiceState.setState({ siriNotice: reason ?? "failed" });
      }
      if (claimedRef.current?.id === invocation.id) {
        claimedRef.current = null;
        setOwnerRevision((current) => current + 1);
      }
      setPending((current) => (current?.id === invocation.id ? null : current));
      await OneVoiceInvocationBridge.completeInvocation({
        id: invocation.id,
        outcome,
      }).catch(() => undefined);
      logLifecycle(outcome, invocation, outcome);
    },
    [clearTimeoutIfNeeded],
  );

  const refreshPending = useCallback(async (consumedId?: string, retry = false) => {
    if (readRef.current || !OneVoiceInvocationBridge.isSupported()) return;
    const read = { phase: "reading", consumedId } as const;
    readRef.current = read;
    let invocation: PendingOneVoiceInvocation | null;
    try {
      invocation = await OneVoiceInvocationBridge.getPendingInvocation();
    } catch {
      if (readRef.current !== read) return;
      readRef.current = { phase: retry ? "exhausted" : "waiting", consumedId };
      if (retry) useAgentVoiceState.setState({ siriNotice: "failed" });
      return;
    }
    if (readRef.current !== read) return;
    readRef.current = null;
    if (!invocation || invocation.id === consumedId) return;
    logLifecycle("bridge_ready", invocation);
    setPending((current) => current ?? invocation);
  }, []);

  useEffect(() => {
    if (!OneVoiceInvocationBridge.isSupported()) return undefined;
    let cancelled = false;
    let removeListener: (() => Promise<void>) | null = null;
    void refreshPending();
    void OneVoiceInvocationBridge.addAvailabilityListener((invocation) => {
      if (cancelled) return;
      readRef.current = null;
      logLifecycle("foregrounded", invocation);
      setPending(invocation);
    }).then((handle) => {
      if (cancelled) void handle.remove();
      else removeListener = () => handle.remove();
    });
    return () => {
      cancelled = true;
      readRef.current = null;
      void removeListener?.();
    };
  }, [refreshPending]);

  // A native claim is consumed once. Only leaving this account or unmounting
  // detaches it, never an ordinary route or voice snapshot update.
  useEffect(() => () => {
    clearTimeoutIfNeeded();
    if (user?.uid) readRef.current = null;
    claimingRef.current = null;
    const active = claimedRef.current;
    claimedRef.current = null;
    if (active) {
      cancelAgentConversationRequest({ source: active.source, requestId: active.id });
      void OneVoiceInvocationBridge.reportProgress({ id: active.id, state: "detached" }).catch(() => undefined);
    }
  }, [clearTimeoutIfNeeded, user?.uid]);

  useEffect(() => {
    const onVisibilityChange = () => {
      const read = readRef.current;
      if (document.visibilityState === "visible" && read?.phase === "waiting") {
        readRef.current = null;
        void refreshPending(read.consumedId, true);
      }
      setVisibilityRevision((current) => current + 1);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () =>
      document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [refreshPending]);

  // Vault unlock may resolve a waiting_for_runtime invocation when the
  // oneVoiceContextSnapshot (derived from vaultOwnerToken) becomes available.
  useEffect(() => {
    if (!OneVoiceInvocationBridge.isSupported()) return undefined;
    const onVaultUnlock = () =>
      setVisibilityRevision((current) => current + 1);
    window.addEventListener(VAULT_UNLOCK_EVENT, onVaultUnlock);
    return () =>
      window.removeEventListener(VAULT_UNLOCK_EVENT, onVaultUnlock);
  }, []);

  useEffect(() => {
    const onReady = () => {
      setOwnerRevision((current) => current + 1);
      if (!claimingRef.current && !claimedRef.current) void refreshPending();
    };
    window.addEventListener(AGENT_CONVERSATION_READY_EVENT, onReady);
    return () =>
      window.removeEventListener(AGENT_CONVERSATION_READY_EVENT, onReady);
  }, [refreshPending]);

  useEffect(() => {
    const onOutcome = (event: Event) => {
      const outcome = (event as CustomEvent<AgentConversationOutcome>).detail;
      const invocation = claimedRef.current;
      if (
        !invocation ||
        outcome?.requestId !== invocation.id ||
        outcome.source !== invocation.source
      ) return;
      void (async () => {
        if (outcome.outcome === "accepted") {
          const appOwned = await OneVoiceInvocationBridge.reportProgress({
            id: invocation.id,
            state: "app_owned",
          }).catch(() => ({ reported: false }));
          if (claimedRef.current !== invocation) return;
          if (!appOwned.reported) {
            await complete(invocation, "handoff_timeout");
            return;
          }
        }
        await complete(invocation, outcome.outcome, outcome.reason);
      })();
    };
    window.addEventListener(AGENT_CONVERSATION_OUTCOME_EVENT, onOutcome);
    return () =>
      window.removeEventListener(AGENT_CONVERSATION_OUTCOME_EVENT, onOutcome);
  }, [complete]);

  useEffect(() => {
    if (!pending || claimedRef.current || claimingRef.current) return;
    const remaining = Math.min(pending.handoffDeadlineAt, pending.expiresAt) - Date.now();
    if (remaining <= 0) return;
    const timer = setTimeout(() => setOwnerRevision((current) => current + 1), remaining);
    return () => clearTimeout(timer);
  }, [pending, ownerRevision]);

  const currentState = useEffectEvent((pending: PendingOneVoiceInvocation) =>
    resolveSiriOneVoiceHandoffState({
      now: Date.now(),
      expiresAt: pending.expiresAt,
      handoffDeadlineAt: pending.handoffDeadlineAt,
      visible: document.visibilityState === "visible",
      authLoading,
      signedIn: Boolean(user),
      pathname,
      loginPath: ROUTES.LOGIN,
      runtimeReady: Boolean(runtime?.oneVoiceContextSnapshot),
      tier: runtime?.tier ?? null,
      ownerReady: isAgentConversationOwnerReady(),
      voiceEnabled: isAgentCommandEnabled(),
    }),
  );

  useEffect(() => {
    if (!pending || claimedRef.current || claimingRef.current?.id === pending.id) return;
    const state = currentState(pending);
    if (state === "expired" || state === "handoff_timeout") {
      void complete(pending, state);
      return;
    }
    if (
      state === "waiting_for_auth_restoration" ||
      state === "waiting_for_auth"
    ) {
      if (waitingForAuthLoggedRef.current !== pending.id) {
        waitingForAuthLoggedRef.current = pending.id;
        logLifecycle("waiting_for_auth", pending);
      }
      if (state === "waiting_for_auth" && pathname !== ROUTES.LOGIN) {
        const search = searchParams?.toString() ?? "";
        const currentRoute = pathname
          ? `${pathname}${search ? `?${search}` : ""}`
          : null;
        router.push(
          buildSiriOneVoiceLoginRoute({
            currentRoute,
            loginPath: ROUTES.LOGIN,
            publicHomePath: ROUTES.HOME,
          }),
        );
      }
      return;
    }
    if (state === "voice_disabled") {
      void complete(pending, "failed", state);
      return;
    }
    if (state !== "dispatch") return;

    useAgentVoiceState.setState({ siriNotice: null });
    claimingRef.current = pending;
    setPending(null);
    void OneVoiceInvocationBridge.claimInvocation({ id: pending.id }).then(
      ({ claimed }) => {
        if (claimingRef.current !== pending) {
          if (claimed) void OneVoiceInvocationBridge.reportProgress({ id: pending.id, state: "detached" }).catch(() => undefined);
          return;
        }
        claimingRef.current = null;
        const latest = currentState(pending);
        if (!claimed) {
          if (latest === "expired" || latest === "handoff_timeout") void complete(pending, latest);
          setPending((current) => current?.id === pending.id ? null : current);
          void refreshPending(pending.id);
          return;
        }
        if (latest === "voice_disabled") {
          void complete(pending, "failed", latest);
          return;
        }
        if (latest !== "dispatch") {
          const timedOut = latest === "expired" || latest === "handoff_timeout";
          void complete(pending, timedOut ? latest : "cancelled");
          return;
        }
        claimedRef.current = pending;
        timeoutRef.current = setTimeout(() => {
          if (claimedRef.current !== pending) return;
          void complete(pending, "handoff_timeout");
          cancelAgentConversationRequest({ source: pending.source, requestId: pending.id });
        }, Math.min(pending.handoffDeadlineAt, pending.expiresAt) - Date.now());
        logLifecycle("dispatched", pending);
        requestAgentConversation({ source: pending.source, requestId: pending.id });
      },
      () => {
        if (claimingRef.current !== pending) return;
        claimingRef.current = null;
        void complete(pending, "failed");
      },
    );
  }, [
    authLoading,
    complete,
    pathname,
    ownerRevision,
    pending,
    refreshPending,
    router,
    runtime?.oneVoiceContextSnapshot,
    runtime?.tier,
    searchParams,
    user,
    visibilityRevision,
  ]);

  return null;
}
