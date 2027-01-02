import { Capacitor } from "@capacitor/core";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { IntroStep } from "@/components/onboarding/IntroStep";
import { resolveLocalOnboardingHandler } from "@/lib/agent/local-onboarding-actions";
import { getVoiceSurfaceMetadata } from "@/lib/finance/actions/voice-surface-metadata";
import { unwindBackLayer } from "@/lib/navigation/back-layers";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
  document.body.innerHTML = "";
});

function enterStories() {
  fireEvent.click(screen.getByRole("link", { name: "Create your One", exact: true }));
  expect(screen.getByTestId("guest-preview")).toHaveAttribute("data-preview-step", "2");
}

describe("IntroStep", () => {
  it("preserves the welcome and hands the four mentor stories to sign-in", async () => {
    const onLogin = vi.fn();
    render(<IntroStep onLogin={onLogin} />);
    expect(screen.getByTestId("guest-preview")).toHaveAttribute("data-preview-step", "1");
    expect(screen.getByRole("heading", { name: "Your private AI agent for everyday life." })).toBeInTheDocument();
    const intro = document.querySelector("[data-agent-one-intro][data-motion]");
    expect(intro).not.toBeNull();
    expect(intro?.querySelectorAll("img").length).toBeGreaterThan(0);
    expect(screen.getByRole("img", { name: "One" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: /holding a finger to its lips/ })).toBeInTheDocument();
    enterStories();
    const titles = [
      /One plans\s*your day\./,
      /One finds\s*your files\./,
      /One keeps\s*you in touch\./,
      /One always\s*asks you first\./,
    ];
    for (const [index, title] of titles.entries()) {
      expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
      expect(screen.getByTestId("guest-preview")).toHaveAttribute("data-preview-step", String(index + 2));
      expect(onLogin).not.toHaveBeenCalled();
      if (index < titles.length - 1) fireEvent.click(screen.getByRole("link", { name: "Next", exact: true }));
    }
    fireEvent.keyDown(screen.getByRole("region", { name: "Meet Agent One" }), { key: "ArrowLeft" });
    expect(screen.getByRole("heading", { name: titles[2] })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("region", { name: "Meet Agent One" }), { key: "ArrowRight" });
    expect(screen.getByRole("heading", { name: titles[3] })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: "Screen 1 of 4" }));
    expect(screen.getByRole("heading", { name: titles[0] })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Screen 1 of 4" })).toHaveAttribute("aria-current", "step");
    fireEvent.click(screen.getByRole("link", { name: "Screen 4 of 4" }));
    expect(onLogin).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("link", { name: "Get started", exact: true }));
    await waitFor(() => expect(onLogin).toHaveBeenCalledOnce(), { timeout: 3000 });
  });

  it("keeps reduced-motion stories static while allowing navigation and releases timers", () => {
    vi.useFakeTimers();
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      ...media,
      media: query,
      matches: query === "(prefers-reduced-motion: reduce)",
    })));
    const onLogin = vi.fn();
    const view = render(<IntroStep onLogin={onLogin} />);
    expect(document.querySelector('[data-motion="off"]')).not.toBeNull();
    enterStories();
    act(() => vi.advanceTimersByTime(20_000));
    expect(screen.getByRole("heading", { name: /One plans\s*your day\./ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: "Screen 3 of 4" }));
    act(() => vi.advanceTimersByTime(20_000));
    expect(screen.getByRole("heading", { name: /One keeps\s*you in touch\./ })).toBeInTheDocument();
    expect(onLogin).not.toHaveBeenCalled();
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("honors the explicit Skip action from the first story", async () => {
    const onLogin = vi.fn();
    const href = "/login?redirect=%2F%3Finvite%3Done";
    render(<IntroStep loginHref={href} onLogin={onLogin} />);
    enterStories();
    const skip = screen.getByRole("link", { name: "Skip", exact: true });
    expect(skip).toHaveAttribute("href", href);
    fireEvent.click(skip);
    await waitFor(() => expect(onLogin).toHaveBeenCalledOnce());
  });

  it("lets Skip interrupt the last ride without opening login twice", () => {
    vi.useFakeTimers();
    const onLogin = vi.fn();
    const restore = Element.prototype.getAnimations;
    Element.prototype.getAnimations = () => [];
    const view = render(<IntroStep onLogin={onLogin} />);
    try {
      enterStories();
      fireEvent.click(screen.getByRole("link", { name: "Screen 4 of 4" }));
      const start = screen.getByRole("link", { name: "Get started", exact: true });
      fireEvent.click(start);
      fireEvent.click(start);
      expect(onLogin).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("link", { name: "Skip", exact: true }));
      expect(onLogin).toHaveBeenCalledOnce();
      act(() => vi.advanceTimersByTime(3000));
      expect(onLogin).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
      if (restore) Element.prototype.getAnimations = restore;
      else Reflect.deleteProperty(Element.prototype, "getAnimations");
    }
  });

  it("opens the first story from the splash link in a new tab and returns to the keys on Back", () => {
    const onLogin = vi.fn();
    const splash = render(<IntroStep onLogin={onLogin} />);
    const create = screen.getByRole("link", { name: "Create your One", exact: true });
    const href = create.getAttribute("href")!;
    splash.unmount();

    const original = location.href;
    try {
      window.history.replaceState(null, "", href);
      const tab = render(<IntroStep onLogin={onLogin} />);
      expect(screen.getByTestId("guest-preview")).toHaveAttribute("data-preview-step", "2");
      act(() => expect(unwindBackLayer("/")).toBe(true));
      expect(screen.getByRole("link", { name: "Create your One" })).toBeVisible();
      expect(onLogin).not.toHaveBeenCalled();
      tab.unmount();
    } finally {
      window.history.replaceState(null, "", original);
    }
  });

  it("restores a jumped-to story on reload and updates the voice guard on Back", async () => {
    const onLogin = vi.fn();
    const first = render(<IntroStep onLogin={onLogin} />);
    enterStories();
    const jump = screen.getByRole("link", { name: "Screen 4 of 4" });
    fireEvent.click(jump);
    expect(location.hash).toBe(jump.getAttribute("href"));
    first.unmount();
    render(<IntroStep onLogin={onLogin} />);
    expect(screen.getByRole("link", { name: "Get started" })).toBeVisible();
    fireEvent.click(screen.getByRole("link", { name: "Back" }));
    expect(await resolveLocalOnboardingHandler("onboarding.claim_one")?.({})).toMatchObject({ status: "blocked" });
    expect(onLogin).not.toHaveBeenCalled();
  });

  it("unwinds native Back through the stories and welcome, then releases its layer", () => {
    const onLogin = vi.fn();
    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    const view = render(<IntroStep onLogin={onLogin} />);
    expect(unwindBackLayer("/")).toBe(false);
    enterStories();
    fireEvent.click(screen.getByRole("link", { name: "Next", exact: true }));
    act(() => expect(unwindBackLayer("/")).toBe(true));
    expect(screen.getByRole("heading", { name: /One plans\s*your day\./ })).toBeInTheDocument();
    act(() => expect(unwindBackLayer("/")).toBe(true));
    expect(screen.getByTestId("guest-preview")).toHaveAttribute("data-preview-step", "1");
    expect(unwindBackLayer("/")).toBe(false);
    expect(onLogin).not.toHaveBeenCalled();
    enterStories();
    view.unmount();
    expect(unwindBackLayer("/")).toBe(false);
  });

  it("keeps voice sign-in guarded until the final story and releases its handler on leave", async () => {
    const onLogin = vi.fn();
    const view = render(<IntroStep onLogin={onLogin} />);
    await waitFor(() => {
      expect(getVoiceSurfaceMetadata()).toMatchObject({
        screenId: "one_intro",
        actions: [expect.objectContaining({ actionId: "onboarding.claim_one" })],
        controls: [expect.objectContaining({ id: "onboarding_claim_one" })],
      });
      expect(resolveLocalOnboardingHandler("onboarding.claim_one")).not.toBeNull();
    });
    expect(await resolveLocalOnboardingHandler("onboarding.claim_one")?.({})).toMatchObject({ status: "blocked" });
    enterStories();
    expect(await resolveLocalOnboardingHandler("onboarding.claim_one")?.({})).toMatchObject({ status: "blocked" });
    expect(onLogin).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("link", { name: "Screen 4 of 4" }));
    expect(screen.getByRole("link", { name: "Get started", exact: true })).toHaveAttribute("data-voice-control-id", "onboarding_claim_one");
    expect(await resolveLocalOnboardingHandler("onboarding.claim_one")?.({})).toEqual({
      status: "started",
      summary: "Opening sign-in.",
      routeAfter: "/login",
      screenAfter: "login",
    });
    expect(onLogin).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("link", { name: "Back" }));
    expect(await resolveLocalOnboardingHandler("onboarding.claim_one")?.({})).toMatchObject({ status: "blocked" });
    expect(onLogin).toHaveBeenCalledOnce();
    view.unmount();
    expect(resolveLocalOnboardingHandler("onboarding.claim_one")).toBeNull();
  });

  it("keeps the public Research, Blog, and Developers destinations", () => {
    render(<IntroStep onLogin={vi.fn()} />);
    expect(screen.getByRole("navigation", { name: "Explore One" }).querySelectorAll("a")).toHaveLength(3);
    expect(screen.getByRole("link", { name: "Research" })).toHaveAttribute("href", "/research");
    expect(screen.getByRole("link", { name: "Blog" })).toHaveAttribute("href", "/blog");
    expect(screen.getByRole("link", { name: "Developers" })).toHaveAttribute("href", "/developers");
  });
});
