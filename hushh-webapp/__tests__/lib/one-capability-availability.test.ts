import { afterEach, describe, expect, it, vi } from "vitest";

import { getAgentSections } from "@/lib/navigation/agent-sections";
import {
  getOneCapability,
  isOneCapabilityEnabled,
  ONE_SETUP_CAPABILITIES,
} from "@/lib/onboarding/one-capabilities";

describe("One capability availability", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(["development", "uat", "production"])(
    "matches Files discovery to its authored non-production rollout in %s",
    (environment) => {
      vi.stubEnv("NEXT_PUBLIC_APP_ENV", environment);
      const expected = environment !== "production";
      expect(getOneCapability("files")).toMatchObject({
        agentId: "agent_files",
        href: "/one/files",
        requiresVault: true,
      });
      expect(isOneCapabilityEnabled("files")).toBe(expected);
      const sections = getAgentSections().filter((section) => section.id === "files");
      expect(sections).toHaveLength(expected ? 1 : 0);
      if (expected) {
        expect(sections[0]).toMatchObject({
          screenId: "one_files",
          controlId: "top_agent_section_files",
          href: "/one/files",
        });
      }
    },
  );

  it("enables Gmail and Calendar as first-class One agents", () => {
    const gmail = getOneCapability("gmail");
    const calendar = getOneCapability("calendar");

    expect(gmail).toMatchObject({
      agentId: "agent_email",
    });
    expect(calendar).toMatchObject({
      agentId: "agent_calendar",
    });
    expect(isOneCapabilityEnabled(gmail)).toBe(true);
    expect(isOneCapabilityEnabled("gmail")).toBe(true);
    expect(isOneCapabilityEnabled(calendar)).toBe(true);
  });

  it("keeps Gmail and Calendar visible while hiding standalone KYC and local-only CRM", () => {
    expect(ONE_SETUP_CAPABILITIES.map((capability) => capability.id)).toEqual([
      "gmail",
      "calendar",
      "location",
      "email",
      "finance",
      "ria",
    ]);
    expect(getAgentSections().map((section) => section.id)).toEqual(
      expect.arrayContaining(["gmail", "calendar"]),
    );
    expect(getOneCapability("email")).toMatchObject({
      agentId: "agent_kyc",
      isVisibleOnRoster: false,
    });
    expect(getAgentSections().map((section) => section.id)).not.toContain(
      "email",
    );
    expect(getAgentSections().map((section) => section.id)).not.toContain(
      "connected-systems",
    );
  });

  it.each(["false", "0", "off", "invalid"])(
    "fails closed for Mail, Calendar, and Location when their kill switches are %s",
    (disabledValue) => {
      vi.stubEnv("NEXT_PUBLIC_ONE_MAIL_ENABLED", disabledValue);
      expect(isOneCapabilityEnabled("gmail")).toBe(false);
      expect(isOneCapabilityEnabled("email")).toBe(false);
      expect(getAgentSections().map((section) => section.id)).not.toContain(
        "gmail",
      );
      expect(isOneCapabilityEnabled("calendar")).toBe(true);
      expect(isOneCapabilityEnabled("location")).toBe(true);

      vi.unstubAllEnvs();
      vi.stubEnv("NEXT_PUBLIC_ONE_CALENDAR_ENABLED", disabledValue);
      expect(isOneCapabilityEnabled("calendar")).toBe(false);
      expect(getAgentSections().map((section) => section.id)).not.toContain(
        "calendar",
      );
      expect(isOneCapabilityEnabled("gmail")).toBe(true);
      expect(isOneCapabilityEnabled("location")).toBe(true);

      vi.unstubAllEnvs();
      vi.stubEnv("NEXT_PUBLIC_ONE_MAIN_CHAT_LOCATION_ENABLED", disabledValue);
      expect(isOneCapabilityEnabled("location")).toBe(false);
      expect(getAgentSections().map((section) => section.id)).not.toContain(
        "location",
      );
      expect(isOneCapabilityEnabled("gmail")).toBe(true);
      expect(isOneCapabilityEnabled("calendar")).toBe(true);
    },
  );

  it("keeps Mail, Calendar, and Location enabled when explicitly true or unset", () => {
    vi.stubEnv("NEXT_PUBLIC_ONE_MAIL_ENABLED", "true");
    vi.stubEnv("NEXT_PUBLIC_ONE_CALENDAR_ENABLED", "true");
    vi.stubEnv("NEXT_PUBLIC_ONE_MAIN_CHAT_LOCATION_ENABLED", "true");

    expect(isOneCapabilityEnabled("gmail")).toBe(true);
    expect(isOneCapabilityEnabled("email")).toBe(true);
    expect(isOneCapabilityEnabled("calendar")).toBe(true);
    expect(isOneCapabilityEnabled("location")).toBe(true);
    expect(getAgentSections().map((section) => section.id)).toEqual(
      expect.arrayContaining(["gmail", "calendar", "location"]),
    );
  });
});
