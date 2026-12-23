"use client";

import { NativeEmailWorkspace } from "@/components/gmail/native-email-workspace";
import { useCallback } from "react";
import { CheckCircle2, Loader2, Mail } from "@/components/icons";
import { useRouter } from "next/navigation";

import { AskOneButton } from "@/components/agent/ask-one-button";
import {
  AppPageContentRegion,
  AppPageHeaderRegion,
  AppPageShell,
} from "@/components/app-ui/app-page-shell";
import { PageHeader } from "@/components/app-ui/page-sections";
import { SurfaceInset, SurfaceStack } from "@/components/app-ui/surfaces";
import { Skeleton } from "@/components/ui/skeleton";
import { useAuth } from "@/hooks/use-auth";
import { peekPrivateGoogleConnectorStatuses } from "@/lib/cache/connector-status-cache";
import { usePrivateMailSession } from "@/lib/mail/private-mail-session";
import { knownConnectorCustody } from "@/lib/one/connector-custody";
import { useGmailConnectorStatus } from "@/lib/profile/gmail-connector-store";
import { Button } from "@hushh/morphy/ui/button";
import { navigateToAgentChat } from "@/lib/navigation/agent-navigation";
import { ROUTES } from "@/lib/navigation/routes";
import { snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

/**
 * A compact entry point for Gmail-powered drafting. The connection itself is
 * owned by the Gmail workspace so the app has exactly one OAuth/token store.
 */
export function EmailAgentPageClient() {
  const router = useRouter();
  const { user, userId, loading: authLoading } = useAuth();
  const mailSession = usePrivateMailSession();
  const privateCustody = Boolean(
    mailSession?.private || (userId && knownConnectorCustody(userId) === true),
  );
  const warmPeek = userId
    ? peekPrivateGoogleConnectorStatuses(userId, snapshotVaultSessionEpoch())
    : null;
  const idTokenProvider = useCallback(
    () => (user?.getIdToken ? user.getIdToken() : Promise.resolve("")),
    [user],
  );
  const gmail = useGmailConnectorStatus({
    userId: userId || null,
    enabled: Boolean(userId) && !authLoading && !privateCustody,
    idTokenProvider: user?.getIdToken ? idTokenProvider : null,
    routeHref: ROUTES.EMAIL_AGENT,
    refreshKey: userId || "",
  });

  const warmGmailStatus = warmPeek?.data.statuses.gmail;
  const privateConnected = Boolean(
    mailSession?.selected ||
      (mailSession?.accounts.some((row) => row.status === "connected" && row.capabilities.read)) ||
      warmGmailStatus === "connected",
  );
  const connected = mailSession?.private
    ? privateConnected
    : privateConnected || gmail.presentation.isConnected;
  const hasWarmState = Boolean(
    connected ||
      warmGmailStatus !== undefined ||
      (mailSession && !mailSession.resolving),
  );
  const isInitialLoading =
    authLoading ||
    (!hasWarmState && (mailSession ? mailSession.resolving : gmail.loadingStatus));
  const isLiveSyncing = Boolean(
    connected &&
      (mailSession?.revalidating ||
        mailSession?.briefUpdating ||
        gmail.syncingRun ||
        gmail.refreshingStatus),
  );
  const connectedEmail =
    mailSession?.selected?.email ||
    mailSession?.accounts.find((row) => row.email)?.email ||
    gmail.status?.google_email ||
    null;

  const dataState = isInitialLoading
    ? "loading"
    : connected
      ? "loaded"
      : "unavailable-valid";

  const openOneForDraft = useCallback(() => {
    // Enter with an empty composer; only the owner's instruction starts a turn.
    navigateToAgentChat();
  }, []);

  const introduction = "Use Mail context to classify receipts and inbox activity, then draft mail with One. Every mail message stays editable and needs your final Send click.";
  const explanation = connected
    ? "One can use your Gmail connection for receipt and inbox context, and help draft a mail message. Review each draft, then click Send when you are ready."
    : "Connect Gmail once to classify receipts and inbox context, and to prepare approval-gated mail drafts. One will never send from a chat reply.";
  const fallback = (
    <AppPageShell
      as="main"
      width="agent"
      headerContentSpacing="compact"
      className="min-h-[calc(100dvh-var(--app-top-content-offset,6rem)-var(--app-bottom-content-clearance,7rem))]"
      nativeTest={{
        routeId: ROUTES.EMAIL_AGENT,
        marker: "native-route-email-agent",
        authState: user ? "authenticated" : "pending",
        dataState,
      }}
    >
      <AppPageHeaderRegion>
        <PageHeader
          title="Mail Agent"
          description={introduction}
        />
      </AppPageHeaderRegion>
      <AppPageContentRegion>
        <SurfaceStack compact>
          {isInitialLoading ? (
            <SurfaceInset aria-busy="true" aria-label="Loading Gmail connection" className="space-y-4 px-4 py-5 sm:px-5">
              <Skeleton className="h-4 w-28" />
              <Skeleton className="h-7 w-44" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-10 w-44" />
            </SurfaceInset>
          ) : connected ? (
            <SurfaceInset className="space-y-4 px-4 py-5 transition-[opacity,transform] duration-150 ease-(--motion-curve-enter) sm:px-5">
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 items-start gap-3">
                  <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600" aria-hidden />
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="font-semibold text-foreground">Gmail connected</h2>
                      {connectedEmail ? (
                        <span className="truncate rounded-full bg-foreground/[0.05] px-2.5 py-0.5 text-xs font-medium text-muted-foreground dark:bg-white/[0.08]">
                          {connectedEmail}
                        </span>
                      ) : null}
                    </div>
                    <p className="text-sm leading-6 text-muted-foreground">
                      {explanation}
                    </p>
                  </div>
                </div>
                {isLiveSyncing ? (
                  <span
                    role="status"
                    data-testid="mail-agent-live-sync-pill"
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[color:var(--app-accent)]/20 bg-[color:var(--app-accent)]/10 px-2.5 py-1 text-xs font-medium text-[color:var(--app-accent)]"
                  >
                    <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
                    <span>Syncing</span>
                  </span>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <AskOneButton onClick={openOneForDraft}>
                  Ask One about Mail
                </AskOneButton>
                <Button
                  type="button"
                  variant="none"
                  effect="fade"
                  onClick={() => router.push(ROUTES.GMAIL)}
                  className="w-full sm:w-auto"
                >
                  Open Mail workspace
                </Button>
              </div>
            </SurfaceInset>
          ) : (
            <SurfaceInset className="space-y-4 px-4 py-5 transition-[opacity,transform] duration-150 ease-(--motion-curve-enter) sm:px-5">
              <div className="flex items-start gap-3">
                <Mail className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" aria-hidden />
                <div className="space-y-1">
                  <h2 className="font-semibold text-foreground">Connect Gmail</h2>
                  <p className="text-sm leading-6 text-muted-foreground">
                    {explanation}
                  </p>
                </div>
              </div>
              <Button type="button" onClick={() => router.push(ROUTES.GMAIL)} className="w-full sm:w-auto">
                <Mail className="mr-2 h-4 w-4" />
                Connect Gmail
              </Button>
            </SurfaceInset>
          )}
        </SurfaceStack>
      </AppPageContentRegion>
    </AppPageShell>
  );
  return <NativeEmailWorkspace owner={userId || null} loading={isInitialLoading} connected={connected}
    introduction={introduction} explanation={explanation} askOne={openOneForDraft} openMail={() => router.push(ROUTES.GMAIL)} fallback={fallback} />;

}
