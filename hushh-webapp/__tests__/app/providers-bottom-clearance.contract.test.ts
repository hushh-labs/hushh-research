import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";
import {
  isProductionProfileLegalSubsurface,
  isProductionVoiceBarSuppressedRoute,
} from "@/lib/agent/production-visitor-posture";

describe("app shell bottom-clearance contract", () => {
  const source = readFileSync(join(process.cwd(), "app/providers.tsx"), "utf8");

  it("reserves the existing Agent Bar footprint for hidden-shell scroll roots", () => {
    expect(source).toContain(
      "focusedConnectCircleChromeFlow;",
    );
    expect(source).not.toContain(
      "const bottomChromeHidden = hidesPersistentChrome || focusedLocationSmsFlow;",
    );
    expect(source).toContain("const focusedLocationBottomTask =");
    expect(source).toContain("const focusedConnectCircleChromeFlow =");
    expect(source).toContain("isFocusedConnectCircleTask(");
    expect(source).toContain('"--app-scroll-bottom-pad": bottomChromeHidden');
    expect(source).toContain(
      '"--bottom-chrome-stack-height": bottomChromeHidden',
    );
    expect(source).toContain(
      '? "var(--app-bottom-shell-height, calc(var(--onboarding-agent-bar-clearance) + 1.5rem))"',
    );
    expect(source).toContain('? "0px"');
    expect(source).toContain(": isRiaRoute(pathname)");
    expect(source).toContain(
      '"calc(var(--onboarding-agent-bar-clearance) + 1.5rem)"',
    );
    expect(
      source.match(
        /pb-\[var\(--app-scroll-bottom-pad,var\(--onboarding-agent-bar-clearance\)\)\]/g,
      ),
    ).toHaveLength(2);
  });

  it("gives setup and focused Location actions the bottom edge without stale shell clearance", () => {
    expect(source).toContain(
      "const focusedLocationBottomTask = isFocusedLocationBottomTask(",
    );
    expect(source).toContain(
      "hidesPersistentChrome ||\n    routeLayout.persistentChrome === \"top-only\" ||\n    routeLayout.route === ROUTES.ONE_SETUP ||\n    routeLayout.route === ROUTES.ONE_SETUP_CONNECTIONS ||\n    focusedLocationBottomTask ||",
    );
    expect(source).toContain(
      '"--bottom-chrome-stack-height": bottomChromeHidden',
    );
    expect(source).toContain(
      '"--bottom-chrome-full-height": bottomChromeHidden',
    );
    expect(source).toContain('"--app-scroll-bottom-pad": bottomChromeHidden');
  });

  it("keeps Agent Bar placement outside the scroll-root layout contract", () => {
    expect(source).not.toContain("<AgentBar bottom=");
    expect(source).toContain("<AppBottomShell model={bottomShellModel} />");
    expect(
      source.indexOf("<AppBottomShell model={bottomShellModel} />"),
    ).toBeLessThan(source.indexOf("<Suspense"));
  });

  it("moves the navigation stack with the mirrored Option A bottom ambient mask", () => {
    const shell = readFileSync(
      join(process.cwd(), "components/app-ui/app-bottom-shell.tsx"),
      "utf8",
    );
    expect(shell).toContain("BOTTOM_SCROLL_TRANSFORM");
    expect(shell).toContain("data-bottom-shell-motion-stack");
    expect(shell).toContain('<AmbientChromeMask edge="bottom"');
  });

  it("does not mount the archived app-wide Search", () => {
    expect(source).not.toContain("KaiCommandBarGlobal");
  });

  it("suppresses the Production voice bar on research, blog, early/setup, and legal routes without affecting signed-in app workspaces or UAT/Dev", () => {
    try {
      vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
      for (const path of [
        "/research",
        "/research/protocol",
        "/blog",
        "/blog/privacy-first-agents",
        "/welcome",
        "/developers",
        "/terms",
        "/privacy",
        "/one/profile/regulatory",
        "/getting-started",
        "/delete-account",
        "/one/welcome",
        "/one/setup/gmail",
        "/one/setup/calendar",
        "/ria/onboarding",
      ]) {
        expect(
          isProductionVoiceBarSuppressedRoute({
            pathname: path,
            shellPathname: path,
            isAuthenticated: true,
            useOnboardingChrome: false,
          }),
          `expected ${path} to suppress voice bar on Production`,
        ).toBe(true);
      }

      // Unauthenticated early entry on `/` also suppresses voice bar on Production.
      expect(
        isProductionVoiceBarSuppressedRoute({
          pathname: "/",
          shellPathname: "/login",
          isAuthenticated: false,
          useOnboardingChrome: false,
        }),
      ).toBe(true);

      // Authenticated core workspaces keep their normal shell on Production.
      for (const activePath of ["/", "/one", "/one/location", "/one/kai", "/consents"]) {
        expect(
          isProductionVoiceBarSuppressedRoute({
            pathname: activePath,
            shellPathname: activePath,
            isAuthenticated: true,
            useOnboardingChrome: false,
          }),
          `expected ${activePath} to retain shell when authenticated`,
        ).toBe(false);
      }

      // In-profile Legal subviews suppress only the voice launcher slot on Production.
      expect(
        isProductionProfileLegalSubsurface(
          "/one/profile",
          new URLSearchParams("panel=legal"),
        ),
      ).toBe(true);
      expect(
        isProductionProfileLegalSubsurface(
          "/one",
          new URLSearchParams("profile=open&profile_panel=legal"),
        ),
      ).toBe(true);
      expect(
        isProductionProfileLegalSubsurface(
          "/one/profile",
          new URLSearchParams("panel=account"),
        ),
      ).toBe(false);

      // Non-production environments retain existing route behavior unchanged.
      vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat");
      expect(
        isProductionVoiceBarSuppressedRoute({
          pathname: "/research/protocol",
          shellPathname: "/research/protocol",
          isAuthenticated: false,
          useOnboardingChrome: false,
        }),
      ).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
