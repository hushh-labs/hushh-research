import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

describe("setup completion footer contract", () => {
  it("owns a guaranteed trailing clearance derived from the shared scroll tokens", () => {
    const source = readFileSync(
      join(
        process.cwd(),
        "components/onboarding/setup/setup-completion-footer.tsx",
      ),
      "utf8",
    );

    expect(source).not.toContain("var(--onboarding-agent-bar-clearance)");
    // Trailing clearance prefers the shared scroll-root token and falls back
    // to the onboarding agent-bar clearance, so the CTA never hides under the
    // persistent agent bar even on routes without the onboarding scroll root
    // (#7125).
    expect(source).toContain(
      "var(--app-scroll-bottom-pad,var(--onboarding-agent-bar-clearance,4rem))",
    );
    expect(source).toContain('size = "prominent"');
    expect(source).toContain('size={size}');
    expect(source).toContain("bg-transparent");
    expect(source).not.toContain("SurfaceInset");
  });

  it("supports a deliberately quieter skip state without changing action authority", () => {
    const source = readFileSync(
      join(
        process.cwd(),
        "components/onboarding/setup/setup-completion-footer.tsx",
      ),
      "utf8",
    );

    expect(source).toContain("variant?: ColorVariant");
    expect(source).toContain("effect?: ComponentEffect");
    expect(source).toContain('variant = "blue"');
    expect(source).toContain('effect = "fill"');
    expect(source).toContain('variant === "none" && effect === "fade"');
    expect(source).toContain('const visualVariant = isQuietSetupAction || variant === "blue-gradient" ? "blue" : variant');
    expect(source).toContain("!text-[var(--app-accent)]");
    expect(source).toContain("data-voice-action-id={actionId}");
  });

  it("keeps the action in normal route flow with a guaranteed trailing clearance", () => {
    const source = readFileSync(
      join(
        process.cwd(),
        "components/onboarding/setup/setup-completion-footer.tsx",
      ),
      "utf8",
    );

    expect(source).toContain('className="relative z-20 space-y-2 bg-transparent"');
    expect(source).toContain("space-y-2 bg-transparent");
    // Flow stays the default; pinning is an explicit opt-in per caller.
    expect(source).toContain("pinned = false,");
    expect(source).not.toContain('placement?: "sticky" | "fixed"');
    expect(source).not.toContain("max-w-[var(--app-shell-standard)]");
  });

  it("pins only on request, riding the shared sticky-bottom token instead of a guessed reserve (UAT-04)", () => {
    const source = readFileSync(
      join(
        process.cwd(),
        "components/onboarding/setup/setup-completion-footer.tsx",
      ),
      "utf8",
    );
    const pinned = source.match(/SETUP_FOOTER_PINNED_CLASSNAME =\s*"([^"]+)"/)?.[1] ?? "";

    expect(pinned).toContain("sticky bottom-[var(--app-sticky-bottom-offset,0px)]");
    // The scroll root's pad already lifts a sticky child; the pinned footer must
    // not add the bar height a second time, and must not hard-code one.
    expect(pinned).not.toMatch(/onboarding-agent-bar-clearance|bottom-shell-height|\d+px\)\]$/);
    expect(pinned).toContain("var(--app-safe-area-bottom-effective,0px)");
    expect(pinned).toContain("var(--kb-height,0px)-var(--app-scroll-bottom-pad,0px)");
    // Any other sticky placement in the file would bypass the token.
    expect(source.match(/sticky bottom-/g)).toHaveLength(1);
  });

  it("pins every first-run funnel action and nothing else in the cloud setup page", () => {
    const page = readFileSync(
      join(process.cwd(), "components/connections/byoc-cloud-setup-page.tsx"),
      "utf8",
    );
    const firstRunFooters = page.slice(
      page.indexOf("const footerAndDialogs = isFirstRunFunnel ? ("),
      page.indexOf(") : (", page.indexOf("const footerAndDialogs = isFirstRunFunnel ? (")),
    );

    expect(firstRunFooters.match(/<SetupCompletionFooter/g)).toHaveLength(4);
    expect(firstRunFooters.match(/\n\s+pinned\n/g)).toHaveLength(4);
    expect(page.match(/\n\s+pinned\n/g)).toHaveLength(4);
  });
});
