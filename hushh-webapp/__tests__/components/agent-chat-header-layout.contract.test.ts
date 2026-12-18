import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";
import { CHAT_MODEL_PICKER_CLASSNAME } from "@/components/agent/chat-message-styles";

/**
 * The agent chat header's layout contract: the One | Puppy toggle can never
 * overlap a sibling, by construction rather than by a width that happens to
 * fit.
 *
 * Measured on localhost before this contract (reviewer session, 390px, both
 * themes, One and Puppy): the actions cluster was 281px because a fixed-width
 * slot was reserved for the model picker; the history button, brand tile and
 * title shared one unclipped group that flex squeezed to 65px against an 84px
 * minimum, so the brand tile painted under the toggle and the agent's name
 * collapsed to zero width. At 768px and 1440px the same slot left ~70px of
 * dead space beside the toggle, empty on the Puppy surface.
 *
 * jsdom has no layout engine, so this pins the structure that makes the
 * overlap impossible; the live widths are verified in a real browser.
 */

const root = process.cwd();
const workspace = fs.readFileSync(
  path.join(root, "components/agent/agent-chat-workspace.tsx"),
  "utf8",
);

function headerBlock(): string {
  const start = workspace.indexOf('"agent-chat-header ');
  expect(start).toBeGreaterThan(0);
  const end = workspace.indexOf("Both transcripts are HIDDEN", start);
  expect(end).toBeGreaterThan(start);
  return workspace.slice(start, end);
}

function openingTag(block: string, marker: string): string {
  const at = block.indexOf(marker);
  expect(at, `${marker} is in the header`).toBeGreaterThan(0);
  const tagStart = block.lastIndexOf("<", at);
  const tagEnd = block.indexOf(">", at);
  return block.slice(tagStart, tagEnd + 1);
}

describe("agent chat header layout", () => {
  it("gives way only in a clipped identity region, never under a control", () => {
    const header = headerBlock();
    const identity = openingTag(header, 'data-agent-chat-header-region="identity"');
    expect(identity).toContain("min-w-0");
    expect(identity).toContain("flex-1");
    // Horizontal clip: what does not fit is cut at the region's own edge and
    // truncates. `overflow-x-clip` (not `hidden`) leaves vertical overflow visible.
    expect(identity).toContain("overflow-x-clip");
    // The history control sits outside the region that gives way, so the
    // clip can never take it.
    expect(header.indexOf("ref={historyDrawerFallbackRef}")).toBeLessThan(
      header.indexOf('data-agent-chat-header-region="identity"'),
    );
  });

  it("keeps the toggle in flow, anchored beside the profile button", () => {
    const header = headerBlock();
    const picker = header.indexOf('data-testid="agent-chat-model-picker"');
    const toggle = header.indexOf('ariaLabel="Where your agent runs"');
    const profile = header.indexOf('data-testid="profile-open-button"');
    expect(picker).toBeGreaterThan(0);
    expect(toggle).toBeGreaterThan(0);
    // Order is the anti-jump guarantee: the One-only picker comes and goes on
    // the far side of the toggle, so the toggle never moves under a thumb.
    expect(picker).toBeLessThan(toggle);
    expect(toggle).toBeLessThan(profile);
    // No reserved fixed-width slot for the picker; its cap lives on the
    // trigger itself so a long model name still truncates.
    expect(header).not.toMatch(/<span className="flex w-\[[\d.]+rem\] shrink-0/);
    expect(openingTag(header, 'data-testid="agent-chat-model-picker"')).toContain("CHAT_MODEL_PICKER_CLASSNAME");
    expect(CHAT_MODEL_PICKER_CLASSNAME).toContain("max-w-[7.5rem]");
    expect(header.indexOf("data-puppy-inline-picker")).toBeGreaterThan(0);
    expect(header.indexOf("data-puppy-inline-picker")).toBeLessThan(toggle);
    // In flow: never absolutely or fixed positioned over the header.
    const toggleTag = header.slice(
      header.lastIndexOf("<SegmentedControl", toggle),
      header.indexOf("/>", toggle),
    );
    expect(toggleTag).not.toMatch(/\b(absolute|fixed)\b/);
    expect(toggleTag).toContain('size="sm"');
  });

  it("shows One and Puppy names with accessible runtime descriptions", () => {
    const header = headerBlock();
    const toggle = header.indexOf('ariaLabel="Where your agent runs"');
    const toggleTag = header.slice(
      header.lastIndexOf("<SegmentedControl", toggle),
      header.indexOf("/>", toggle),
    );
    expect(toggleTag).toContain('iconClassName="hidden"');
    expect(toggleTag).toContain('labelClassName=""');
    expect(toggleTag).toContain('label: "One"');
    expect(toggleTag).toContain('label: "Puppy"');
    expect(toggleTag).toContain("icon: Cloud");
    expect(toggleTag).toContain("icon: Laptop");
    expect(toggleTag.match(/accessibleLabel:/g)).toHaveLength(2);
    expect(toggleTag).toContain('accessibleLabel: "One, your cloud agent"');
    expect(toggleTag).toContain('accessibleLabel: "Puppy One, on your linked computer"');
    expect(workspace).not.toContain("One: cloud · Puppy: your linked computer");
    // Keep the mark visible at phone widths and allow the text slot to absorb
    // pressure before it can overlap the trailing controls.
    expect(openingTag(header, "data-agent-chat-brand-tile")).toContain(
      "h-11 w-11 shrink-0 place-items-center",
    );
    expect(openingTag(header, "data-agent-chat-brand-tile")).not.toContain(
      "max-sm:hidden",
    );
  });

  it("shares portrait sizing between agents and preserves native compact sizing", () => {
    const header = headerBlock();
    expect(header).toContain("<OnePresenceAvatar");
    expect(header).toContain(
      'className="size-[var(--one-header-artwork-size,32px)] shrink-0"',
    );
    // The handler contains an arrow, so the first `>` is not the tag boundary.
    const trigger = header.match(/<ShellActionSurface\b[\s\S]*?<\/ShellActionSurface>/g)
      ?.find(surface => surface.includes("data-agent-chat-one-profile-trigger"));
    expect(trigger).toBeDefined();
    expect(trigger).toContain("<ShellActionSurface");
    expect(trigger).toContain('variant="icon"');
    expect(trigger).toContain("ripple={false}");
    expect(trigger?.match(/className="([^"]*)"/)?.[1].split(/\s+/)).toContain("!size-[var(--one-header-artwork-size,44px)]");
    expect(workspace).toContain('data-one-centered-header={!customNativePresentationEnabled() ? "true" : undefined}');
    expect(header).not.toContain("🤫");
  });

  it("binds the History renderer to the active Chat owner, not merely an unlocked vault", () => {
    const history = headerBlock().match(/<NativeHistoryOpener[\s\S]*?\/>/)?.[0];
    expect(history).toContain("eligible={isCanonicalChatRoute && hasChatAccess && isVaultUnlocked}");
  });

  it("keeps the Character drawer open when toggling Cloud (One) and Local (Puppy) and eliminates floating composer banners", () => {
    const header = headerBlock();
    const drawerSurfaceStart = header.indexOf('data-testid="character-surface-control"');
    expect(drawerSurfaceStart).toBeGreaterThan(0);
    const drawerSurfaceEnd = header.indexOf("modelControl=", drawerSurfaceStart);
    expect(drawerSurfaceEnd).toBeGreaterThan(drawerSurfaceStart);
    const drawerSurfaceBlock = header.slice(drawerSurfaceStart, drawerSurfaceEnd);
    expect(drawerSurfaceBlock).toContain("enterPuppySurface()");
    expect(drawerSurfaceBlock).toContain("setAgentSurface(surface)");
    expect(drawerSurfaceBlock).not.toContain("setIsOneProfileOpen(false)");

    expect(workspace).not.toContain('data-testid="browser-composer-review-bar"');
    expect(workspace).not.toContain('data-testid="agent-chat-voice-unavailable-banner"');
    expect(workspace).not.toContain('data-testid="agent-web-update-banner"');
  });

  it("gives the native compact header the same identity pill as the centered web header", () => {
    // Native custom presentation omits data-one-centered-header, so a pill
    // keyed only on it rendered on iOS as a 0-radius, 0-padding box with the
    // transcript readable behind it and a rectangular online edge.
    const css = fs.readFileSync(path.join(root, "app/globals.css"), "utf8");
    const compactPill =
      '.agent-chat-header[data-agent-header-layout="compact"] [data-agent-chat-header-region="identity"] > [data-agent-chat-identity-pill]';
    const ruleFor = (selector: string): { selectors: string; body: string } => {
      const at = css.indexOf(`${selector} {`) >= 0 ? css.indexOf(`${selector} {`) : css.indexOf(`${selector},`);
      expect(at, `${selector} has a rule`).toBeGreaterThanOrEqual(0);
      const open = css.indexOf("{", at);
      const start = css.lastIndexOf("}", at) + 1;
      return { selectors: css.slice(start, open), body: css.slice(open + 1, css.indexOf("}", open)) };
    };

    const light = ruleFor(compactPill);
    expect(light.selectors).toContain('.agent-chat-header[data-one-centered-header="true"] [data-agent-chat-header-region="identity"] > div:last-child');
    expect(light.body).toMatch(/border-radius:\s*999px;/);
    expect(light.body).toMatch(/padding:\s*3px 13px;/);
    expect(light.body).toMatch(/border:\s*1px solid/);
    expect(light.body).toMatch(/color-mix\(\s*in srgb,\s*var\(--one-chat-canvas[^;]*\)\s*94%/);

    const dark = ruleFor(`.dark ${compactPill}`);
    expect(dark.selectors).toContain('.dark .agent-chat-header[data-one-centered-header="true"]');
    expect(dark.body).toMatch(/88%/);

    // The agent edge follows whatever radius the pill declares.
    expect(ruleFor("[data-agent-edge]").body).toMatch(/border-radius:\s*inherit;/);
  });
});
