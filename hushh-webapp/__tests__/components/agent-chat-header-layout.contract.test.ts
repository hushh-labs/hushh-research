import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

// jsdom checks the structure that lets the identity yield to the header
// controls. Browser tests measure overlap at each supported width.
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

  it("keeps only Profile in the actions row and the one model picker in One's sheet", () => {
    const chrome = headerBlock();
    const sheetAt = chrome.indexOf("<OneAgentProfileSheet");
    expect(sheetAt).toBeGreaterThan(0);
    const header = chrome.slice(0, sheetAt);
    const actions = header.indexOf('data-agent-chat-header-region="actions"');
    expect(actions).toBeGreaterThan(0);
    expect(header.indexOf('data-testid="profile-open-button"')).toBeGreaterThan(actions);
    expect(header.slice(actions).match(/<ShellActionSurface\b/g)).toHaveLength(1);
    expect(header).not.toContain("<ModelRuntimeCombobox");
    const sheet = chrome.slice(sheetAt);
    expect(sheet).toMatch(/modelControl=\{\s*<ModelRuntimeCombobox\b/);
    expect(workspace.match(/<ModelRuntimeCombobox\b/g)).toHaveLength(1);
    // A new key per opening keeps a menu from outliving the sheet that holds it.
    expect(sheet).toContain("key={`${runtimeKey}:${isOneProfileOpen}`}");
    // Changing the chat closes the sheet in front of it. Changing the model does not.
    expect(sheet).toMatch(/onSurfaceChange=\{\(surface\) => \{[^}]*changeOneProfileOpen\(false\);\s*modelSwitch\.onSurfaceChange\(surface\);/);
    expect(sheet).toContain("onModelChange={modelSwitch.onModelChange}");
    expect(header).not.toContain("hasInlineModelPicker");
    expect(header).not.toContain("<SegmentedControl");
    expect(header).not.toContain("surfaceControl=");
    expect(header).not.toContain('data-testid="agent-chat-model-picker"');
    // Non-default cloud models surface as a subtle idle subtitle cue under One
    // without reintroducing a header model picker pill.
    expect(header).toContain("nonDefaultModelLabel: formatNonDefaultHeaderModelLabel(modelPreference)");
    // A fixed placeholder used to squeeze the name under the controls at 390px.
    expect(header).not.toMatch(/<span className="flex w-\[[\d.]+rem\] shrink-0/);
  });

  it("keeps the brand tile visible at phone widths", () => {
    const header = headerBlock();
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

  it("keeps floating composer banners out of chat", () => {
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
    // Opaque in light: the small status line needs 4.5:1 over any content.
    expect(light.body).toMatch(/background:\s*var\(--one-chat-canvas[^;]*\);/);

    const dark = ruleFor(`.dark ${compactPill}`);
    expect(dark.selectors).toContain('.dark .agent-chat-header[data-one-centered-header="true"]');
    // Solid in dark too: nothing scrolls visibly behind a label.
    expect(dark.body).toMatch(/94%, #ffffff\)/);
    expect(dark.body).not.toContain("transparent");

    // The agent edge follows whatever radius the pill declares.
    expect(ruleFor("[data-agent-edge]").body).toMatch(/border-radius:\s*inherit;/);
  });
});
