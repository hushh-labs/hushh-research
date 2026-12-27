import { chatApprovals, type ApprovalRecord } from "@/lib/services/chat-approvals";
import { useEffect, useSyncExternalStore } from "react";
import {
  ALWAYS_ALLOW_LABELS,
  alwaysAllowCategory,
  type AlwaysAllowCategory,
} from "@/lib/agent/approval-policy";
import { readVoicePreferences } from "@/lib/agent/voice-preferences";
import type { KaiActionDefinition } from "@/lib/finance/actions/finance-action-gateway";

/**
 * Whether a confirmation must be settled by an actual tap, never by a
 * spoken yes alone.
 *
 * Two independent reasons land on the same UI path (agent-bar.tsx keeps the
 * pending confirmation open and waits for a real tap instead of settling it
 * immediately):
 *
 * - `trusted_activation_required` is a platform fact: a browser popup can
 *   only be opened during a fresh physical gesture, so a spoken "yes" can
 *   authorize the ledger but cannot open the popup itself.
 * - `confirm_required` + the person's own `require_tap_confirmation`
 *   preference (Voice settings) is a chosen fact: they turned off spoken
 *   "yes" for these actions specifically. Without this branch, a spoken yes
 *   would fully settle a directive the person explicitly asked never to
 *   accept a spoken yes for -- the setting would raise a card but not
 *   enforce anything.
 *
 * `allow_direct` actions are never affected by either reason: the tap
 * preference only ever adds a confirmation to actions the contract already
 * calls risky, never to hands-free ones.
 */
export function requiresHardTapConfirmation(
  action:
    | Pick<KaiActionDefinition, "activation_policy" | "execution_policy">
    | null
    | undefined,
  requireTapConfirmation: boolean,
): boolean {
  if (!action) return false;
  if (action.activation_policy === "trusted_activation_required") return true;
  return action.execution_policy === "confirm_required" && requireTapConfirmation === true;
}

// The v1 localStorage choice never leaves that device and grants nothing here.
// Display optimistic edits, serialize writes per owner and revalidate before dispatch.
const NOTHING: readonly AlwaysAllowCategory[] = Object.freeze([]);
type Profile = {
  saved?: ApprovalRecord;
  shown: readonly AlwaysAllowCategory[];
  edits: Map<AlwaysAllowCategory, boolean>;
  tail?: Promise<boolean>;
  read?: Promise<boolean>;
};
const profiles = new Map<string, Profile>();
const allowListeners = new Set<() => void>();
const isCategory = (value: unknown): value is AlwaysAllowCategory =>
  typeof value === "string" && Object.hasOwn(ALWAYS_ALLOW_LABELS, value);

function profile(owner: string): Profile {
  const known = profiles.get(owner);
  if (known) return known;
  const entry: Profile = { shown: NOTHING, edits: new Map() };
  profiles.set(owner, entry);
  return entry;
}

function publish(entry: Profile) {
  const categories = new Set(entry.saved?.allowed.filter(isCategory));
  entry.edits.forEach((on, kind) => { if (on) categories.add(kind); else categories.delete(kind); });
  if (entry.shown.length === categories.size && entry.shown.every((kind) => categories.has(kind))) return;
  entry.shown = [...categories];
  for (const listener of allowListeners) listener();
}

export function readAlwaysAllow(userId: string | null | undefined): readonly AlwaysAllowCategory[] {
  return userId ? profiles.get(userId)?.shown ?? NOTHING : NOTHING;
}

async function refresh(owner: string, entry: Profile): Promise<boolean> {
  const previous = entry.saved;
  try {
    const record = await chatApprovals(owner);
    if (entry.saved !== previous && entry.saved?.revision !== record.revision) return false;
    entry.saved = record;
    publish(entry);
    return true;
  } catch {
    if (entry.saved === previous) {
      entry.saved = undefined;
      publish(entry);
    }
    return false;
  }
}

export function setAlwaysAllow(
  userId: string | null | undefined, category: AlwaysAllowCategory | "all", allowed: boolean,
): Promise<boolean> {
  if (!userId || (category === "all" ? allowed : !isCategory(category))) return Promise.resolve(false);
  const entry = profile(userId);
  const kinds = category === "all" ? Object.keys(ALWAYS_ALLOW_LABELS).filter(isCategory) : [category];
  for (const kind of kinds) entry.edits.set(kind, allowed);
  publish(entry);
  const save = async () => {
    try {
      // Only use a fresh head when revoking or when the first card has not loaded yet.
      if (!entry.saved || !allowed) await refresh(userId, entry);
      if (!entry.saved) return false;
      const record = await chatApprovals(userId, { revision: entry.saved.revision, category, enabled: allowed });
      entry.saved = record;
      return kinds.every((kind) => record.allowed.includes(kind) === allowed);
    } catch {
      await refresh(userId, entry);
      return false;
    } finally {
      for (const kind of kinds) if (entry.edits.get(kind) === allowed) entry.edits.delete(kind);
      publish(entry);
    }
  };
  entry.tail = (entry.tail ?? Promise.resolve(true)).then(save);
  return entry.tail;
}

export function subscribeAlwaysAllow(listener: () => void): () => void {
  allowListeners.add(listener);
  return () => { allowListeners.delete(listener); };
}

const none = () => NOTHING;

export function useAlwaysAllow(userId: string | null | undefined): readonly AlwaysAllowCategory[] {
  useEffect(() => {
    if (!userId) return;
    const entry = profile(userId);
    const sync = () => {
      entry.read ??= refresh(userId, entry).finally(() => { entry.read = undefined; });
    };
    sync();
    window.addEventListener("focus", sync);
    return () => window.removeEventListener("focus", sync);
  }, [userId]);
  return useSyncExternalStore(subscribeAlwaysAllow, () => readAlwaysAllow(userId), none);
}

/** The server must still agree at dispatch, even after a long-running turn. */
export async function confirmAlwaysAllowed(
  owner: string | null | undefined, action: string | null | undefined,
): Promise<boolean> {
  const category = alwaysAllowCategory(action);
  if (!owner || !category || readVoicePreferences(owner).requireTapConfirmation) return false;
  const entry = profile(owner);
  await entry.tail;
  return !entry.edits.size && await refresh(owner, entry) && !entry.edits.size &&
    isAlwaysAllowed(owner, action);
}

/** Whether this exact action may run without a question. "Tap to confirm" always wins. */
export function isAlwaysAllowed(userId: string | null | undefined, actionId: string | null | undefined): boolean {
  const category = alwaysAllowCategory(actionId);
  return Boolean(userId && category && readAlwaysAllow(userId).includes(category) &&
    !readVoicePreferences(userId).requireTapConfirmation);
}

const TURN_OFF_RE =
  /^(?:please )?(?:stop|turn off|disable) (auto(?:matically)?[- ]?(?:approving|allowing|sending|approval|approve)|always[- ]allow(?:ing)?)(?: (?:for |of )?(?:my |all |all my )?(connection requests?|connections|information requests?|info requests?|location requests?|direct messages?|messages|everything|requests))?$/;

/**
 * The kinds to turn off when someone types "stop auto-approving connection requests", or null
 * when the message is not that. "Auto-approve location requests" is a separate Location
 * setting about other people's requests, so only "always allow" wording reaches this one.
 */
export function alwaysAllowToTurnOff(
  text: string,
): AlwaysAllowCategory | "all" | null {
  const match = TURN_OFF_RE.exec(text.trim().toLowerCase().replace(/[.!]+$/, "").replace(/\s+/g, " "));
  if (!match) return null;
  const [, how = "", what = ""] = match;
  if (what.startsWith("location")) return how.startsWith("always") ? "location_requests" : null;
  if (what.startsWith("connection")) return "connect_requests";
  if (what.startsWith("info")) return "info_requests";
  if (what.includes("message")) return "direct_messages";
  return "all";
}
