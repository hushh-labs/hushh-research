import type { FeedDismissal } from "@/lib/services/feed-service";

/**
 * What a confirmed Feed dismissal from Chat tells the person.
 *
 * The Feed service answers a successful request without an Undo token when the
 * row was already hidden (by One, by this person, or on another device). The
 * person wanted it gone and it is gone, so that is a success, never an error.
 */
export type FeedDismissOutcome =
  | { kind: "dismissed"; summary: string; undoToken: string }
  | { kind: "already_dismissed"; summary: string };

export function feedDismissOutcome(dismissal: FeedDismissal | null): FeedDismissOutcome {
  if (dismissal?.token) {
    return { kind: "dismissed", summary: "Dismissed that Feed item.", undoToken: dismissal.token };
  }
  return { kind: "already_dismissed", summary: "That Feed item was already dismissed." };
}
