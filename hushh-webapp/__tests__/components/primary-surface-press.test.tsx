import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { OpenChatMessage } from "@/components/connect/circles/circle-chat-message";
import { CirclePinnedBanner } from "@/components/connect/circles/circle-pinned-banner";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("primary surface presses", () => {
  it.each([
    "dashboard/one-agent-presence",
    "feed/feed-attention-view",
    "connect/circles/circle-pinned-banner",
    "profile/agent-settings-panel",
  ])("keeps native controls in %s positioned with one immediate ripple", (surface) => {
    const source = readFileSync(join(process.cwd(), "components", surface + ".tsx"), "utf8");
    const buttons = source.match(/<button\b[\s\S]*?<\/button>/g) ?? [];
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      expect(button).toMatch(/\brelative isolate touch-manipulation\b/);
      expect(button).toContain("active:enabled:duration-0");
      expect(button).toMatch(/active:(?:enabled:)?opacity-/);
      const ripples = button.match(/<MaterialRipple\b[^>]*\/>/g) ?? [];
      expect(ripples).toHaveLength(1);
      const disabled = button.split("<MaterialRipple")[0]?.match(/disabled=\{\w+\}/)?.[0];
      if (disabled) expect(ripples[0]).toContain(disabled);
    }
  });

  it.each([false, true])("acknowledges and cancels a press before activation (reduced motion %s)", (reduced) => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: reduced && query.includes("prefers-reduced-motion"),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const onJump = vi.fn();
    const onUnpin = vi.fn();
    const message: OpenChatMessage = {
      id: "pin", clientMessageId: "local", sequence: 1,
      senderUserId: "owner", senderName: "Owner", createdAt: "2026-12-01T00:00:00Z",
      hasImage: false, failed: false, content: { text: "Lunch plans" },
      ciphertext: "", iv: "",
      envelope: {
        algorithm: "ECDH-P256-AES256-GCM", recipientKeyId: "key",
        ciphertext: "", iv: "", senderEphemeralPublicKeyJwk: {},
      },
    };
    render(<CirclePinnedBanner message={message} viewerUserId="owner" onJump={onJump} onUnpin={onUnpin} />);
    const jump = screen.getByRole("button", { name: /Lunch plans/ });
    const unpin = screen.getByRole("button", { name: "Unpin message" });
    for (const control of [jump, unpin]) {
      const host = control.querySelector<HTMLElement>(".morphy-ripple-host");
      expect(host?.parentElement).toBe(control);
      expect(host).toHaveClass("overflow-hidden", "pointer-events-none");
      expect(host?.style.borderRadius).toBe("inherit");
      const layer = host?.querySelector(reduced ? "[data-ripple-flat]" : "md-ripple");
      fireEvent.pointerDown(control, { pointerId: 1, isPrimary: true, pointerType: "touch" });
      expect(layer).toHaveAttribute("data-pressed", "true");
      fireEvent.pointerCancel(control, { pointerId: 1 });
      expect(layer).not.toHaveAttribute("data-pressed");
    }
    expect(onJump).not.toHaveBeenCalled();
    expect(onUnpin).not.toHaveBeenCalled();
    fireEvent.click(jump);
    expect(onJump).toHaveBeenCalledExactlyOnceWith(message);
    expect(onUnpin).not.toHaveBeenCalled();
    fireEvent.click(unpin);
    expect(onUnpin).toHaveBeenCalledExactlyOnceWith(message.id);
  });
});
