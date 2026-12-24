"use client";

import {
  isValidatedAuthSessionOwnerCurrent,
  snapshotValidatedAuthSessionOwner,
  subscribeAuthSessionGeneration,
} from "@/lib/auth/session-owner";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { CONSENT_DECISION_UNDO_MS } from "./consent-decision-contract";
import { scheduleDeferredConsentDecision } from "./deferred-consent-decline";

export interface ConsentStop {
  key: string;
  send: () => Promise<void>;
}

// A detail sheet or route can close during Undo. Keep one reservation per
// grant until its decision settles, independent of which screen opened it.
const pending = new Set<string>();
let sequence = 0;

export function scheduleConsentStop(options: {
  userId: string | null | undefined;
  name: string;
  grants: ConsentStop[];
  canSend: () => boolean;
  onWaiting?: (keys: string[]) => void;
  onRestore?: (keys: string[]) => void;
  onStopped?: (keys: string[]) => void;
  success: string;
}) {
  const owner = snapshotValidatedAuthSessionOwner();
  if (!owner || owner.userId !== options.userId || !options.canSend()) {
    toast.error("Unlock your vault to stop sharing. Nothing was stopped.");
    return;
  }
  const grants = new Map(options.grants.map(grant => [grant.key, grant]));
  const keys = [...grants.keys()];
  const reservations = keys.map(key => JSON.stringify([owner.generation, owner.userId, key]));
  if (!keys.length || reservations.some(id => pending.has(id))) return;

  const release = () => reservations.forEach(id => pending.delete(id));
  reservations.forEach(id => pending.add(id));
  options.onWaiting?.(keys);
  const key = String(++sequence);
  const current = () => isValidatedAuthSessionOwnerCurrent(owner);
  const decision = scheduleDeferredConsentDecision({
    key,
    message: "Sharing with " + options.name + " will stop in 5 seconds.",
    delayMs: CONSENT_DECISION_UNDO_MS,
    onSettled: () => unsubscribe(),
    onUndo() {
      release();
      options.onRestore?.(keys);
    },
    async send() {
      try {
        if (!current() || !options.canSend()) {
          options.onRestore?.(keys);
          if (current()) toast.error("Unlock your vault to stop sharing. Nothing was stopped.");
          return;
        }
        const results = await Promise.allSettled(keys.map(async id => grants.get(id)!.send()));
        if (!current()) return;
        const failed = keys.filter((_, i) => results[i]?.status === "rejected");
        const stopped = keys.filter((_, i) => results[i]?.status === "fulfilled");
        if (stopped.length) options.onStopped?.(stopped);
        if (!failed.length) {
          toast.success(options.success);
          return;
        }
        options.onRestore?.(failed);
        const first = results[0];
        toast.error(keys.length === 1 && first?.status === "rejected" && first.reason instanceof Error
          ? first.reason.message
          : stopped.length
            ? "Some access could not be stopped. Review the remaining items."
            : "Could not stop sharing. Try again.");
      } finally {
        release();
      }
    },
  }, "consent-stop:" + key);
  const unsubscribe = subscribeAuthSessionGeneration(() => {
    if (!current()) decision.undo();
  });
}
