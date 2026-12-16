import type { FeedItem } from "@/lib/services/feed-service";
import { isFeedIdAtOrBefore } from "./feed-pagination";

const CONSENT_BUNDLE_EVENTS = new Set([
  "consent_requested", "consent_granted", "consent_revoked",
]);

/**
 * Mirror the server's presentation group while a mutation revalidates. Used
 * only when the server does not return the ids it hid (an older backend).
 */
export function belongsToDismissedRow(candidate: FeedItem, selected: FeedItem): boolean {
  if (candidate.id === selected.id) return true;
  if (!isFeedIdAtOrBefore(candidate.id, selected.id)) return false;
  if (selected.source_domain === "consent" &&
      CONSENT_BUNDLE_EVENTS.has(selected.event_type)) {
    const bundle = selected.metadata.bundle_id;
    return typeof bundle === "string" && bundle.length > 0 &&
      candidate.source_domain === "consent" &&
      candidate.event_type === selected.event_type &&
      candidate.metadata.bundle_id === bundle;
  }
  if (selected.source_domain === "connected_systems" &&
      selected.event_type === "document_share_outcome") {
    const requestId = selected.metadata.request_id;
    return typeof requestId === "string" && requestId.length > 0 &&
      candidate.source_domain === "connected_systems" &&
      candidate.event_type === "document_share_outcome" &&
      candidate.metadata.request_id === requestId;
  }
  return false;
}
