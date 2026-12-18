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
});
