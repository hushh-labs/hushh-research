import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  ONE_TYPE_CSS_VARS,
  ONE_TYPE_ROLES,
  ONE_TYPE_SCALE_ATTR,
  ONE_TYPOGRAPHY,
  oneTypeClass,
  oneTypeRoleProps,
} from "@hushh/morphy/tokens/one-typography";
import { cn } from "@hushh/morphy/ui/cn";

/**
 * Single-source One Agent typography scale contract (Apple Design §15).
 *
 * Every One agent surface (/one, /one/location, and all 10 One agents) must
 * resolve through the `--one-type-*` custom properties declared once in `:root`
 * of `app/globals.css` (1rem / 0.875rem / 0.75rem = 16px / 14px / 12px at 1x
 * root) so retuning the One UX hierarchy later is a single-block edit, user
 * Dynamic Type preferences scale proportionally, and Apple optical-sizing,
 * inverse leading, and size-specific tracking remain locked in place.
 */

const webRoot = path.resolve(__dirname, "../..");
const read = (relativePath: string) =>
  fs.readFileSync(path.join(webRoot, relativePath), "utf8");

describe("One Agent single-source typography scale", () => {
  const globals = read("app/globals.css");

  it("declares the 16 / 14 / 12 rem hierarchy with optical leading and size-specific tracking once in :root", () => {
    const expectedTokens: ReadonlyArray<[string, string]> = [
      ["--one-type-title-size", "1rem"],
      ["--one-type-title-line", "1.375"],
      ["--one-type-title-weight", "600"],
      ["--one-type-title-tracking", "-0.018em"],
      ["--one-type-heading-size", "0.875rem"],
      ["--one-type-heading-line", "1.5"],
      ["--one-type-heading-weight", "600"],
      ["--one-type-heading-tracking", "-0.006em"],
      ["--one-type-label-size", "0.875rem"],
      ["--one-type-label-line", "1.5"],
      ["--one-type-label-weight", "550"],
      ["--one-type-label-tracking", "0em"],
      ["--one-type-body-size", "0.875rem"],
      ["--one-type-body-line", "1.5"],
      ["--one-type-body-weight", "400"],
      ["--one-type-body-tracking", "0em"],
      ["--one-type-input-mobile-floor", "1rem"],
      ["--one-type-caption-size", "0.75rem"],
      ["--one-type-caption-line", "1.5"],
      ["--one-type-caption-weight", "400"],
      ["--one-type-caption-tracking", "0.008em"],
      ["--one-type-action-size", "0.75rem"],
      ["--one-type-action-line", "1.5"],
      ["--one-type-action-weight", "550"],
      ["--one-type-action-tracking", "0.004em"],
    ];

    for (const [token, value] of expectedTokens) {
      expect(globals).toContain(`${token}: ${value};`);
    }
  });

  it("wires all 6 semantic roles into Tailwind v4 @theme inline utilities and @source", () => {
    expect(globals).toContain('@source "../packages/morphy/src/tokens/one-typography.ts";');
    for (const role of ONE_TYPE_ROLES) {
      const vars = ONE_TYPE_CSS_VARS[role];
      expect(globals).toContain(`--text-one-${role}: var(${vars.size});`);
      expect(globals).toContain(`--text-one-${role}--line-height: var(${vars.line});`);
      expect(globals).toContain(`--text-one-${role}--letter-spacing: var(${vars.tracking});`);
      expect(ONE_TYPOGRAPHY[role]).toContain(`text-one-${role}`);
      expect(oneTypeClass(role)).toBe(ONE_TYPOGRAPHY[role]);
      expect(oneTypeRoleProps(role)).toEqual({ "data-one-type-role": role });
    }
  });

  it("keeps all three One scale scopes delegated to --one-type-* with zero hardcoded 16/14/12px font-size literals", () => {
    const oneAgentsMatch = globals.match(
      /\[data-profile-type-scale="one-agents"\]\s*\{[^}]+\}/,
    );
    expect(oneAgentsMatch).not.toBeNull();
    expect(oneAgentsMatch?.[0]).toContain("var(--one-type-title-size)");
    expect(oneAgentsMatch?.[0]).toContain("var(--one-type-label-size)");
    expect(oneAgentsMatch?.[0]).toContain("var(--one-type-caption-size)");
    expect(oneAgentsMatch?.[0]).toContain("font-optical-sizing: auto;");
    expect(oneAgentsMatch?.[0]).not.toMatch(/:\s*(?:16|14|12)px\b/);

    const oneScaleStart = globals.indexOf("/* Shared 16 / 14 / 12 agent typography hierarchy opt-in.");
    expect(oneScaleStart).toBeGreaterThan(-1);
    const oneScaleSection = globals.slice(oneScaleStart);
    expect(oneScaleSection).toContain(`data-one-type-scale="${ONE_TYPE_SCALE_ATTR}"`);
    expect(oneScaleSection).toContain("--foundation-title2-size: var(--one-type-heading-size);");
    expect(oneScaleSection).toContain("--foundation-headline-size: var(--one-type-heading-size);");
    for (const role of ONE_TYPE_ROLES) {
      expect(oneScaleSection).toContain(`.text-one-${role},`);
    }
    expect(oneScaleSection).toContain("font-optical-sizing: auto;");
    expect(oneScaleSection).toContain("text-wrap: balance;");
    expect(oneScaleSection).toContain("var(--one-type-input-mobile-floor)");
    expect(oneScaleSection).not.toMatch(/font-size:\s*(?:16|14|12)px\b/);
    expect(oneScaleSection).not.toMatch(/-size:\s*(?:16|14|12)px\b/);

    const locationStart = globals.indexOf('html:has([data-location-type-scale="connect"])');
    const consentStart = globals.indexOf("/* Consent uses Connect's type roles");
    expect(locationStart).toBeGreaterThan(-1);
    expect(consentStart).toBeGreaterThan(locationStart);
    const locationSection = globals.slice(locationStart, consentStart);
    expect(locationSection).toContain("font-optical-sizing: auto;");
    expect(locationSection).toContain("var(--one-type-input-mobile-floor)");
    expect(locationSection).not.toMatch(/font-size:\s*(?:16|14|12)px\b/);
    expect(locationSection).not.toMatch(/-size:\s*(?:16|14|12)px\b/);
  });

  it("preserves every One agent root opt-in across all 12 surfaces", () => {
    const optInFiles: ReadonlyArray<[string, string]> = [
      ["components/dashboard/one-agent-roster.tsx", 'data-profile-type-scale="one-agents"'],
      ["components/gmail/gmail-receipts-page.tsx", `data-one-type-scale="${ONE_TYPE_SCALE_ATTR}"`],
      ["components/calendar/calendar-agent-page.tsx", `data-one-type-scale="${ONE_TYPE_SCALE_ATTR}"`],
      ["components/calendar/calendar-account-board.tsx", `data-one-type-scale="${ONE_TYPE_SCALE_ATTR}"`],
      ["components/direct-messages/direct-messages-page.tsx", `data-one-type-scale="${ONE_TYPE_SCALE_ATTR}"`],
      ["app/one/kai/layout.tsx", `data-one-type-scale="${ONE_TYPE_SCALE_ATTR}"`],
      ["app/ria/layout.tsx", `data-one-type-scale="${ONE_TYPE_SCALE_ATTR}"`],
      ["components/wallet/wallet-workspace.tsx", `data-one-type-scale="${ONE_TYPE_SCALE_ATTR}"`],
      ["components/files/files-workspace.tsx", `data-one-type-scale="${ONE_TYPE_SCALE_ATTR}"`],
      ["app/one/consent/layout.tsx", `data-one-type-scale="${ONE_TYPE_SCALE_ATTR}"`],
      ["app/one/pkm/page.tsx", `data-one-type-scale="${ONE_TYPE_SCALE_ATTR}"`],
      ["components/todos/todo-list-page.tsx", `data-one-type-scale="${ONE_TYPE_SCALE_ATTR}"`],
    ];

    for (const [file, marker] of optInFiles) {
      expect(read(file)).toContain(marker);
    }
  });

  it("registers all text-one-* utilities as font-size classes in cn() so adjacent text colors survive", () => {
    expect(cn("text-destructive", "text-one-action")).toBe(
      "text-destructive text-one-action",
    );
    expect(cn("text-one-label", "text-muted-foreground")).toBe(
      "text-one-label text-muted-foreground",
    );
    expect(cn("text-sm", "text-one-label")).toBe("text-one-label");
    for (const role of ONE_TYPE_ROLES) {
      const merged = cn("text-destructive", `text-one-${role}`);
      expect(merged).toContain("text-destructive");
      expect(merged).toContain(`text-one-${role}`);
    }
  });

  it("enforces the literal 16px mobile and any-pointer coarse input floor (including contenteditable and portals) across One, Connect, PKM, Consent, and Feed", () => {
    const mobileFloorQuery = "@media (max-width: 767px), (any-pointer: coarse)";
    expect(globals).toContain(mobileFloorQuery);
    expect(globals).toContain("font-size: max(16px, 1rem) !important;");
    expect(globals).toContain('[contenteditable="true"]');
    expect(globals).toContain('[contenteditable="plaintext-only"]');

    const oneScaleStart = globals.indexOf("/* Shared 16 / 14 / 12 agent typography hierarchy opt-in.");
    expect(oneScaleStart).toBeGreaterThan(-1);
    const oneScaleSection = globals.slice(oneScaleStart);

    const floorIdx = oneScaleSection.indexOf(mobileFloorQuery);
    expect(floorIdx).toBeGreaterThan(-1);
    const floorBlock = oneScaleSection.slice(floorIdx, floorIdx + 1800);
    expect(floorBlock).toContain("max(16px, var(--one-type-input-mobile-floor)) !important");
    expect(floorBlock).toContain('[contenteditable="true"]');
    expect(floorBlock).toContain('html:has([data-one-type-scale="16-14-12"])');
    expect(floorBlock).toContain('[data-slot="dialog-content"]');
    expect(oneScaleSection).toContain("@media (min-width: 768px) and (pointer: fine)");
    expect(oneScaleSection).not.toContain("@media (max-width: 620px)");

    expect(globals).not.toMatch(/@media\s*\(max-width:\s*620px\)/);
  });

  it("keeps in-chat goal, A2UI, experience, and email cards on the 16/14/12 scale and eliminates chat prose size drift", () => {
    const chatCardFiles: ReadonlyArray<[string, string]> = [
      ["components/goals/chat-saved-goals-card.tsx", `data-one-type-scale="${ONE_TYPE_SCALE_ATTR}"`],
      ["components/goals/chat-goal-plan-card.tsx", `data-one-type-scale="${ONE_TYPE_SCALE_ATTR}"`],
      ["components/a2ui/a2ui-surface-view.tsx", `data-one-type-scale="${ONE_TYPE_SCALE_ATTR}"`],
      ["components/agent/agent-experience-shell.tsx", `data-one-type-scale="${ONE_TYPE_SCALE_ATTR}"`],
      ["components/agent/email-draft-card.tsx", `data-one-type-scale="${ONE_TYPE_SCALE_ATTR}"`],
    ];

    for (const [file, marker] of chatCardFiles) {
      expect(read(file)).toContain(marker);
    }

    const savedGoals = read("components/goals/chat-saved-goals-card.tsx");
    expect(savedGoals).toContain('data-one-type-role="title"');
    expect(savedGoals).toContain("text-one-title");
    expect(savedGoals).toContain("text-one-body");
    expect(savedGoals).toContain("text-one-caption");
    expect(savedGoals).not.toContain("text-[11px]");

    const goalDraft = read("components/goals/chat-goal-plan-card.tsx");
    expect(goalDraft).toContain('data-one-type-role="title"');
    expect(goalDraft).toContain("text-one-title");
    expect(goalDraft).not.toContain("text-[11px]");
    expect(goalDraft).not.toContain("rounded-xl");
    expect(goalDraft).not.toContain("rounded-2xl");

    const goalsWorkspace = read("components/goals/goals-workspace.tsx");
    expect(goalsWorkspace).toContain('import { Progress } from "@/components/ui/progress"');
    expect(goalsWorkspace).toContain(`data-one-type-scale="${ONE_TYPE_SCALE_ATTR}"`);

    const goalsSchemaFiles = [
      "components/goals/goals-workspace.tsx",
      "components/goals/goal-steps.tsx",
      "components/goals/goal-detail-extensions.tsx",
      "components/goals/chat-saved-goals-card.tsx",
      "components/goals/chat-goal-plan-card.tsx",
    ];
    for (const file of goalsSchemaFiles) {
      const content = read(file);
      expect(content).not.toContain("text-muted-foreground");
      expect(content).not.toMatch(/\b(?:amber|emerald)-\d{3}\b/);
      expect(content).not.toMatch(/\brounded-(?:xl|2xl|md)\b/);
    }

    const chatStyles = read("components/agent/chat-message-styles.tsx");
    expect(chatStyles).toMatch(
      /ONE_CHAT_ASSISTANT_BUBBLE_CLASSNAME\s*=\s*"px-0 py-1 text-one-body text-foreground"/,
    );
    expect(chatStyles).not.toContain("text-[15px]");
    expect(chatStyles).not.toContain("text-[11.5px]");
    expect(chatStyles).not.toContain("text-[12px]");
    expect(chatStyles).not.toContain("text-[14px]");
  });
});
