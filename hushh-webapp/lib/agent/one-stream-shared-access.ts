import type { OneStreamEventItem } from "@/components/agent/specialist-directive-card";
import { humanizeConsentDescription } from "@/lib/consent/consent-display";
import type { FeedItem } from "@/lib/services/feed-service";

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * The "shared with you" card for one unread Feed event, or null.
 *
 * Only a person sharing with the owner earns the card. The hub writes that
 * event with the sharer as its actor. A grant the owner made, including the
 * standing read their own agent receives at setup, is written with no actor,
 * so a brand-new account (and its onboarding chat) never sees an "Information
 * shared" card before anyone has shared anything. Decided by who the event
 * names, never by matching its description text.
 */
export function sharedAccessStreamItem(
  item: FeedItem,
  consentHref: string,
): OneStreamEventItem | null {
  if (!item?.id || item.read || item.event_type !== "consent_granted") return null;
  const meta = (item.metadata ?? {}) as Record<string, unknown>;
  const actor =
    text(item.actor_label) ||
    text(meta.display_name) ||
    text(meta.owner_name) ||
    text(meta.actor_name) ||
    text(meta.requester_name);
  if (!actor) return null;
  const actorPhotoUrl = text(meta.actor_photo_url) || text(meta.counterpart_photo_url);
  const scopeLabel = humanizeConsentDescription(
    text(meta.scope_label) ||
      text(meta.scope_name) ||
      text(meta.bundle_label) ||
      text(meta.scope_description),
  );
  const durationLabel = text(meta.duration_label);
  const feedBody = humanizeConsentDescription(text(meta.summary) || text(meta.body));
  const headline = scopeLabel ? `${actor} shared ${scopeLabel}` : `${actor} approved your request`;
  const detail = [
    durationLabel,
    feedBody && feedBody !== headline ? feedBody : null,
    "Available to view on this device",
  ].filter(Boolean).join(" · ");
  return {
    id: `feed:${item.id}`,
    eventKind: "shared_access_unlocked",
    actorLabel: actor,
    actorPhotoUrl,
    headline,
    detail,
    href: consentHref,
    status: "pending",
  };
}
