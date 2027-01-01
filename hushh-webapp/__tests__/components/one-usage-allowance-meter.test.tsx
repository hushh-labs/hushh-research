import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  OneHighDemandBanner,
  OneUsageAllowanceMeter,
} from "@/components/agent/one-usage-allowance-meter";
import { voiceErrorTitle } from "@/components/one-voice/voice-error-card";
import { classifyBackendStrain } from "@/lib/agent/agent-chat-slow-notice";
import {
  managedChatRunErrorMessage,
  refusedTurnMessage,
} from "@/lib/agent/managed-chat-run-errors";
import {
  clearOneUsageAllowanceCache,
  dispatchOneUsageNotice,
  type OneUsageAllowanceSnapshot,
} from "@/lib/agent/use-one-usage-allowance";
import { parseServerFrame } from "@/lib/one-voice/protocol";

const mocks = vi.hoisted(() => ({
  uid: "viewer-usage-1",
  getIdToken: vi.fn().mockResolvedValue("firebase-id-token"),
  apiFetch: vi.fn(),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: mocks.uid ? { uid: mocks.uid, getIdToken: mocks.getIdToken } : null,
    userId: mocks.uid,
  }),
}));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
  },
}));

const HEALTHY_SNAPSHOT: OneUsageAllowanceSnapshot = {
  periodMonth: "2026-12",
  resetAt: "2027-01-01T00:00:00Z",
  remainingPct: 82.5,
  usedPct: 17.5,
  exhausted: false,
  tokensRemainingApprox: 4_125_000,
  allowanceStatus: "healthy",
  highDemandActive: false,
  highDemandCode: null,
  highDemandMessage: null,
  rapidVoiceDrain: false,
  rapidVoiceDrainMessage: null,
  phoneVerified: true,
  upgradeHref: "/one/profile/preferences/gemini",
  breakdown: {
    textPctOfAllowance: 12.0,
    voicePctOfAllowance: 5.5,
    voiceMinutesUsed: 4.2,
  },
};

describe("OneUsageAllowanceMeter and ONE_HIGH_DEMAND handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearOneUsageAllowanceCache();
    mocks.uid = "viewer-usage-1";
  });

  afterEach(() => {
    mocks.apiFetch.mockReset();
  });

  it("renders ONE unified percentage bar with reset date and token estimate from /api/one/usage/allowance", async () => {
    mocks.apiFetch.mockResolvedValue({
      ok: true,
      json: async () => HEALTHY_SNAPSHOT,
    });

    render(<OneUsageAllowanceMeter open />);

    await waitFor(() => {
      expect(screen.getByTestId("one-usage-allowance-meter")).toBeVisible();
    });
    expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/api/one/usage/allowance",
      expect.objectContaining({
        method: "GET",
        headers: { Authorization: "Bearer firebase-id-token" },
      }),
    );
    expect(screen.getByTestId("one-usage-remaining-label")).toHaveTextContent("82.5% remaining");
    expect(screen.getByTestId("one-usage-reset-date")).toHaveTextContent("Resets Jan 1");
    expect(screen.getByText(/Text & Live Voice/)).toBeVisible();
    expect(screen.getAllByRole("progressbar")).toHaveLength(1);
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "83");
    expect(screen.queryByTestId("one-rapid-voice-drain-notice")).toBeNull();
    expect(screen.queryByTestId("one-high-demand-banner")).toBeNull();
  });

  it("updates live when a Live Voice usage.notice signals rapid voice drain", async () => {
    mocks.apiFetch.mockResolvedValue({
      ok: true,
      json: async () => HEALTHY_SNAPSHOT,
    });

    render(<OneUsageAllowanceMeter open />);
    await waitFor(() => {
      expect(screen.getByTestId("one-usage-remaining-label")).toHaveTextContent("82.5% remaining");
    });

    act(() => {
      dispatchOneUsageNotice({
        remainingPct: 48,
        rapidVoiceDrain: true,
        highDemand: false,
        message: "Live Voice is using your monthly allowance quickly.",
      });
    });

    expect(screen.getByTestId("one-usage-remaining-label")).toHaveTextContent("48% remaining");
    expect(screen.getByTestId("one-rapid-voice-drain-notice")).toHaveTextContent(
      "Live Voice is using your monthly allowance quickly.",
    );
  });

  it("renders a clean own-AI-key upgrade link when exhausted and invokes onNavigate", () => {
    const onNavigate = vi.fn();
    render(
      <OneUsageAllowanceMeter
        open
        onNavigate={onNavigate}
        snapshot={{
          ...HEALTHY_SNAPSHOT,
          remainingPct: 0,
          usedPct: 100,
          exhausted: true,
          tokensRemainingApprox: 0,
          allowanceStatus: "exhausted",
        }}
      />,
    );

    expect(screen.getByTestId("one-usage-remaining-label")).toHaveTextContent("0% remaining");
    const link = screen.getByRole("link", { name: /Use your own AI key/i });
    expect(link).toHaveAttribute("href", "/one/profile/preferences/gemini");
    fireEvent.click(link);
    expect(onNavigate).toHaveBeenCalledOnce();
  });

  it("renders calm ONE_HIGH_DEMAND banner when spillover ceiling is active", () => {
    render(
      <OneUsageAllowanceMeter
        open
        snapshot={{
          ...HEALTHY_SNAPSHOT,
          allowanceStatus: "high_demand",
          highDemandActive: true,
          highDemandCode: "ONE_HIGH_DEMAND",
          highDemandMessage:
            "One is experiencing high demand right now. Try again shortly, or connect your own AI key to continue uninterrupted.",
        }}
      />,
    );

    const banner = screen.getByTestId("one-high-demand-banner");
    expect(banner).toBeVisible();
    expect(banner).toHaveAttribute("data-error-code", "ONE_HIGH_DEMAND");
    expect(banner).toHaveTextContent(/High demand right now/i);
    expect(screen.getByRole("link", { name: /Connect your own AI key/i })).toHaveAttribute(
      "href",
      "/one/profile/preferences/gemini",
    );
  });

  it("wires ONE_HIGH_DEMAND, ONE_ALLOWANCE_EXHAUSTED, and usage.notice across chat and voice", () => {
    expect(managedChatRunErrorMessage("ONE_HIGH_DEMAND")).toMatch(/high demand/i);
    expect(managedChatRunErrorMessage("ONE_ALLOWANCE_EXHAUSTED")).toMatch(/monthly/i);
    expect(refusedTurnMessage("ONE_HIGH_DEMAND")).toMatch(/high demand/i);
    expect(classifyBackendStrain({ code: "ONE_HIGH_DEMAND" })).toBe("busy");

    expect(voiceErrorTitle({ code: "ONE_HIGH_DEMAND" })).toBe("High demand right now");
    expect(voiceErrorTitle({ code: "ONE_VOICE_ALREADY_ACTIVE" })).toBe("Voice is active elsewhere");
    expect(voiceErrorTitle({ code: "ONE_ALLOWANCE_EXHAUSTED" })).toBe("Monthly allowance reached");
    expect(voiceErrorTitle({ code: "preempted_by_sos" })).toBe("Voice moved to Save My Soul");

    const parsed = parseServerFrame(
      JSON.stringify({
        type: "usage.notice",
        remaining_pct: 42.5,
        rapid_voice_drain: true,
        high_demand: false,
        message: "Live Voice is using your monthly allowance quickly.",
      }),
    );
    expect(parsed).toEqual({
      type: "usage.notice",
      remaining_pct: 42.5,
      rapid_voice_drain: true,
      high_demand: false,
      message: "Live Voice is using your monthly allowance quickly.",
    });

    const { container } = render(<OneHighDemandBanner />);
    expect(container.querySelector('[data-error-code="ONE_HIGH_DEMAND"]')).not.toBeNull();
  });
});
