export type AddressReview = { choices: { id: string; hint: string }[]; expires: number };

const ADDRESS_REVIEW_TTL_MS = 300_000;
/**
 * Bounded clock-skew margin so a valid server-issued Review address card does
 * not silently vanish when the client clock drifts a few minutes behind or
 * ahead of server UTC. Server-side ``reveal()`` remains the authoritative TTL
 * enforcement boundary.
 */
const MAX_CLOCK_SKEW_MS = 15 * 60_000;

/** Only a masked choice belongs on the wire. There is no action to approve here. */
export function addressReview(payload: unknown): AddressReview | null {
  const value = payload as { actionId?: string; slots?: AddressReview; needsConfirmation?: boolean };
  const slots = value?.slots;
  if (
    value?.actionId !== "connect.review_address" ||
    value.needsConfirmation !== true ||
    !slots ||
    !Number.isSafeInteger(slots.expires) ||
    slots.expires <= 0
  ) {
    return null;
  }
  const nowMs = Date.now();
  const expiresMs = slots.expires * 1000;
  if (
    expiresMs <= nowMs - MAX_CLOCK_SKEW_MS ||
    expiresMs > nowMs + ADDRESS_REVIEW_TTL_MS + MAX_CLOCK_SKEW_MS ||
    !Array.isArray(slots.choices) ||
    !slots.choices.length ||
    slots.choices.length > 5 ||
    slots.choices.some(
      (row) =>
        typeof row?.id !== "string" ||
        !/^[a-f0-9]{32}$/.test(row.id) ||
        typeof row.hint !== "string" ||
        !row.hint.length ||
        row.hint.length > 120 ||
        row.hint.includes("@"),
    )
  ) {
    return null;
  }
  return { choices: slots.choices.map(({ id, hint }) => ({ id, hint })), expires: slots.expires };
}
