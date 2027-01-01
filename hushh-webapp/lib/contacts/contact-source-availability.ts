/**
 * Synchronously detect whether this browser exposes the W3C Contact Picker API.
 *
 * Checking `navigator.contacts.select` requires no network fetch or dynamic
 * plugin chunk import, allowing desktop and iOS Safari surfaces to route
 * straight to the Google Contacts fallback even if a user clicks before the
 * asynchronous permission probe settles.
 */
export function hasWebContactPicker(): boolean {
  if (typeof navigator === "undefined") return false;
  const picker = (
    navigator as Navigator & { contacts?: { select?: unknown } }
  ).contacts;
  return Boolean(picker && typeof picker.select === "function");
}

/**
 * Determine synchronously whether a web tap arriving before the async
 * `HushhContacts.getPermissionState()` probe settles should use Google Contacts.
 */
export function shouldUseGoogleContactsFallbackBeforeProbe({
  native,
  googleConfigured,
}: {
  native: boolean;
  googleConfigured: boolean;
}): boolean {
  return !native && googleConfigured && !hasWebContactPicker();
}

/**
 * Resolve contact-source availability when the capability probe itself fails.
 *
 * A native bridge rejection is not evidence that the phone has no address
 * book: the deliberate tap can still retry the plugin and surface a useful
 * error. On web there is no implicit address book, so only a configured Google
 * source keeps the flow available. Keeping this rule shared prevents Connect
 * and One Location onboarding from silently diverging again.
 */
export function resolveContactSourceProbeFailure({
  native,
  googleConfigured,
}: {
  native: boolean;
  googleConfigured: boolean;
}): { available: boolean; googleFallback: boolean } {
  return {
    available: native || googleConfigured,
    googleFallback: !native && googleConfigured,
  };
}
