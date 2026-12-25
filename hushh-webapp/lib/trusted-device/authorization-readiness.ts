"use client";

import { hasExplicitIncompleteSetup } from "@/lib/onboarding/onboarding-journey-phase";

import { useEffect, useState } from "react";
import { ROUTES } from "@/lib/navigation/routes";
import { PreVaultUserStateService } from "@/lib/services/pre-vault-user-state-service";

export type DevicePrerequisite = "login_required" | "account_setup_required";
/** `phone_required` is page guidance only; Puppy One is still told `account_setup_required`. */
type Readiness = DevicePrerequisite | "phone_required" | "checking" | "unavailable" | "ready";

export const DEVICE_PREREQUISITE_STEPS = {
  login_required: {
    title: "Sign in to connect",
    message:
      "Sign in to One and you’ll come back here to approve this computer. Puppy One waits about five minutes.",
    action: "Sign in to One",
    href: ROUTES.LOGIN,
  },
  account_setup_required: {
    title: "Finish setting up One",
    message:
      "You’re signed in. Finish setting up your account, then try connecting again from Puppy One.",
    action: "Continue setup",
    // Login sends a signed-in owner straight to their unfinished setup step.
    href: ROUTES.LOGIN,
  },
  phone_required: {
    title: "Verify your phone",
    message:
      "You’re signed in. Verify your phone number, then try connecting again from Puppy One.",
    action: "Verify phone",
    // Login skips the phone step for an owner who already finished setup.
    href: ROUTES.PROFILE_ACCOUNT_PHONE,
  },
} as const;

/** Sign-in that returns to this same approval, so one attempt is enough. */
export function deviceSignInHref(request: Record<string, string | undefined>): string {
  const query = new URLSearchParams(
    Object.entries(request).filter((entry): entry is [string, string] => Boolean(entry[1])),
  );
  const approval = `${ROUTES.PROFILE_SECURITY_DEVICE_AUTHORIZE}?${query}`;
  return `${ROUTES.LOGIN}?redirect=${encodeURIComponent(approval)}`;
}

/** Negative callback only: no credentials, approval code, or arbitrary redirect. */
export function devicePrerequisiteCallback(
  redirectUri: string,
  state: string,
  error: DevicePrerequisite,
): string | null {
  if (!/^[A-Za-z0-9_-]{16,256}$/.test(state)) return null;
  try {
    const url = new URL(redirectUri);
    if (
      url.protocol !== "http:" ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      !url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/callback"
    )
      return null;
    url.searchParams.set("state", state);
    url.searchParams.set("error", error);
    return url.toString();
  } catch {
    return null;
  }
}

export function useDeviceAuthorizationReadiness(
  userId: string | null,
  authLoading: boolean,
  sessionVerificationRequired = false,
): Readiness {
  const [result, setResult] = useState<{
    owner: string;
    state: Readiness;
  } | null>(null);
  useEffect(() => {
    if (authLoading || !userId || sessionVerificationRequired) return;
    let active = true;
    setResult({ owner: userId, state: "checking" });
    const timer = setTimeout(() => {
      if (active) setResult({ owner: userId, state: "unavailable" });
      active = false;
    }, 30_000);
    void PreVaultUserStateService.bootstrapState(userId, { force: true })
      .then((state) => {
        if (!active) return;
        let readiness: Readiness = "ready";
        if (
          state.userId !== userId ||
          state.hasVault == null ||
          state.phoneVerified == null
        ) {
          readiness = "unavailable";
        } else if (!state.hasVault || hasExplicitIncompleteSetup(state)) {
          readiness = "account_setup_required";
        } else if (!state.phoneVerified) {
          readiness = "phone_required";
        }
        setResult({ owner: userId, state: readiness });
      })
      .catch(() => {
        if (active) setResult({ owner: userId, state: "unavailable" });
      })
      .finally(() => clearTimeout(timer));
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [authLoading, userId, sessionVerificationRequired]);
  if (authLoading) return "checking";
  if (!userId) return "login_required";
  if (sessionVerificationRequired) return "unavailable";
  return result?.owner === userId ? result.state : "checking";
}
