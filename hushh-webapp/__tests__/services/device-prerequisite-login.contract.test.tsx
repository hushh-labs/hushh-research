import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { buildPhoneMandateRoute, ROUTES } from "@/lib/navigation/routes";
import { PostAuthRouteService } from "@/lib/services/post-auth-route-service";
import { PreVaultUserStateService } from "@/lib/services/pre-vault-user-state-service";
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

afterEach(() => { vi.restoreAllMocks(); });

it.each(ACCOUNTS)("agrees with login about the missing step: %j", async (account) => {
  vi.spyOn(PreVaultUserStateService, "bootstrapState").mockResolvedValue(
    { userId: "owner", ...account } as never,
  );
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
  // The protected root owns vault creation and the remaining account checks.
  // New accounts without a verified phone must still go through the mandate first.
  const mandate = !account.setupCompleted && !account.hasVault && !account.phoneVerified;
  expect(login).toBe(mandate ? buildPhoneMandateRoute(ROUTES.HOME) : ROUTES.HOME);
});
