"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";

import { ApiService } from "@/lib/services/api-service";

import {
  AppPageContentRegion,
  AppPageShell,
} from "@/components/app-ui/app-page-shell";
import { HushhLoader } from "@/components/app-ui/hushh-loader";
import calendarType from "@/components/calendar/calendar-presentation.module.css";
import mailStyles from "@/components/gmail/mail-workspace.module.css";
import { useAuth } from "@/hooks/use-auth";
import { Button } from "@/lib/morphy-ux/button";
import { ROUTES } from "@/lib/navigation/routes";
import {
  buildProfileGmailReturnPath,
  isRecoverableGmailOAuthReplayError,
  sanitizeGmailUserMessage,
  stashProfileGmailReturnStatus,
} from "@/lib/profile/mail-flow";
import {
  beginGmailOAuthCompletion,
  failGmailOAuthCompletion,
  primeConnectorStatus,
} from "@/lib/profile/gmail-connector-store";
import { GmailReceiptsService } from "@/lib/services/gmail-receipts-service";
import {
  clearGmailConnectReturn,
  readGmailConnectReturn,
} from "@/lib/profile/gmail-connect-return";
import {
  clearOnboardingConnectorIntent,
  type OnboardingConnectorIntent,
  readOnboardingConnectorIntent,
} from "@/lib/onboarding/onboarding-connector-intent";
import { PreVaultUserStateService } from "@/lib/services/pre-vault-user-state-service";
import {
  clearGmailOAuthPopupAttempt,
  notifyGmailOAuthPopupOpener,
  notifyGmailOAuthPopupOpenerFallback,
  readGmailOAuthPopupAttempt,
} from "@/lib/profile/gmail-oauth-popup";

type CompleteStage = "loading" | "completing" | "redirecting" | "error";
type OnboardingConnectorIntentRef = Pick<
  OnboardingConnectorIntent,
  "correlationId"
>;
const GMAIL_OAUTH_COMPLETION_TIMEOUT_MS = 35_000;
const GMAIL_OAUTH_RECONCILIATION_ATTEMPTS = 5;
const GMAIL_OAUTH_RECONCILIATION_DELAY_MS = 2_000;

class GmailOAuthCompletionPendingError extends Error {
  constructor() {
    super("Mail connection is still being saved.");
  }
}

function resolveErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  return "Mail connection could not be completed.";
}

async function completeGmailOAuth(params: {
  idToken: string;
  userId: string;
  code: string;
  state: string;
}) {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      GmailReceiptsService.completeConnect(params, { recordTelemetry: false }),
      new Promise<never>((_, reject) => {
        timeout = globalThis.setTimeout(() => {
          reject(new GmailOAuthCompletionPendingError());
        }, GMAIL_OAUTH_COMPLETION_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeout !== null) globalThis.clearTimeout(timeout);
  }
}

async function reconcileGmailConnection(
  idToken: string,
  userId: string,
  isComplete: (status: Awaited<ReturnType<typeof GmailReceiptsService.getStatus>>) => boolean,
) {
  for (
    let attempt = 0;
    attempt < GMAIL_OAUTH_RECONCILIATION_ATTEMPTS;
    attempt += 1
  ) {
    const status = await GmailReceiptsService.getStatus({
      idToken,
      userId,
      force: true,
    }).catch(() => null);
    if (status && isComplete(status)) return status;
    if (attempt + 1 < GMAIL_OAUTH_RECONCILIATION_ATTEMPTS) {
      await new Promise<void>((resolve) => {
        globalThis.setTimeout(resolve, GMAIL_OAUTH_RECONCILIATION_DELAY_MS);
      });
    }
  }
  return null;
}

/**
 * A same-origin OAuth popup returns the terminal state to the retained
 * opener via both postMessage (primary) and a localStorage "storage" event
 * (fallback, for when `window.opener` is null/inaccessible). The payload
 * contains no OAuth or vault material either way.
 *
 * This page only reaches here when it was opened as the retained popup (an
 * attempt marker exists in its own sessionStorage). In that case it always
 * closes itself once both channels have been attempted, regardless of
 * whether postMessage delivery succeeded, so the popup never falls through
 * to rendering the full app in place of closing. Direct/non-popup visits
 * (no attempt marker) return false and take the existing route-replace
 * recovery path instead.
 */
function settlePopupOpener(params: {
  outcome: "succeeded" | "cancelled" | "failed";
  message?: string;
}): boolean {
  const attempt = readGmailOAuthPopupAttempt();
  if (!attempt) return false;
  const settlement = {
    schemaVersion: 1 as const,
    type: "gmail_oauth_settlement" as const,
    attemptId: attempt.attemptId,
    outcome: params.outcome,
    ...(params.message ? { message: params.message } : {}),
  };
  notifyGmailOAuthPopupOpener(settlement);
  notifyGmailOAuthPopupOpenerFallback(settlement);
  clearGmailOAuthPopupAttempt();
  window.setTimeout(() => window.close(), 0);
  return true;
}

function resolvePendingGmailSetupAttempt(
  journey: Awaited<
    ReturnType<typeof PreVaultUserStateService.bootstrapState>
  > | null,
  intent: OnboardingConnectorIntentRef | null,
): OnboardingConnectorIntentRef | null {
  if (
    !journey ||
    PreVaultUserStateService.isSetupResolved(journey) ||
    journey.onboardingPhase !== "external_connector" ||
    journey.onboardingActiveCapability !== "gmail" ||
    journey.onboardingCallbackState !== "pending" ||
    typeof journey.onboardingCallbackAttemptId !== "string"
  ) {
    return null;
  }
  const durableAttemptId = journey.onboardingCallbackAttemptId.trim();
  if (!durableAttemptId) return null;
  if (intent && durableAttemptId !== intent.correlationId) return null;
  return intent ?? { correlationId: durableAttemptId };
}

async function settleGmailSetupAttempt(params: {
  userId: string;
  intent: OnboardingConnectorIntentRef;
  phase: "external_connector" | "capability_setup";
  callbackState: "cancelled" | "failed" | "succeeded";
}): Promise<boolean> {
  const journey = await PreVaultUserStateService.bootstrapState(params.userId, {
    force: true,
  }).catch(() => null);
  const pendingAttempt = resolvePendingGmailSetupAttempt(
    journey,
    params.intent,
  );
  if (!pendingAttempt) return false;
  if (!journey) return false;
  await PreVaultUserStateService.syncOnboardingJourney({
    userId: params.userId,
    phase: params.phase,
    activeCapability: "gmail",
    callbackState: params.callbackState,
    expectedJourneyUpdatedAt: journey.onboardingJourneyUpdatedAt,
    expectedCallbackAttemptId: pendingAttempt.correlationId,
  });
  return true;
}

export default function ProfileGmailOAuthReturnPageClient({
  initialCode,
  initialState,
  initialError,
  initialErrorDescription,
}: {
  initialCode: string;
  initialState: string;
  initialError: string;
  initialErrorDescription: string;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const startedRef = useRef(false);
  const { user, userId, loading } = useAuth();
  const activeOwnerIdRef = useRef<string | null>(userId);
  activeOwnerIdRef.current = userId;
  const renderedOwnerId = userId;
  useEffect(() => {
    activeOwnerIdRef.current = renderedOwnerId;
    return () => {
      if (activeOwnerIdRef.current === renderedOwnerId) {
        activeOwnerIdRef.current = null;
      }
    };
  }, [renderedOwnerId]);
  const [calendarOwner, setCalendarOwner] = useState<string | null>(null);
  const [stage, setStage] = useState<CompleteStage>("loading");
  const [error, setError] = useState<string | null>(null);
  const [returnToSetup, setReturnToSetup] = useState(false);
  const [returnToKyc, setReturnToKyc] = useState(false);

  useEffect(() => {
    if (loading || startedRef.current) return;
    startedRef.current = true;

    const liveError = String(searchParams.get("error") || "").trim();
    const liveErrorDescription = String(
      searchParams.get("error_description") || "",
    ).trim();
    const liveCode = String(searchParams.get("code") || "").trim();
    const liveState = String(searchParams.get("state") || "").trim();

    const oauthError = liveError || initialError;
    const onboardingIntent = readOnboardingConnectorIntent();
    setReturnToSetup(Boolean(onboardingIntent));
    // A connection started from the KYC screen comes back to it. Mail and setup
    // keep the return they always had, and setup is never overridden.
    const afterConnect: string =
      !onboardingIntent && readGmailConnectReturn(userId) === ROUTES.ONE_KYC
        ? ROUTES.ONE_KYC
        : ROUTES.GMAIL;
    setReturnToKyc(afterConnect === ROUTES.ONE_KYC);
    const goAfterConnect = () => {
      clearGmailConnectReturn();
      router.replace(afterConnect);
    };

    const persistEarlyCallbackOutcome = async (
      callbackState: "cancelled" | "failed",
    ) => {
      if (!userId) return;
      const durableJourney = await PreVaultUserStateService.bootstrapState(
        userId,
        { force: true },
      ).catch(() => null);
      const pendingSetupAttempt = resolvePendingGmailSetupAttempt(
        durableJourney,
        onboardingIntent,
      );
      const shouldReturnToSetup = Boolean(pendingSetupAttempt);
      setReturnToSetup(shouldReturnToSetup);
      if (!shouldReturnToSetup) return;
      await settleGmailSetupAttempt({
        userId,
        intent: pendingSetupAttempt!,
        phase: "external_connector",
        callbackState,
      }).catch((persistError) => {
        console.warn(
          "[GmailOAuthReturn] Failed to persist callback recovery:",
          persistError,
        );
      });
      clearOnboardingConnectorIntent();
    };

    const popupAttempt = readGmailOAuthPopupAttempt();
    if (!user || !userId) {
      const redirectTarget =
        typeof window !== "undefined"
          ? `${window.location.pathname}${window.location.search}`
          : ROUTES.PROFILE_GMAIL_OAUTH_RETURN;
      router.replace(`/login?redirect=${encodeURIComponent(redirectTarget)}`);
      return;
    }
    if (popupAttempt && popupAttempt.ownerId !== userId) {
      settlePopupOpener({
        outcome: "failed",
        message: "Signed-in account changed.",
      });
      return;
    }

    if (popupAttempt) setCalendarOwner(popupAttempt.presentation === "calendar" ? userId : null);

    if (oauthError) {
      const oauthErrorDescription =
        liveErrorDescription || initialErrorDescription;
      GmailReceiptsService.recordConsentFailure({
        code:
          oauthError.toLowerCase() === "access_denied"
            ? "USER_CANCELLED"
            : oauthError,
      }, userId);
      setStage("error");
      setError(
        oauthErrorDescription ||
          oauthError ||
          "Google OAuth authorization was denied.",
      );
      const outcome =
        oauthError.toLowerCase() === "access_denied" ? "cancelled" : "failed";
      const message = sanitizeGmailUserMessage(
        oauthErrorDescription || oauthError,
        {
          fallback: "Mail connection could not be completed.",
        },
      );
      if (popupAttempt) {
        // Settle the opener immediately so it resumes gracefully without
        // blocking behind optional onboarding database writes.
        settlePopupOpener({ outcome, message });
        return;
      }
      void persistEarlyCallbackOutcome(outcome);
      return;
    }

    const code = liveCode || initialCode;
    const state = liveState || initialState;
    // The one-click cloud setup borrows this ALREADY-REGISTERED return door
    // (OAuth clients cannot be edited by API, and this is the URI the client
    // provably accepts for this origin). The byoc state prefix keeps the two
    // flows unmistakable; nothing Gmail-shaped runs for it.
    if (state && state.startsWith("byoc.")) {
      if (!user?.uid || !code) {
        router.replace("/one/setup/cloud");
        return;
      }
      void ApiService.completeByocAuthorize({ code, state })
        .then(() => {
          // The completion is a background JOB now: this resolved in about a
          // second with a claim ticket, and the cloud page renders the live
          // stage checklist from the status route. Nothing to wait for here.
          router.replace(ROUTES.ONE_SETUP_CLOUD);
        })
        .catch((byocError: unknown) => {
          const raw =
            byocError instanceof Error &&
            byocError.message &&
            byocError.message !== "BYOC_AUTHORIZE_FAILED"
              ? byocError.message
              : "";
          // A transport timeout is not a server verdict: the completion keeps
          // running server-side and usually lands moments later. Say that,
          // instead of leaking "Request timed out after 60000ms" into the
          // alert (audit finding, 2026-08-21).
          const reason = /timed out|timeout/i.test(raw)
            ? "This is taking longer than expected, and your cloud may still be " +
              "finishing in the background. Wait a moment, then press Continue " +
              "again; if it already finished, the setup list will show it."
            : raw || "We could not finish setting up your cloud. Try again.";
          router.replace(
            `/one/setup/cloud?authorize_error=${encodeURIComponent(reason)}`,
          );
        });
      return;
    }
    if (!code || !state) {
      GmailReceiptsService.recordConsentFailure({
        code: "MALFORMED_CALLBACK",
      }, userId);
      setStage("error");
      setError(
        "Missing OAuth code or state. Start Connect Mail again from Mail.",
      );
      if (popupAttempt) {
        settlePopupOpener({
          outcome: "failed",
          message: "Mail connection could not be completed.",
        });
        return;
      }
      void persistEarlyCallbackOutcome("failed");
      return;
    }

    const requestedPurpose = popupAttempt?.purpose ?? "read";
    const statusSatisfiesPurpose = (
      status: Awaited<ReturnType<typeof GmailReceiptsService.getStatus>> | null,
    ): status is NonNullable<
      Awaited<ReturnType<typeof GmailReceiptsService.getStatus>>
    > =>
      Boolean(
        status?.connected &&
        (requestedPurpose !== "send" || status.send_permission_granted === true),
      );
    const completesInBackground = !popupAttempt;

    if (completesInBackground) {
      // Preserve code/state only in this in-flight closure. Putting either in
      // the Gmail URL or storage would make the faster handoff less safe.
      beginGmailOAuthCompletion(userId);
      goAfterConnect();
    } else {
      // The main Gmail window already has its shell mounted. Bring it forward
      // while this popup safely finishes the exchange, rather than leaving the
      // person staring at a transient callback window.
      try {
        window.opener?.focus();
      } catch {
        // Browser focus policy is best effort; settlement still follows.
      }
    }

    void (async () => {
      // Connecting Gmail is complete once this verified callback has stored
      // the provider result. Setup acknowledgement is useful bookkeeping, but
      // it must not hold the person on this transitional screen while Gmail
      // can render its status and receipt placeholders.
      const settleSuccessfulSetupInBackground = async () => {
        const durableJourney = await PreVaultUserStateService.bootstrapState(
          userId,
          { force: true },
        ).catch(() => null);
        const pendingSetupAttempt = resolvePendingGmailSetupAttempt(
          durableJourney,
          onboardingIntent,
        );
        try {
          if (!pendingSetupAttempt) return;

          await settleGmailSetupAttempt({
            userId,
            intent: pendingSetupAttempt,
            phase: "capability_setup",
            callbackState: "succeeded",
          }).catch((error) => {
            // Connector success remains authoritative if the resumable setup
            // echo is temporarily unavailable.
            console.warn(
              "[GmailOAuthReturn] Failed to persist setup return:",
              error,
            );
          });
        } finally {
          clearOnboardingConnectorIntent();
        }
      };
      let completionOutcomeRecorded = false;
      const recordCompletionOutcome = (result: "success" | "error") => {
        if (completionOutcomeRecorded) return;
        if (activeOwnerIdRef.current !== userId) return;
        completionOutcomeRecorded = true;
        GmailReceiptsService.recordConnectCompletion(result);
      };
      try {
        if (!completesInBackground) setStage("completing");
        const idToken = await user.getIdToken();

        const status = await completeGmailOAuth({
          idToken,
          userId,
          code,
          state,
        });
        if (!statusSatisfiesPurpose(status)) {
          throw new Error(
            requestedPurpose === "send"
              ? "Mail authorization did not grant sending permission."
              : "Mail authorization did not create an active connection.",
          );
        }
        recordCompletionOutcome("success");
        primeConnectorStatus({
          userId,
          status,
          routeHref: buildProfileGmailReturnPath(),
          source: "oauth_return",
        });
        stashProfileGmailReturnStatus(status);

        if (!completesInBackground) setStage("redirecting");
        if (popupAttempt) {
          // The opener owns setup acknowledgement and remains alive after
          // this window closes. Do not make a successful Google callback wait
          // on a separate onboarding database read before it can settle.
          if (settlePopupOpener({ outcome: "succeeded" })) return;
        }

        void settleSuccessfulSetupInBackground();
        if (!completesInBackground) goAfterConnect();
      } catch (completeError) {
        if (completeError instanceof GmailOAuthCompletionPendingError) {
          const status = await reconcileGmailConnection(
            await user.getIdToken(),
            userId,
            statusSatisfiesPurpose,
          );
          if (statusSatisfiesPurpose(status)) {
            recordCompletionOutcome("success");
            primeConnectorStatus({
              userId,
              status,
              routeHref: buildProfileGmailReturnPath(),
              source: "oauth_return",
            });
            stashProfileGmailReturnStatus(status);
            if (!completesInBackground) setStage("redirecting");
            if (popupAttempt) {
              if (settlePopupOpener({ outcome: "succeeded" })) return;
            }
            void settleSuccessfulSetupInBackground();
            if (!completesInBackground) goAfterConnect();
            return;
          }
        }
        if (isRecoverableGmailOAuthReplayError(completeError)) {
          try {
            const idToken = await user.getIdToken();
            const status = await GmailReceiptsService.getStatus({
              idToken,
              userId,
              force: true,
            });
            if (statusSatisfiesPurpose(status)) {
              recordCompletionOutcome("success");
              primeConnectorStatus({
                userId,
                status,
                routeHref: buildProfileGmailReturnPath(),
                source: "oauth_return",
              });
              stashProfileGmailReturnStatus(status);
              if (!completesInBackground) setStage("redirecting");
              if (popupAttempt) {
                if (settlePopupOpener({ outcome: "succeeded" })) return;
              }

              void settleSuccessfulSetupInBackground();
              if (!completesInBackground) goAfterConnect();
              return;
            }
          } catch {
            // Fall through to the standard error path if status refresh fails.
          }
        }
        recordCompletionOutcome("error");
        if (completesInBackground) {
          failGmailOAuthCompletion(
            userId,
            sanitizeGmailUserMessage(completeError, {
              fallback:
                "Mail connection could not be completed. Try again from Mail.",
            }),
          );
          return;
        }
        setStage("error");
        setError(resolveErrorMessage(completeError));
        if (popupAttempt) {
          settlePopupOpener({
            outcome: "failed",
            message: sanitizeGmailUserMessage(completeError, {
              fallback: "Mail connection could not be completed.",
            }),
          });
          return;
        }
        const durableJourney = await PreVaultUserStateService.bootstrapState(
          userId,
          { force: true },
        ).catch(() => null);
        const pendingSetupAttempt = resolvePendingGmailSetupAttempt(
          durableJourney,
          onboardingIntent,
        );
        if (pendingSetupAttempt) {
          await settleGmailSetupAttempt({
            userId,
            intent: pendingSetupAttempt,
            phase: "external_connector",
            callbackState: "failed",
          }).catch(() => undefined);
          clearOnboardingConnectorIntent();
        }
      }
    })();
  }, [
    initialCode,
    initialError,
    initialErrorDescription,
    initialState,
    loading,
    router,
    searchParams,
    user,
    userId,
  ]);

  const isCloudReturn = (searchParams.get("state") || initialState || "").startsWith("byoc.");
  const calendar = !isCloudReturn && Boolean(userId && calendarOwner === userId);
  const presentationClass = isCloudReturn ? "" : calendar ? calendarType.scope : `${mailStyles.typography} ${mailStyles.callback}`;

  if (stage !== "error") {
    return (
      <AppPageShell
        as="div"
        width="reading"
        className={`${presentationClass} flex min-h-[60vh] items-center justify-center`}
        data-connect-type-scale={calendar ? "page" : undefined}
        nativeTest={{
          routeId: "/one/profile/gmail/oauth/return",
          marker: "native-route-profile-gmail-return",
          authState: user?.uid ? "authenticated" : "pending",
          dataState:
            stage === "redirecting" ? "redirect-valid" : "unavailable-valid",
          errorCode: error ? "gmail_oauth" : null,
          errorMessage: error,
        }}
      >
        <AppPageContentRegion className="flex min-h-[60vh] items-center justify-center">
          <HushhLoader
            className={isCloudReturn || calendar ? undefined : mailStyles.callbackStatus}
            labelClassName={calendar ? calendarType.support : undefined}
            label={
              isCloudReturn
                ? "Setting up your cloud. This can take a few minutes…"
                : stage === "redirecting"
                  ? "Opening Gmail…"
                  : "Connecting your Gmail…"
            }
          />
        </AppPageContentRegion>
      </AppPageShell>
    );
  }

  return (
    <AppPageShell
      as="div"
      width="reading"
      className={`${presentationClass} flex min-h-[60vh] items-center justify-center`}
      data-connect-type-scale={calendar ? "page" : undefined}
      nativeTest={{
        routeId: "/one/profile/gmail/oauth/return",
        marker: "native-route-profile-gmail-return",
        authState: user?.uid ? "authenticated" : "pending",
        dataState: "unavailable-valid",
        errorCode: "gmail_oauth",
        errorMessage: error,
      }}
    >
      <AppPageContentRegion className="flex min-h-[60vh] items-center justify-center">
        <div className="w-full max-w-md rounded-2xl border border-border/60 bg-card/80 p-5 text-center shadow-sm">
          <h1 className={calendar ? `${calendarType.setup} text-foreground` : "text-lg font-semibold text-foreground"}>
            Mail connection needs attention
          </h1>
          <p className={`mt-2 text-muted-foreground ${calendar ? calendarType.support : "text-sm"}`}>{error}</p>
          <Button
            onClick={() => {
              clearGmailConnectReturn();
              router.replace(
                returnToSetup
                  ? ROUTES.ONE_SETUP
                  : returnToKyc
                    ? ROUTES.ONE_KYC
                    : buildProfileGmailReturnPath(),
              );
            }}
            className="mt-4 w-full"
          >
            {returnToSetup ? "Back to setup" : returnToKyc ? "Back to KYC" : "Back to Mail"}
          </Button>
        </div>
      </AppPageContentRegion>
    </AppPageShell>
  );
}
