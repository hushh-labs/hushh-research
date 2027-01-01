import type { GoogleConnector } from "@/lib/one/connector-credential-seal";
import { snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import type { ConnectOutcome } from "@/lib/one/google-native-connect";

/** A saved login can still require verification on older Pods. */
export function googleAccessNeedsRecheck(outcome: ConnectOutcome): boolean {
  return outcome.ok && outcome.legacyCleanup === "unconfirmed";
}

export function googleAccessRecheckMessage(label: string): string {
  return `Sign in to ${label} again to verify your Google access.`;
}

/** A restored reconnect card needs a new verified login, not an OAuth scope check. */
export function connectorNeedsReauthentication(status: unknown): boolean {
  return typeof status === "string" && [
    "reconnect_required", "reconnect_needed", "needs_reauth", "reauth_required", "expired",
  ].includes(status.trim().toLowerCase());
}

// A status read only proves capabilities. It cannot complete an interrupted
// sign-in. Keep a hold for the affected login until a verified save arrives.
// This is never authorization. It contains no credentials or addresses.
const pending = new Map<GoogleConnector, Set<string>>();
let pendingOwner: string | undefined;
let unlock = 0;
let observing = false;

export function googleVerificationPending(owner: string, connector: GoogleConnector): boolean {
  return owner === pendingOwner && unlock === snapshotVaultUnlockGeneration() &&
    Boolean(pending.get(connector)?.size);
}

export function recordGoogleReceipt(owner: string, connector: GoogleConnector, result: ConnectOutcome): void {
  if (!result.ok || !owner || typeof window === "undefined") return;
  if (!observing) {
    observing = true;
    subscribeVaultSessionEpoch(() => {
      if (unlock === snapshotVaultUnlockGeneration()) return;
      pending.clear();
      pendingOwner = undefined;
    });
  }
  if (pendingOwner !== owner) pending.clear();
  pendingOwner = owner;
  unlock = snapshotVaultUnlockGeneration();
  const slot = result.accountId ?? "default";
  const accounts = pending.get(connector) ?? new Set<string>();
  if (googleAccessNeedsRecheck(result)) {
    // A connector has at most 20 accounts. Never evict an outstanding hold.
    if (accounts.size < 21) accounts.add(slot);
    pending.set(connector, accounts);
  } else {
    accounts.delete(slot);
    if (!accounts.size) pending.delete(connector);
  }
}
