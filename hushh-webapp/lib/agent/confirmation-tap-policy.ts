import { useSyncExternalStore } from "react";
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

/*
 * "Always allow": kinds of request the person no longer wants to be asked about. Saved on
 * this device, per person. A saved value is only ever a known kind, and the action itself is
 * checked again on every read, so a changed value can never cover an action that needs a tap.
 */
const ALWAYS_ALLOW_KEY_PREFIX = "one_always_allow_v1:";
const NOTHING: readonly AlwaysAllowCategory[] = Object.freeze([]);
const allowedByUser = new Map<string, readonly AlwaysAllowCategory[]>();
const allowListeners = new Set<() => void>();

const isCategory = (value: unknown): value is AlwaysAllowCategory =>
  typeof value === "string" && Object.hasOwn(ALWAYS_ALLOW_LABELS, value);

export function readAlwaysAllow(userId: string | null | undefined): readonly AlwaysAllowCategory[] {
  if (!userId) return NOTHING;
  const known = allowedByUser.get(userId);
  if (known) return known;
  let saved: unknown = null;
  try {
    saved = JSON.parse(window.localStorage.getItem(`${ALWAYS_ALLOW_KEY_PREFIX}${userId}`) ?? "null");
  } catch {
    // Unreadable storage means nothing is allowed.
  }
  const allowed = Array.isArray(saved) ? [...new Set(saved.filter(isCategory))] : NOTHING;
  allowedByUser.set(userId, allowed);
  return allowed;
}

export function setAlwaysAllow(
  userId: string | null | undefined, category: AlwaysAllowCategory, allowed: boolean,
): void {
  if (!userId || !isCategory(category)) return;
  const others = readAlwaysAllow(userId).filter((item) => item !== category);
  const next = allowed ? [...others, category] : others;
  allowedByUser.set(userId, next);
  try {
    window.localStorage.setItem(`${ALWAYS_ALLOW_KEY_PREFIX}${userId}`, JSON.stringify(next));
  } catch {
    // It still holds until the app closes.
  }
  for (const listener of allowListeners) listener();
}

export function subscribeAlwaysAllow(listener: () => void): () => void {
  allowListeners.add(listener);
  return () => { allowListeners.delete(listener); };
}

const none = () => NOTHING;

/** The kinds this person always allows, kept current everywhere it is shown. */
export function useAlwaysAllow(userId: string | null | undefined): readonly AlwaysAllowCategory[] {
  return useSyncExternalStore(subscribeAlwaysAllow, () => readAlwaysAllow(userId), none);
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
  text: string, allowed: readonly AlwaysAllowCategory[],
): AlwaysAllowCategory[] | null {
  const match = TURN_OFF_RE.exec(text.trim().toLowerCase().replace(/[.!]+$/, "").replace(/\s+/g, " "));
  if (!match) return null;
  const [, how = "", what = ""] = match;
  if (what.startsWith("location")) return how.startsWith("always") ? ["location_requests"] : null;
  if (what.startsWith("connection")) return ["connect_requests"];
  if (what.startsWith("info")) return ["info_requests"];
  if (what.includes("message")) return ["direct_messages"];
  return allowed.length ? [...allowed] : null;
}
