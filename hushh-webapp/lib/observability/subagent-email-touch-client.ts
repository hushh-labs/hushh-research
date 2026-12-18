/**
 * Zero-friction 1-minute Subagent Discovery Email touch client.
 *
 * Records the signed-in owner's first interaction with any specialist subagent
 * across Web, iOS WKWebView, and Android WebView — whether by opening the
 * subagent route, starting an incomplete/cancelled/blocked/failed attempt, or
 * completing an action — and triggers deterministic settlement just after 60s.
 */
import { ApiService } from "@/lib/services/api-service";
import {
  isProductActivityScopeCurrent,
  snapshotProductActivityScope,
  type ProductActivityScope,
} from "./product-activity-scope";

export type SubagentEmailSlug =
  | "finance"
  | "mail"
  | "location"
  | "calendar"
  | "memory"
  | "wallet"
  | "advisor"
  | "consent"
  | "career"
  | "files"
  | "highlights";

const LEGACY_STORAGE_PREFIX = "hushh:subagent-email-touch:v1:";
const STORAGE_PREFIX = "hushh:subagent-email-touch:v2:";
const SETTLE_DELAY_MS = 61_500;

type PersistedTouchEnvelope = {
  resetGeneration: number | null;
  activityGeneration: string | null;
  permissionGeneration: string | null;
  slugs: string[];
};

const inFlight = new Set<string>();
const recordedInMemory = new Map<
  string,
  {
    resetGeneration: number | null;
    activityGeneration: string | null;
    permissionGeneration: string | null;
    slugs: Set<string>;
  }
>();
const pendingSettleTimers = new Map<string, ReturnType<typeof setTimeout>>();
let enabledInVitest = false;

function clearAllCachedTouches(): void {
  inFlight.clear();
  recordedInMemory.clear();
  for (const timer of pendingSettleTimers.values()) {
    clearTimeout(timer);
  }
  pendingSettleTimers.clear();
  if (typeof window === "undefined") return;
  try {
    const keysToDelete: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (key && (key.startsWith(STORAGE_PREFIX) || key.startsWith(LEGACY_STORAGE_PREFIX))) {
        keysToDelete.push(key);
      }
    }
    for (const key of keysToDelete) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage access errors in restricted/private browsing contexts.
  }
}

export function invalidateSubagentTouchCacheForOwner(ownerId: string | null | undefined): void {
  const cleaned = typeof ownerId === "string" ? ownerId.trim() : "";
  if (!cleaned) return;
  recordedInMemory.delete(cleaned);
  for (const key of Array.from(inFlight)) {
    if (key.startsWith(`${cleaned}:`)) {
      inFlight.delete(key);
    }
  }
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(`${STORAGE_PREFIX}${cleaned}`);
    window.localStorage.removeItem(`${LEGACY_STORAGE_PREFIX}${cleaned}`);
  } catch {
    // Ignore storage access errors.
  }
}

export function __setSubagentTouchEnabledForTests(enabled: boolean): void {
  enabledInVitest = enabled;
}

const ROUTE_RULES: ReadonlyArray<readonly [readonly string[], SubagentEmailSlug]> = [
  [["/one/finance", "/one/kai", "/kai", "/one/setup/finance", "/one/setup/kai"], "finance"],
  [
    ["/one/email", "/one/gmail", "/one/profile/gmail", "/one/setup/email", "/one/setup/gmail"],
    "mail",
  ],
  [["/one/location", "/one/pkm/location", "/one/setup/location"], "location"],
  [["/one/calendar", "/one/tasks", "/one/todos", "/one/setup/calendar"], "calendar"],
  [
    ["/one/pkm", "/one/profile/my-data", "/one/profile/world-model", "/one/profile/pkm"],
    "memory",
  ],
  [["/one/wallet", "/one/wallet-card"], "wallet"],
  [
    [
      "/one/connect",
      "/one/marketplace",
      "/marketplace",
      "/one/messages",
      "/one/setup/ria",
      "/one/setup/connections",
    ],
    "advisor",
  ],
  [["/one/consent", "/consents", "/one/kyc"], "consent"],
  [["/one/career"], "career"],
  [["/one/files", "/one/documents"], "files"],
];

const ACTION_PREFIX_RULES: ReadonlyArray<readonly [readonly string[], SubagentEmailSlug]> = [
  [
    [
      "chat:agent_kai",
      "agent:agent_kai",
      "tool:agent_kai:",
      "runtime-tool:agent_kai",
      "kai.",
      "finance.",
      "portfolio_",
      "portfolio.",
      "analysis_",
      "market_",
      "recommendation_",
      "import_",
    ],
    "finance",
  ],
  [
    [
      "chat:agent_email",
      "agent:agent_email",
      "tool:agent_email:",
      "runtime-tool:agent_email",
      "gmail",
      "email.",
      "mail.",
      "hushh_mail_",
    ],
    "mail",
  ],
  [
    [
      "chat:agent_location",
      "agent:agent_location",
      "tool:agent_location:",
      "runtime-tool:agent_location",
      "location.",
      "route.one_location",
      "one_location_",
    ],
    "location",
  ],
  [
    [
      "agent:agent_calendar",
      "tool:agent_calendar:",
      "runtime-tool:agent_calendar",
      "calendar.",
      "one_calendar_",
    ],
    "calendar",
  ],
  [
    [
      "chat:agent_personal_information",
      "agent:agent_personal_information",
      "tool:agent_personal_information:",
      "runtime-tool:agent_personal_information",
      "pkm.",
      "memory.",
      "one_memory_",
      "profile.world_model.",
    ],
    "memory",
  ],
  [
    [
      "agent:agent_wallet",
      "tool:agent_wallet:",
      "runtime-tool:agent_wallet",
      "wallet.",
      "one_wallet_",
    ],
    "wallet",
  ],
  [
    [
      "agent:agent_connections",
      "tool:agent_connections:",
      "runtime-tool:agent_connections",
      "connect_",
      "connect.",
      "ria_",
      "ria.",
    ],
    "advisor",
  ],
  [
    [
      "agent:agent_nav",
      "tool:agent_nav:",
      "agent:agent_kyc",
      "tool:agent_kyc:",
      "consent_",
      "consent.",
      "kyc.",
      "one_kyc_",
    ],
    "consent",
  ],
  [
    [
      "agent:agent_career",
      "tool:agent_career:",
      "career_",
      "career.",
      "one_career_",
    ],
    "career",
  ],
  [
    [
      "agent:agent_files",
      "tool:agent_files:",
      "agent:agent_documents",
      "tool:agent_documents:",
      "files.",
      "drive_",
      "one_document_request_",
    ],
    "files",
  ],
  [["chat:agent_one", "agent:agent_one", "tool:agent_one:"], "highlights"],
];

export function resolveSubagentSlugFromPathname(
  pathname: string | null | undefined,
): SubagentEmailSlug | null {
  if (!pathname) return null;
  const clean = pathname.split("?", 1)[0]?.split("#", 1)[0]?.replace(/\/+$/, "").toLowerCase() ?? "";
  if (!clean) return null;
  for (const [prefixes, slug] of ROUTE_RULES) {
    if (prefixes.some((prefix) => clean === prefix || clean.startsWith(`${prefix}/`))) {
      return slug;
    }
  }
  return null;
}

export function resolveSubagentSlugFromAction(
  actionId: string | null | undefined,
): SubagentEmailSlug | null {
  if (!actionId) return null;
  const normalized = actionId.trim().toLowerCase().replace(/^observation:/, "");
  if (!normalized) return null;
  for (const [prefixes, slug] of ACTION_PREFIX_RULES) {
    if (prefixes.some((prefix) => normalized.startsWith(prefix))) {
      return slug;
    }
  }
  return null;
}

function readPersistedEnvelope(ownerId: string): PersistedTouchEnvelope | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${ownerId}`);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const slugs = Array.isArray(record.slugs)
      ? record.slugs.filter((item): item is string => typeof item === "string")
      : [];
    const resetGeneration =
      typeof record.resetGeneration === "number" && Number.isFinite(record.resetGeneration)
        ? record.resetGeneration
        : null;
    const activityGeneration =
      typeof record.activityGeneration === "string" && record.activityGeneration
        ? record.activityGeneration
        : null;
    const permissionGeneration =
      typeof record.permissionGeneration === "string" && record.permissionGeneration
        ? record.permissionGeneration
        : null;
    return { resetGeneration, activityGeneration, permissionGeneration, slugs };
  } catch {
    return null;
  }
}

function persistConfirmedReservation(
  ownerId: string,
  slug: SubagentEmailSlug,
  resetGeneration: number,
  activityGeneration: string | null,
  permissionGeneration: string | null,
): void {
  let mem = recordedInMemory.get(ownerId);
  if (
    !mem ||
    (mem.resetGeneration !== null && mem.resetGeneration !== resetGeneration) ||
    (activityGeneration && mem.activityGeneration && mem.activityGeneration !== activityGeneration) ||
    (permissionGeneration &&
      mem.permissionGeneration &&
      mem.permissionGeneration !== permissionGeneration)
  ) {
    mem = {
      resetGeneration,
      activityGeneration,
      permissionGeneration,
      slugs: new Set<string>(),
    };
    recordedInMemory.set(ownerId, mem);
  } else {
    mem.resetGeneration = resetGeneration;
    if (activityGeneration) mem.activityGeneration = activityGeneration;
    if (permissionGeneration) mem.permissionGeneration = permissionGeneration;
  }
  mem.slugs.add(slug);

  if (typeof window === "undefined") return;
  try {
    const existing = readPersistedEnvelope(ownerId);
    const generationChanged =
      !!existing &&
      ((existing.resetGeneration !== null && existing.resetGeneration !== resetGeneration) ||
        (!!activityGeneration &&
          !!existing.activityGeneration &&
          existing.activityGeneration !== activityGeneration) ||
        (!!permissionGeneration &&
          !!existing.permissionGeneration &&
          existing.permissionGeneration !== permissionGeneration));
    const mergedSlugs = new Set<string>(generationChanged || !existing ? [] : existing.slugs);
    mergedSlugs.add(slug);
    const nextEnvelope: PersistedTouchEnvelope = {
      resetGeneration,
      activityGeneration: activityGeneration ?? (generationChanged ? null : existing?.activityGeneration ?? null),
      permissionGeneration:
        permissionGeneration ?? (generationChanged ? null : existing?.permissionGeneration ?? null),
      slugs: Array.from(mergedSlugs).slice(0, 32),
    };
    window.localStorage.setItem(`${STORAGE_PREFIX}${ownerId}`, JSON.stringify(nextEnvelope));
  } catch {
    // Private-browsing quota failures fall back cleanly to in-memory dedup.
  }
}

function isAlreadyRecorded(ownerId: string, slug: SubagentEmailSlug, resetGeneration: number): boolean {
  const mem = recordedInMemory.get(ownerId);
  if (mem) {
    if (mem.resetGeneration !== null && mem.resetGeneration !== resetGeneration) {
      invalidateSubagentTouchCacheForOwner(ownerId);
      return false;
    }
    if (mem.slugs.has(slug)) return true;
  }
  const persisted = readPersistedEnvelope(ownerId);
  if (persisted) {
    if (persisted.resetGeneration !== null && persisted.resetGeneration !== resetGeneration) {
      invalidateSubagentTouchCacheForOwner(ownerId);
      return false;
    }
    if (persisted.slugs.includes(slug)) {
      recordedInMemory.set(ownerId, {
        resetGeneration: persisted.resetGeneration,
        activityGeneration: persisted.activityGeneration,
        permissionGeneration: persisted.permissionGeneration,
        slugs: new Set(persisted.slugs),
      });
      return true;
    }
  }
  return false;
}

function scheduleOwnerSettle(scope: ProductActivityScope): void {
  if (typeof window === "undefined" || !isProductActivityScopeCurrent(scope)) return;
  const ownerId = scope.owner.userId;
  if (pendingSettleTimers.has(ownerId)) return;
  const handle = setTimeout(() => {
    pendingSettleTimers.delete(ownerId);
    void (async () => {
      try {
        if (!isProductActivityScopeCurrent(scope)) return;
        const token = await ApiService.getFirebaseIdTokenForOwner(ownerId);
        if (!token || !isProductActivityScopeCurrent(scope)) return;
        await ApiService.apiFetch("/api/account/subagent-email/settle", {
          method: "POST",
          isEffectCurrent: () => isProductActivityScopeCurrent(scope),
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: "{}",
        });
      } catch {
        // Server-side wakeup and scheduler sweeps handle background delivery.
      }
    })();
  }, SETTLE_DELAY_MS);
  pendingSettleTimers.set(ownerId, handle);
}

export function touchSubagentDiscoveryEmail(
  slug: SubagentEmailSlug | null,
  explicitOwnerId?: string | null,
  capturedScope?: ProductActivityScope | null,
): void {
  if (!slug || typeof window === "undefined") return;
  if (process.env.NODE_ENV === "test" && !enabledInVitest) return;

  // Require an admitted, current ProductActivityScope (which enforces the
  // read-only/preparation-only/bounded reviewer write guard) and an exact
  // matching owner even when an app-shell caller passes explicitOwnerId.
  const scope = capturedScope !== undefined ? capturedScope : snapshotProductActivityScope();
  if (!scope || !isProductActivityScopeCurrent(scope)) return;
  const ownerId = scope.owner.userId;
  const normalizedExplicit = typeof explicitOwnerId === "string" ? explicitOwnerId.trim() : "";
  if (normalizedExplicit && normalizedExplicit !== ownerId) return;

  const dedupKey = `${ownerId}:${scope.reset}:${slug}`;
  if (inFlight.has(dedupKey) || isAlreadyRecorded(ownerId, slug, scope.reset)) return;
  inFlight.add(dedupKey);

  void (async () => {
    try {
      const token = await ApiService.getFirebaseIdTokenForOwner(ownerId);
      if (!token || !isProductActivityScopeCurrent(scope)) return;
      const response = await ApiService.apiFetch("/api/account/subagent-touch", {
        method: "POST",
        isEffectCurrent: () => isProductActivityScopeCurrent(scope),
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ subagent: slug }),
      });
      if (!response.ok || !isProductActivityScopeCurrent(scope)) return;
      const payload = (await response.json().catch(() => null)) as
        | {
            queued?: boolean;
            reason?: string;
            activityGeneration?: string;
            permissionGeneration?: string;
          }
        | null;
      if (!payload || !isProductActivityScopeCurrent(scope)) return;
      const actGen =
        typeof payload.activityGeneration === "string" && payload.activityGeneration
          ? payload.activityGeneration
          : null;
      const permGen =
        typeof payload.permissionGeneration === "string" && payload.permissionGeneration
          ? payload.permissionGeneration
          : null;
      if (payload.queued) {
        persistConfirmedReservation(ownerId, slug, scope.reset, actGen, permGen);
        scheduleOwnerSettle(scope);
      } else if (payload.reason === "already_recorded_for_subagent") {
        // Only cache a real outbox reservation for the current generation —
        // never cache temporary permission denials (`opted_out_or_blocked`)
        // or transient lookup failures so later re-opt-ins revisit cleanly.
        persistConfirmedReservation(ownerId, slug, scope.reset, actGen, permGen);
      }
    } catch {
      // Best-effort PLG hook; never interrupts product navigation or actions.
    } finally {
      inFlight.delete(dedupKey);
    }
  })();
}

export function touchSubagentFromPathname(
  pathname: string | null | undefined,
  ownerId?: string | null,
): void {
  touchSubagentDiscoveryEmail(resolveSubagentSlugFromPathname(pathname), ownerId);
}

export function touchSubagentFromAction(
  actionId: string | null | undefined,
  ownerId?: string | null,
  capturedScope?: ProductActivityScope | null,
): void {
  touchSubagentDiscoveryEmail(resolveSubagentSlugFromAction(actionId), ownerId, capturedScope);
}

export function __resetSubagentEmailTouchForTests(): void {
  clearAllCachedTouches();
}
