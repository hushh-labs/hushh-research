// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(""),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ isAuthenticated: true, user: { uid: "u1" }, userId: "u1", loading: false }),
}));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ isVaultUnlocked: true }),
}));
vi.mock("@/lib/auth/use-session-chrome-suppression", () => ({
  useSessionChromeSuppressed: () => false,
}));
vi.mock("@/components/agent/native-agent-dock", () => ({
  NativeAgentDock: () => null,
}));
vi.mock("@/components/navbar", () => ({
  Navbar: () => (
    <div data-testid="mock-navbar">
      <button type="button">One</button>
    </div>
  ),
}));
vi.mock("@/components/agent/agent-bar", () => ({
  AgentBar: () => <RetainedAgentBar>{null}</RetainedAgentBar>,
}));

import { AgentDockPortal, AgentDockProvider } from "@/components/agent/agent-dock";
import { AgentBarSurface, RetainedAgentBar } from "@/components/agent/agent-bar-surface";
import * as AgentChatWorkspaceModule from "@/components/agent/agent-chat-workspace";
import { AppBottomShell } from "@/components/app-ui/app-bottom-shell";
import {
  onScroll,
  resetKaiBottomChromeVisibility,
  useKaiBottomChromeVisibility,
} from "@/lib/navigation/finance-bottom-chrome-visibility";

function DockedComposerHarness() {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const { progress } = useKaiBottomChromeVisibility(true);
  return (
    <AgentDockProvider>
      <div data-testid="bottom-progress">{progress.toFixed(2)}</div>
      <AppBottomShell
        model={{
          navigationHidden: false,
          agentBarHidden: true,
        }}
      />
      <AgentDockPortal enabled visible>
        <form data-agent-chat-composer-form="root">
          <AgentBarSurface
            embedded
            data-testid="agent-chat-composer"
            onClick={(event) => {
              const target = event.target;
              if (
                target instanceof Element &&
                target.closest(
                  'button, a, input, select, textarea, [role="button"], [role="menuitem"]',
                )
              ) {
                return;
              }
              textareaRef.current?.focus({ preventScroll: true });
            }}
          >
            <textarea
              ref={textareaRef}
              data-testid="agent-chat-composer-textarea"
              aria-label="Message One"
            />
            <button type="button">Send</button>
          </AgentBarSurface>
        </form>
      </AgentDockPortal>
    </AgentDockProvider>
  );
}

describe("Wave 1A chat composer clickability & header scroll-up expansion", () => {
  beforeEach(() => {
    resetKaiBottomChromeVisibility();
  });

  afterEach(() => {
    resetKaiBottomChromeVisibility();
    document.body.innerHTML = "";
  });

  it("keeps --bottom-chrome-progress stable on composer click instead of snapping the textarea away mid-tap, and freezes progress while pointer is down", () => {
    render(<DockedComposerHarness />);

    act(() => {
      onScroll(0);
      onScroll(140);
    });
    expect(Number(screen.getByTestId("bottom-progress").textContent)).toBeGreaterThan(0.95);

    const textarea = screen.getByTestId("agent-chat-composer-textarea");
    const composer = screen.getByTestId("agent-chat-composer");

    // Pointer down inside the docked composer locks bottom-chrome progress against momentum scroll.
    fireEvent.pointerDown(textarea, { pointerId: 1, isPrimary: true, button: 0 });
    act(() => {
      onScroll(40);
    });
    expect(Number(screen.getByTestId("bottom-progress").textContent)).toBeGreaterThan(0.95);

    // Clicking the textarea must NOT snap bottom-chrome-progress to 0 in onClickCapture.
    fireEvent.pointerUp(textarea, { pointerId: 1, isPrimary: true, button: 0 });
    fireEvent.click(textarea);
    expect(Number(screen.getByTestId("bottom-progress").textContent)).toBeGreaterThan(0.95);

    // Tapping padding on the composer surface focuses the textarea.
    textarea.blur();
    expect(document.activeElement).not.toBe(textarea);
    fireEvent.click(composer);
    expect(document.activeElement).toBe(textarea);
  });

  it("keeps the small header pill mid-thread and grows it back only near the top", () => {
    const syncHeaderScrollCompaction = (
      AgentChatWorkspaceModule as Record<string, unknown>
    ).syncHeaderScrollCompaction as
      | ((scroller: HTMLElement | null, options?: { reset?: boolean }) => void)
      | undefined;

    expect(typeof syncHeaderScrollCompaction).toBe("function");

    const section = document.createElement("section");
    section.setAttribute("data-one-chat-split-section", "true");
    const scroller = document.createElement("div");
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      writable: true,
      value: 1200,
    });
    section.appendChild(scroller);
    document.body.appendChild(section);

    syncHeaderScrollCompaction!(scroller, { reset: true });
    expect(section.style.getPropertyValue("--one-header-compact")).toBe("1.0000");
    expect(section.getAttribute("data-one-scrolled")).toBe("true");

    const compactAt = (scrollTop: number) => {
      scroller.scrollTop = scrollTop;
      syncHeaderScrollCompaction!(scroller);
      return section.style.getPropertyValue("--one-header-compact");
    };
    // Reading back up, or a reply that got shorter, never puts the portrait over the text.
    expect(compactAt(1104)).toBe("1.0000");
    expect(compactAt(400)).toBe("1.0000");
    expect(section.getAttribute("data-one-scrolled")).toBe("true");
    // Close to the top it follows the thumb, and it is full size again at the start.
    const nearTop = Number(compactAt(60));
    expect(nearTop).toBeGreaterThanOrEqual(0.5);
    expect(nearTop).toBeLessThan(1);
    expect(compactAt(0)).toBe("0.0000");
    expect(compactAt(400)).toBe("1.0000");
  });

  it("retires Cloud's pending header snap when Puppy opens and restores the active scroll position", () => {
    vi.useFakeTimers();
    const section = document.createElement("section");
    section.dataset.oneChatSplitSection = "true";
    const cloud = document.createElement("div");
    cloud.dataset.oneTranscriptViewport = "true";
    const puppy = document.createElement("div");
    section.append(cloud, puppy);
    document.body.appendChild(section);
    const sync = AgentChatWorkspaceModule.syncHeaderScrollCompaction;
    const compact = () => section.style.getPropertyValue("--one-header-compact");
    try {
      section.dataset.agentSurfaceMode = "one";
      sync(cloud, { reset: true });
      cloud.scrollTop = 60;
      sync(cloud);
      expect(Number(compact())).toBeGreaterThan(0);
      section.dataset.agentSurfaceMode = "puppy";
      sync(puppy, { reset: true });
      sync(cloud, { reset: true });
      vi.advanceTimersByTime(500);
      expect(compact()).toBe("0.0000");
      expect(section.hasAttribute("data-one-scrolled")).toBe(false);
      puppy.scrollTop = 120;
      sync(puppy);
      expect(compact()).toBe("1.0000");
      section.dataset.agentSurfaceMode = "one";
      sync(cloud, { reset: true });
      expect(compact()).toBe("0.6250");
    } finally {
      section.remove();
      vi.useRealTimers();
    }
  });

  it("distinguishes zero-attendee personal Calendar blocks from external-guest proposals for bare replies", async () => {
    const { isPersonalCalendarBlockProposal } = AgentChatWorkspaceModule;
    const { isBareAffirmativeReviewReply, isBareReviewReply } = await import(
      "@/lib/agent/mcp-review-typed-reply"
    );

    expect(isBareAffirmativeReviewReply("book it")).toBe(true);
    expect(isBareAffirmativeReviewReply("schedule it")).toBe(true);
    expect(isBareReviewReply("make it 3:30pm")).toBe(false);

    expect(
      isPersonalCalendarBlockProposal(
        { type: "calendar.execute_proposal", attendees: [] },
        "owner@hussh.si",
      ),
    ).toBe(true);
    expect(
      isPersonalCalendarBlockProposal(
        { type: "calendar.execute_proposal", attendees: ["owner@hussh.si"] },
        "owner@hussh.si",
      ),
    ).toBe(true);
    expect(
      isPersonalCalendarBlockProposal(
        { type: "calendar.execute_proposal", attendees: ["raj@example.com"] },
        "owner@hussh.si",
      ),
    ).toBe(false);
    expect(
      isPersonalCalendarBlockProposal(
        {
          type: "calendar.execute_proposal",
          attendees: [],
          gmailReply: { to: ["raj@example.com"], subject: "Re: Meet", body: "Confirmed" },
        },
        "owner@hussh.si",
      ),
    ).toBe(false);
  });
});
