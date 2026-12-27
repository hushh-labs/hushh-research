/**
 * /register-phone always asks. There is no host that gets waved through.
 *
 * This page used to detect localhost/dev hostnames and immediately redirect to
 * the setup hub — which made the one reachable phone screen a dead end while
 * the server still refused to record a cloud without `phone_verified is True`
 * (observed on dev.one.hushh.ai, 2026-08-19, with a freshly re-created
 * account). The bypass is deleted; these tests hold the door open: an
 * unverified signed-in visitor sees the verification flow, on every host, and
 * a fresh verification lands in One setup.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PhoneMandatePageContent } from "@/app/register-phone/page";

const {
  replace,
  resolveAfterLoginMock,
  bootstrapStateMock,
  syncOnboardingJourneyMock,
  shouldBypassLocalPhoneMandateMock,
  searchParamsMock,
  syncIdentityMock,
  signOutMock,
  navigateMock,
} = vi.hoisted(() => ({
  replace: vi.fn(),
  resolveAfterLoginMock: vi.fn(),
  bootstrapStateMock: vi.fn(),
  syncOnboardingJourneyMock: vi.fn(),
  shouldBypassLocalPhoneMandateMock: vi.fn(),
  searchParamsMock: vi.fn(),
  syncIdentityMock: vi.fn(),
  signOutMock: vi.fn(),
  navigateMock: vi.fn(),
}));

vi.mock("@/lib/utils/browser-navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/utils/browser-navigation")>()),
  requestInternalAppNavigation: navigateMock,
}));

const user = {
  uid: "local-user",
  phoneNumber: null,
  getIdToken: vi.fn().mockResolvedValue("token"),
};

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
  useSearchParams: searchParamsMock,
}));

vi.mock("@/components/app-ui/hushh-loader", () => ({
  HushhLoader: ({ label }: { label: string }) => <p>{label}</p>,
}));
vi.mock("@/components/app-ui/native-route-marker", () => ({
  NativeRouteMarker: () => null,
}));
vi.mock("@/components/auth/phone-verification-flow", () => ({
  PhoneVerificationFlow: ({
    onCompleted,
  }: {
    onCompleted: (user: typeof user) => Promise<void> | void;
  }) => (
    <button type="button" onClick={() => void onCompleted({ ...user })}>
      Complete phone verification
    </button>
  ),
}));
vi.mock("@/components/vault/vault-lock-guard", () => ({
  VaultLockGuard: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => children,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => children,
  DropdownMenuItem: ({ children }: { children: ReactNode }) => children,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/lib/firebase/auth-context", () => ({
  useAuth: () => ({
    user: { ...user },
    userId: user.uid,
    loading: false,
    phoneNumber: null,
    startPhoneVerification: vi.fn(),
    confirmPhoneVerification: vi.fn(),
    refreshUser: vi.fn().mockResolvedValue(user),
    signOut: signOutMock,
  }),
}));
vi.mock("@/lib/services/account-identity-service", () => ({
  AccountIdentityService: {
    syncCurrentUser: syncIdentityMock,
    hasVerifiedPhone: (identity: { phone_verified?: boolean } | null) =>
      identity?.phone_verified === true,
  },
}));
vi.mock("@/lib/services/onboarding-route-cookie", () => ({
  setOnboardingFlowActiveCookie: vi.fn(),
  setOnboardingRequiredCookie: vi.fn(),
}));
vi.mock("@/lib/services/post-auth-route-service", () => ({
  PostAuthRouteService: { resolveAfterLogin: resolveAfterLoginMock },
}));
vi.mock("@/lib/services/pre-vault-user-state-service", () => ({
  PreVaultUserStateService: {
    bootstrapState: bootstrapStateMock,
    isSetupResolved: (state: { setupCompleted?: boolean }) =>
      state.setupCompleted === true,
    syncOnboardingJourney: syncOnboardingJourneyMock,
  },
}));
vi.mock("@/lib/services/phone-mandate-service", () => ({
  shouldBypassPhoneMandateForLocalhost: shouldBypassLocalPhoneMandateMock,
}));
vi.mock("@/lib/finance/actions/voice-surface-metadata", () => ({
  usePublishVoiceSurfaceMetadata: vi.fn(),
}));
vi.mock("@/lib/onboarding/onboarding-journey-phase", () => ({
  resolvePostPhoneOnboardingPhase: () => "setup_hub",
}));

describe("PhoneMandatePageContent always asks", () => {
  beforeEach(() => {
    replace.mockReset();
    resolveAfterLoginMock.mockReset();
    bootstrapStateMock.mockReset();
    syncOnboardingJourneyMock.mockReset();
    shouldBypassLocalPhoneMandateMock.mockReset();
    shouldBypassLocalPhoneMandateMock.mockReturnValue(false);
    resolveAfterLoginMock.mockResolvedValue("/one/setup");
    bootstrapStateMock.mockResolvedValue({ setupCompleted: false });
    syncOnboardingJourneyMock.mockResolvedValue(undefined);
    searchParamsMock.mockReturnValue(new URLSearchParams());
    syncIdentityMock.mockReset().mockResolvedValue({ phone_verified: false });
    signOutMock.mockReset();
    navigateMock.mockReset();
  });

  it("does not bounce a pending vault owner between chat and phone", async () => {
    searchParamsMock.mockReturnValue(new URLSearchParams({ redirect: "/", entry: "one" }));
    resolveAfterLoginMock.mockResolvedValue("/");
    render(<PhoneMandatePageContent />);
    await screen.findByRole("button", { name: "Complete phone verification" });
    expect(syncIdentityMock).toHaveBeenCalledOnce();
    expect(replace).not.toHaveBeenCalled();
  });

  // Back used to open the welcome route, which sends a signed-in person who
  // still owes a number straight back here, so the button looked dead.
  it.each([
    ["signs out when every screen still needs the number", "/register-phone?redirect=%2F", null],
    ["returns to an allowed screen without signing out", "/one", "/one"],
  ])("Back %s", async (_name, resolved, destination) => {
    shouldBypassLocalPhoneMandateMock.mockReturnValue(true);
    searchParamsMock.mockReturnValue(new URLSearchParams({ redirect: "/one/setup/cloud?return_to=%2Fone" }));
    resolveAfterLoginMock.mockResolvedValue(resolved);
    render(<PhoneMandatePageContent />);
    fireEvent.click(await screen.findByRole("button", { name: "Go back" }));
    if (destination) {
      await waitFor(() => expect(navigateMock).toHaveBeenCalledWith(expect.objectContaining({ href: destination })));
      expect(signOutMock).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(signOutMock).toHaveBeenCalledOnce());
      expect(navigateMock).not.toHaveBeenCalled();
    }
    expect(resolveAfterLoginMock).toHaveBeenCalledWith(expect.objectContaining({ redirectPath: "/one" }));
  });

  it("sends a new person to chat, never to hosting, even where they could host their own", async () => {
    vi.stubEnv("NEXT_PUBLIC_POOLED_SANDBOX_SWITCH_ENABLED", "1");
    vi.stubEnv("NEXT_PUBLIC_BYOC_SELECTABLE", "1");
    try {
      resolveAfterLoginMock.mockResolvedValue("/register-phone?redirect=%2Fone%2Fsetup");
      syncIdentityMock.mockResolvedValue({ phone_verified: true });
      render(<PhoneMandatePageContent />);
      fireEvent.click(await screen.findByRole("button", { name: "Complete phone verification" }));
      await waitFor(() => expect(replace).toHaveBeenCalled());
      const destination = String(replace.mock.calls.at(-1)?.[0]);
      expect(destination).toBe("/");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("explicitly checks the real phone requirement instead of the route-audit shortcut", async () => {
    resolveAfterLoginMock.mockResolvedValue("/register-phone?redirect=%2Fone%2Fsetup");
    render(<PhoneMandatePageContent />);
    await screen.findByRole("button", { name: "Complete phone verification" });
    expect(resolveAfterLoginMock).toHaveBeenCalledWith(expect.objectContaining({
      userId: user.uid, allowNativeRouteAuditBypass: false,
    }));
    expect(replace).not.toHaveBeenCalled();
  });

  it("shows the verification flow to an unverified visitor and never redirects away", async () => {
    // jsdom serves this test from localhost — the exact host the deleted
    // bypass used to redirect. The flow must render and stay.
    shouldBypassLocalPhoneMandateMock.mockReturnValue(true);
    render(<PhoneMandatePageContent />);

    expect(
      await screen.findByRole("button", { name: "Complete phone verification" }),
    ).toBeVisible();
    expect(replace).not.toHaveBeenCalled();
  });

  it("keeps a freshly verified account in protected chat before resolving any generic destination", async () => {
    // This models a stale generic resolver result. The fresh root state—not a
    // destination computed before verification—owns the account gate.
    resolveAfterLoginMock.mockResolvedValue("/register-phone?redirect=%2Fone%2Fsetup");
    bootstrapStateMock.mockResolvedValue({ setupCompleted: false });

    render(<PhoneMandatePageContent />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Complete phone verification" }),
    );

    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith("/");
    });
    expect(bootstrapStateMock).toHaveBeenCalledWith("local-user", {
      force: true,
    });
    expect(resolveAfterLoginMock).toHaveBeenCalledTimes(1);
    expect(syncOnboardingJourneyMock).toHaveBeenCalledWith({
      userId: "local-user",
      phase: "setup_hub",
      activeCapability: null,
      callbackState: "none",
    });
  });
  it("does not show the phone form to an established account on a direct refresh", async () => {
    shouldBypassLocalPhoneMandateMock.mockReturnValue(false);
    resolveAfterLoginMock.mockResolvedValue("/");
    render(<PhoneMandatePageContent />);
    expect(screen.queryByRole("button", { name: "Complete phone verification" })).toBeNull();
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/"));
    expect(screen.queryByRole("button", { name: "Complete phone verification" })).toBeNull();
    expect(syncOnboardingJourneyMock).not.toHaveBeenCalled();
  });

  it.each(["/one/location/invite/real_token", "/circle/join?invite=real_token"])("admits explicit verification for an established account and returns to %s", async (target) => {
    shouldBypassLocalPhoneMandateMock.mockReturnValue(false);
    searchParamsMock.mockReturnValue(new URLSearchParams({ redirect: target }));
    resolveAfterLoginMock.mockResolvedValue(target);
    bootstrapStateMock.mockResolvedValue({ setupCompleted: true });
    render(<PhoneMandatePageContent />);
    const complete = await screen.findByRole("button", { name: "Complete phone verification" });
    expect(replace).not.toHaveBeenCalled();
    // The generic established-account exemption must not eject this explicit
    // operation before the user can verify. Completion retains the invitation.
    expect(resolveAfterLoginMock).not.toHaveBeenCalled();
    syncIdentityMock.mockResolvedValue({ phone_verified: true });
    fireEvent.click(complete);
    await waitFor(() => expect(replace).toHaveBeenCalledWith(target));
    expect(resolveAfterLoginMock).toHaveBeenCalledWith(expect.objectContaining({ redirectPath: target, phoneVerified: true }));
  });

  it("does not repeat verification when the invite recipient is already verified", async () => {
    const target = "/circle/join?invite=real_token";
    shouldBypassLocalPhoneMandateMock.mockReturnValue(false);
    searchParamsMock.mockReturnValue(new URLSearchParams({ redirect: target }));
    syncIdentityMock.mockResolvedValue({ phone_verified: true });
    resolveAfterLoginMock.mockResolvedValue(target);
    render(<PhoneMandatePageContent />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith(target));
    expect(screen.queryByRole("button", { name: "Complete phone verification" })).toBeNull();
  });

  it("retains a fresh recipient's invitation through required One setup after verification", async () => {
    const target = "/circle/join?invite=real_token";
    shouldBypassLocalPhoneMandateMock.mockReturnValue(false);
    searchParamsMock.mockReturnValue(new URLSearchParams({ redirect: target }));
    bootstrapStateMock.mockResolvedValue({ setupCompleted: false });
    render(<PhoneMandatePageContent />);
    const complete = await screen.findByRole("button", { name: "Complete phone verification" });
    syncIdentityMock.mockResolvedValue({ phone_verified: true });
    fireEvent.click(complete);
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/?return_to=%2Fcircle%2Fjoin%3Finvite%3Dreal_token"));
  });

  it("retries an unknown invitation identity without redirecting or opening verification", async () => {
    shouldBypassLocalPhoneMandateMock.mockReturnValue(false);
    searchParamsMock.mockReturnValue(new URLSearchParams({ redirect: "/circle/join?invite=real_token" }));
    syncIdentityMock.mockResolvedValueOnce(null);
    render(<PhoneMandatePageContent />);
    await screen.findByRole("heading", { name: "Reconnect to continue securely" });
    expect(replace).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Complete phone verification" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("button", { name: "Complete phone verification" });
  });

  it("keeps failed admission out of the phone form and supports retry", async () => {
    shouldBypassLocalPhoneMandateMock.mockReturnValue(false);
    resolveAfterLoginMock.mockRejectedValueOnce(new Error("offline"));
    render(<PhoneMandatePageContent />);
    await screen.findByRole("heading", { name: "Reconnect to continue securely" });
    expect(replace).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Complete phone verification" })).toBeNull();
    resolveAfterLoginMock.mockResolvedValue("/register-phone?redirect=%2Fone%2Fsetup");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("button", { name: "Complete phone verification" });
    expect(bootstrapStateMock).toHaveBeenCalledWith("local-user", { force: true });
  });

});
