const ELIGIBILITY_CHANGED = "hushh-referral-presence-eligibility-changed";

/** An owner-scoped hint after a persisted eligibility change, never time credit. */
export function notifyReferralPresenceEligibilityChanged(ownerId: string): void {
  if (typeof window === "undefined" || !ownerId) return;
  window.dispatchEvent(new CustomEvent(ELIGIBILITY_CHANGED, { detail: { ownerId } }));
}

export function subscribeReferralPresenceEligibilityChanged(
  listener: (ownerId: string) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const onChange = (event: Event) => {
    const ownerId: unknown = (event as CustomEvent<{ ownerId?: unknown }>).detail?.ownerId;
    if (typeof ownerId === "string" && ownerId) listener(ownerId);
  };
  window.addEventListener(ELIGIBILITY_CHANGED, onChange);
  return () => window.removeEventListener(ELIGIBILITY_CHANGED, onChange);
}
