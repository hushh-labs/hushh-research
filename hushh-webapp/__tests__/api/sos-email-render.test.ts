// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";

import {
  renderSosEmail,
  resolveOpenInOneUrl,
} from "@/app/api/one/location/sos-email/route";

const base = {
  recipientDisplayName: "Parth Kumar",
  ownerDisplayName: "Ankit",
  note: "I'm not safe",
  latitude: 12.9352,
  longitude: 77.6245,
  accuracyM: 14,
  openInOneUrl: "https://uat.one.hushh.ai/one/location?section=shared",
  emergencyNumber: "112",
  expiresAtLabel: "Fri, 14 Aug 2026 23:42:00 GMT",
};

describe("Save my Soul email", () => {
  it("names who needs help in the subject", () => {
    // A contact scanning a notification shade sees the subject and nothing
    // else. It has to carry the name and the urgency on its own.
    expect(renderSosEmail(base).subject).toBe(
      "Ankit needs help — Save my Soul",
    );
  });

  it("carries the coordinates, a map link, and the local emergency number", () => {
    const { text, html } = renderSosEmail(base);
    for (const body of [text, html]) {
      expect(body).toContain("12.935200, 77.624500");
      expect(body).toContain("google.com/maps");
      expect(body).toContain("112");
    }
    expect(text).toContain("accurate to about 14 m");
  });

  it("survives a contact whose client shows text only", () => {
    // The plain-text part is not a courtesy: it is what a watch, a screen
    // reader, and a locked-down mail client render.
    const { text } = renderSosEmail(base);
    expect(text).toContain("Ankit triggered a Save my Soul alert");
    expect(text).toContain('"I\'m not safe"');
    expect(text).toContain(base.openInOneUrl);
  });

  it("escapes the sender's note instead of trusting it", () => {
    // The note is free text typed under stress and lands in an HTML mail.
    const { html } = renderSosEmail({
      ...base,
      note: '<img src=x onerror="alert(1)">',
    });
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img");
  });

  it("escapes a display name too", () => {
    const { html } = renderSosEmail({
      ...base,
      ownerDisplayName: "<script>alert(1)</script>",
    });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("reads correctly with no note", () => {
    const { text, html } = renderSosEmail({ ...base, note: null });
    expect(text).toContain("Ankit triggered a Save my Soul alert");
    expect(text).not.toContain('""');
    expect(html).not.toContain("border-left:3px solid");
  });

  it("does not invent an accuracy it was not given", () => {
    const { text } = renderSosEmail({ ...base, accuracyM: null });
    expect(text).not.toContain("accurate to about");
    expect(text).toContain("12.935200, 77.624500");
  });

  it("does not invent an emergency number it was not given", () => {
    // Naming the wrong number in an emergency is worse than naming none.
    const { text } = renderSosEmail({ ...base, emergencyNumber: null });
    expect(text).toContain("call your local emergency number");
    expect(text).not.toMatch(/call \d/);
  });

  it("falls back to a neutral name rather than an empty sentence", () => {
    const { subject } = renderSosEmail({ ...base, ownerDisplayName: "" });
    expect(subject).toBe("Someone needs help — Save my Soul");
  });

  it("greets by first name only, and omits the greeting when unknown", () => {
    expect(renderSosEmail(base).text).toContain("Parth, Ankit triggered");
    expect(
      renderSosEmail({ ...base, recipientDisplayName: "" }).text,
    ).toContain("Ankit triggered");
  });

  it("says when the live share ends, and stays honest when it does not know", () => {
    expect(renderSosEmail(base).text).toContain("stays shared until");
    expect(
      renderSosEmail({ ...base, expiresAtLabel: null }).text,
    ).toContain("is shared with you now");
  });

  it("always uses SMS (Save My Soul) branding and never emits SOS in any casing", () => {
    const withFix = renderSosEmail(base);
    const withoutFix = renderSosEmail({ ...base, latitude: null, longitude: null });
    for (const rendered of [withFix, withoutFix]) {
      expect(rendered.html).toContain("SMS (Save My Soul) Alert");
      expect(rendered.html).toContain("SMS (Save My Soul) alert");
      expect(rendered.html).not.toMatch(/\bsos\b/i);
      expect(rendered.text).not.toMatch(/\bsos\b/i);
      expect(rendered.subject).not.toMatch(/\bsos\b/i);
    }
    expect(withoutFix.text).toContain("SMS (Save My Soul) alert");
  });

  it("renders a unified single-body dark-mode-ready canvas with lowercase hussh footer", () => {
    const { html } = renderSosEmail(base);
    expect(html).toContain('class="one-shell"');
    expect(html).toContain('class="one-footer one-gutter"');
    expect(html).toContain('<meta name="color-scheme" content="light dark" />');
    expect(html).toContain("@media (prefers-color-scheme: dark)");
    expect(html).toContain("[data-ogsc]");
    expect(html).toContain('hu<span class="one-sig-ssh" style="color:#b8894d;">ssh</span>');
    expect(html).not.toContain("Hussh");
    expect(html).not.toContain("one-card-outer");
  });
});

describe("Save my Soul email and the age of the position", () => {
  // Save my Soul sends the last known position rather than nothing when the
  // device will not produce a new one — the right call in an emergency, and a
  // dangerous one if the person reading it is not told how old it is. An
  // unstamped twenty-minute-old coordinate presented as "now" sends help
  // confidently to the wrong place.
  it("stamps a position that was not measured just now and keeps the preheader and opening consistent", () => {
    const capturedAt = new Date(Date.now() - 20 * 60_000).toISOString();
    const { text, html } = renderSosEmail({ ...base, capturedAt });

    for (const body of [text, html]) {
      expect(body).toContain("measured 20 min ago");
      expect(body).toContain("last known location");
    }

    const preheaderMatch = html.match(
      /<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">([\s\S]*?)<\/div>/,
    );
    expect(preheaderMatch).not.toBeNull();
    const preheader = preheaderMatch![1];
    expect(preheader).toContain("last known location");
    expect(preheader).toContain("measured 20 min ago");
    expect(preheader).not.toContain("live location");

    expect(html).not.toContain("shared their live location with you");
    expect(text).not.toContain("shared their live location with you");
  });

  it("says nothing extra when the position is current", () => {
    const capturedAt = new Date(Date.now() - 15_000).toISOString();
    const { text, html } = renderSosEmail({ ...base, capturedAt });

    // The ordinary emergency — which is nearly all of them — must read exactly
    // as it did. A stamp on every alert is noise on a message read in a hurry.
    for (const body of [text, html]) {
      expect(body).not.toContain("measured");
    }
    const preheaderMatch = html.match(
      /<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">([\s\S]*?)<\/div>/,
    );
    expect(preheaderMatch?.[1]).toContain("shared their live location");
  });

  it("constrains table layout and wraps 300-character unbroken notes and long names", () => {
    const longNote = "X".repeat(300);
    const longOwner = "VeryLongUnbrokenEmergencySenderName".repeat(3);
    const { html } = renderSosEmail({
      ...base,
      ownerDisplayName: longOwner,
      note: longNote,
    });
    expect(html).toContain("table-layout:fixed;");
    expect(html).toContain("overflow-wrap:anywhere;");
    expect(html).toContain("word-break:break-word;");
    expect(html).toContain(longNote);
    expect(html).toContain(longOwner);
  });

  it("says nothing extra when there is no timestamp at all", () => {
    const { text } = renderSosEmail({ ...base, capturedAt: null });
    expect(text).not.toContain("measured");
  });

  it("treats a clock-skewed future timestamp as current, not negative", () => {
    const capturedAt = new Date(Date.now() + 5 * 60_000).toISOString();
    expect(renderSosEmail({ ...base, capturedAt }).text).not.toContain(
      "measured",
    );
  });

  it("keeps the coordinates and the map link alongside the stamp", () => {
    const capturedAt = new Date(Date.now() - 45 * 60_000).toISOString();
    const { text } = renderSosEmail({ ...base, capturedAt });

    expect(text).toContain("12.935200, 77.624500");
    expect(text).toContain("measured 45 min ago");
  });
});

describe("Save my Soul email openInOneUrl origin resolution", () => {
  const originalAppOrigin = process.env.APP_FRONTEND_ORIGIN;
  const originalPublicUrl = process.env.NEXT_PUBLIC_APP_URL;

  afterEach(() => {
    if (originalAppOrigin === undefined) {
      delete process.env.APP_FRONTEND_ORIGIN;
    } else {
      process.env.APP_FRONTEND_ORIGIN = originalAppOrigin;
    }
    if (originalPublicUrl === undefined) {
      delete process.env.NEXT_PUBLIC_APP_URL;
    } else {
      process.env.NEXT_PUBLIC_APP_URL = originalPublicUrl;
    }
  });

  it("resolves a bare relative path against APP_FRONTEND_ORIGIN (including CSV allowlists)", () => {
    process.env.APP_FRONTEND_ORIGIN =
      "https://uat.one.hussh.ai,https://extra.uat.one.hussh.ai";
    delete process.env.NEXT_PUBLIC_APP_URL;

    const resolved = resolveOpenInOneUrl("/one/location?section=shared");
    expect(resolved).toBe("https://uat.one.hussh.ai/one/location?section=shared");

    const { html, text } = renderSosEmail({
      ...base,
      openInOneUrl: "/one/location?section=shared",
    });
    expect(html).toContain(
      'href="https://uat.one.hussh.ai/one/location?section=shared"',
    );
    expect(html).toContain('href="https://uat.one.hussh.ai/privacy"');
    expect(html).not.toContain('href="/one/location');
    expect(html).not.toContain("http:///");
    expect(text).toContain(
      "https://uat.one.hussh.ai/one/location?section=shared",
    );
  });

  it("falls back to request forwarded headers when env origins are unset", () => {
    delete process.env.APP_FRONTEND_ORIGIN;
    delete process.env.NEXT_PUBLIC_APP_URL;

    const fakeRequest = {
      url: "http://0.0.0.0:3000/api/one/location/sos-email",
      headers: new Headers({
        "x-forwarded-proto": "https",
        "x-forwarded-host": "dev.one.hussh.ai",
      }),
    };

    expect(
      resolveOpenInOneUrl("/one/location?section=shared", fakeRequest),
    ).toBe("https://dev.one.hussh.ai/one/location?section=shared");
  });

  it("falls back to https://one.hussh.ai when neither env nor request carries a public host", () => {
    delete process.env.APP_FRONTEND_ORIGIN;
    delete process.env.NEXT_PUBLIC_APP_URL;

    expect(resolveOpenInOneUrl("/one/location?section=shared")).toBe(
      "https://one.hussh.ai/one/location?section=shared",
    );
    expect(resolveOpenInOneUrl("")).toBe(
      "https://one.hussh.ai/one/location?section=shared",
    );
  });

  it("preserves an already-absolute openInOneUrl untouched", () => {
    process.env.APP_FRONTEND_ORIGIN = "https://dev.one.hussh.ai";
    expect(
      resolveOpenInOneUrl("https://uat.one.hussh.ai/one/location?section=shared"),
    ).toBe("https://uat.one.hussh.ai/one/location?section=shared");
  });
});
