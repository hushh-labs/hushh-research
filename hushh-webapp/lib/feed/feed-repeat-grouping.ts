import type { FeedItem } from "@/lib/services/feed-service";
import { presentFeedItem } from "./feed-item-renderers";

/**
 * Sources whose identical rows are plain status changes. Money, files,
 * messages, questions and emergencies always keep a row each: two of those
 * that read the same are still two things to know about.
 */
const FOLDABLE_EVENT = /^(?:location_share_|location_access_|connection_|consent_(?:granted|revoked|denied|cancelled|timed_out)$)/;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function repeatKey(item: FeedItem): string | null {
  if (!FOLDABLE_EVENT.test(item.event_type) || text(item.metadata.share_kind) === "sos") return null;
  const view = presentFeedItem(item);
  // Without a named person, two rows can read alike and be about different people.
  if (!view.person && !view.avatar) return null;
  // Two people can share a name, so the words alone never decide.
  const person = text(item.metadata.counterpart_person_ref) || text(item.metadata.person_ref) ||
    text(item.metadata.agent_id);
  return JSON.stringify([item.source_domain, item.event_type, person, view.label, view.description]);
}

export type FeedRepeat = { key: string; items: FeedItem[] };

/**
 * One day of history with rows that say exactly the same thing gathered under
 * the newest of them. Every original row stays in `items`, so each can still be
 * opened and removed. The input is newest first and so is the result.
 */
export function groupRepeatedFeedItems(items: FeedItem[]): FeedRepeat[] {
  const byKey = new Map<string, FeedRepeat>();
  const result: FeedRepeat[] = [];
  for (const item of items) {
    const key = repeatKey(item);
    const existing = key ? byKey.get(key) : undefined;
    if (existing) {
      existing.items.push(item);
      continue;
    }
    const entry: FeedRepeat = { key: key ?? item.id, items: [item] };
    if (key) byKey.set(key, entry);
    result.push(entry);
  }
  return result;
}
