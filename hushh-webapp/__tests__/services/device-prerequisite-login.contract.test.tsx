import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ROUTES } from "@/lib/navigation/routes";
import { AccountIdentityService } from "@/lib/services/account-identity-service";
import { PostAuthRouteService } from "@/lib/services/post-auth-route-service";
import { PreVaultOnboardingService } from "@/lib/services/pre-vault-onboarding-service";
import {
  type PreVaultUserState,
  PreVaultUserStateService,
} from "@/lib/services/pre-vault-user-state-service";
import {
  DEVICE_PREREQUISITE_STEPS,
  useDeviceAuthorizationReadiness,
} from "@/lib/trusted-device/authorization-readiness";

/**
 * The device page links a signed-in owner to the step they still have to do.
 * Two of its links depend on where login sends them, which another module owns.
 * Both real modules read the same account here, so neither can drift alone.
 */
const ACCOUNTS = [true, false].flatMap((hasVault) =>
  [true, false].flatMap((setupCompleted) =>
    [true, false].map((phoneVerified) => ({ hasVault, setupCompleted, phoneVerified })),
  ),
);

beforeEach(() => {
  vi.spyOn(PreVaultOnboardingService, "load").mockResolvedValue(null);
  vi.spyOn(AccountIdentityService, "peekCachedIdentity").mockReturnValue(null);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it.each(ACCOUNTS)("agrees with login about the missing step: %j", async (account) => {
  vi.spyOn(PreVaultUserStateService, "bootstrapState").mockResolvedValue({
    userId: "owner",
    setupSkipped: null,
    setupCompletedAt: null,
    onboardingJourneyVersion: null,
    onboardingPhase: null,
    ...account,
  } as PreVaultUserState);
  const hook = renderHook(() => useDeviceAuthorizationReadiness("owner", false));
  await waitFor(() => expect(hook.result.current).not.toBe("checking"));
  const login = await PostAuthRouteService.resolveAfterLogin({
    userId: "owner",
    phoneVerified: account.phoneVerified,
    hostname: "one.hushh.ai",
  });

  if (account.hasVault && account.setupCompleted) {
    expect(hook.result.current).toBe(account.phoneVerified ? "ready" : "phone_required");
    // Login would drop them on home without asking for the phone, so the link cannot be login.
    expect(login).toBe(ROUTES.HOME);
    expect(DEVICE_PREREQUISITE_STEPS.phone_required.href).toBe(ROUTES.PROFILE_ACCOUNT_PHONE);
    return;
  }
  expect(hook.result.current).toBe("account_setup_required");
  expect(DEVICE_PREREQUISITE_STEPS.account_setup_required.href).toBe(ROUTES.LOGIN);
  // Unfinished setup must never resolve to home, where nothing names the missing step.
  if (!account.setupCompleted) expect(login).not.toBe(ROUTES.HOME);
});
