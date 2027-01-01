"use client";

import { useRedeemReferralAttribution } from "@/lib/referral/use-redeem-referral-attribution";

import dynamic from "next/dynamic";
import type { ReactNode } from "react";
import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";

import { PhoneMandateGuard } from "@/components/auth/phone-mandate-guard";
import { HushhLoader } from "@/components/app-ui/hushh-loader";
import {
  LocationFunnelObserver,
  LocationVaultUnlockedObserver,
} from "@/components/observability/location-funnel-observer";
import { VaultLockGuard } from "@/components/vault/vault-lock-guard";
import { useAuth } from "@/hooks/use-auth";
import { localPageOf } from "@/lib/desktop/local-pages";
import { setLocalWorkspaceActive } from "@/lib/desktop/local-principal";
import { isDesktopRuntime } from "@/lib/desktop/runtime";
import { useLocalWorkspaceActive } from "@/lib/desktop/use-local-workspace";
import {
  isOneSetupSurfaceRoute,
  isPublicRoute,
  normalizeStaticExportPathname,
  ROUTES,
} from "@/lib/navigation/routes";
import { useSessionChromeSuppression } from "@/lib/auth/use-session-chrome-suppression";
import { ScopeCommerceHostedReturn } from "@/components/consent/scope-commerce-hosted-return";

// Only the desktop app loads these screens.
const LocalEntry = dynamic(() =>
  import("@/components/local-one/local-entry").then((module) => module.LocalEntry),
);

/**
 * OneAuthGate - conditionally applies the vault + phone + onboarding guards to
 * `/one/*` routes.
 *
 * Most One surfaces are private and must stay behind VaultLockGuard +
 * PhoneMandateGuard. Root setup admission is applied once app-wide by
 * OnboardingJourneyGuard. However, a small set of One routes
 * are intentionally public - notably shared live-location links at
 * `/one/location/view/[token]` (and `/one/location/request/[token]`, the path
 * links minted before the rename still carry). Anyone who receives such a link
 * must be able to open it and view the shared live location WITHOUT signing in
 * or having a Hushh account.
 *
 * The source of truth for "which One routes are public" is `isPublicRoute()`
 * in lib/navigation/routes.ts, which the server-side middleware (proxy.ts)
 * already honors. This gate mirrors that contract on the client so the layout
 * does not redirect anonymous visitors of public links to /login.
 *
 * Guard order for private routes: authentication/vault -> phone mandate ->
 * root setup gate. The app-wide guard handles that decision after Firebase
 * identity settles, including non-One route families.
 */
/**
 * OAuth callbacks and root-setup screens need an authenticated Firebase
 * identity but cannot depend on an in-memory vault key. Setup is where a new
 * user may create or choose that vault; capability screens add their own
 * scoped vault prerequisite only when the specific operation requires it.
 * Every other private One route uses the hard vault gate below.
 */
const AUTH_ONLY_ROUTE_PREFIXES = [
  ROUTES.PROFILE_GMAIL_OAUTH_RETURN,
  ROUTES.KAI_PLAID_OAUTH_RETURN,
  ROUTES.LEGACY_ONE_KAI_PLAID_OAUTH_RETURN,
  ROUTES.ONE_IDENTITY_VERIFICATION,
  // Calendar connection lifecycle must remain reachable after Google OAuth,
  // including disconnected onboarding. Schedule reads verify Firebase plus the
  // active Calendar OAuth grant; attendance mutations still require owner HCT.
  ROUTES.CALENDAR,
  // Private Pod Tasks, Scheduled Runs, and Goals cold deep-links (including
  // push-notification launches) authenticate directly via Firebase + signed
  // pod admission while enforcing scoped vault checks on PKM operations.
  ROUTES.ONE_TASKS,
  ROUTES.ONE_TODOS,
  ROUTES.ONE_GOALS,
] as const;

function isAuthOnlyRoute(pathname: string): boolean {
  return AUTH_ONLY_ROUTE_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

/**
 * Sign-in gate without the vault wall: VaultLockGuard normally owns the
 * login redirect, so external callback routes need their own (PhoneMandateGuard
 * renders children for anonymous users rather than redirecting).
 */
function SignedInGate({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  const router = useRouter();
  useSessionChromeSuppression(loading);

  useEffect(() => {
    if (loading || user) return;
    if (typeof window !== "undefined") {
      const currentPath =
        window.location.pathname +
        window.location.search +
        window.location.hash;
      router.replace(`/login?redirect=${encodeURIComponent(currentPath)}`);
    }
  }, [loading, router, user]);

  if (loading) {
    return <HushhLoader stage="session" label="Checking session" />;
  }
  if (!user) {
    return (
      <HushhLoader stage="redirect" label="Redirecting to login" holdThroughNavigation />
    );
  }
  return <>{children}</>;
}

/** Without an account, the desktop app has no other pages than the ones in local-pages.ts. */
function OpenLocalOne() {
  const router = useRouter();
  useEffect(() => router.replace(ROUTES.HOME), [router]);
  return <HushhLoader stage="redirect" label="Opening One" holdThroughNavigation />;
}

export function OneAuthGate({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { user, loading } = useAuth();
  const localWorkspaceActive = useLocalWorkspaceActive();

  // A referral link opened before sign-in left an opaque attribution handle
  // behind. Entering One is where it is redeemed -- the person being referred
  // never opens the Referrals tab, so redeeming there would mean no referral
  // ever completes. Silent by design; see the hook.
  useRedeemReferralAttribution();

  // Mounted outside the guards on purpose: the observer needs to see the
  // pre-authentication state too, and anything rendered as a child of
  // VaultLockGuard is unmounted while the gate is redirecting.
  const funnelObserver = <LocationFunnelObserver />;

  // These exact callback/approval shells own their Firebase readiness and safe
  // failed-session UI. Do not forward their state through login redirects.
  // Device approval remains authenticated by its API; its page verifies setup.
  // Connector completion remains bound to the original authorized attempt.
  if (
    normalizeStaticExportPathname(pathname ?? "") ===
      ROUTES.PROFILE_CONNECTOR_OAUTH_RETURN ||
    normalizeStaticExportPathname(pathname ?? "") ===
      ROUTES.PROFILE_GOOGLE_OAUTH_RETURN ||
    normalizeStaticExportPathname(pathname ?? "") ===
      ROUTES.PROFILE_SECURITY_DEVICE_AUTHORIZE ||
    normalizeStaticExportPathname(pathname ?? "") ===
      ROUTES.ONE_SETUP_CLOUD_AZURE_RETURN
  ) {
    return <>{children}</>;
  }

  const withoutAccount = isDesktopRuntime() && !loading && !user;
  const inLocalWorkspace =
    isDesktopRuntime() && !loading && Boolean(user) && localWorkspaceActive;
  if ((withoutAccount || inLocalWorkspace) && localPageOf(pathname)) {
    return (
      <LocalEntry
        signedIn={Boolean(user)}
        onOpenCloud={user ? () => setLocalWorkspaceActive(false) : undefined}
      />
    );
  }

  if (isPublicRoute(pathname ?? "")) {
    return (
      <>
        {funnelObserver}
        {children}
      </>
    );
  }

  if (withoutAccount) return <OpenLocalOne />;

  if (
    isAuthOnlyRoute(pathname ?? "") ||
    isOneSetupSurfaceRoute(pathname ?? "")
  ) {
    return (
      <>
        {funnelObserver}
        <SignedInGate>
          <PhoneMandateGuard>{children}</PhoneMandateGuard>
        </SignedInGate>
      </>
    );
  }

  const guardedContent = (
    <>
      {funnelObserver}
      <VaultLockGuard>
        <LocationVaultUnlockedObserver />
        <PhoneMandateGuard>
          {children}
        </PhoneMandateGuard>
      </VaultLockGuard>
    </>
  );
  return [ROUTES.PROFILE_ACCOUNT, ROUTES.PROFILE_PAYOUTS].some(route => route === normalizeStaticExportPathname(pathname ?? ""))
    ? <ScopeCommerceHostedReturn fallback={guardedContent} />
    : guardedContent;
}
