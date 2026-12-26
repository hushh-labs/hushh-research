export type AddressReview = { choices: { id: string; hint: string }[]; expires: number };

/** Only a masked choice belongs on the wire. There is no action to approve here. */
export function addressReview(payload: unknown): AddressReview | null {
  const value = payload as { actionId?: string; slots?: AddressReview; needsConfirmation?: boolean };
  const slots = value?.slots;
  if (value?.actionId !== "connect.review_address" || value.needsConfirmation !== true ||
      !slots || !Number.isSafeInteger(slots.expires) || slots.expires * 1000 <= Date.now() ||
      slots.expires * 1000 > Date.now() + 360000 || !Array.isArray(slots.choices) ||
      !slots.choices.length || slots.choices.length > 5 ||
      slots.choices.some((row) => typeof row?.id !== "string" || !/^[a-f0-9]{32}$/.test(row.id) ||
        typeof row.hint !== "string" || !row.hint.length || row.hint.length > 120 || row.hint.includes("@"))) return null;
  return { choices: slots.choices.map(({ id, hint }) => ({ id, hint })), expires: slots.expires };
}
