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

const STORAGE_PREFIX = "hushh:subagent-email-touch:v1:";
const SETTLE_DELAY_MS = 61_500;

const inFlight = new Set<string>();
const recordedInMemory = new Set<string>();
const pendingSettleTimers = new Map<string, ReturnType<typeof setTimeout>>();
let enabledInVitest = false;

export function __setSubagentTouchEnabledForTests(enabled: boolean): void {
  enabledInVitest = enabled;
}

const ROUTE_RULES: ReadonlyArray<readonly [readonly string[], SubagentEmailSlug]> = [
  [["/one/kai", "/kai", "/one/setup/finance", "/one/setup/kai"], "finance"],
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

function readPersistedSlugs(ownerId: string): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${ownerId}`);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === "string"));
  } catch {
    return new Set();
  }
}

function persistSlug(ownerId: string, slug: SubagentEmailSlug): void {
  recordedInMemory.add(`${ownerId}:${slug}`);
  if (typeof window === "undefined") return;
  try {
    const existing = readPersistedSlugs(ownerId);
    existing.add(slug);
    window.localStorage.setItem(
      `${STORAGE_PREFIX}${ownerId}`,
      JSON.stringify(Array.from(existing).slice(0, 32)),
    );
  } catch {
    // Private-browsing quota failures fall back cleanly to in-memory dedup.
  }
}

function isAlreadyRecorded(ownerId: string, slug: SubagentEmailSlug): boolean {
  if (recordedInMemory.has(`${ownerId}:${slug}`)) return true;
  if (readPersistedSlugs(ownerId).has(slug)) {
    recordedInMemory.add(`${ownerId}:${slug}`);
    return true;
  }
  return false;
}

function scheduleOwnerSettle(ownerId: string): void {
  if (typeof window === "undefined") return;
  if (pendingSettleTimers.has(ownerId)) return;
  const capturedScope = snapshotProductActivityScope();
  const handle = setTimeout(() => {
    pendingSettleTimers.delete(ownerId);
    void (async () => {
      try {
        if (capturedScope && !isProductActivityScopeCurrent(capturedScope)) return;
        const token = await ApiService.getFirebaseIdTokenForOwner(ownerId);
        if (!token) return;
        await ApiService.apiFetch("/api/account/subagent-email/settle", {
          method: "POST",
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
): void {
  if (!slug || typeof window === "undefined") return;
  if (process.env.NODE_ENV === "test" && !enabledInVitest) return;
  const scope = snapshotProductActivityScope();
  const ownerId = (explicitOwnerId || scope?.owner.userId || "").trim();
  if (!ownerId) return;

  const dedupKey = `${ownerId}:${slug}`;
  if (inFlight.has(dedupKey) || isAlreadyRecorded(ownerId, slug)) return;
  inFlight.add(dedupKey);

  void (async () => {
    try {
      const token = await ApiService.getFirebaseIdTokenForOwner(ownerId);
      if (!token) return;
      const response = await ApiService.apiFetch("/api/account/subagent-touch", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ subagent: slug }),
      });
      if (!response.ok) return;
      const payload = (await response.json().catch(() => null)) as
        | { queued?: boolean; reason?: string }
        | null;
      if (payload?.queued) {
        persistSlug(ownerId, slug);
        scheduleOwnerSettle(ownerId);
      } else if (
        payload?.reason === "already_recorded_for_subagent" ||
        payload?.reason === "opted_out_or_blocked"
      ) {
        persistSlug(ownerId, slug);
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
): void {
  touchSubagentDiscoveryEmail(resolveSubagentSlugFromAction(actionId), ownerId);
}

export function __resetSubagentEmailTouchForTests(): void {
  inFlight.clear();
  recordedInMemory.clear();
  for (const timer of pendingSettleTimers.values()) {
    clearTimeout(timer);
  }
  pendingSettleTimers.clear();
}
