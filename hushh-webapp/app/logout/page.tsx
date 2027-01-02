/**
 * Logout Page
 * ===========
 *
 * Handles user logout - clears ALL vault data and signs out from Firebase.
 * SECURITY: Must clear localStorage + sessionStorage for vault security.
 */

"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { AppPageShell } from "@/components/app-ui/app-page-shell";
import { HushhLoader } from "@/components/app-ui/hushh-loader";
import { auth } from "@/lib/firebase/config";
import { AuthService } from "@/lib/services/auth-service";
import { ApiService } from "@/lib/services/api-service";
import {
  clearLocalStorage,
  clearLocalStorageKeys,
  clearSessionStorage,
} from "@/lib/utils/session-storage";
import { useStepProgress } from "@/lib/progress/step-progress-context";
import { lastAdmittedOwnerFor, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { useOneConversationSession } from "@/lib/agent/one-conversation-session";
import { ROUTES } from "@/lib/navigation/routes";
import {
  purgeLogoutIndexedDatabases,
  RUNTIME_ENVIRONMENT_BOUNDARY_KEY,
} from "@/lib/runtime/environment-boundary";
import { OnboardingLocalService } from "@/lib/services/onboarding-local-service";
import {
  setOnboardingFlowActiveCookie,
  setOnboardingRequiredCookie,
} from "@/lib/services/onboarding-route-cookie";

// Device cleanup is keyed by the application owner, which differs from the
// Firebase UID once an account has started fresh.
function departingOwner(): string | null {
  const firebaseUid = auth.currentUser?.uid ?? null;
  return snapshotValidatedAuthSessionOwner()?.userId ?? lastAdmittedOwnerFor(firebaseUid) ?? firebaseUid;
}

export default function LogoutPage() {
  const router = useRouter();
  const { registerSteps, completeStep, reset } = useStepProgress();

  // Register 1 step: Logout
  useEffect(() => {
    registerSteps(1);
    return () => reset();
  }, [registerSteps, reset]);

  useEffect(() => {
    const replaceWithHome = () => {
      if (typeof window !== "undefined") {
        window.location.replace(ROUTES.HOME);
        return;
      }
      router.replace(ROUTES.HOME);
    };

    const handleLogout = async () => {
      const storageKeysToClear = [
        "vault_key",
        "user_id",
        "user_uid",
        "user_email",
        "user_displayName",
        "user_photo",
        "user_emailVerified",
        "user_phoneNumber",
        "user_creationTime",
        "user_lastSignInTime",
        "user_providerData",
        "passkey_credential_id",
      ];

      const owner = departingOwner();
      const idToken =
        typeof auth.currentUser?.getIdToken === "function"
          ? await auth.currentUser.getIdToken().catch(() => null)
          : null;
      const envBoundary =
        typeof window !== "undefined"
          ? (() => {
              try {
                return window.localStorage.getItem(RUNTIME_ENVIRONMENT_BOUNDARY_KEY);
              } catch {
                return null;
              }
            })()
          : null;

      try {
        // Revoke Firebase refresh tokens & clear httpOnly session cookie server-side
        // before discarding client credentials (CASA AL2 2.2.1).
        try {
          await ApiService.deleteSession(idToken);
        } catch (e) {
          console.warn("⚠️ Failed to clear session cookie:", e);
        }

        // Sign out from Firebase & native auth stores first so SDK cleanup completes
        // before wiping browser storage (CASA AL2 6.6.1).
        await AuthService.signOut(owner);
        CacheSyncService.onAuthSignedOut(owner);
        useOneConversationSession.getState().clearSession();

        // Wipe ALL user/session data from localStorage, sessionStorage & IndexedDB.
        clearLocalStorageKeys(storageKeysToClear);
        clearLocalStorage();
        if (envBoundary && typeof window !== "undefined") {
          try {
            window.localStorage.setItem(RUNTIME_ENVIRONMENT_BOUNDARY_KEY, envBoundary);
          } catch {
            // ignore restricted storage
          }
        }
        await clearSessionStorage();
        await purgeLogoutIndexedDatabases();

        // Reset landing/onboarding entry markers so sign-out returns to Intro on "/".
        await OnboardingLocalService.clearMarketingSeen();
        await OnboardingLocalService.markForceIntroOnce();
        setOnboardingRequiredCookie(false);
        setOnboardingFlowActiveCookie(false);
        if (typeof document !== "undefined") {
          const secureAttr =
            typeof window !== "undefined" && window.location?.protocol === "https:"
              ? "; Secure"
              : "";
          document.cookie = `sidebar_state=; path=/; max-age=0; SameSite=Lax${secureAttr}`;
        }

        // Step 1: Logout complete
        completeStep();

        replaceWithHome();
      } catch (error) {
        console.error("Logout failed:", error);
        completeStep(); // Complete step on error
        try {
          await OnboardingLocalService.clearMarketingSeen();
          await OnboardingLocalService.markForceIntroOnce();
        } catch (onboardingError) {
          console.warn("[LogoutPage] Failed to reset onboarding flags:", onboardingError);
        }
        setOnboardingRequiredCookie(false);
        setOnboardingFlowActiveCookie(false);
        // Still clear storage and redirect even if Firebase logout fails
        clearLocalStorage();
        clearSessionStorage();
        await purgeLogoutIndexedDatabases();
        CacheSyncService.onAuthSignedOut(owner);
        useOneConversationSession.getState().clearSession();
        replaceWithHome();
      }
    };

    handleLogout();
  }, [router, completeStep]);

  return (
    <AppPageShell
      as="div"
      width="reading"
      className="flex min-h-72 items-center justify-center"
      nativeTest={{
        routeId: "/logout",
        marker: "native-route-logout",
        authState: "redirecting",
        dataState: "redirect-valid",
      }}
    >
      <HushhLoader variant="inline" label="Signing out" />
    </AppPageShell>
  );
}
