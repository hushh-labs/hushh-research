import type { GoogleConnector } from "@/lib/one/connector-credential-seal";
import { snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import type { PrivateGoogleAccount } from "@/lib/services/private-google-connections";

// Shared service code must not depend on the browser OAuth adapter.
export type ConnectOutcome =
  | { ok: true; status: "connected"; legacyCleanup?: 'unconfirmed'; accountId?: string }
  | { ok: false; code: string; accountId?: string }
  | { ok: false; code: "PHONE_HANDOFF_REQUIRED"; handoff: PhoneHandoff };

export type PhoneHandoff = { connector: GoogleConnector; deepLink: string };

/** A saved login can still require verification on older Pods. */
export function googleAccessNeedsRecheck(outcome: ConnectOutcome): boolean {
  return outcome.ok && outcome.legacyCleanup === "unconfirmed";
}

export function googleAccessRecheckMessage(label: string): string {
  return `Sign in to ${label} again to verify your Google access.`;
}

export function googleScopeRetryMessage(label: string): string {
  return `Try again to connect just ${label}. Your existing connections are unchanged.`;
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
const pending = new Map<GoogleConnector, Map<string, symbol>>();
let pendingOwner: string | undefined;
let unlock = 0;
let observing = false;

export function googleVerificationPending(owner: string, connector: GoogleConnector): boolean {
  return owner === pendingOwner && unlock === snapshotVaultUnlockGeneration() &&
    Boolean(pending.get(connector)?.size);
}

/** An initial save has no account id. Bind it once to the unique private
 * primary on the next current read. Only a matching save can release it.
 * Keep the real grant and its cached capabilities untouched. */
export function googleVerificationAccounts(
  owner: string | null | undefined,
  connector: GoogleConnector,
  accounts: PrivateGoogleAccount[],
): string[] {
  if (!owner || !googleVerificationPending(owner, connector)) return [];
  const held = pending.get(connector)!;
  if (held.has("default")) {
    const defaults = accounts.filter(row => row.isDefault && row.custody !== "hub");
    if (defaults.length === 1) {
      const marker = held.get("default")!;
      held.delete("default");
      held.set(defaults[0]!.accountId, marker);
    }
  }
  return accounts.filter(row => row.custody !== "hub" && held.has(row.accountId))
    .map(row => row.accountId);
}

/** The account picker handles multiple logins. Never use an account id from markdown. */
export function googleVerificationTarget(owner: string, connector: GoogleConnector): string | undefined {
  if (!googleVerificationPending(owner, connector)) return;
  const held = pending.get(connector)!;
  const [id] = held.keys();
  return held.size === 1 && id !== "default" ? id : undefined;
}

/** Capture only the outstanding verification at the time Disconnect was tapped.
 * A late deletion cannot clear a newer sign-in, even for the same account. */
export function pendingGoogleDisconnect(owner: string, connector: GoogleConnector, accountId: string) {
  if (!googleVerificationPending(owner, connector)) return;
  const marker = pending.get(connector)?.get(accountId);
  if (!marker) return;
  return () => {
    if (!googleVerificationPending(owner, connector)) return;
    const held = pending.get(connector)!;
    if (held.get(accountId) !== marker) return;
    held.delete(accountId);
    if (!held.size) pending.delete(connector);
  };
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
  const accounts = pending.get(connector) ?? new Map<string, symbol>();
  if (googleAccessNeedsRecheck(result)) {
    // A connector has at most 20 accounts. Never evict an outstanding hold.
    if (accounts.size < 21 || accounts.has(slot)) accounts.set(slot, Symbol());
    pending.set(connector, accounts);
  } else {
    accounts.delete(slot);
    if (!accounts.size) pending.delete(connector);
  }
}
