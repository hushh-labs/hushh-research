import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import {
  isModalRoutePathname,
  isPeerTabPathname,
  resolveRouteTransitionDirection,
  resolveRouteTransitionPlan,
  ROUTE_ENTER_MOTION,
} from "@hushh/morphy/ui/hooks/use-route-transition";
import { SIBLING_ROUTE_ORDER } from "@/lib/navigation/sibling-route-order";
import { ROUTES } from "@/lib/navigation/routes";
import { ONE_CAPABILITIES } from "@/lib/onboarding/one-capabilities";

describe("shared route transition contract", () => {
  it("uses one provider-mounted synchronous History observer for every pathname change", () => {
    const driver = readFileSync(
      join(process.cwd(), "packages/morphy/src/ui/hooks/use-route-transition.ts"),
      "utf8",
    );
    const providers = readFileSync(join(process.cwd(), "app/providers.tsx"), "utf8");

    expect(providers).toContain("useRouteTransition();");
    expect(providers).not.toContain("usePageEnterAnimation");
    expect(providers).not.toContain("ensureMorphyGsapReady");
    expect(driver).toContain("window.history.pushState = wrap");
    expect(driver).toContain("window.history.replaceState = wrap");
    expect(driver).toContain("routePathname(resolved.pathname) === routePathname(window.location.pathname)");
    expect(driver).toContain('setRouteState("pending")');
    expect(driver).toContain('return original(data, unused, url ?? "")');
    expect(driver).not.toContain(
      'beginRouteTransition(target, () => original(data, unused, url ?? ""))',
    );
  });

  it("adds tab-body clearance through the shared shell token instead of route spacers", () => {
    const providers = readFileSync(join(process.cwd(), "app/providers.tsx"), "utf8");

    expect(providers).toContain('"--page-top-local-offset": topShellMetrics.hasTabs');
    expect(providers).not.toContain('calc(${routeLayout.pageTopLocalOffset || "0px"} + 12px)');
  });

  it("uses generated critically damped Morphy spring tokens, zero OLD->OLD sync VT, and suppresses double .motion-step-enter wobble", () => {
    const driver = readFileSync(
      join(process.cwd(), "packages/morphy/src/ui/hooks/use-route-transition.ts"),
      "utf8",
    );
    const generated = readFileSync(
      join(process.cwd(), "packages/morphy/src/tokens/motion-springs.generated.css"),
      "utf8",
    );
    const styles = readFileSync(join(process.cwd(), "app/globals.css"), "utf8");
    const topAppBar = readFileSync(
      join(process.cwd(), "components/app-ui/top-app-bar.tsx"),
      "utf8",
    );
    const registerPhone = readFileSync(
      join(process.cwd(), "app/register-phone/page.tsx"),
      "utf8",
    );

    // Zero OLD->OLD synchronous startViewTransition ghost captures and zero macrotask commit lag
    expect(driver).not.toContain("startViewTransition(");
    expect(driver).not.toContain("commitTimer = window.setTimeout");
    expect(driver).toContain("resolveRouteTransitionPlan");
    expect(driver).toContain("resolveRouteTransitionDirection");

    // Generated critically damped route spring tokens
    expect(generated).toContain("--morphy-spring-route-push-duration:");
    expect(generated).toContain("--morphy-spring-route-push-ease:");
    expect(generated).toContain("--morphy-spring-route-pop-duration:");
    expect(generated).toContain("--morphy-spring-route-pop-ease:");
    expect(generated).toContain("--morphy-spring-route-modal-duration:");
    expect(generated).toContain("--morphy-spring-route-modal-ease:");

    // globals.css binds --motion-route-* to generated spring tokens (zero raw cubic-bezier forks)
    expect(styles).toContain("--motion-route-exit-duration: 0ms;");
    expect(styles).toContain("--motion-route-tab-duration: 140ms;");
    expect(styles).toContain("--motion-route-push-duration: var(--morphy-spring-route-push-duration);");
    expect(styles).toContain("--motion-route-pop-duration: var(--morphy-spring-route-pop-duration);");
    expect(styles).toContain("--motion-route-modal-duration: var(--morphy-spring-route-modal-duration);");
    expect(styles).toContain("--motion-route-push-ease: var(--morphy-spring-route-push-ease);");
    expect(styles).toContain("--motion-route-pop-ease: var(--morphy-spring-route-pop-ease);");
    expect(styles).toContain("--motion-route-modal-ease: var(--morphy-spring-route-modal-ease);");
    expect(styles).not.toContain("--motion-route-exit-ease: cubic-bezier(");
    expect(styles).not.toContain("--motion-route-enter-ease: cubic-bezier(");
    expect(styles).not.toContain("--motion-route-spring-ease: cubic-bezier(");

    // Double .motion-step-enter diagonal wobble is suppressed while route enter runs
    expect(styles).toMatch(
      /:root\[data-route-transition="entering"\]\s+\.motion-step-enter\s*\{\s*animation:\s*none\s*!important;\s*\}/,
    );

    // Reduced motion zeroes route transitions and peer-tab glides
    expect(styles).toContain('[data-retained-tab-glide="forward"]');
    expect(styles).toContain('[data-retained-tab-glide="back"]');

    // Back triggers emit source: "back" and register-phone never uses raw router.back()
    expect(topAppBar).toContain('source: "back"');
    expect(registerPhone).not.toContain("router.back()");
  });

  it("waits for the animation and duration the stylesheet really plays", () => {
    const styles = readFileSync(join(process.cwd(), "app/globals.css"), "utf8").replace(/\s+/g, " ");
    for (const [direction, { animation, duration }] of Object.entries(ROUTE_ENTER_MOTION)) {
      expect(styles, direction).toContain(`animation: ${animation} var(${duration})`);
    }
  });

  it("moves sideways between same-depth pages instead of drilling in", () => {
    expect(resolveRouteTransitionPlan("/one/gmail", "/one/calendar", "tap")).toEqual({
      routeClass: "tab-swap",
      direction: "tab-forward",
    });
    expect(resolveRouteTransitionPlan("/one/calendar", "/one/gmail", "tap")).toEqual({
      routeClass: "tab-swap",
      direction: "tab-back",
    });
    // Two pages of one app, or a page no app owns, only change in place.
    expect(resolveRouteTransitionPlan("/one/goals/a", "/one/goals/b", "tap")).toEqual({
      routeClass: "contextual-glide",
      direction: "crossfade",
    });
    expect(resolveRouteTransitionPlan("/one/gmail", "/one/unknown", "tap")).toEqual({
      routeClass: "contextual-glide",
      direction: "crossfade",
    });
  });

  it("orders apps the way the app switcher lists them", () => {
    const switcher = ONE_CAPABILITIES.filter(({ id }) => id !== "ria").map(
      ({ href }) => href.split(/[?#]/, 1)[0],
    );
    expect(SIBLING_ROUTE_ORDER.slice(0, -1)).toEqual(switcher);
    expect(SIBLING_ROUTE_ORDER.at(-1)).toBe(ROUTES.ONE_PUPPY);
  });

  it("classifies peer tabs (including Connect), drill-down pushes, modal routes, and inverse pops accurately", () => {
    // Peer tabs (Class 1) — Connect is recognized on both canonical /one/connect and /connect
    expect(isPeerTabPathname("/")).toBe(true);
    expect(isPeerTabPathname("/one")).toBe(true);
    expect(isPeerTabPathname("/one/connect")).toBe(true);
    expect(isPeerTabPathname("/connect")).toBe(true);
    expect(isPeerTabPathname("/one/feed")).toBe(true);

    expect(resolveRouteTransitionPlan("/", "/one", "tap")).toEqual({
      routeClass: "tab-swap",
      direction: "tab-forward",
    });
    expect(resolveRouteTransitionPlan("/one", "/one/connect", "tap")).toEqual({
      routeClass: "tab-swap",
      direction: "tab-forward",
    });
    expect(resolveRouteTransitionPlan("/one", "/connect", "tap")).toEqual({
      routeClass: "tab-swap",
      direction: "tab-forward",
    });
    expect(resolveRouteTransitionPlan("/one/feed", "/one/connect", "tap")).toEqual({
      routeClass: "tab-swap",
      direction: "tab-back",
    });
    expect(resolveRouteTransitionPlan("/one/feed", "/one", "tap")).toEqual({
      routeClass: "tab-swap",
      direction: "tab-back",
    });

    // Stack push & pop (Class 2)
    expect(resolveRouteTransitionDirection("/one", "/one/files", "tap")).toBe("push");
    expect(resolveRouteTransitionDirection("/one/connect", "/one/connect/person", "tap")).toBe("push");
    expect(resolveRouteTransitionDirection("/one/files", "/one", "native_back")).toBe("pop");
    expect(resolveRouteTransitionDirection("/one/connect/person", "/one/connect", "popstate")).toBe("pop");
    expect(resolveRouteTransitionDirection("/one/files", "/one", "tap")).toBe("pop");

    // TopAppBar Back & Breadcrumbs ALWAYS play pop even on equal-depth or deeper-origin return
    expect(resolveRouteTransitionPlan("/one/files", "/one/finance", "back")).toEqual({
      routeClass: "stack-pop",
      direction: "pop",
    });
    expect(
      resolveRouteTransitionPlan("/one/files", "/one/finance/portfolio/holdings", "back"),
    ).toEqual({
      routeClass: "stack-pop",
      direction: "pop",
    });
    expect(
      resolveRouteTransitionPlan("/one/profile/security/vault", "/one/profile", "back"),
    ).toEqual({
      routeClass: "stack-pop",
      direction: "pop",
    });

    // Modal present & dismiss (Class 4)
    expect(isModalRoutePathname("/login")).toBe(true);
    expect(isModalRoutePathname("/register-phone")).toBe(true);
    expect(isModalRoutePathname("/one/setup/gmail")).toBe(true);
    expect(isModalRoutePathname("/one/location/map")).toBe(true);

    expect(resolveRouteTransitionPlan("/one/location", "/one/location/map", "tap")).toEqual({
      routeClass: "modal-present",
      direction: "modal-present",
    });
    expect(resolveRouteTransitionPlan("/one/location/map", "/one/location", "back")).toEqual({
      routeClass: "modal-dismiss",
      direction: "modal-dismiss",
    });
    expect(resolveRouteTransitionPlan("/one", "/one/setup/gmail", "tap")).toEqual({
      routeClass: "modal-present",
      direction: "modal-present",
    });
    expect(resolveRouteTransitionPlan("/register-phone", "/", "back")).toEqual({
      routeClass: "modal-dismiss",
      direction: "modal-dismiss",
    });
  });
});
