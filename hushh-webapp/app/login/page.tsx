"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useLocalOnboardingActionHandler } from "@/lib/agent/local-onboarding-actions";
import { Button } from "@/components/ui/button";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";

import { detectInAppBrowser, referralFromFragment } from "@/lib/auth/in-app-browser";
import { isNative } from "@/lib/capacitor/platform";
import { rememberPendingAttribution } from "@/lib/referral/pending-attribution";
import { InAppBrowserSignIn } from "@/components/onboarding/InAppBrowserSignIn";
import { AuthStep } from "@/components/onboarding/AuthStep";
import { HushhLoader } from "@/components/app-ui/hushh-loader";
import { NativeRouteMarker } from "@/components/app-ui/native-route-marker";
import { useAuth } from "@/hooks/use-auth";
import {
  AUTH_SESSION_NOTICE_QUERY_PARAM,
  loginRouteWithoutAuthSessionNotice,
  readAuthSessionLandingNotice,
} from "@/lib/auth/session-invalidation";
import { normalizeInternalRouteHref, ROUTES } from "@/lib/navigation/routes";
import { captureInboundReferralAttribution } from "@/lib/referral/attribution-handoff";

function useSafeAuth() {
  try {
    return useAuth();
  } catch {
    return null;
  }
}

/** Deletion outcomes render as one in-flow banner above sign-in, never also as a floating toast. */
const INLINE_DELETION_NOTICE_CODES: ReadonlySet<string> = new Set([
  "account_deleted_cloud_pending", "account_deleted", "account_deleted_ready_to_start_fresh",
  "account_deletion_finishing", "account_deletion_requested", "account_deletion_identity_retained",
  "account_deletion_uncertain",
]);

function LoginContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const auth = useSafeAuth();
  const [freshSelected, setFreshSelected] = useState(false);
  const [deletionNotice] = useState(() => {
    const notice = readAuthSessionLandingNotice(searchParams);
    return notice && INLINE_DELETION_NOTICE_CODES.has(notice.code) ? notice : null;
  });
  const showDeletionNotice = Boolean(deletionNotice && !auth?.user && !auth?.accountRegistration);
  const canChooseFresh = showDeletionNotice && deletionNotice?.code === "account_deleted_cloud_pending" && !freshSelected;
  useLocalOnboardingActionHandler("auth.deletion_start_fresh", async () => {
    if (!canChooseFresh) return { status: "blocked", summary: "Fresh sign-in is not on this screen." };
    setFreshSelected(true);
    return { status: "succeeded", summary: "Choose your sign-in to start fresh." };
  });
  useLocalOnboardingActionHandler("auth.deletion_done", async () => {
    if (!canChooseFresh) return { status: "blocked", summary: "Deletion confirmation is not on this screen." };
    router.replace("/");
    return { status: "started", summary: "Opening welcome.", routeAfter: "/" };
  });
  const consumedNoticeRef = useRef<string | null>(null);
  const searchParamsString = searchParams.toString();
  // Empty means an organic sign-in. Do not manufacture `/` as a redirect:
  // it is the public welcome route and must never participate in private
  // capability/persona routing after authentication. Reject external URLs
  // at the login entry boundary (CASA AL2 5.1.2).
  const redirectPath = normalizeInternalRouteHref(searchParams.get("redirect")) ?? "";

  const browser = typeof window === "undefined"
    ? null
    : detectInAppBrowser(navigator.userAgent, isNative());

  useEffect(() => {
    const referral = referralFromFragment(window.location.hash);
    if (!referral || redirectPath !== ROUTES.ONE_HOME) return;
    rememberPendingAttribution(referral);
    window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
  }, [redirectPath]);

  useEffect(() => {
    void captureInboundReferralAttribution(
      ROUTES.LOGIN,
      searchParamsString ? `?${searchParamsString}` : "",
    );
  }, [searchParamsString]);

  useEffect(() => {
    const rawNotice = searchParams.get(AUTH_SESSION_NOTICE_QUERY_PARAM);
    if (!rawNotice) {
      consumedNoticeRef.current = null;
      return;
    }

    // React Strict Mode replays effects in development. Treat the complete
    // landing query as the one-shot identity so neither the toast nor the URL
    // cleanup fires twice during that replay.
    if (consumedNoticeRef.current === searchParamsString) return;
    consumedNoticeRef.current = searchParamsString;

    const notice = readAuthSessionLandingNotice(searchParams);
    if (notice && !INLINE_DELETION_NOTICE_CODES.has(notice.code)) {
      toast.error(notice.message, { id: notice.toastId });
    }

    // Scrub valid and invalid values alike. This prevents refresh/back from
    // replaying a stale terminal-session notice and preserves `redirect`.
    // This is query hygiene, not an application navigation. Replacing the
    // browser entry directly avoids an RSC round trip that could leave the
    // sensitive reason-bearing URL visible while Login is offline or the
    // backend is unavailable.
    window.history.replaceState(
      window.history.state,
      "",
      loginRouteWithoutAuthSessionNotice(searchParams),
    );
  }, [searchParams, searchParamsString]);

  return (
    <>
      {showDeletionNotice && deletionNotice && (
        <div
          role="status"
          className={
            canChooseFresh
              ? "mx-4 mt-5 max-w-[28rem] rounded-[var(--app-radius-md)] border border-[color:var(--app-accent-border)] bg-[color:var(--app-accent-tint)] px-4 py-3 text-center type-footnote text-[color:var(--app-label)] sm:mx-auto"
              : "fixed inset-x-4 top-4 z-20 mx-auto max-w-[28rem] rounded-[12px] bg-[#e2eaf7] px-4 py-3 text-center text-[14px] leading-[20px] text-[#1d1d1f]"
          }
        >
          {deletionNotice.message}
        </div>
      )}
      {canChooseFresh ? (
        <div className="mx-auto mt-5 flex max-w-[28rem] gap-3 px-4">
          <Button type="button" data-voice-control-id="login_deletion_start_fresh"
            onClick={() => setFreshSelected(true)}>Start fresh</Button>
          <Button type="button" variant="outline" data-voice-control-id="login_deletion_done"
            onClick={() => router.replace("/")}>Done</Button>
        </div>
      ) : (
        <AuthStep
          redirectPath={redirectPath}
          compact
          browserHandoff={browser && <InAppBrowserSignIn platform={browser} redirectPath={redirectPath} />}
        />
      )}
    </>
  );
}

export default function LoginPage() {
  return (
    <>
      <NativeRouteMarker
        routeId="/login"
        marker="native-route-login"
        authState="anonymous"
        dataState="loaded"
      />
      {/* Hold the boot surface on the redirect that brought the person here,
          so the frame before AuthStep mounts is not an empty one. */}
      <Suspense fallback={<HushhLoader stage="redirect" label="Opening sign in..." />}>
        <LoginContent />
      </Suspense>
    </>
  );
}
