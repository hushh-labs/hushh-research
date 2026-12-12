/** Maximum existing connections accepted by one Circle invite mutation. */
export const CIRCLE_INVITE_BATCH_LIMIT = 20;

/**
 * Keep every Circle picker aligned with both the mutation batch contract and
 * the Circle's remaining membership capacity.
 */
export function circleInviteSelectionLimit(remainingCapacity: number): number {
  if (!Number.isFinite(remainingCapacity)) return 0;
  return Math.min(
    CIRCLE_INVITE_BATCH_LIMIT,
    Math.max(0, Math.floor(remainingCapacity)),
  );
}

const CIRCLE_SKIP_REASON_COPY: Record<string, string> = {
  direct_connection_required: "Connect first",
  not_connected: "Connect first",
  no_active_origin: "Connect first",
  invite_cooldown: "Try again later",
  left_recently: "Try again later",
  already_member: "Already in this Circle",
  previous_membership: "Previously in this Circle",
  circle_full: "Circle is full",
  invite_pending: "Invite already pending",
};

/** Translate a backend Circle skip code into short plain-English copy. */
export function formatCircleSkipReason(reason?: string | null): string {
  const code = String(reason || "").trim().toLowerCase();
  if (!code) return "Couldn't be added";
  return CIRCLE_SKIP_REASON_COPY[code] ?? "Couldn't be added";
}
