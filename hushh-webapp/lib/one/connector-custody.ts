import { snapshotValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { ownerContentIsPrivate } from "@/lib/services/private-agent-specialist-chat";
import { snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

export type ConnectorCustody = "private_agent" | "shared_hub";

/**
 * Owners whose connector custody was reported as private by the hub in the
 * current auth-session generation + vault epoch.
 */
const privateCustodyKeys = new Set<string>();

/**
 * Settled connector-custody decision per owner + auth generation + vault epoch,
 * so schedule/task reads answer synchronously without redundant hosting requests.
 */
const settledRouting = new Map<string, boolean>();

let inflightToken: object | null = null;
let inflightKey: string | null = null;
let inflightPromise: Promise<boolean> | null = null;

function sessionScopeKey(ownerId: string): string {
  const principal = snapshotValidatedAuthSessionPrincipal();
  const generation =
    principal && principal.ownerId === ownerId ? String(principal.generation ?? "") : "";
  return `${ownerId}:${generation}:${snapshotVaultSessionEpoch()}`;
}

/** A delayed hosting or Hub response belongs only to the session that requested it. */
export function captureConnectorCustodyScope(): () => void {
  const principal = snapshotValidatedAuthSessionPrincipal();
  const epoch = snapshotVaultSessionEpoch();
  return () => {
    const current = snapshotValidatedAuthSessionPrincipal();
    if (current?.ownerId !== principal?.ownerId || current?.generation !== principal?.generation ||
        current?.firebaseUid !== principal?.firebaseUid || snapshotVaultSessionEpoch() !== epoch) {
      throw new Error("POD_OWNER_CHANGED");
    }
  };
}

export function rememberPrivateConnectorCustody(userId: string): void {
  if (!userId) return;
  const key = sessionScopeKey(userId);
  privateCustodyKeys.add(key);
  settledRouting.set(key, true);
}

export function hasPrivateConnectorCustody(userId: string): boolean {
  return Boolean(userId && privateCustodyKeys.has(sessionScopeKey(userId)));
}

/**
 * What this session already settled for an owner, with no request: true is the private agent,
 * false is the shared hub, undefined means the status read has not decided it yet.
 */
export function knownConnectorCustody(userId: string): boolean | undefined {
  if (!userId) return undefined;
  return hasPrivateConnectorCustody(userId) ? true : settledRouting.get(sessionScopeKey(userId));
}

export function resetConnectorCustodyForTests(): void {
  privateCustodyKeys.clear();
  settledRouting.clear();
  inflightToken = null;
  inflightKey = null;
  inflightPromise = null;
}

/**
 * Single platform-wide Connector Custody authority across Confidential Sandbox
 * (`hussh_pods`) and External Private Cloud (`byoc`).
 *
 * Returns `true` (`private_agent`) whenever the signed-in owner runs a sovereign
 * private agent (`hussh_pods` or `byoc`) or has transitioned connector custody
 * off the legacy shared hub; returns `false` (`shared_hub`) only for confirmed
 * legacy `shared` accounts.
 */
export async function ownerUsesPrivateConnectorCustody(userId?: string): Promise<boolean> {
  const principal = snapshotValidatedAuthSessionPrincipal();
  const targetOwner = userId ?? principal?.ownerId;
  if (targetOwner && hasPrivateConnectorCustody(targetOwner)) {
    settledRouting.set(sessionScopeKey(targetOwner), true);
    return true;
  }

  const dedupeKey = principal
    ? `${principal.firebaseUid}:${principal.ownerId}:${principal.generation ?? ""}:${snapshotVaultSessionEpoch()}:${targetOwner ?? ""}`
    : null;

  if (dedupeKey && inflightKey === dedupeKey && inflightPromise) {
    return inflightPromise;
  }

  const requireCurrent = captureConnectorCustodyScope();
  const scopeKey = targetOwner ? sessionScopeKey(targetOwner) : null;
  const check = (async () => {
    const decided = await ownerContentIsPrivate();
    requireCurrent();
    if (scopeKey) settledRouting.set(scopeKey, decided);
    return decided;
  })();

  if (!dedupeKey) {
    return check;
  }

  const token = {};
  inflightToken = token;
  inflightKey = dedupeKey;
  const tracked = check.finally(() => {
    if (inflightToken === token) {
      inflightToken = null;
      inflightKey = null;
      inflightPromise = null;
    }
  });
  inflightPromise = tracked;
  return tracked;
}

/**
 * Fast session-scoped Connector Custody check for read paths (such as Calendar
 * Schedule or availability reads) that follow an initial status check without
 * issuing an extra hosting request per read.
 */
export async function sessionUsesPrivateConnectorCustody(): Promise<boolean> {
  const owner = snapshotValidatedAuthSessionPrincipal()?.ownerId;
  if (owner !== undefined) {
    if (hasPrivateConnectorCustody(owner)) return true;
    const known = settledRouting.get(sessionScopeKey(owner));
    if (known !== undefined) return known;
  }
  const requireCurrent = captureConnectorCustodyScope();
  try {
    return owner === undefined
      ? await ownerUsesPrivateConnectorCustody()
      : await ownerUsesPrivateConnectorCustody(owner);
  } catch {
    // Never route a retired session through the ordinary Shared fallback.
    requireCurrent();
    return false;
  }
}
