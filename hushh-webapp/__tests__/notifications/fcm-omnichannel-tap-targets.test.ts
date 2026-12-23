import { describe, expect, it, vi } from "vitest";

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => false,
    getPlatform: () => "web",
  },
}));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    registerPushToken: vi.fn(),
    getDirectBackendUrl: () => "https://api.uat.hushh.ai",
  },
}));

vi.mock("@/lib/utils/browser-navigation", () => ({
  assignWindowLocation: vi.fn(),
  requestInternalAppNavigation: vi.fn(),
}));

vi.mock("@/lib/feed/feed-events", () => ({
  dispatchFeedStateChanged: vi.fn(),
}));

import { buildNotificationTapTarget } from "@/lib/notifications/fcm-service";
import {
  buildTimeZoneOptions,
  normalizeClientIanaTimeZone,
} from "@/lib/services/lifecycle-email-preference-service";

const VALID_UUID = "11111111-1111-4111-8111-111111111111";

describe("omnichannel 1-tap subagent deep-link targets", () => {
  it("routes Morning Brief and 7-day Win-Back directly to grounded chat landing params", () => {
    expect(buildNotificationTapTarget({ type: "habit.morning_brief" })).toBe("/?brief=morning");
    expect(buildNotificationTapTarget({ type: "winback.7d", subagent_key: "connect" })).toBe(
      "/?brief=weekly_return",
    );
  });

  it("routes proactive habit, win-back, and checkpoint pushes strictly by allowlisted subagent_key", () => {
    expect(
      buildNotificationTapTarget({
        type: "winback.24h",
        subagent_key: "connect",
        deep_link: "https://evil.example/phish",
      }),
    ).toBe("/one/connect?tab=circles");
    expect(
      buildNotificationTapTarget({
        type: "checkpoint.mail",
        subagent_key: "mail",
      }),
    ).toBe("/one/email");
    expect(
      buildNotificationTapTarget({
        type: "habit.finance_midday_pulse",
        subagent_key: "finance",
      }),
    ).toBe("/one/finance");
    expect(
      buildNotificationTapTarget({
        type: "winback.72h",
        subagent_key: "unknown_evil",
      }),
    ).toBe("/");
  });

  it("routes every newly covered active subagent push to its exact workspace", () => {
    expect(buildNotificationTapTarget({ type: "calendar.meeting_prep_15m" })).toBe("/one/calendar");
    expect(buildNotificationTapTarget({ type: "location.checkin_expired" })).toBe(
      "/one/location?action=ratings",
    );
    expect(buildNotificationTapTarget({ type: "wallet_card_request" })).toBe("/one/wallet");
    expect(buildNotificationTapTarget({ type: "kai_analysis_completed" })).toBe("/one/finance");
    expect(buildNotificationTapTarget({ type: "portfolio_import_ready" })).toBe("/one/finance");
    expect(buildNotificationTapTarget({ type: "world_model_ready" })).toBe(
      "/one/profile/world-model",
    );
    expect(buildNotificationTapTarget({ type: "advisor_review_updated" })).toBe("/one/connect");
    expect(buildNotificationTapTarget({ type: "career_resume_ready" })).toBe("/one/career");
    expect(buildNotificationTapTarget({ type: "referral_joined" })).toBe("/one/referrals");
    expect(buildNotificationTapTarget({ type: "personal_agent_ready" })).toBe("/");
  });

  it("validates UUIDs strictly for connection, location request, and circle joins", () => {
    expect(
      buildNotificationTapTarget({ type: "connection_request", request_id: VALID_UUID }),
    ).toBe(`/one/consent?tab=pending&requestId=${VALID_UUID}`);
    expect(buildNotificationTapTarget({ type: "connection_request" })).toBe("/one/connect");

    expect(
      buildNotificationTapTarget({ type: "location_access_request", request_id: VALID_UUID }),
    ).toBe(`/one/location?section=approvals&requestId=${VALID_UUID}`);
    expect(buildNotificationTapTarget({ type: "location_access_request" })).toBe("/one/feed");

    expect(
      buildNotificationTapTarget({ type: "location_circle_code_joined", circle_id: VALID_UUID }),
    ).toBe(`/one/location?view=people&action=circle-detail&circleId=${VALID_UUID}`);
  });
});

describe("client CLDR timezone alias normalization", () => {
  it("normalizes legacy India and US timezone aliases cleanly", () => {
    expect(normalizeClientIanaTimeZone("Asia/Calcutta")).toBe("Asia/Kolkata");
    expect(normalizeClientIanaTimeZone("US/Pacific")).toBe("America/Los_Angeles");
    expect(normalizeClientIanaTimeZone("US/Eastern")).toBe("America/New_York");
    expect(normalizeClientIanaTimeZone("GMT")).toBe("UTC");
    expect(normalizeClientIanaTimeZone("   ")).toBeNull();

    const options = buildTimeZoneOptions("Asia/Calcutta");
    expect(options[0]?.value).toBe("Asia/Kolkata");
    expect(options.filter((o) => o.value === "Asia/Kolkata")).toHaveLength(1);
  });
});
