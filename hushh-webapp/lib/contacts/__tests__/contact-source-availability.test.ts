import { afterEach, describe, expect, it } from "vitest";

import {
  hasWebContactPicker,
  resolveContactSourceProbeFailure,
  shouldUseGoogleContactsFallbackBeforeProbe,
} from "@/lib/contacts/contact-source-availability";

const ORIGINAL_CONTACTS = Object.getOwnPropertyDescriptor(
  globalThis.navigator,
  "contacts",
);

function restoreNavigatorContacts() {
  Reflect.deleteProperty(globalThis.navigator as object, "contacts");
  if (ORIGINAL_CONTACTS) {
    Object.defineProperty(globalThis.navigator, "contacts", ORIGINAL_CONTACTS);
  }
}

describe("contact source availability after a failed probe", () => {
  afterEach(() => restoreNavigatorContacts());

  it("keeps iOS and Android contact actions available for a tap-time retry", () => {
    expect(
      resolveContactSourceProbeFailure({
        native: true,
        googleConfigured: false,
      }),
    ).toEqual({ available: true, googleFallback: false });
  });

  it("uses Google only as a web fallback", () => {
    expect(
      resolveContactSourceProbeFailure({
        native: false,
        googleConfigured: true,
      }),
    ).toEqual({ available: true, googleFallback: true });
  });

  it("stays unavailable on web when no source can be reached", () => {
    expect(
      resolveContactSourceProbeFailure({
        native: false,
        googleConfigured: false,
      }),
    ).toEqual({ available: false, googleFallback: false });
  });
});

describe("pre-probe web Google Contacts routing", () => {
  afterEach(() => restoreNavigatorContacts());

  it("routes desktop web without Contact Picker to Google before the async probe settles", () => {
    Reflect.deleteProperty(globalThis.navigator as object, "contacts");
    expect(hasWebContactPicker()).toBe(false);
    expect(
      shouldUseGoogleContactsFallbackBeforeProbe({
        native: false,
        googleConfigured: true,
      }),
    ).toBe(true);
    expect(
      shouldUseGoogleContactsFallbackBeforeProbe({
        native: false,
        googleConfigured: false,
      }),
    ).toBe(false);
    expect(
      shouldUseGoogleContactsFallbackBeforeProbe({
        native: true,
        googleConfigured: true,
      }),
    ).toBe(false);
  });

  it("keeps the W3C Contact Picker path when navigator.contacts.select exists", () => {
    Object.defineProperty(globalThis.navigator, "contacts", {
      value: { select: async () => [] },
      configurable: true,
    });
    expect(hasWebContactPicker()).toBe(true);
    expect(
      shouldUseGoogleContactsFallbackBeforeProbe({
        native: false,
        googleConfigured: true,
      }),
    ).toBe(false);
  });
});
