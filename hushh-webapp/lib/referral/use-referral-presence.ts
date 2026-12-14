"use client";

import { useEffect } from "react";
import type { User } from "firebase/auth";
import { Capacitor } from "@capacitor/core";
import { shouldSkipReviewerBackgroundWritesForAutomation } from "@/lib/testing/native-test";
import { ReferralService } from "@/lib/services/referral-service";
import { snapshotValidatedAuthSessionPrincipal, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { subscribeReferralPresenceEligibilityChanged } from "@/lib/referral/presence-eligibility-events";

/** One content-free reporter per authenticated app, across all product pages.
 * The server owns elapsed time, eligibility and qualification. No points or
 * client-calculated durations are submitted. A resumed app starts a new session
 * so a hidden interval can never be mistaken for foreground engagement.
 */
export function useReferralPresence(user: User | null | undefined): void {
  useEffect(() => {
    if (!user || typeof globalThis.crypto?.randomUUID !== "function") return;
    if (shouldSkipReviewerBackgroundWritesForAutomation()) return;
    let cancelled = false;
    let pending = false;
    let refreshPending = false;
    let timer: number | undefined;
    const native = Capacitor.isNativePlatform();
    let nativeActive = !native;
    let nativeStateVersion = 0;
    let nativeReportingAvailable = true;
    let session = crypto.randomUUID();
    let sequence = 0;
    let interactions = 0;
    let reportedInteractions = 0;
    let lastInteractionAt = -Infinity;
    let nextCheck = 0;
    let finished = false;
    const visible = () => nativeActive && document.visibilityState === "visible";
    const currentOwnerId = () => {
      const principal = snapshotValidatedAuthSessionPrincipal();
      return principal?.firebaseUid === user.uid ? principal.ownerId : null;
    };
    const rotateSession = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = undefined;
      session = crypto.randomUUID();
      sequence = 0;
      reportedInteractions = interactions;
      nextCheck = 0;
    };
    const scheduleNext = (): void => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = undefined;
      if (cancelled || pending || finished || !visible() || !currentOwnerId()) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        void beat();
      }, Math.max(0, Math.ceil(nextCheck - performance.now())));
    };
    const beat = async (): Promise<void> => {
      if (cancelled || pending || finished || !visible()) return;
      if (performance.now() < nextCheck) { scheduleNext(); return; }
      const requestOwner = currentOwnerId();
      if (!requestOwner) return;
      pending = true;
      const startedAt = performance.now();
      const currentSession = session;
      const currentInteractions = interactions;
      const currentSequence = sequence++;
      try {
        const idToken = await user.getIdToken();
        if (cancelled || !visible() || session !== currentSession || currentOwnerId() !== requestOwner) return;
        const result = await ReferralService.recordPresence({
          idToken, client_session_id: currentSession, sequence: currentSequence,
          foreground: true, recent_interaction: currentInteractions > reportedInteractions
            && performance.now() - lastInteractionAt <= 30_000,
        });
        if (cancelled || session !== currentSession || currentOwnerId() !== requestOwner) return;
        reportedInteractions = currentInteractions;
        finished = result.qualified_by_presence || result.status === "qualified";
        // Ineligible/disabled accounts don't generate a heartbeat stream. Retry
        // later so a newly bound attribution or activated period is discovered.
        const slow = ["not_referred", "not_active", "ineligible", "not_eligible", "outside_window", "session_limit", "program_disabled"].includes(result.status);
        nextCheck = slow ? performance.now() + 300_000 : startedAt + 30_000;
      } catch {
        if (!cancelled) nextCheck = performance.now() + 60_000;
      } finally {
        pending = false;
        if (!cancelled && refreshPending) {
          refreshPending = false;
          finished = false;
          nextCheck = 0;
          void beat();
        } else scheduleNext();
      }
    };
    const onInteraction = (event: Event) => {
      if (event.isTrusted && visible()) { interactions++; lastInteractionAt = performance.now(); }
    };
    const onVisibility = () => {
      if (!visible()) rotateSession();
      else { nextCheck = 0; void beat(); }
    };
    const onOnline = () => { nextCheck = 0; void beat(); };
    const unsubscribeAuth = subscribeAuthSessionGeneration(() => {
      if (cancelled) return;
      // Account replacement can retain the same Firebase User object. Retire
      // every old request and wait for its validated application principal.
      rotateSession();
      finished = false;
      const admitted = currentOwnerId() !== null;
      if (pending) refreshPending = admitted;
      else if (admitted) void beat();
    });
    const unsubscribeEligibility = subscribeReferralPresenceEligibilityChanged(ownerId => {
      if (cancelled) return;
      if (ownerId !== currentOwnerId()) return;
      rotateSession();
      finished = false;
      if (pending) refreshPending = true;
      else void beat();
    });
    for (const event of ["pointerdown", "keydown", "touchstart", "wheel"]) {
      window.addEventListener(event, onInteraction, { passive: true });
    }
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    const nativeListener = native
      ? import("@capacitor/app").then(async ({ App }) => {
          const handle = await App.addListener("appStateChange", ({ isActive }) => {
            if (cancelled || !nativeReportingAvailable) return;
            nativeStateVersion++;
            nativeActive = isActive;
            onVisibility();
          });
          let removed = false;
          const remove = () => {
            if (removed) return Promise.resolve();
            removed = true;
            return handle.remove();
          };
          if (cancelled) {
            await remove();
            return null;
          }
          const stateVersion = nativeStateVersion;
          void App.getState().then(({ isActive }) => {
            if (!cancelled && nativeStateVersion === stateVersion) {
              nativeActive = isActive;
              onVisibility();
            }
          }).catch(() => {
            if (!cancelled && nativeStateVersion === stateVersion) {
              nativeActive = false;
              rotateSession();
            }
          });
          return { remove };
        }).catch(() => {
          nativeReportingAvailable = false;
          nativeActive = false;
          rotateSession();
          return null;
        })
      : null;
    void beat();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      for (const event of ["pointerdown", "keydown", "touchstart", "wheel"]) window.removeEventListener(event, onInteraction);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
      unsubscribeAuth();
      unsubscribeEligibility();
      if (nativeListener) void nativeListener.then((handle) => handle?.remove()).catch(() => {});
    };
  }, [user]);
}
