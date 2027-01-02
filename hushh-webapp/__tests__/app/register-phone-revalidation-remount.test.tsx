import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { describe, expect, it, vi } from "vitest";

import type { PhoneVerificationFlowProps } from "@/components/auth/phone-verification-flow";
import { PhoneMandatePageContent } from "@/app/register-phone/page";

/**
 * The bug this file exists for.
 *
 * A person entered their number, pressed Send code, and saw "Verification code
 * sent". The OTP screen never appeared -- they were put back on the phone form,
 * forever, and could not finish phone verification at all.
 *
 * Nothing was wrong with the verification flow. The page returned a fullscreen
 * loader whenever `useAuth().loading` was true, which UNMOUNTS
 * PhoneVerificationFlow. Its `step` lives in useState, so the OTP screen was
 * destroyed. And `loading` is not "still booting": the web auth observer sets
 * it true on every re-validation, and starting Firebase phone verification
 * triggers one.
 *
 * So the contract is about identity, not about a revalidation flag: once a user
 * is present, this page must never tear its own subtree down.
 */

const { replace, authState } = vi.hoisted(() => ({
  replace: vi.fn(),
  authState: {
    search: "",
    current: {
      user: { uid: "u1", phoneNumber: null } as Record<string, unknown> | null,
      loading: false,
    },
  },
}));

let mountCount = 0;

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
  usePathname: () => "/register-phone",
  useSearchParams: () => new URLSearchParams(authState.search),
}));
vi.mock("@/components/app-ui/hushh-loader", () => ({
  HushhLoader: ({ label }: { label: string }) => <p>{label}</p>,
}));
vi.mock("@/components/app-ui/native-route-marker", () => ({
  NativeRouteMarker: () => null,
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

// Stands in for the real flow. It counts mounts and keeps a piece of local
// state, which is exactly what a remount destroys.
vi.mock("@/components/auth/phone-verification-flow", async importOriginal => {
  const { PhoneVerificationFlow } = await importOriginal<typeof import("@/components/auth/phone-verification-flow")>();
  return {
    PhoneVerificationFlow: (props: PhoneVerificationFlowProps) => {
      const { onStepChange, onCompleted } = props;
      const [step, setStep] = useState("phone");
      useEffect(() => {
        mountCount += 1;
      }, []);
      return (
        <div>
          <p>step: {step}</p>
          {props.verifiedHandoff && (
          <PhoneVerificationFlow {...props} onStepChange={undefined} onBackStepChange={undefined} />
        )}
          <button type="button" onClick={() => {
            setStep("code");
            onStepChange?.("code");
          }}>
            Send code
          </button>
          {step === "code" && (
            <button type="button" onClick={() => {
              setStep("linked");
              void onCompleted();
              onStepChange?.("linked");
            }}>
              Confirm
            </button>
          )}
        </div>
      );
    },
  };
});

vi.mock("@/lib/firebase/auth-context", () => ({
  useAuth: () => ({
    user: authState.current.user,
    // Generation-0 accounts: the application owner equals the Firebase UID.
    userId: (authState.current.user?.uid as string | undefined) ?? null,
    loading: authState.current.loading,
    phoneNumber: null,
    startPhoneVerification: vi.fn(),
    confirmPhoneVerification: vi.fn(),
    refreshUser: vi.fn(),
    signOut: vi.fn(),
  }),
}));
vi.mock("@/lib/services/account-identity-service", () => ({
  AccountIdentityService: {
    syncCurrentUser: vi.fn().mockResolvedValue({ phone_verified: false }),
    hasVerifiedPhone: () => false,
  },
}));
vi.mock("@/lib/services/onboarding-route-cookie", () => ({
  setOnboardingFlowActiveCookie: vi.fn(),
  setOnboardingRequiredCookie: vi.fn(),
}));
vi.mock("@/lib/services/post-auth-route-service", () => ({
  PostAuthRouteService: { resolveAfterLogin: vi.fn().mockResolvedValue("/register-phone?redirect=%2Fone%2Fsetup") },
}));
vi.mock("@/lib/services/pre-vault-user-state-service", () => ({
  PreVaultUserStateService: {
    bootstrapState: vi.fn().mockResolvedValue(null),
    isSetupResolved: () => false,
    syncOnboardingJourney: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock("@/lib/services/phone-mandate-service", () => ({
  shouldBypassPhoneMandateForLocalhost: () => false,
}));
vi.mock("@/lib/finance/actions/voice-surface-metadata", () => ({
  usePublishVoiceSurfaceMetadata: vi.fn(),
}));
vi.mock("@/lib/onboarding/onboarding-journey-phase", () => ({
  resolvePostPhoneOnboardingPhase: () => "setup_hub",
}));

describe("the phone mandate page survives an auth re-validation", () => {
  it("does not unmount the verification flow when loading flips true for a signed-in person", async () => {
    mountCount = 0;
    authState.current = {
      user: { uid: "u1", phoneNumber: null },
      loading: false,
    };

    const view = render(<PhoneMandatePageContent />);
    await screen.findByText("step: phone");
    // The async admission can commit the DOM before its passive mount effect.
    await waitFor(() => expect(mountCount).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: "Send code" }));
    await screen.findByText("step: code");

    // Starting Firebase phone verification republishes auth state, and the web
    // observer sets loading=true while it re-validates the session.
    authState.current = { ...authState.current, loading: true };
    view.rerender(<PhoneMandatePageContent />);

    // The flow must still be on screen. If the page swapped in a loader, the
    // step state is already gone.
    await waitFor(() => {
      expect(screen.queryByText("step: code")).not.toBeNull();
    });
    expect(screen.queryByText("Loading phone verification")).toBeNull();

    authState.current = { ...authState.current, loading: false };
    view.rerender(<PhoneMandatePageContent />);
    await screen.findByText("step: code");

    // One mount for the whole cycle. Two means the OTP screen would have been
    // destroyed mid-verification.
    expect(mountCount).toBe(1);
  });

  it("keeps the verified heading while the new phone routes forward", async () => {
    let finish!: () => void;
    const token = new Promise<void>(resolve => { finish = resolve; });
    const getIdToken = vi.fn().mockReturnValue(token);
    authState.current = { user: { uid: "fresh-owner", getIdToken }, loading: false };
    replace.mockClear();
    render(<PhoneMandatePageContent />);
    fireEvent.click(await screen.findByRole("button", { name: "Send code" }));
    await screen.findByText("step: code");
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(getIdToken).toHaveBeenCalledOnce());
    expect(replace).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/^Phone verified$/);
    await act(async () => { finish(); });
    await waitFor(() => expect(replace).toHaveBeenCalledOnce());
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/^Phone verified$/);
  });

  it("still shows the loader while no user is present", async () => {
    mountCount = 0;
    authState.current = { user: null, loading: true };

    render(<PhoneMandatePageContent />);
    await screen.findByText("Loading phone verification");
    expect(mountCount).toBe(0);
  });
  it("clears the pending code when the authenticated owner changes", async () => {
    authState.current = { user: { uid: "owner-a" }, loading: false };
    const view = render(<PhoneMandatePageContent />);
    fireEvent.click(await screen.findByRole("button", { name: "Send code" }));
    await screen.findByText("step: code");
    authState.current = { user: { uid: "owner-b" }, loading: false };
    view.rerender(<PhoneMandatePageContent />);
    await screen.findByText("step: phone");
    expect(screen.queryByText("step: code")).toBeNull();
  });
});

it("opens explicit setup verification for an unverified account with a preserved vault", async () => {
  const { PostAuthRouteService } = await import("@/lib/services/post-auth-route-service");
  vi.mocked(PostAuthRouteService.resolveAfterLogin).mockResolvedValue("/one/setup");
  authState.search = "redirect=%2Fone%2Fsetup";
  authState.current = { user: { uid: "reset-owner", phoneNumber: null }, loading: false };
  replace.mockClear();
  try {
    render(<PhoneMandatePageContent />);
    await screen.findByText("step: phone");
    expect(replace).not.toHaveBeenCalled();
  } finally {
    authState.search = "";
    vi.mocked(PostAuthRouteService.resolveAfterLogin).mockResolvedValue("/register-phone?redirect=%2Fone%2Fsetup");
  }
});
