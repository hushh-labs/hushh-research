"use client";

import { Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Loader2Icon } from "@/components/icons";

import { buildConnectorSignInReturnHref } from "@/lib/navigation/profile-pane";
import { ExternalConnectorService } from "@/lib/services/external-connector-service";
import { useVault } from "@/lib/vault/vault-context";
import { useAuth } from "@/hooks/use-auth";
import {
  isDrivePopupReturn,
  notifyDrivePopup,
  readDrivePopupAttempt,
} from "@/lib/profile/drive-oauth-popup";
import {
  isCuratedPopupReturn,
  notifyCuratedPopup,
  readCuratedPopupAttempt,
} from "@/lib/profile/curated-connector-popup";
import {
  markDriveChatRecoveryReturned,
  readDriveChatRecoveryHandoff,
} from "@/lib/agent/drive-oauth-chat-recovery";
import { Button } from "@/components/ui/button";
import {
  clearMeetingReviewOAuthReturn,
  meetingReviewReturnHref,
  readMeetingReviewOAuthReturn,
} from "@/lib/consent/meeting-review-return";
import { VaultLockGuard } from "@/components/vault/vault-lock-guard";
import { saveCustomConnectorOAuthResult } from "@/lib/connections/custom-connector-configuration";
import { rememberRefreshedMcpCatalog } from "@/lib/connections/custom-mcp-catalog-handoff";
import { snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";

type ReturnStatus = "connected" | "verifying" | "failed" | "cancelled";

function providerError(search: URLSearchParams): "cancelled" | "failed" | null {
  if (!search.has("error")) return null;
  return search.get("error")?.toLowerCase() === "access_denied" ? "cancelled" : "failed";
}

function returnStatus(
  result: { connectorId: string; status: string } | null | undefined,
  expectedId: string,
): ReturnStatus {
  if (result?.connectorId !== expectedId) return "failed";
  return result.status === "connected" || result.status === "verifying" ? result.status : "failed";
}

// The opener rechecks access after a successful exchange. Until then, a
// pending verification is not evidence that the connection is active.
function popupOutcome(status: ReturnStatus) {
  return status === "connected" || status === "verifying" ? "succeeded" : status;
}

function signInMessage(status: ReturnStatus, drive: boolean) {
  const subject = drive ? "Google Drive sign-in" : "Sign-in";
  if (status === "connected") return `${subject} complete.`;
  if (status === "verifying") return `${subject} is still being verified.`;
  if (status === "cancelled") return `${subject} was cancelled.`;
  return `${subject} was not completed.`;
}

function DrivePopupReturn() {
  const { user, loading } = useAuth();
  const details = useRef<{
    code: string | null;
    state: string | null;
    error: ReturnType<typeof providerError>;
  } | null>(null);
  const started = useRef(false);
  const ownerGeneration = useRef(0);
  useLayoutEffect(() => {
    const generation = ownerGeneration.current + 1;
    ownerGeneration.current = generation;
    started.current = false;
    return () => {
      ownerGeneration.current = generation + 1;
      started.current = false;
    };
  }, [user?.uid]);
  const [message, setMessage] = useState("Finishing Google Drive sign-in…");
  const [finished, setFinished] = useState(false);
  // Set when this authorization began from one meeting-file request, so the
  // organizer has a working way back to that exact request.
  const [reviewHref, setReviewHref] = useState<string | null>(null);
  useEffect(() => {
    if (!details.current) {
      const search = new URL(window.location.href).searchParams;
      details.current = {
        code: search.get("code"),
        state: search.get("state"),
        error: providerError(search),
      };
      // Do not retain provider codes/state in navigation history or outgoing referrers.
      window.history.replaceState(null, "", window.location.pathname);
    }
    if (loading || started.current) return;
    started.current = true;
    const generation = ownerGeneration.current;
    const attempt = readDrivePopupAttempt();
    const { code, state, error } = details.current;
    const finish = (status: ReturnStatus) => {
      if (ownerGeneration.current !== generation) return;
      if (attempt) notifyDrivePopup(attempt, popupOutcome(status));
      details.current = null;
      const review = readMeetingReviewOAuthReturn(user?.uid);
      if (review) {
        clearMeetingReviewOAuthReturn();
        setReviewHref(meetingReviewReturnHref(review.requestId));
      }
      const destination = review ? "the meeting request" : "chat";
      const retry = status === "failed" || status === "cancelled";
      setMessage(`${signInMessage(status, true)} Return to ${destination}${retry ? " and try again" : ""}.`);
      setFinished(true);
      window.close();
    };
    if (!attempt || !code || !state || error || !user) {
      finish(error ?? "failed");
      return;
    }
    // Firebase identity is verified against the existing vault-authorized
    // server attempt; the opener never transfers its Vault Owner token.
    void user
      .getIdToken()
      .then((idToken) => {
        if (ownerGeneration.current !== generation) return null;
        return ExternalConnectorService.completeWebOAuth({
          idToken,
          code,
          state,
          attemptId: attempt.attemptId,
        });
      })
      .then((result) => {
        finish(returnStatus(result, "google_drive"));
      })
      .catch(() => finish("failed"));
  }, [loading, user]);
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-4 px-6 text-center">
      {finished ? null : <Loader2Icon className="size-5 animate-spin text-muted-foreground motion-reduce:animate-none" aria-hidden />}
      <p role="status" className="text-sm text-muted-foreground">
        {message}
      </p>
      {finished && reviewHref ? (
        <Button asChild className="min-h-11">
          <Link href={reviewHref}>Back to the request</Link>
        </Button>
      ) : null}
      {finished ? (
        <Button className="min-h-11" variant={reviewHref ? "outline" : "default"} onClick={() => window.close()}>
          Close window
        </Button>
      ) : null}
    </div>
  );
}

// A curated connector (Notion, HubSpot, Attio, ...) signs in through the same
// in-session popup as Drive. The popup has no vault key: it finishes with the
// Firebase identity against the attempt the opener's vault-authorized start
// created, then reports a redacted outcome and closes.
function CuratedPopupReturn() {
  const { user, loading } = useAuth();
  const details = useRef<{
    code: string | null;
    state: string | null;
    error: ReturnType<typeof providerError>;
  } | null>(null);
  const started = useRef(false);
  const ownerGeneration = useRef(0);
  useLayoutEffect(() => {
    const generation = ownerGeneration.current + 1;
    ownerGeneration.current = generation;
    started.current = false;
    return () => {
      ownerGeneration.current = generation + 1;
      started.current = false;
    };
  }, [user?.uid]);
  const [message, setMessage] = useState("Finishing connection…");
  const [finished, setFinished] = useState(false);
  useEffect(() => {
    if (!details.current) {
      const search = new URL(window.location.href).searchParams;
      details.current = {
        code: search.get("code"),
        state: search.get("state"),
        error: providerError(search),
      };
      // Do not retain provider codes/state in navigation history or outgoing referrers.
      window.history.replaceState(null, "", window.location.pathname);
    }
    if (loading || started.current) return;
    started.current = true;
    const generation = ownerGeneration.current;
    const attempt = readCuratedPopupAttempt();
    const { code, state, error } = details.current;
    const finish = (status: ReturnStatus) => {
      if (ownerGeneration.current !== generation) return;
      if (attempt) notifyCuratedPopup(attempt, popupOutcome(status));
      details.current = null;
      const retry = status === "failed" || status === "cancelled";
      setMessage(`${signInMessage(status, false)} Return to chat${retry ? " and try again" : ""}.`);
      setFinished(true);
      window.close();
    };
    if (!attempt || !code || !state || error || !user) {
      finish(error ?? "failed");
      return;
    }
    void user
      .getIdToken()
      .then((idToken) => {
        if (ownerGeneration.current !== generation) return null;
        return ExternalConnectorService.completeWebOAuth({
          idToken,
          code,
          state,
          attemptId: attempt.attemptId,
        });
      })
      .then((result) => {
        finish(returnStatus(result, attempt.connectorId));
      })
      .catch(() => finish("failed"));
  }, [loading, user]);
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-4 px-6 text-center">
      {finished ? null : <Loader2Icon className="size-5 animate-spin text-muted-foreground motion-reduce:animate-none" aria-hidden />}
      <p role="status" className="text-sm text-muted-foreground">
        {message}
      </p>
      {finished ? (
        <Button className="min-h-11" onClick={() => window.close()}>
          Close window
        </Button>
      ) : null}
    </div>
  );
}

function ConnectorOAuthReturnRouter() {
  const captured = useRef(false);
  const [customPhase, setCustomPhase] = useState<"fresh" | "running" | "saved" | "failed" | "cancelled">("fresh");
  const [popup, setPopup] = useState<"drive" | "curated" | false | null>(null);
  const [fullPageDetails, setFullPageDetails] = useState<{
    code: string | null;
    state: string | null;
    error: ReturnType<typeof providerError>;
    attemptId: string | null;
    ownerUserId: string | null;
    issuer: string | null;
    customConnector?: { connectorId: string; revision: string };
    curatedConnector?: { connectorId: string };
    returnTo?: "connector_settings";
  } | null>(null);
  useEffect(() => {
    if (captured.current) return;
    captured.current = true;
    const search = new URL(window.location.href).searchParams;
    // Popup returns are routed before any vault guard: the popup has no vault key.
    const popupKind = isDrivePopupReturn(search.get("state"))
      ? "drive"
      : isCuratedPopupReturn(search.get("state"))
        ? "curated"
        : false;
    if (!popupKind) {
      const handoff = readDriveChatRecoveryHandoff();
      if (handoff?.reason === "web_full_page" && handoff.returnTo !== "connector_settings") {
        markDriveChatRecoveryReturned({
          attemptId: handoff.attemptId,
          reason: "web_full_page",
        });
      }
      setFullPageDetails({
        code: search.get("code"),
        state: search.get("state"),
        error: providerError(search),
        attemptId: handoff?.reason === "web_full_page" ? handoff.attemptId : null,
        ownerUserId: handoff?.reason === "web_full_page" ? handoff.ownerUserId ?? null : null,
        issuer: search.get("iss"),
        customConnector: handoff?.customConnector,
        curatedConnector: handoff?.curatedConnector,
        returnTo: handoff?.returnTo,
      });
      // A full-page return may wait for vault unlock. Keep provider codes and
      // signed state only in this mounted component, never in browser history.
      window.history.replaceState(null, "", window.location.pathname);
    }
    setPopup(popupKind);
  }, []);
  if (popup === null || (popup === false && !fullPageDetails)) return null;
  if (popup === "curated") return <CuratedPopupReturn />;
  return popup ? (
    <DrivePopupReturn />
  ) : (
    <VaultLockGuard>
      {fullPageDetails?.customConnector ? <CustomConnectorOAuthReturnContent details={fullPageDetails} phase={customPhase} onPhase={setCustomPhase} /> : <ConnectorOAuthReturnContent details={fullPageDetails!} />}
    </VaultLockGuard>
  );
}

type CustomOAuthPhase = "fresh" | "running" | "saved" | "failed" | "cancelled";
function CustomConnectorOAuthReturnContent({ details, phase, onPhase }: { phase: CustomOAuthPhase;
  onPhase: (phase: CustomOAuthPhase) => void; details: {
  code: string | null; state: string | null; error: ReturnType<typeof providerError>;
  attemptId: string | null; ownerUserId: string | null; issuer: string | null;
  customConnector?: { connectorId: string; revision: string };
  returnTo?: "connector_settings";
} }) {
  const { userId } = useAuth();
  const { vaultKey, vaultOwnerToken, ownerTokenStatus } = useVault();
  const router = useRouter();
  // Every sign-in returns to Connectors in the Profile pane: over One when it
  // started in Profile, over the chat when it started there.
  const returnHref = buildConnectorSignInReturnHref(
    details.returnTo === "connector_settings" ? "connector_settings" : "chat",
  );
  const returnLabel = "Connectors";
  const started = useRef(false);
  const mounted = useRef(true);
  const [message, setMessage] = useState("Finishing connection…");
  const [finished, setFinished] = useState(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (ownerTokenStatus === "renewing" || !userId || !vaultKey || !vaultOwnerToken) return;
    if (details.ownerUserId !== userId) {
      setMessage(`Could not save this connection. Return to ${returnLabel} with the original account.`);
      setFinished(true);
      return;
    }
    if (started.current) return;
    // This phase lives above VaultLockGuard. Re-unlock must not replay a
    // single-use callback whose exchange/save may already have succeeded.
    if (phase !== "fresh") {
      setMessage(phase === "saved" ? `Sign-in complete. Refresh tools in ${returnLabel}.`
        : phase === "running" ? `Sign-in was interrupted. Return to ${returnLabel} to check the connection.`
        : phase === "cancelled" ? "Sign-in was cancelled."
        : `Connection was not completed. Return to ${returnLabel} and sign in again.`);
      setFinished(true);
      return;
    }
    started.current = true;
    onPhase("running");
    let savedSuccessfully = false;
    const owner = snapshotValidatedAuthSessionOwner();
    const epoch = snapshotVaultSessionEpoch();
    const current = () => Boolean(mounted.current && owner?.userId === userId &&
      isValidatedAuthSessionOwnerCurrent(owner) && isVaultSessionEpochCurrent(epoch));
    const connector = details.customConnector;
    const controller = new AbortController();
    const run = async () => {
      if (details.ownerUserId !== userId || !connector || !details.attemptId || !current()) throw new Error("Invalid return.");
      if (details.error) {
        await ExternalConnectorService.privateMcpOAuth({ vaultOwnerToken, connectorId: connector.connectorId,
          operation: "cancel", payload: { attemptId: details.attemptId, revision: connector.revision },
          signal: controller.signal, isEffectCurrent: current });
        if (current()) setMessage(signInMessage(details.error, false));
        onPhase(details.error);
        return;
      }
      if (!details.code || !details.state) throw new Error("Invalid return.");
      const result = await ExternalConnectorService.privateMcpOAuth({ vaultOwnerToken, connectorId: connector.connectorId,
        operation: "complete", payload: { attemptId: details.attemptId, revision: connector.revision,
          code: details.code, state: details.state, issuer: details.issuer }, signal: controller.signal, isEffectCurrent: current });
      const saved = await saveCustomConnectorOAuthResult({ userId, vaultKey, vaultOwnerToken },
        connector.connectorId, connector.revision, result,
        { confirmedByUser: true, surface: Capacitor.getPlatform() === "ios" ? "ios" : Capacitor.getPlatform() === "android" ? "android" : "web", source: "connector_oauth_return" }, current);
      if (saved?.connectorId !== connector.connectorId || !saved.revision || saved.revision === connector.revision) {
        throw new Error("Unverified sign-in result.");
      }
      savedSuccessfully = true;
      onPhase("saved");
      try {
        const tools = await ExternalConnectorService.refreshMcpCatalog({ vaultOwnerToken, configuration: saved,
          signal: controller.signal, isEffectCurrent: current });
        if (current()) {
          rememberRefreshedMcpCatalog({ ownerUserId: userId, vaultEpoch: epoch,
            connectorId: saved.connectorId, configurationRevision: saved.revision, tools });
          setMessage("Sign-in complete. Tools refreshed.");
        }
      } catch {
        if (current()) setMessage(`Sign-in complete. Tools couldn’t refresh. Try Refresh tools in ${returnLabel}.`);
      }
    };
    void run().catch(() => {
      if (!savedSuccessfully) onPhase("failed");
      if (current()) setMessage(`Could not save this connection. Return to ${returnLabel} and sign in again.`);
    })
      .finally(() => { if (current()) setFinished(true); });
  }, [details, userId, vaultKey, vaultOwnerToken, ownerTokenStatus, phase, onPhase, returnLabel]);
  return <div className="flex min-h-[50vh] flex-col items-center justify-center gap-4 px-6 text-center">
    <p role="status" className="text-sm text-muted-foreground">{message}</p>
    {finished ? <Button className="min-h-11" onClick={() => router.replace(returnHref)}>Return to {returnLabel}</Button> : null}
  </div>;
}

function ConnectorOAuthReturnContent({ details }: {
  details: {
    code: string | null;
    state: string | null;
    error: ReturnType<typeof providerError>;
    attemptId: string | null;
    ownerUserId: string | null;
    curatedConnector?: { connectorId: string };
    returnTo?: "connector_settings";
  };
}) {
  const router = useRouter();
  const { vaultOwnerToken, ownerTokenStatus } = useVault();
  const { user, userId } = useAuth();
  const started = useRef(false);
  const [message, setMessage] = useState("Finishing connection…");

  useEffect(() => {
    if (ownerTokenStatus === "renewing" || started.current) return;
    started.current = true;

    const { code, state, error } = details;
    const expectedId = details.curatedConnector?.connectorId ?? "google_drive";
    const drive = !details.curatedConnector;
    const failure = `${signInMessage("failed", drive)} Try signing in again when you return.`;

    // Connectors is a Profile section, not a page: the return opens it in the
    // Profile pane. The pane address is used directly so the native bundle,
    // which has no server to redirect /one/profile/connectors, lands there too.
    const connectorsHref = buildConnectorSignInReturnHref(
      details.returnTo === "connector_settings" ? "connector_settings" : "chat",
    );
    // An organizer who started this from one meeting-file request goes back to
    // that exact request (it re-checks sign-in and Vault on arrival), never to
    // a generic connections screen. Anything else keeps its destination.
    const resolveReturnHref = () => {
      if (details.curatedConnector || !userId) return connectorsHref;
      const review = readMeetingReviewOAuthReturn(userId);
      if (!review) return connectorsHref;
      clearMeetingReviewOAuthReturn();
      return meetingReviewReturnHref(review.requestId);
    };

    if (error) {
      setMessage(error === "cancelled" ? signInMessage(error, drive) : failure);
      globalThis.setTimeout(() => router.replace(resolveReturnHref()), 1500);
      return;
    }
    if (
      !vaultOwnerToken || !code || !state ||
      (details.attemptId && (!user || !userId || details.ownerUserId !== userId))
    ) {
      setMessage(failure);
      globalThis.setTimeout(() => router.replace(resolveReturnHref()), 1500);
      return;
    }

    // A curated connector's attempt lives in the generic v2 lifecycle, which the
    // owner-token completion route finalizes; the Drive-only popup route never may.
    void (details.attemptId && !details.curatedConnector
      ? user!.getIdToken().then((idToken) => ExternalConnectorService.completeWebOAuth({
          idToken,
          state,
          code,
          attemptId: details.attemptId!,
        }))
      : ExternalConnectorService.completeOAuthConnect({
          vaultOwnerToken,
          state,
          code,
        }))
      .then((result) => {
        const status = returnStatus(result, expectedId);
        setMessage(status === "failed" ? failure : `${signInMessage(status, drive)} Taking you back…`);
      })
      .catch(() => setMessage(failure))
      .finally(() => {
        globalThis.setTimeout(() => router.replace(resolveReturnHref()), 1500);
      });
  }, [details, router, user, userId, vaultOwnerToken, ownerTokenStatus]);

  return (
    <div className="flex min-h-[50vh] items-center justify-center px-6 text-center">
      <p className="text-muted-foreground text-sm">{message}</p>
    </div>
  );
}

export default function ConnectorOAuthReturnPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-[50vh] items-center justify-center px-6 text-center">
          <p className="text-muted-foreground text-sm">Finishing connection…</p>
        </div>
      }
    >
      <ConnectorOAuthReturnRouter />
    </Suspense>
  );
}
