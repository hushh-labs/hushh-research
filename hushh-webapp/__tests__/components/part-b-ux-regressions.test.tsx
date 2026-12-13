// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";

import {
  isCrossControlSidePaneGhostClick,
  recordSidePanePointerToggle,
} from "@/components/app-ui/side-pane-surface";
import { AGENT_DOCK_ROW_CLASSNAME } from "@/components/agent/agent-bar-surface";

const mockFinancialDomain = {
  connections_v1: {
    item_chase: {
      item_id: "item_chase",
      institution_name: "Chase",
      status: "connected",
      products: ["transactions", "investments", "liabilities"],
    },
  },
  accounts_v1: {
    acct_1: {
      account_id: "acct_1",
      item_id: "item_chase",
      name: "Checking",
      type: "depository",
      subtype: "checking",
      balances: { current: 42000, iso_currency_code: "USD" },
    },
  },
};

vi.mock("@/lib/pkm/pkm-domain-resource", () => ({
  usePkmDomainResource: ({ userId, enabled }: { userId: string; enabled: boolean }) => ({
    data: enabled
      ? {
          key: { userId, domain: "financial" },
          data: mockFinancialDomain,
        }
      : undefined,
    loading: false,
    error: null,
    refresh: vi.fn(),
  }),
}));

vi.mock("@/lib/observability/journey-trace", () => ({
  startJourneyTrace: () => () => undefined,
}));

import { useProfileNetWorthScore } from "@/components/profile/use-profile-net-worth-score";

const WEBAPP_ROOT = path.resolve(__dirname, "../..");

describe("Part-B UX & layout invariants", () => {
  it("keeps Net Worth Score unlocked and button-free during Profile sub-option transitions", () => {
    const { result, rerender } = renderHook(
      ({ visible }: { visible: boolean }) =>
        useProfileNetWorthScore({
          visible,
          onProfileRoot: visible,
          applicationOwnerId: "owner-1",
          isVaultUnlocked: true,
          vaultKey: "vk-test",
          vaultOwnerToken: "vot-test",
          open: vi.fn(),
          returnPath: () => "/profile",
        }),
      { initialProps: { visible: true } },
    );

    expect(result.current.unlocked).toBe(true);
    expect(result.current.primary).toBeUndefined();

    // Navigating from Profile root (visible=true) into any sub-panel (visible=false)
    // must NOT flip unlocked -> false or inject the +56px "Unlock vault" CTA mid-slide.
    rerender({ visible: false });
    expect(result.current.unlocked).toBe(true);
    expect(result.current.primary).toBeUndefined();
  });

  it("blocks right-edge Open Profile ghost clicks immediately after Character pane close pointerdown", () => {
    const closeTs = recordSidePanePointerToggle("right");
    expect(closeTs).toBeGreaterThan(0);
    expect(isCrossControlSidePaneGhostClick({ detail: 1 }, "right")).toBe(true);
    // Keyboard activation (detail === 0) is never suppressed.
    expect(isCrossControlSidePaneGhostClick({ detail: 0 }, "right")).toBe(false);

    const sheetSource = fs.readFileSync(
      path.join(WEBAPP_ROOT, "components/agent/one-agent-profile-sheet.tsx"),
      "utf8",
    );
    expect(sheetSource).toContain('recordSidePanePointerToggle("right")');
    expect(sheetSource).toContain('isCrossControlSidePaneGhostClick(event, "right")');
  });

  it("anchors the Gemini Live wave orb onto shared dock inline padding and size-9 diameter across Chat and Agent Bar", () => {
    expect(AGENT_DOCK_ROW_CLASSNAME).toContain("var(--agent-dock-inline-padding,0.25rem)");
    const globalsCss = fs.readFileSync(path.join(WEBAPP_ROOT, "app/globals.css"), "utf8");
    const voiceStatePill = fs.readFileSync(
      path.join(WEBAPP_ROOT, "components/one-voice/voice-state-pill.tsx"),
      "utf8",
    );
    expect(globalsCss).toContain("--agent-dock-inline-padding: 0.25rem;");
    expect(globalsCss).toContain("padding: 0.0625rem var(--agent-dock-inline-padding, 0.25rem);");
    expect(voiceStatePill).toContain('"flex size-9 items-center justify-center rounded-full border transition-colors duration-150"');
    expect(voiceStatePill).not.toContain("size-[42px]");
  });
});
