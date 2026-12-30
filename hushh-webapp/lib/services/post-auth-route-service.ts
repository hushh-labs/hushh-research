"use client";

import { AccountIdentityService } from "@/lib/services/account-identity-service";
import { phoneRecoveryRouteFromHref } from "@/lib/auth/phone-recovery-route";
import { AuthService } from "@/lib/services/auth-service";
import { PreVaultOnboardingService } from "@/lib/services/pre-vault-onboarding-service";
import { PreVaultUserStateService } from "@/lib/services/pre-vault-user-state-service";
import {
  buildOneChatEntry,
  buildPhoneMandateRoute,
  buildProfileVaultRoute,
  isFirebaseSessionOnlyRoute,
  isInvitationPreviewRoute,
  isOneSetupSurfaceRoute,
  normalizeInternalRouteHref,
  normalizeStaticExportPathname,
  ROUTES,
} from "@/lib/navigation/routes";
import { shouldRequirePhoneMandate } from "@/lib/services/phone-mandate-service";
import type { PreVaultOnboardingAnswers } from "@/lib/services/pre-vault-onboarding-service";

const DEFAULT_HOME_ROUTE = ROUTES.HOME;
const NO_VAULT_DEFAULT_ROUTE = ROUTES.HOME;

function normalizeRedirectPath(path: string | null | undefined): string {
  if (!path || !path.trim()) return DEFAULT_HOME_ROUTE;
  // `/` is the dual-mode entry route: invited guests see the introduction,
  // while authenticated users enter the private-agent Chat workspace.
  // Organic authentication always enters that canonical home; explicit
  // internal deep links remain untouched.
  if (path === ROUTES.HOME) return DEFAULT_HOME_ROUTE;
  const safePath = normalizeInternalRouteHref(path);
  if (!safePath) return DEFAULT_HOME_ROUTE;
  const url = new URL(safePath, "https://one.local");
  const recovery = phoneRecoveryRouteFromHref(safePath);
  if (recovery) return recovery;
  if (normalizeStaticExportPathname(url.pathname) === ROUTES.PHONE_MANDATE) {
    // A session can expire during phone verification. Its login handoff wraps
    // the invite in `redirect`; unwrap only a safe invitation target and let
    // the normal phone/setup/vault rules re-evaluate the restored account.
    const target = normalizeInternalRouteHref(url.searchParams.get("redirect"));
    return target && inviteRedirectTargetFor(target)
      ? target
      : DEFAULT_HOME_ROUTE;
  }
  return safePath;
}

function hasCompletePreVaultAnswers(
  answers: PreVaultOnboardingAnswers | null | undefined,
): boolean {
  return Boolean(
    answers?.investment_horizon &&
    answers?.drawdown_response &&
    answers?.volatility_preference,
  );
}

function isOneLocationInviteRedirect(path: string): boolean {
  const url = new URL(path, "https://one.local");
  const pathname = normalizeStaticExportPathname(url.pathname);
  return (
    isInvitationPreviewRoute(pathname) ||
    (pathname === ROUTES.CONNECT &&
      url.searchParams.get("action") === "join-circle") ||
    path === ROUTES.ONE_LOCATION ||
    path.startsWith(`${ROUTES.ONE_LOCATION}?`) ||
    path.startsWith(`${ROUTES.ONE_LOCATION}/invite/`)
  );
}

function inviteRedirectTargetFor(path: string): string | null {
  if (isOneLocationInviteRedirect(path)) return path;
  try {
    const url = new URL(path, "https://one.local");
    const pathname = normalizeStaticExportPathname(url.pathname);
    if (
      pathname !== ROUTES.PROFILE &&
      pathname !== ROUTES.PROFILE_SECURITY &&
      !isOneSetupSurfaceRoute(pathname)
    ) {
      return null;
    }
    const returnTo = normalizeInternalRouteHref(
      url.searchParams.get("return_to"),
    );
    return returnTo && isOneLocationInviteRedirect(returnTo) ? returnTo : null;
  } catch {
    return null;
  }
}

export class PostAuthRouteService {
  static async resolveAfterLogin(params: {
    userId: string;
    redirectPath?: string;
    idToken?: string;
    phoneNumber?: string | null;
    phoneVerified?: boolean | null;
    hostname?: string | null;
    allowNativeRouteAuditBypass?: boolean;
  }): Promise<string> {
    const requestedRoute = normalizeRedirectPath(params.redirectPath);
    // Navigation opens review only; the continuation API validates the old owner.
    if (phoneRecoveryRouteFromHref(requestedRoute)) return requestedRoute;
    const safeExplicitRedirect = normalizeInternalRouteHref(requestedRoute);
    const hasExplicitRedirect = Boolean(
      params.redirectPath &&
      params.redirectPath.trim() &&
      params.redirectPath !== ROUTES.HOME &&
      safeExplicitRedirect,
    );
    const fallbackRoute = safeExplicitRedirect ?? DEFAULT_HOME_ROUTE;
    const fallbackUrl = new URL(fallbackRoute, "https://one.local");
    const fallbackPathname = normalizeStaticExportPathname(
      fallbackUrl.pathname,
    );
    if (
      hasExplicitRedirect &&
      safeExplicitRedirect &&
      isFirebaseSessionOnlyRoute(fallbackUrl.pathname)
    ) {
      return safeExplicitRedirect;
    }
    const isSetupHubRedirect = fallbackPathname === ROUTES.ONE_SETUP;
    const setupReturnTo = normalizeInternalRouteHref(
      fallbackUrl.searchParams.get("return_to"),
    );
    const remoteState = await PreVaultUserStateService.bootstrapState(
      params.userId,
      { idToken: params.idToken },
    );
    // Native auth bridges can restore a valid Firebase session before their
    // local user object has hydrated `phoneNumber`. A positive backend claim
    // is authoritative for this login decision. Unknown claims must not be
    // turned into a new-account phone challenge.
    const cachedPhoneVerified = AccountIdentityService.hasVerifiedPhone(
      AccountIdentityService.peekCachedIdentity(params.userId)?.data,
    );
    let phoneVerified = params.phoneVerified === true ||
      remoteState.phoneVerified === true || cachedPhoneVerified;
    const entry = buildOneChatEntry(
      isSetupHubRedirect || fallbackPathname === ROUTES.HOME ? setupReturnTo : fallbackRoute,
    );
    if (remoteState.hasVault) {
      if (remoteState.setupCompleted === false) {
        return !isSetupHubRedirect && isOneSetupSurfaceRoute(fallbackPathname)
          ? fallbackRoute : entry;
      }
      if (isSetupHubRedirect) return entry === ROUTES.HOME ? ROUTES.HOME : setupReturnTo ?? ROUTES.HOME;
      if (fallbackRoute === ROUTES.LEGACY_ONE_KAI_ONBOARDING ||
          fallbackRoute === ROUTES.LEGACY_KAI_ONBOARDING) return DEFAULT_HOME_ROUTE;
      return fallbackRoute;
    }

    let setupResolved = PreVaultUserStateService.isSetupResolved(remoteState);
    if (!setupResolved) {
      const pending = await PreVaultOnboardingService.load(params.userId);
      const remoteUnset =
        remoteState.setupCompleted === null &&
        remoteState.setupSkipped === null &&
        remoteState.setupCompletedAt === null;
      const pendingResolved =
        pending?.completed === true &&
        Boolean(pending.completed_at) &&
        (pending.skipped === true ||
          hasCompletePreVaultAnswers(pending.answers));

      if (remoteUnset && pendingResolved) {
        const completedAtMs =
          pending.completed_at &&
          !Number.isNaN(Date.parse(pending.completed_at))
            ? Date.parse(pending.completed_at)
            : Date.now();
        try {
          await PreVaultUserStateService.updatePreVaultState(params.userId, {
            setupCompleted: true,
            setupSkipped: pending.skipped,
            setupCompletedAt: completedAtMs,
          });
        } catch (error) {
          console.warn(
            "[PostAuthRouteService] Failed local->remote pre-vault onboarding bridge:",
            error,
          );
        }
        setupResolved = true;
      }
    }

    const inviteRedirectTarget = inviteRedirectTargetFor(fallbackRoute);
    const invitePathname = inviteRedirectTarget
      ? normalizeStaticExportPathname(
          new URL(inviteRedirectTarget, "https://one.local").pathname,
        )
      : null;
    const invitationNeedsSetup = Boolean(
      invitePathname &&
      (isInvitationPreviewRoute(invitePathname) ||
        invitePathname === ROUTES.CONNECT),
    );
    const resolvedNoVaultRoute = inviteRedirectTarget
      ? invitationNeedsSetup && !setupResolved
        ? buildOneChatEntry(inviteRedirectTarget)
        : buildProfileVaultRoute(inviteRedirectTarget)
      : setupResolved
        ? NO_VAULT_DEFAULT_ROUTE
        : !isSetupHubRedirect && isOneSetupSurfaceRoute(fallbackPathname) ? fallbackRoute : entry;

    // Brand-new Google accounts may not have an identity shadow yet. Resolve
    // that missing claim through the existing identity refresh before deciding;
    // retrying bootstrap alone would keep returning unknown indefinitely.
    const requiresPhone = () => shouldRequirePhoneMandate({
      phoneNumber: params.phoneNumber,
      phoneVerified,
      hasVault: remoteState.hasVault,
      setupResolved,
      phoneMandateExempt: remoteState.phoneMandateExempt,
      hostname: params.hostname ?? (typeof window === "undefined" ? null : window.location.hostname),
      allowNativeRouteAuditBypass: params.allowNativeRouteAuditBypass,
    });
    let phoneStatusKnown = remoteState.phoneVerified != null || params.phoneVerified != null;
    if (!phoneStatusKnown && requiresPhone()) {
      const idToken = params.idToken || await AuthService.getIdToken();
      const identity = idToken
        ? await AccountIdentityService.refreshIdentityForSession(params.userId, idToken)
        : null;
      phoneStatusKnown = typeof identity?.phone_verified === "boolean";
      phoneVerified = AccountIdentityService.hasVerifiedPhone(identity);
    }

    if (requiresPhone()) {
      if (remoteState.hasVault !== false ||
          !phoneStatusKnown) {
        throw new Error("Unable to verify account onboarding. Please try again.");
      }
      return buildPhoneMandateRoute(
        inviteRedirectTarget ?? (resolvedNoVaultRoute === entry
          ? new URL(entry, "https://one.local").searchParams.get("return_to") ?? ROUTES.HOME
          : resolvedNoVaultRoute),
      );
    }

    return resolvedNoVaultRoute;
  }
}
