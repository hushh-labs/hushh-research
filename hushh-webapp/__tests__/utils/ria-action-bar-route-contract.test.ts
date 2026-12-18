import { describe, expect, it } from "vitest";

import { getKaiChromeState } from "@/lib/navigation/finance-chrome-state";
import { ROUTES, isRiaActionBarRoute } from "@/lib/navigation/routes";

describe("RIA action bar route contract", () => {
  it("shows the shared command surface on the signed-in One dashboard", () => {
    expect(getKaiChromeState(ROUTES.ONE_HOME).hideCommandBar).toBe(false);
  });

  it("shows the shared command surface on RIA workspace routes", () => {
    for (const pathname of [
      ROUTES.RIA_HOME,
      ROUTES.RIA_CLIENTS,
      `${ROUTES.RIA_CLIENTS}/client_123`,
      ROUTES.RIA_PICKS,
      ROUTES.RIA_WORKSPACE,
      ROUTES.RIA_SETTINGS,
    ]) {
      expect(isRiaActionBarRoute(pathname)).toBe(true);
      expect(getKaiChromeState(pathname).hideCommandBar).toBe(false);
    }
  });

  it("keeps RIA onboarding as a fullscreen flow without the action bar", () => {
    for (const pathname of [
      ROUTES.RIA_ONBOARDING,
      `${ROUTES.RIA_ONBOARDING}/step-2`,
    ]) {
      expect(isRiaActionBarRoute(pathname)).toBe(false);
      expect(getKaiChromeState(pathname).hideCommandBar).toBe(true);
    }
  });

  it("keeps the required Connections choice inside onboarding chrome", () => {
    const chrome = getKaiChromeState(ROUTES.ONE_SETUP_CONNECTIONS);
    expect(chrome.isOnboardingRoute).toBe(true);
    expect(chrome.useOnboardingChrome).toBe(true);
    expect(chrome.hideCommandBar).toBe(true);
  });

  it("keeps the shared command surface visible on signed-in marketplace routes", () => {
    for (const pathname of [
      ROUTES.MARKETPLACE,
      ROUTES.MARKETPLACE_RIA_PROFILE,
      `${ROUTES.MARKETPLACE_RIA_PROFILE}?riaId=ria_123`,
    ]) {
      expect(getKaiChromeState(pathname).hideCommandBar).toBe(false);
    }
  });
});
