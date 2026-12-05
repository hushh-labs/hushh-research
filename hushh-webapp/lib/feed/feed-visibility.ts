import type { FeedItem } from "@/lib/services/feed-service";

import policy from "./activity-policy.generated.json";

type EventPolicy = { agent: string; kind: string; operation: string; metadata?: Readonly<Record<string, readonly string[]>>; operation_prefixes?: readonly string[] };
const EVENTS: Readonly<Record<string, EventPolicy>> = policy.events;

export function feedEventPolicy(eventType: string): EventPolicy | undefined {
  return Object.hasOwn(EVENTS, eventType) ? EVENTS[eventType] : undefined;
}

/**
 * Whether a Feed row is held back in this build.
 *
 * CRM rows (`connected_systems_*`) stay behind the local CRM build flag.
 * Drive, Calendar, and Mail rows share the `connected_systems` domain but
 * are not CRM; their eligible activity remains available without CRM.
 */
export function isFeedItemHidden(
  item: Pick<FeedItem, "source_domain" | "event_type"> & Partial<Pick<FeedItem, "metadata" | "activity_group_id">>,
  crmEnabled: boolean,
): boolean {
  const eventType = String(item.event_type);
  if (item.source_domain === "location") {
    if (eventType === "location_access_request" && ["requester", "recipient"].includes(String(item.metadata?.feed_audience))) return true;
    if (["location_share_created", "location_access_approved", "location_share_duration_changed", "location_share_shortened"].includes(eventType)
      && item.metadata?.feed_audience === "owner" && item.metadata?.current_location_status === "active"
      && !["sos", "check_in", "pin"].includes(String(item.metadata?.share_kind))) return true;
  }
  if (item.source_domain === "connections" && item.metadata?.actor_is_self === true) return true;
  // Mirrors the canonical backend admission policy for older cached pages.
  const rule = feedEventPolicy(eventType);
  if (!rule || rule.kind === "routine") return true;
  if (rule.operation_prefixes?.length && !rule.operation_prefixes.some(prefix => item.activity_group_id?.startsWith(prefix))) return true;
  for (const [field, values] of Object.entries(rule.metadata || {})) {
    const value = item.metadata?.[field];
    if ((typeof value !== "string" && typeof value !== "boolean") || !values.includes(String(value))) return true;
  }
  return (
    item.source_domain === "connected_systems" &&
    !eventType.startsWith("document_share_") &&
    !eventType.startsWith("drive_") &&
    !eventType.startsWith("connector_") &&
    !eventType.startsWith("calendar_") &&
    !eventType.startsWith("mail_") &&
    !crmEnabled
  );
}
