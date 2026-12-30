/**
 * Press contract: a press is FLAT (colour or opacity plus the ripple), except
 * the Chat composer Send button's specified 0.92 press scale and the
 * mentor's exact V7.2 onboarding CTA's 0.985 press scale. Springs and
 * bounce remain disallowed, and the ripple is on by default everywhere a
 * person taps, agent chat included.
 *
 * Founder report (2026-09-28): the sign-in buttons ("Create your One", Apple,
 * Google) bounced on press, and agent chat buttons showed no ripple. Root
 * causes this file pins:
 *  - the bounce came from `press-scale` / `active:scale-*` on the core Button
 *    primitives and from the `.press-scale` utility's `transform: scale()`;
 *  - chat buttons were the stock `components/ui/button` (no ripple at all) or
 *    plain `<button>` elements (no ripple, no positioned box), and the
 *    composer's Send painted an accent ripple on an accent fill, which is
 *    invisible.
 *
 * Real pointerdown-to-ripple behaviour in Chromium and WebKit is covered by
 * e2e/press-ripple.layout.spec.ts; jsdom has no Web Animations, so this file
 * pins structure, wiring, and the reduced-motion fallback.
 */
import fs from "node:fs";
import path from "node:path";

import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { AgentFollowUpSuggestions } from "@/components/agent/agent-follow-up-suggestions";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { AppStreamSection } from "@/components/app-ui/stream-progress-panel";
import { AuthProviderButton } from "@/components/onboarding/AuthProviderButton";
import { IntroStep } from "@/components/onboarding/IntroStep";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button as StockButton } from "@/components/ui/button";
import { Button as MorphyButton } from "@hushh/morphy/ui/button";

vi.mock("@/components/onboarding/OnboardingHeroBackground", () => ({
  OnboardingHeroBackground: () => null,
}));
vi.mock("@hushh/morphy/ui/gsap", () => ({
  getGsap: vi.fn(async () => null),
}));

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

// ---------------------------------------------------------------------------
// Scanners. Each one is exercised against a known-bad snippet below so a
// scanner that silently matches nothing cannot pass the suite.
// ---------------------------------------------------------------------------

/**
 * Tailwind press scale (any variant chain ending in `active:scale-*`) and
 * motion-library tap/spring physics. Hover zooms on avatars and tiles are not
 * presses; a hover scale on a button is caught by the rendered checks below.
 */
const BOUNCE_CLASS =
  /(?:^|[\s"'`])(?:[\w-]+:)*(?:group-|peer-)?active:scale-(?:\[[^\]]+\]|[\w.]+)|\bwhileTap\b|type:\s*["']spring["']/;

function findBounceClasses(source: string): string[] {
  return source
    .split("\n")
    .filter((line) => BOUNCE_CLASS.test(line))
    .map((line) => line.trim());
}

/** Any CSS `:active` rule, or the press utility, that sets a transform. */
function findActiveTransforms(css: string, allow?: (selector: string, body: string) => boolean): string[] {
  const hits: string[] = [];
  const rule = /([^{}]+)\{([^{}]*)\}/g;
  for (const match of css.matchAll(rule)) {
    const selector = match[1].trim();
    const body = match[2];
    const isPressRule =
      /:active\b/.test(selector) || /\.press-scale\b/.test(selector);
    if (isPressRule && /\btransform\s*:(?!\s*none\b)/.test(body) && !allow?.(selector, body)) {
      hits.push(selector);
    }
  }
  return hits;
}

const SEND_SCALE_EXCEPTIONS = new Map([
  ["components/direct-messages/direct-messages-page.module.css", ".sendButton:active"],
  ["components/connect/circles/circle-chat-lane.module.css", '.composer :global([data-conversation-composer] button[type="submit"]:active)'],
]);

function isSpecifiedSendScale(file: string, selector: string, body: string): boolean {
  const transforms = [...body.matchAll(/\btransform\s*:\s*([^;]+)\s*;?/g)].map((match) => match[1]?.trim());
  return SEND_SCALE_EXCEPTIONS.get(file.replaceAll("\\", "/")) === selector && transforms.length === 1 && transforms[0] === "scale(.92)";
}

/** The supplied V7.2 artifact explicitly owns this one bounded press treatment. */
function isMentorOnboardingScale(file: string, selector: string, body: string): boolean {
  if (file.replaceAll("\\", "/") !== "components/onboarding/mentor-onboarding/onboarding.css" || selector !== ".ao-primary:active") return false;
  const transforms = [...body.matchAll(/\btransform\s*:\s*([^;]+)\s*;?/g)].map((match) => match[1]?.trim());
  return transforms.length === 1 && transforms[0] === "scale(.985)";
}

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(ROOT, dir), {
    withFileTypes: true,
  })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      out.push(...listSourceFiles(rel));
    } else if (
      /\.(tsx?|css)$/.test(entry.name) &&
      !/\.(test|spec)\.tsx?$/.test(entry.name)
    ) {
      out.push(rel);
    }
  }
  return out;
}

function rippleHosts(element: Element) {
  return Array.from(element.children).filter((child) => child.classList.contains("morphy-ripple-host"));
}

function stubMatchMedia(reduced: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: reduced && query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

beforeAll(() => {
  // jsdom cannot run Material Web's Lit element; a stub with the same
  // attach contract proves the wiring (see material-ripple.test.tsx).
  if (!customElements.get("md-ripple")) {
    customElements.define(
      "md-ripple",
      class extends HTMLElement {
        attachedTo: HTMLElement | null = null;
        disabled = false;
        attach(control: HTMLElement) {
          this.attachedTo = control;
        }
        detach() {
          this.attachedTo = null;
        }
      },
    );
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
});

describe("scanners (negative controls)", () => {
  it("flag a press scale and spring physics, not a resting scale", () => {
    expect(
      findBounceClasses(
        [
          'className="press-scale active:scale-[0.97]"',
          'className="motion-reduce:active:scale-100 rounded-full"',
          "cn('group-active:scale-95')",
          "<motion.button whileTap={{ scale: 0.9 }} />",
          "transition={{ type: 'spring' }}",
        ].join("\n"),
      ),
    ).toHaveLength(5);
    expect(findBounceClasses('className="scale-100 rotate-180"')).toEqual([]);
  });

  it("flag an :active or press-utility transform, and allow flat ones", () => {
    expect(
      findActiveTransforms(
        ".a:active { transform: scale(0.97); }\n.press-scale:active:not(:disabled) { transform: scale(var(--x)); }",
      ),
    ).toEqual([".a:active", ".press-scale:active:not(:disabled)"]);
    expect(
      findActiveTransforms(
        ".a:active { opacity: 0.8; }\n.press-scale { transform: none; }",
      ),
    ).toEqual([]);
    expect(isSpecifiedSendScale("components/direct-messages/direct-messages-page.module.css", ".sendButton:active", "transform: scale(.92); ")).toBe(true);
    expect(isSpecifiedSendScale("components/direct-messages/direct-messages-page.module.css", ".sendButton:active", "transform: scale(.97); ")).toBe(false);
    expect(isSpecifiedSendScale("components/direct-messages/direct-messages-page.module.css", ".other:active", "transform: scale(.92); ")).toBe(false);
    expect(isSpecifiedSendScale("components\\direct-messages\\direct-messages-page.module.css", ".sendButton:active", "transform: scale(.92); ")).toBe(true);
    expect(isMentorOnboardingScale("components/onboarding/mentor-onboarding/onboarding.css", ".ao-primary:active", "transform: scale(.985);")).toBe(true);
    expect(isMentorOnboardingScale("components/onboarding/mentor-onboarding/onboarding.css", ".ao-primary:active", "transform: scale(.9);")).toBe(false);
    expect(isMentorOnboardingScale("components/other.css", ".ao-primary:active", "transform: scale(.985);")).toBe(false);
  });
});

describe("no bounce", () => {
  it("keeps press scale and springs out of every app source", () => {
    const offenders = ["app", "components", "lib", "packages"]
      .flatMap(listSourceFiles)
      .filter((file) => file.endsWith(".ts") || file.endsWith(".tsx"))
      .flatMap((file) =>
        findBounceClasses(read(file)).map((line) => `${file}: ${line}`),
      );
    expect(offenders).toEqual([]);
  });

  it("keeps active transforms limited to the specified Chat and mentor onboarding controls", () => {
    const offenders = ["app", "components", "lib", "packages"]
      .flatMap(listSourceFiles)
      .filter((file) => file.endsWith(".css"))
      .flatMap((file) =>
        findActiveTransforms(read(file), (selector, body) => isSpecifiedSendScale(file, selector, body) || isMentorOnboardingScale(file, selector, body))
          .map((sel) => `${file}: ${sel}`),
      );
    expect(offenders).toEqual([]);
  });

  it("renders both core Buttons without a press-scale or scale class", () => {
    render(
      <>
        <StockButton>Stock</StockButton>
        <MorphyButton>Morphy</MorphyButton>
      </>,
    );
    for (const name of ["Stock", "Morphy"]) {
      const button = screen.getByRole("button", { name });
      expect(button.className).not.toMatch(/press-scale|scale-|transform/);
    }
  });
});

describe("ripple on by default", () => {
  function expectAttachedRipple(control: HTMLElement) {
    expect(control).toHaveClass("relative", "overflow-hidden");
    expect(rippleHosts(control)).toHaveLength(1);
    const ripple = control.querySelector<HTMLElement & { attachedTo: HTMLElement }>("md-ripple");
    expect(ripple?.attachedTo).toBe(control);
  }

  it("keeps a single Button ripple on each confirmation action", () => {
    render(
      <AlertDialog defaultOpen>
        <AlertDialogContent>
          <AlertDialogTitle>Remove card?</AlertDialogTitle>
          <AlertDialogDescription>This removes the saved card.</AlertDialogDescription>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled>Remove</AlertDialogAction>
        </AlertDialogContent>
      </AlertDialog>,
    );
    const remove = screen.getByRole("button", { name: "Remove" });
    expectAttachedRipple(remove);
    expectAttachedRipple(screen.getByRole("button", { name: "Cancel" }));
    expect(remove).toBeDisabled();
    expect(remove.querySelector("md-ripple")).toHaveProperty("disabled", true);
  });

  it("attaches one ripple to plain menu rows, links and slotted Buttons", () => {
    render(
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger>More</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Copy</DropdownMenuItem>
          <DropdownMenuItem asChild><a href="/one">Open One</a></DropdownMenuItem>
          <DropdownMenuItem asChild><StockButton>Share</StockButton></DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    for (const name of ["Copy", "Open One", "Share"]) {
      expectAttachedRipple(screen.getByRole("menuitem", { name }));
    }
    expect(screen.getByRole("menuitem", { name: "Open One" })).toHaveAttribute("href", "/one");
  });

  it("attaches feedback to the select row outside the projected value", async () => {
    render(
      <Select defaultOpen defaultValue="private" preferMorphyPopover>
        <SelectTrigger><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="private">Private</SelectItem>
          <SelectItem value="shared">Shared</SelectItem>
        </SelectContent>
      </Select>,
    );
    expectAttachedRipple(await screen.findByRole("option", { name: "Private" }));
    expectAttachedRipple(screen.getByRole("option", { name: "Shared" }));
    const value = document.querySelector('[data-slot="select-value"]');
    expect(value).toHaveTextContent("Private");
    expect(value?.querySelector(".morphy-ripple-host")).toBeNull();
  });

  it("gives the stock Button one ripple, attached to the button itself", async () => {
    render(<StockButton>Continue</StockButton>);
    const button = screen.getByRole("button", { name: "Continue" });
    expect(rippleHosts(button)).toHaveLength(1);
    expect(button.className).toMatch(/(^|\s)relative(\s|$)/);
    await waitFor(() => {
      const ripple = button.querySelector("md-ripple") as
        | (HTMLElement & { attachedTo: HTMLElement | null })
        | null;
      expect(ripple?.attachedTo).toBe(button);
    });
  });

  it("paints no second layer when a caller owns the ripple", () => {
    render(
      <>
        <StockButton showRipple={false}>Plain</StockButton>
        <MorphyButton>Morphy</MorphyButton>
      </>,
    );
    expect(
      rippleHosts(screen.getByRole("button", { name: "Plain" })),
    ).toHaveLength(0);
    // The Morphy Button wraps the stock one; exactly one ripple, not two.
    expect(
      rippleHosts(screen.getByRole("button", { name: "Morphy" })),
    ).toHaveLength(1);
  });

  it("carries the ripple through asChild without breaking the single child", () => {
    render(
      <StockButton asChild>
        <a href="/one">Open One</a>
      </StockButton>,
    );
    const link = screen.getByRole("link", { name: "Open One" });
    expect(rippleHosts(link)).toHaveLength(1);
  });
});

describe("reduced motion", () => {
  it("hydrates the server button before applying the browser motion preference", async () => {
    stubMatchMedia(false);
    const container = document.createElement("div");
    const view = <StockButton>Continue</StockButton>;
    container.innerHTML = renderToString(view);
    const button = container.querySelector("button");
    expect(button?.querySelector('[data-ripple-mode="material"]')).not.toBeNull();

    stubMatchMedia(true);
    const onRecoverableError = vi.fn();
    const root = await act(async () => hydrateRoot(container, view, { onRecoverableError }));
    try {
      expect(onRecoverableError).not.toHaveBeenCalled();
      expect(container.querySelector("button")).toBe(button);
      expect(button?.querySelector("[data-ripple-flat]")).not.toBeNull();
      expect(button?.querySelector("md-ripple")).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("swaps the growing ripple for an opacity-only press layer", async () => {
    stubMatchMedia(true);
    render(<StockButton>Reduced</StockButton>);
    const button = screen.getByRole("button", { name: "Reduced" });
    const host = await waitFor(() => {
      const found = button.querySelector<HTMLElement>(
        '.morphy-ripple-host[data-ripple-mode="flat"]',
      );
      expect(found).not.toBeNull();
      return found!;
    });
    expect(host.querySelector("md-ripple")).toBeNull();
    const layer = host.querySelector<HTMLElement>("[data-ripple-flat]")!;
    expect(layer.style.transform).toBe("");
    expect(layer.style.transition).toMatch(/^opacity \d+ms/);
    expect(layer.style.opacity).toBe("0");

    fireEvent.pointerDown(button, { isPrimary: true, button: 0, pointerType: "mouse" });
    expect(layer).toHaveAttribute("data-pressed", "true");
    // jsdom cannot parse var() in an inline opacity; the resolved pressed
    // opacity is asserted in a real engine by e2e/press-ripple.layout.spec.ts.
    expect(layer.style.opacity).not.toBe("0");

    fireEvent.pointerUp(button, { isPrimary: true, pointerType: "mouse" });
    expect(layer).not.toHaveAttribute("data-pressed");
    expect(layer.style.opacity).toBe("0");
  });

  it("keeps the Material ripple, not the flat layer, when motion is allowed", async () => {
    stubMatchMedia(false);
    render(<StockButton>Full</StockButton>);
    const button = screen.getByRole("button", { name: "Full" });
    await waitFor(() => {
      expect(button.querySelector("md-ripple")).not.toBeNull();
    });
    expect(button.querySelector("[data-ripple-flat]")).toBeNull();
    expect(
      button.querySelector(".morphy-ripple-host")?.getAttribute("data-ripple-mode"),
    ).toBe("material");
  });
});

describe("named buttons from the founder report", () => {
  it("keeps bespoke onboarding keyboard keys flat without press scale or bounce", () => {
    render(<IntroStep onLogin={vi.fn()} />);
    const welcome = screen.getByRole("link", { name: "Create your One", exact: true });
    // Explicit handoff exception: the Ink & Gold onboarding flow renders bespoke
    // 3D curved SVG keycaps (flat translate press, no scale/bounce, no rectangular Material ripple).
    expect(welcome.className).not.toMatch(/press-scale|scale-/);
    fireEvent.click(welcome);
    expect(screen.getByRole("link", { name: "Skip", exact: true }).className).not.toMatch(/press-scale|scale-/);
    fireEvent.click(screen.getByRole("link", { name: "Screen 4 of 4" }));
    const cta = screen.getByRole("link", { name: "Get started", exact: true });
    expect(cta.className).not.toMatch(/press-scale|scale-/);
  });

  it("renders Ink & Gold sign-in controls flat and keeps AuthProviderButton rippled", () => {
    const authStep = read("components/onboarding/AuthStep.tsx");
    const loginPhone = read(
      "components/one-ui/screens/onboarding/Flow1Login/Flow1LoginPhone.jsx",
    );
    const loginDesktop = read(
      "components/one-ui/screens/onboarding/Flow1Login/Flow1LoginDesktop.jsx",
    );
    const loginPhoneCss = read(
      "components/one-ui/screens/onboarding/Flow1Login/phone.css",
    );
    const loginDesktopCss = read(
      "components/one-ui/screens/onboarding/Flow1Login/desktop.css",
    );
    // Explicit Ink & Gold handoff exception: Flow1Login renders tactile keycaps
    // without press scale or bounce; reviewer/secondary callers stay on AuthProviderButton.
    expect(authStep).toContain('name="Flow1Login"');
    expect(findBounceClasses(authStep)).toEqual([]);
    expect(findBounceClasses(loginPhone)).toEqual([]);
    expect(findBounceClasses(loginDesktop)).toEqual([]);
    expect(loginPhoneCss).not.toMatch(/press-scale|scale\(/);
    expect(loginDesktopCss).not.toMatch(/press-scale|scale\(/);
    expect(read("components/onboarding/AuthProviderButton.tsx")).toContain(
      'from "@hushh/morphy/ui/button"',
    );

    render(
      <>
        <AuthProviderButton label="Continue with Apple" icon={null} />
        <AuthProviderButton label="Continue with Google" icon={null} />
      </>,
    );
    for (const name of ["Continue with Apple", "Continue with Google"]) {
      const button = screen.getByRole("button", { name });
      expect(rippleHosts(button)).toHaveLength(1);
      expect(button.className).not.toMatch(/press-scale|scale-/);
    }
  });
});

describe("agent chat", () => {
  it("gives every follow-up chip its own positioned, clipped ripple", async () => {
    render(
      <AgentFollowUpSuggestions
        suggestions={["Show my week", "Draft a reply"]}
        onSelect={vi.fn()}
      />,
    );
    const chips = screen
      .getByTestId("agent-follow-up-suggestions")
      .querySelectorAll("button");
    expect(chips).toHaveLength(2);
    for (const chip of chips) {
      // The ripple host is absolute inset-0: without `relative` it would
      // size itself to some ancestor, and without a clip it would spill.
      expect(chip.className).toMatch(/(^|\s)relative(\s|$)/);
      expect(chip.className).toMatch(/(^|\s)overflow-hidden(\s|$)/);
      expect(rippleHosts(chip)).toHaveLength(1);
    }
    await waitFor(() => {
      const ripple = chips[0].querySelector("md-ripple") as
        | (HTMLElement & { attachedTo: HTMLElement | null })
        | null;
      expect(ripple?.attachedTo).toBe(chips[0]);
    });
  });

  it("tints the Send ripple with the label colour so it shows on the accent fill", () => {
    render(
      <>
        <ShellActionSurface type="submit" rippleEffect="fill" aria-label="Send message" />
        <ShellActionSurface aria-label="Glass control" />
      </>,
    );
    const send = screen.getByRole("button", { name: "Send message" });
    const sendHost = send.querySelector<HTMLElement>(".morphy-ripple-host")!;
    expect(sendHost.style.getPropertyValue("--md-ripple-pressed-color")).toBe(
      "currentColor",
    );
    // Negative control: the glass default is accent-coloured, which is what
    // vanished on Send's accent fill.
    const glassHost = screen
      .getByRole("button", { name: "Glass control" })
      .querySelector<HTMLElement>(".morphy-ripple-host")!;
    expect(glassHost.style.getPropertyValue("--md-ripple-pressed-color")).toBe(
      "var(--app-accent)",
    );
    expect(send.className).not.toMatch(/scale-/);

    const workspace = read("components/agent/agent-chat-workspace.tsx");
    // Inspect one opening tag. Wrapper styling may sit between attributes.
    const submit = workspace.match(/<ShellActionSurface\b[^>]*data-agent-composer-action=\{composerShowsStop \? "stop" : "send"\}[^>]*>/)?.[0];
    expect(submit).toContain('type={composerShowsStop ? "button" : "submit"}');
    expect(submit).toContain('rippleEffect="fill"');
    expect(submit).toContain('aria-label={composerShowsStop ? "Stop One" : "Send message"}');
    const unavailable = read("app/globals.css").split("}").find(rule =>
      rule.includes('[data-agent-composer-primary="true"][aria-disabled="true"]::before'));
    expect(unavailable).toContain("background: var(--app-quaternary-fill");
    expect(unavailable).toContain("box-shadow: none");
  });

  it("wires the ripple into the chat's message actions and Activity trigger", async () => {
    const bubble = read("components/agent/workspace/agent-bubble.tsx");
    for (const owner of [bubble, read("components/agent/puppy-chat-message.tsx")]) {
      expect(owner).toContain("<ChatCopyButton");
    }
    const workspace = [
      read("components/agent/agent-chat-workspace.tsx"),
      bubble,
      read("components/agent/chat-copy-button.tsx"),
    ].join("\n");
    for (const label of [
      "Copy response",
      "Like response",
      "Dislike response",
      '"Try again"',
    ]) {
      const at = workspace.indexOf(label);
      expect(at, label).toBeGreaterThan(-1);
      const close = workspace.indexOf("</button>", at);
      expect(workspace.slice(at, close), label).toContain("<MaterialRipple");
    }
    // The control can compose classes with cn(). Prove its rendered ripple
    // ownership for both appearances instead of requiring literal JSX syntax.
    for (const appearance of ["surface", "plain"] as const) {
      const view = render(<AppStreamSection title="Activity" items={[]} defaultOpen={false} appearance={appearance} />);
      const trigger = screen.getByRole("button", { name: "Activity" });
      expect(trigger).toHaveClass("relative");
      expect(rippleHosts(trigger)).toHaveLength(1);
      await waitFor(() => {
        const ripple = trigger.querySelector("md-ripple") as (HTMLElement & { attachedTo: HTMLElement | null }) | null;
        expect(ripple?.attachedTo).toBe(trigger);
      });
      view.unmount();
    }
  });
});
