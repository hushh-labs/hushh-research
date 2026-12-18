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
    expect(source).not.toContain("sticky bottom-");
    expect(source).not.toContain('placement?: "sticky" | "fixed"');
    expect(source).not.toContain("max-w-[var(--app-shell-standard)]");
  });
});
