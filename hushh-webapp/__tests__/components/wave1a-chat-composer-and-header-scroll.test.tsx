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

  it("expands One's header character smoothly from 1 -> 0 when scrolling up 96px mid-thread (1200 -> 1104)", () => {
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

    // Scroll up 48px mid-thread (1200 -> 1152): character is half-expanded (0.5000).
    scroller.scrollTop = 1152;
    syncHeaderScrollCompaction!(scroller);
    expect(section.style.getPropertyValue("--one-header-compact")).toBe("0.5000");
    expect(section.getAttribute("data-one-scrolled")).toBe("true");

    // Scroll up another 48px (1152 -> 1104): character is fully expanded (0.0000) while top mask stays active.
    scroller.scrollTop = 1104;
    syncHeaderScrollCompaction!(scroller);
    expect(section.style.getPropertyValue("--one-header-compact")).toBe("0.0000");
    expect(section.getAttribute("data-one-scrolled")).toBe("true");

    // Scroll back down 96px (1104 -> 1200): character compacts smoothly back to 1.0000.
    scroller.scrollTop = 1200;
    syncHeaderScrollCompaction!(scroller);
    expect(section.style.getPropertyValue("--one-header-compact")).toBe("1.0000");
  });

  it("publishes the same frame to the header veil and its identity child", () => {
    const section = document.createElement("section");
    section.dataset.oneChatSplitSection = "true";
    const header = document.createElement("header");
    header.className = "agent-chat-header";
    const identity = document.createElement("div");
    identity.dataset.agentChatHeaderRegion = "identity";
    header.append(identity);
    const scroller = document.createElement("div");
    section.append(header, scroller);
    document.body.appendChild(section);
    try {
      for (const [scrollTop, expected] of [[1200, "1.0000"], [1152, "0.5000"], [1104, "0.0000"]] as const) {
        AgentChatWorkspaceModule.syncHeaderScrollCompaction(scroller, { scrollTop });
        expect(header.style.getPropertyValue("--one-header-compact")).toBe(expected);
        expect(identity.style.getPropertyValue("--one-header-compact")).toBe(expected);
        expect(section.style.getPropertyValue("--one-header-compact")).toBe("");
      }
      expect(section.dataset.oneScrolled).toBe("true");
    } finally {
      section.remove();
    }
  });

  it("holds the header when earlier messages push the position down mid scroll", () => {
    const section = document.createElement("section");
    section.dataset.oneChatSplitSection = "true";
    const scroller = document.createElement("div");
    section.append(scroller);
    document.body.appendChild(section);
    try {
      const compact = () => section.style.getPropertyValue("--one-header-compact");
      const sync = AgentChatWorkspaceModule.syncHeaderScrollCompaction;
      sync(scroller, { reset: true, scrollTop: 400 });
      sync(scroller, { scrollTop: 120 });
      expect(compact()).toBe("0.0000");
      sync(scroller, { scrollTop: 3100, layoutShift: true });
      expect(compact()).toBe("0.0000");
      // The next real gesture measures from the new position.
      sync(scroller, { scrollTop: 3148 });
      expect(compact()).toBe("0.5000");
    } finally {
      section.remove();
    }
  });

  it("keeps the draft header on ID assignment but measures a history switch", () => {
    const section = document.createElement("section");
    section.dataset.oneChatSplitSection = "true";
    const scroller = document.createElement("div");
    section.append(scroller);
    document.body.append(section);
    const sync = AgentChatWorkspaceModule.syncHeaderScrollCompaction;
    try {
      sync(scroller, { reset: true, scrollTop: 48 });
      const read = vi.fn(() => 0);
      for (const key of ["scrollTop", "clientHeight", "scrollHeight"]) {
        Object.defineProperty(scroller, key, { get: read });
      }
      sync(scroller, { reset: "preserve" });
      expect.soft(read).not.toHaveBeenCalled();
      expect.soft(section.style.getPropertyValue("--one-header-compact")).toBe("0.5000");
      sync(scroller, { reset: true });
      expect(section.style.getPropertyValue("--one-header-compact")).toBe("0.0000");
    } finally {
      section.remove();
    }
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
