"use client";

import { VaultUnlockDialog } from "@/components/vault/vault-unlock-dialog";
import { useVault } from '@/lib/vault/vault-context';
import { TaskAlertDialogContent } from "@/lib/morphy-ux/ui/task-surfaces";
import { snapshotVaultSessionEpoch } from '@/lib/vault/session-epoch';
import { useGoogleConnectorTransitionReview } from '@/components/connections/google-connector-transition-review';
import { knownConnectorCustody, ownerUsesPrivateConnectorCustody, rememberPrivateConnectorCustody } from '@/lib/one/connector-custody';
import { connectGoogleConnector, connectRefusalMessage, preloadHostedGoogleConnect } from '@/lib/one/google-native-connect';
import { privateGoogleAccounts } from '@/lib/services/private-google-connections';
import { requestGoogleConnectorPhoneHandoff } from '@/lib/one/google-connector-intent';

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { CheckCircle2, Loader2 } from "@/components/icons";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";

import { NativeCalendarRoute, NativeCalendarReactOnly, type CalendarNativeSection } from "./native-calendar-workspace";
import { CalendarConnectedWorkspace } from "@/components/calendar/calendar-connected-workspace";
import { connectGmailInPlace } from "@/lib/connections/google-connect-in-place";
import { CalendarFollowupsService } from "@/lib/services/calendar-followups-service";
import { connectNativeGoogleFollowupMail } from "@/lib/google/native-google-oauth";
import { resolveRuntimeFrontendUrl } from "@/lib/runtime/settings";
import { AskOneButton } from "@/components/agent/ask-one-button";
import { Button } from "@/components/ui/button";
import {
  AppPageContentRegion,
  AppPageShell,
} from "@/components/app-ui/app-page-shell";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { SetupCompletionFooter } from "@/components/onboarding/setup/setup-completion-footer";
import {
  CALENDAR_SETUP_REGION_CLASSNAME,
  CALENDAR_SETUP_SHELL_CLASSNAME,
} from "@/components/calendar/calendar-agent-page-layout";
import { CalendarConnectHero } from "@/components/calendar/calendar-connect-hero";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import { CalendarCompactAction } from "@/components/calendar/calendar-compact-action";
import presentationStyles from "@/components/calendar/calendar-presentation.module.css";

import { useAuth } from "@/hooks/use-auth";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { HushhAuth } from "@/lib/capacitor";
import { pollCalendarMeetingGrant, reconcileUnsettledCalendarPopup } from "@/lib/calendar/calendar-oauth-settlement";
import {
  clearCalendarSetupOAuthReturn,
  markCalendarSetupOAuthReturn,
  type CalendarMeetingReturnContext,
} from "@/lib/calendar/calendar-oauth-journey";
import { calendarDisconnectReview } from "@/lib/calendar/calendar-account-status";
import {
  GoogleCalendarService,
  type CalendarDisconnectReview,
  type GoogleCalendarStatus,
} from "@/lib/services/google-calendar-service";
import { GoogleCalendarError } from "@/lib/services/google-calendar-transport";
import { morphyToast } from "@/lib/morphy-ux/morphy";
import { trackEvent } from "@/lib/observability/client";
import { captureProductAttempt } from "@/lib/observability/product-activity-client";
import { openCalendarChat } from "@/lib/calendar/calendar-chat-handoff";
import { ROUTES } from "@/lib/navigation/routes";
import {
  acknowledgeGoogleOAuthSettlement,
  calendarAccountHash,
  clearGoogleOAuthAttempt,
  createGoogleOAuthPopupAttempt,
  hasCalendarMeetingFileGrant,
  consumeStoredGoogleOAuthPopupSettlement,
  isGoogleOAuthPopupSettlement,
  navigateGoogleOAuthPopup,
  openGoogleOAuthPopup,
  persistGoogleOAuthSameWindowAttempt,
  readGoogleOAuthPopupSettlement,
  type GoogleOAuthPopupSettlement,
} from "@/lib/google/google-oauth-popup";
import { waitForOAuthPopup } from "@/lib/profile/drive-oauth-popup";
import { CalendarConnectIcon } from "./calendar-connect-icon";

const CALENDAR_OAUTH_POPUP_TIMEOUT_MS = 120_000;

type CalendarAgentPageProps = {
  journeyVariant?: "workspace" | "onboarding";
  onConnectionStateChange?: (connected: boolean) => void;
  onFinishSetup?: () => void;
  onSkipSetup?: () => void;
  finishingSetup?: boolean;
  skippingSetup?: boolean;
  /** OAuth callback is persisting the encrypted Google credential. */
  connectionPending?: boolean;
};

/**
 * Calendar's normal and onboarding surfaces share one owner-bound connection
 * body. The OAuth callback returns to this agent workspace; no profile-level
 * connected-apps surface owns Calendar anymore.
 */
export function CalendarAgentPage({
  journeyVariant = "workspace",
  onConnectionStateChange,
  onFinishSetup,
  onSkipSetup,
  finishingSetup = false,
  skippingSetup = false,
  connectionPending = false,
}: CalendarAgentPageProps) {
  const { user, userId, loading } = useAuth();
  const { vaultKey, vaultOwnerToken } = useVault();
  const [unlockOwner, setUnlockOwner] = useState<ReturnType<typeof snapshotValidatedAuthSessionPrincipal>>(null);
  const unlockActive = unlockOwner && unlockOwner.ownerId === userId && isValidatedAuthSessionOwnerCurrent(unlockOwner);
  const nativeFrame = useRef<HTMLDivElement | null>(null);
  const { confirmTransition, transitionDialog, transitionPending } = useGoogleConnectorTransitionReview(userId ?? undefined, snapshotVaultSessionEpoch());
  const renderedOwnerId = userId;
  const latestUserRef = useRef(user);
  const latestOwnerIdRef = useRef(userId);
  useEffect(() => {
    latestUserRef.current = user;
    latestOwnerIdRef.current = userId;
  }, [user, userId]);
  const activeOwnerIdRef = useRef<string | null>(renderedOwnerId);
  activeOwnerIdRef.current = renderedOwnerId;
  useEffect(() => {
    activeOwnerIdRef.current = renderedOwnerId;
    return () => {
      if (activeOwnerIdRef.current === renderedOwnerId) {
        activeOwnerIdRef.current = null;
      }
    };
  }, [renderedOwnerId]);
  const identity = useMemo(() => Symbol(`calendar-page-${Boolean(renderedOwnerId)}`), [renderedOwnerId]);
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const statusRequestRef = useRef(0);
  const [statusSnapshot, setStatusSnapshot] = useState<{
    identity: symbol; value: GoogleCalendarStatus | null; error: string | null;
  }>({ identity, value: null, error: null });
  const status = statusSnapshot.identity === identity ? statusSnapshot.value : null;
  const statusError = statusSnapshot.identity === identity ? statusSnapshot.error : null;
  // A verified connect/disconnect supersedes any earlier status request.
  const setStatus = (value: GoogleCalendarStatus | ((current: GoogleCalendarStatus | null) => GoogleCalendarStatus)) => {
    statusRequestRef.current += 1;
    setStatusSnapshot((current) => ({
      identity,
      error: null,
      value: typeof value === "function"
        ? value(current.identity === identity ? current.value : null) : value,
    }));
  };
  const [busy, setBusyState] = useState(false);
  const busyRef = useRef(false);
  const setBusy = (value: boolean) => { busyRef.current = value; setBusyState(value); };
  const [disconnectConfirmOpen, setDisconnectConfirmOpen] = useState(false);
  const [disconnectAccountId, setDisconnectAccountId] = useState("default");
  /** The account and login the owner is looking at in the dialog; the removal is held to exactly this. */
  const [disconnectReview, setDisconnectReview] = useState<CalendarDisconnectReview | null>(null);
  /** Open the removal dialog for one account, bound to that account as it is shown now. */
  const reviewDisconnect = (accountId = "default") => {
    setDisconnectAccountId(accountId);
    setDisconnectReview(calendarDisconnectReview(status, accountId));
    setDisconnectConfirmOpen(true);
  };
  const disconnectTriggerRef = useRef<HTMLButtonElement | null>(null);
  // Google's opener policy can sever the popup's WindowProxy, so
  // `popup.closed` is not evidence of anything. The shared handler settles on
  // the exact callback, an explicit Cancel sign-in, or bounded expiry.
  const popupCancelRef = useRef<AbortController | null>(null);
  const popupLifetimeRef = useRef<AbortController | null>(null);
  const [popupWaiting, setPopupWaiting] = useState(false);
  useEffect(() => {
    const lifetime = new AbortController();
    popupLifetimeRef.current = lifetime;
    return () => lifetime.abort();
  }, []);

  useEffect(() => {
    setBusy(false);
    setPopupWaiting(false);
    setDisconnectConfirmOpen(false);
    setUnlockOwner(null);
    return () => {
      statusRequestRef.current += 1;
      popupCancelRef.current?.abort();
    };
  }, [identity]);

  const refresh = useCallback(async () => {
    const currentUser = latestUserRef.current;
    if (!currentUser || connectionPending) return null;
    const operationOwnerId = latestOwnerIdRef.current;
    if (!operationOwnerId || operationOwnerId !== renderedOwnerId) return null;
    const request = ++statusRequestRef.current;
    const isCurrent = () => identityRef.current === identity &&
      statusRequestRef.current === request && activeOwnerIdRef.current === operationOwnerId;
    setStatusSnapshot((current) => ({
      identity,
      value: current.identity === identity ? current.value : null,
      error: null,
    }));
    try {
      const idToken = await currentUser.getIdToken();
      if (!isCurrent()) return null;
      const next = await GoogleCalendarService.status(idToken, operationOwnerId);
      if (!isCurrent()) return null;
      if (next.private_agent_required || knownConnectorCustody(operationOwnerId) === true) preloadHostedGoogleConnect();
      setStatusSnapshot({ identity, value: next, error: null });
      return next;
    } catch (error) {
      if (!isCurrent()) return null;
      setStatusSnapshot((current) => ({
        identity,
        value: current.identity === identity ? current.value : null,
        error: "Calendar connection couldn’t load. Try again.",
      }));
      throw error;
    }
  }, [connectionPending, renderedOwnerId, identity]);

  useEffect(() => {
    void refresh().catch((error) => {
      if (identityRef.current !== identity) return;
      toast.error(
        error instanceof Error
          ? error.message
          : "Unable to load Calendar connection.",
        { className: presentationStyles.toast },
      );
    });
  }, [refresh, identity]);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("calendar") === "error") {
      morphyToast.error("Google Calendar was not connected. Please try again.", { className: presentationStyles.toast });
    }
  }, []);

  const connected = Boolean(
    (status?.connected === true && status.status !== "needs_reauth") ||
    status?.accounts?.some(account => account.connected),
  );

  useEffect(() => {
    onConnectionStateChange?.(connected);
  }, [connected, onConnectionStateChange]);

  /**
   * `mailAccess` adds Gmail to the same Google consent. It is requested only for
   * a brand-new account (the first, or one added), never when renewing a lapsed one.
   */
  const connect = async (accessLevel: "read" | "manage" = "manage", includeCalendarList = false, additional = false,
    accountId?: string, includeMeetingFiles = false,
    { meetingReturn, mailAccess = false }: { meetingReturn?: CalendarMeetingReturnContext; mailAccess?: boolean } = {}) => {
    if (!user || !userId || busyRef.current || unlockActive) return;
    const targetAccountId = accountId || "default";
    const strictMeetingUpgrade = Boolean(meetingReturn);
    const meetingAccount = status?.accounts?.find(item => item.account_id === targetAccountId);
    if (!additional && status?.connected && status.access_level === "manage") accessLevel = "manage";
    includeCalendarList = includeCalendarList || includeMeetingFiles || (!additional && status?.calendar_list_access === true);
    const operationOwnerId = userId;
    const principal = snapshotValidatedAuthSessionPrincipal();
    if (!principal || principal.ownerId !== operationOwnerId) return;
    const request = ++statusRequestRef.current;
    const lifetime = popupLifetimeRef.current;
    const isCurrent = () => !lifetime?.signal.aborted && isValidatedAuthSessionOwnerCurrent(principal) &&
      identityRef.current === identity &&
      statusRequestRef.current === request && activeOwnerIdRef.current === operationOwnerId &&
      latestOwnerIdRef.current === operationOwnerId;
    // Status normally settled custody for this session. Keep the shared popup
    // in the original gesture, but never reserve one for a locked private owner.
    const vaultEpoch = snapshotVaultSessionEpoch();
    const custodyCurrent = () => isCurrent() && snapshotVaultSessionEpoch() === vaultEpoch;
    const offerUnlock = () => {
      if (custodyCurrent()) setUnlockOwner(principal);
    };
    let checkedPrivate: boolean | undefined;
    if ((!vaultKey || !vaultOwnerToken) && !strictMeetingUpgrade) {
      const known = status?.private_agent_required === true || knownConnectorCustody(operationOwnerId);
      if (known === undefined) {
        setBusy(true);
        try {
          checkedPrivate = await ownerUsesPrivateConnectorCustody(operationOwnerId);
        } catch {
          if (custodyCurrent()) toast.error("Calendar connection couldn’t load. Try again.", { className: presentationStyles.toast });
          return;
        } finally {
          if (identityRef.current === identity && activeOwnerIdRef.current === operationOwnerId) setBusy(false);
        }
        if (!custodyCurrent()) return;
      }
      if (known || checkedPrivate) {
        offerUnlock();
        return;
      }
    }
    const native = Capacitor.isNativePlatform();
    const privateConnector = checkedPrivate === true || status?.private_agent_required === true || knownConnectorCustody(operationOwnerId) === true;
    // Only Hub OAuth needs a placeholder window. Google's private flow opens its own.
    const attempt = native || privateConnector
      ? null
      : createGoogleOAuthPopupAttempt("calendar", {
          ownerId: operationOwnerId,
          accessLevel,
          calendarAdditional: additional,
          meetingFiles: includeMeetingFiles,
          ...(strictMeetingUpgrade ? { targetAccountId, expectedSubjectSha256: meetingAccount?.provider_subject_sha256, priorGrantGeneration: meetingAccount?.grant_generation, meetingReturn } : {}),
        });
    const popup = attempt ? openGoogleOAuthPopup(attempt) : null;
    setBusy(true);
    const activity = captureProductAttempt("calendar.connection.connect", operationOwnerId);
    activity.started();
    const grantsAccess = (next: GoogleCalendarStatus, id: string) => {
      const rows = next.accounts?.filter(row => row.account_id === id);
      const selected = rows ? (rows.length === 1 ? rows[0] : null) : id === "default" ? next : null;
      return selected?.connected === true && selected.status === "connected" &&
        (accessLevel !== "manage" || selected.access_level === "manage") &&
        (!includeCalendarList || selected.calendar_list_access === true);
    };
    // A settlement identifies the attempt. Only the owner's current inventory
    // can confirm the selected account and its permissions.
    const verifyConnection = async (matches: (next: GoogleCalendarStatus) => Promise<boolean>) => {
      for (let read = 0; read < 3; read++) {
        if (read) await new Promise(resolve => window.setTimeout(resolve, 1500));
        if (!isCurrent()) return false;
        let next: GoogleCalendarStatus;
        try {
          const token = await user.getIdToken();
          if (!isCurrent()) return false;
          next = await GoogleCalendarService.status(token, operationOwnerId);
          if (!isCurrent()) return false;
          if (!(await matches(next))) continue;
        } catch {
          // A later read can recover a delayed grant without replaying consent.
          continue;
        }
        if (!isCurrent()) return false;
        setStatus(next);
        activity.settled("returned");
        return true;
      }
      if (isCurrent()) {
        activity.settled("failed");
        morphyToast.error("Calendar access could not be verified. Refresh before trying again.");
      }
      return false;
    };
    /** Google custody lives with the owner's private agent: connect through it, from Calendar. */
    const connectPrivately = async () => {
      if (strictMeetingUpgrade) {
        activity.settled("blocked");
        toast.error("Meeting file access is not available for private Google connections yet.", { className: presentationStyles.toast });
        return;
      }
      if (!vaultKey || !vaultOwnerToken) {
        activity.settled("blocked");
        offerUnlock();
        return;
      }
      // Adding or signing in again to one of the agent's other Calendar logins names that slot, exactly as the
      // Connectors drawer does; the primary login is connected without one. Only Calendar access is requested.
      let mailAccount: { mode: 'add' } | { mode: 'reconnect'; accountId: string; credentialId: string } | undefined;
      if (additional && !accountId) mailAccount = { mode: 'add' };
      else if (additional && accountId && accountId !== 'default') {
        const held = (await privateGoogleAccounts('calendar').catch(() => [])).find(item => item.accountId === accountId);
        if (!isCurrent()) return;
        if (!held || held.custody === 'hub' || !held.credentialId) {
          activity.settled("blocked");
          toast.error("This Calendar account could not be checked. Refresh and try again.", { className: presentationStyles.toast });
          return;
        }
        mailAccount = { mode: 'reconnect', accountId: held.accountId, credentialId: held.credentialId };
      }
      const outcome = await connectGoogleConnector('calendar', {
        // The shared flow asks for subscribed-calendar access with the first grant; so does the private one.
        ...(includeCalendarList ? { includeCalendarList: true } : {}),
        ...(mailAccount ? { mailAccount } : {}),
        vaultOwnerCapability: vaultOwnerToken,
        confirmLegacyTransition: terms => confirmTransition(terms, 'calendar'),
        isCurrent,
      });
      if (!isCurrent()) return;
      if (!outcome.ok) {
        if (outcome.code === 'PHONE_HANDOFF_REQUIRED') requestGoogleConnectorPhoneHandoff('calendar');
        else toast.error(connectRefusalMessage(outcome.code, 'Calendar'), { className: presentationStyles.toast });
        if (outcome.code === 'SIGN_IN_CANCELLED') activity.settled("cancelled");
        return;
      }
      await verifyConnection(async next => {
        if (!outcome.accountId) return !additional && grantsAccess(next, "default");
        if (additional && accountId && outcome.accountId !== accountId) return false;
        const accounts = await privateGoogleAccounts("calendar");
        const selected = accounts.filter(row => row.accountId === outcome.accountId);
        const row = selected[0];
        return selected.length === 1 && !!row && row.isDefault === !additional &&
          row.status === "connected" && row.capabilities.read &&
          (accessLevel !== "manage" || row.capabilities.manage) &&
          (!includeCalendarList || row.capabilities.calendarList === true) &&
          (additional || grantsAccess(next, "default"));
      });
      return;
    };
    try {
      const privateAgent = checkedPrivate ?? (privateConnector || await ownerUsesPrivateConnectorCustody(operationOwnerId));
      if (!custodyCurrent()) { popup?.close(); return; }
      if (privateAgent) {
        popup?.close();
        await connectPrivately();
        return;
      }
      if (journeyVariant === "onboarding") {
        markCalendarSetupOAuthReturn();
      } else {
        clearCalendarSetupOAuthReturn();
      }
      const idToken = await user.getIdToken();
      if (identityRef.current !== identity || activeOwnerIdRef.current !== operationOwnerId) {
        popup?.close();
        return;
      }
      if (native) {
        const start = await GoogleCalendarService.startNativeConnect({
          idToken,
          accessLevel,
          ...(includeCalendarList ? { includeCalendarList: true } : {}),
          ...(includeMeetingFiles ? { includeMeetingFiles: true } : {}),
          ...(additional ? { additional: true } : {}),
          ...(accountId ? { accountId } : {}),
        });
        if (identityRef.current !== identity || activeOwnerIdRef.current !== operationOwnerId) return;
        const nativeResult = await HushhAuth.connectCalendar({
          serverClientId: start.server_client_id,
          accessLevel: start.access_level,
          ...(start.include_calendar_list ? { includeCalendarList: true } : {}),
          ...(start.include_guest_photos ? { includeGuestPhotos: true } : {}),
          ...(start.include_meeting_files ? { includeMeetingFiles: true } : {}),
        }).catch((error: unknown) => {
          if (identityRef.current === identity && activeOwnerIdRef.current === operationOwnerId &&
            error && typeof error === "object" && "code" in error && error.code === "USER_CANCELLED") {
            activity.settled("cancelled");
          }
          throw error;
        });
        if (identityRef.current !== identity || activeOwnerIdRef.current !== operationOwnerId) return;
        const completed = await GoogleCalendarService.completeNativeConnect({
          idToken,
          userId: operationOwnerId,
          accessLevel: start.access_level,
          serverAuthCode: nativeResult.serverAuthCode,
          state: start.state,
        });
        if (!isCurrent()) return;
        const completedId = "completed_account_id" in completed ? completed.completed_account_id : undefined;
        const selectedId = additional ? completedId : "default";
        if (
          typeof selectedId !== "string" || !selectedId ||
          (additional && selectedId === "default") ||
          (accountId && selectedId !== accountId) ||
          (completedId !== undefined && completedId !== selectedId) ||
          !grantsAccess(completed, selectedId) ||
          (strictMeetingUpgrade && !hasCalendarMeetingFileGrant(completed, targetAccountId, meetingAccount?.provider_subject_sha256, meetingAccount?.grant_generation))
        ) {
          throw new Error(
            accessLevel === "manage"
              ? "Calendar authorization did not grant meeting management access."
              : "Calendar authorization did not create an active connection.",
          );
        }
        activity.settled("returned");
        setStatus(completed);
        setBusy(false);
        trackEvent("one_calendar_action", { route_id: "one_calendar", action: "connected", result: "success" });
        morphyToast.success("Google Calendar connected.", { className: presentationStyles.toast });
        return;
      }

      const start = await GoogleCalendarService.startConnect({
        idToken,
        userId: operationOwnerId,
        accessLevel: accessLevel,
        ...(additional ? { additional: true } : {}),
        ...(accountId ? { accountId } : {}),
        ...(accountId ? { loginHint: status?.accounts?.find(account => account.account_id === accountId)?.google_email || undefined } : {}),
          ...(includeMeetingFiles ? { includeMeetingFiles: true } : {}),
          ...(mailAccess ? { includeMailAccess: true } : {}),
      });
      if (identityRef.current !== identity || activeOwnerIdRef.current !== operationOwnerId) {
        popup?.close();
        return;
      }
      if (!popup || !attempt) {
        // No popup or tab: this standalone page keeps its existing
        // same-window callback contract instead of stranding the person.
        const sameWindow =
          attempt ??
          createGoogleOAuthPopupAttempt("calendar", {
            ownerId: operationOwnerId,
            accessLevel,
            calendarAdditional: additional,
            meetingFiles: includeMeetingFiles,
            ...(strictMeetingUpgrade ? { targetAccountId, expectedSubjectSha256: meetingAccount?.provider_subject_sha256, priorGrantGeneration: meetingAccount?.grant_generation, meetingReturn } : {}),
          });
        if (!persistGoogleOAuthSameWindowAttempt(sameWindow)) {
          throw new Error(
            "Calendar sign-in could not be started safely. Please try again.",
          );
        }
        window.location.assign(start.authorize_url);
        return;
      }
      const popupSignal = lifetime?.signal ?? new AbortController().signal;
      const cancel = new AbortController();
      popupCancelRef.current = cancel;
      setPopupWaiting(true);
      // Written by the handler's callbacks, read after it resolves.
      let settlement = null as GoogleOAuthPopupSettlement | null;
      let finished = "aborted" as "settled" | "closed" | "expired" | "aborted";
      navigateGoogleOAuthPopup(popup, start.authorize_url);
      try {
        await waitForOAuthPopup({
          popup,
          signal: popupSignal,
          cancelSignal: cancel.signal,
          expiresAt: Date.now() + CALENDAR_OAUTH_POPUP_TIMEOUT_MS,
          matches: (value) => {
            if (
              !isGoogleOAuthPopupSettlement(value) ||
              value.service !== "calendar" ||
              value.attemptId !== attempt.attemptId
            )
              return false;
            settlement = value;
            return true;
          },
          storageValue: readGoogleOAuthPopupSettlement,
          readStoredSettlement: () => consumeStoredGoogleOAuthPopupSettlement(attempt.attemptId),
          onFinish: (reason) => {
            finished = reason;
          },
        });
      } finally {
        if (popupCancelRef.current === cancel) popupCancelRef.current = null;
      }
      if (popupSignal.aborted) return;
      setPopupWaiting(false);
      const callbackSettlement = consumeStoredGoogleOAuthPopupSettlement(
        attempt.attemptId,
      );
      if (!isCurrent()) return;
      const settled = settlement;
      if (finished === "settled" && settled) {
        // Tell a popup that cannot close itself (Google's opener policy) that
        // this page has taken over, so it can say so instead of looking stuck.
        const acknowledge = () => acknowledgeGoogleOAuthSettlement(attempt.attemptId, popup);
        if (settled.outcome === "succeeded") {
          if (strictMeetingUpgrade) {
            void pollCalendarMeetingGrant({
              ownerId: operationOwnerId, targetAccountId,
              expectedSubjectSha256: meetingAccount?.provider_subject_sha256,
              priorGrantGeneration: meetingAccount?.grant_generation,
              getUser: () => latestUserRef.current,
              isCurrent,
              onVerified: verified => { setStatus(verified); activity.settled("returned"); },
              onSettled: acknowledge,
            });
          } else {
            const verified = await verifyConnection(async next => {
              if (!additional) return grantsAccess(next, "default");
              if (!settled.calendarAccountHash) return false;
              for (const row of next.accounts ?? []) {
                const id = row.account_id;
                if (id === "default" || (accountId && id !== accountId) || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) continue;
                if ((await calendarAccountHash(attempt, id)) === settled.calendarAccountHash) {
                  return grantsAccess(next, id);
                }
              }
              return false;
            });
            if (verified) {
              morphyToast.success("Google Calendar connected.", { className: presentationStyles.toast });
              acknowledge();
            }
          }
        } else {
          if (settled.outcome === "cancelled") activity.settled("cancelled");
          if (settled.outcome === "failed")
            morphyToast.error(settled.message || "Google Calendar could not be connected.", { className: presentationStyles.toast });
          acknowledge();
        }
      } else if (!strictMeetingUpgrade) {
        // Without an attempt-bound callback an existing grant proves nothing about this attempt.
        if (!callbackSettlement) trackEvent("one_calendar_action", {
          route_id: "one_calendar", action: "connected", result: finished === "expired" ? "error" : "expected_error",
        });
        if (finished === "expired") morphyToast.error("Calendar connection is taking too long. Check your connection and try again.");
      } else {
        await reconcileUnsettledCalendarPopup({
          operationOwnerId,
          accessLevel,
          additional,
          meetingFiles: includeMeetingFiles,
          targetAccountId: strictMeetingUpgrade ? targetAccountId : undefined,
          previousAccountIds: status?.accounts?.map(account => account.account_id),
          expectedSubjectSha256: meetingAccount?.provider_subject_sha256,
          priorGrantGeneration: meetingAccount?.grant_generation,
          callbackRecorded: Boolean(callbackSettlement),
          expired: finished === "expired",
        }, refresh, () => identityRef.current === identity && activeOwnerIdRef.current === operationOwnerId);
      }
      if (identityRef.current === identity && activeOwnerIdRef.current === operationOwnerId) setBusy(false);
    } catch (error) {
      if (identityRef.current !== identity || activeOwnerIdRef.current !== operationOwnerId) return;
      // The hub refused because this owner's Google now lives with their private agent.
      if (error instanceof GoogleCalendarError && error.reasonCode === "google_private_agent_required") {
        popup?.close();
        setPopupWaiting(false);
        if (!custodyCurrent()) return;
        rememberPrivateConnectorCustody(operationOwnerId);
        try { await connectPrivately(); }
        catch (privateError) {
          toast.error(privateError instanceof Error ? privateError.message : "Unable to connect Calendar.", { className: presentationStyles.toast });
        }
        return;
      }
      const result =
        error && typeof error === "object" && "code" in error &&
        error.code === "USER_CANCELLED"
          ? "expected_error"
          : "error";
      trackEvent("one_calendar_action", { route_id: "one_calendar", action: "connected", result });
      popup?.close();
      setPopupWaiting(false);
      toast.error(
        error instanceof Error ? error.message : "Unable to connect Calendar.",
        { className: presentationStyles.toast },
      );
      setBusy(false);
    } finally {
      if (identityRef.current === identity && activeOwnerIdRef.current === operationOwnerId) setBusy(false);
    }
  };

  const disconnect = async (accountId = "default", review?: CalendarDisconnectReview | null) => {
    if (!user || !userId || busyRef.current) return;
    const operationOwnerId = userId;
    statusRequestRef.current += 1;
    setBusy(true);
    const activity = captureProductAttempt("calendar.connection.disconnect", operationOwnerId);
    activity.started();
    const operation = user
      .getIdToken()
      .then((idToken) => {
        if (identityRef.current !== identity || activeOwnerIdRef.current !== operationOwnerId) {
          throw new Error("Calendar account changed.");
        }
        return GoogleCalendarService.disconnect(idToken, operationOwnerId, accountId, review ?? undefined);
      });
    void morphyToast.promise(operation, {
      className: presentationStyles.toast,
      loading: "Disconnecting Google Calendar…",
      success: "Google Calendar disconnected.",
      error: "Google Calendar couldn’t be disconnected. Try again.",
      variant: "destructive",
    });
    try {
      const next = await operation;
      if (identityRef.current !== identity || activeOwnerIdRef.current !== operationOwnerId) return;
      const matchingAccount = next.accounts?.find((account) => account.account_id === accountId);
      const stillLinked = matchingAccount && (matchingAccount.connected || matchingAccount.status !== "disconnected");
      const confirmed = accountId === "default"
        ? next.connected === false && next.status === "disconnected" && !stillLinked
        : Array.isArray(next.accounts) && !stillLinked;
      if (confirmed) activity.settled("returned");
      trackEvent("one_calendar_action", { route_id: "one_calendar", action: "disconnected", result: "success" });
      setStatus(next);
      setDisconnectConfirmOpen(false);
    } catch (error) {
      if (identityRef.current !== identity || activeOwnerIdRef.current !== operationOwnerId) return;
      trackEvent("one_calendar_action", { route_id: "one_calendar", action: "disconnected", result: "error" });
      // The agent now holds a different login under this name. Nothing was removed: show the account as it is
      // now and keep the dialog open, so the owner confirms again.
      if (error instanceof GoogleCalendarError && error.reasonCode === "calendar_connection_changed") {
        const next = await refresh().catch(() => null);
        if (next?.accounts?.some(account => account.account_id === accountId)) setDisconnectReview(calendarDisconnectReview(next, accountId));
        else setDisconnectConfirmOpen(false);
      }
      throw error;
    } finally {
      if (identityRef.current === identity && activeOwnerIdRef.current === operationOwnerId) setBusy(false);
    }
  };

  const needsSchedulingReconnect =
    connected && status?.access_level !== "manage";
  const detail = connectionPending
    ? "Saving secure Google Calendar connection…"
    : !status
      ? "Checking Calendar connection…"
      : connected
        ? status.google_email?.trim()
          ? `Connected as ${status.google_email.trim()}`
          : "Account details unavailable"
        : status.status === "needs_reauth"
          ? "Google authorization needs to be refreshed."
          : "One reads your schedule to help you plan.";

  const connectionLabel = connectionPending
    ? "Finishing connection"
    : connected
      ? "Connected"
      : status?.status === "needs_reauth"
        ? "Reconnect needed"
        : "Not connected";
  const permissionLabel = needsSchedulingReconnect
    ? "View events and availability with One."
    : "View availability and manage meetings with One.";
  const needsReauth = status?.status === "needs_reauth";
  const checkingConnection = connectionPending || loading || (Boolean(user) && !status && !statusError);
  // Unknown connection evidence is a loading state, never a disconnected state.
  const showConnectHero = !connected && !checkingConnection && Boolean(status || !statusError);

  const popupWaitingNotice = popupWaiting ? (
    <div className="flex flex-col items-center gap-2 pt-3 text-center">
      <p role="status" aria-live="polite" className={`${presentationStyles.support} text-muted-foreground`}>
        Finish signing in with Google in the window that opened.
      </p>
      <button
        type="button"
        className={`${presentationStyles.utility} text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none`}
        onClick={() => popupCancelRef.current?.abort()}
      >
        Cancel sign-in
      </button>
    </div>
  ) : null;

  // Unlock changes the vault session. Never resume an OAuth request from the old click.
  const closeUnlock = () => setUnlockOwner(current => current === unlockOwner ? null : current);
  const unlockDialog = user && unlockActive ? (
    <VaultUnlockDialog
      user={user}
      open
      title="Unlock vault"
      description="Unlock your vault, then start the Calendar connection again."
      onOpenChange={open => { if (!open) closeUnlock(); }}
      onSuccess={closeUnlock}
    />
  ) : null;

  const disconnectDialog = (
      <NativeCalendarReactOnly><AlertDialog
        open={disconnectConfirmOpen}
        onOpenChange={setDisconnectConfirmOpen}
      >
        <TaskAlertDialogContent taskSize="confirm" className={presentationStyles.portal} data-one-type-scale="16-14-12" data-connect-type-scale="page" onCloseAutoFocus={event => { const target = disconnectTriggerRef.current?.isConnected ? disconnectTriggerRef.current : document.querySelector<HTMLButtonElement>('[data-voice-control-id="open_calendar_connector"]'); if (target) { event.preventDefault(); target.focus(); } }}>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect Google Calendar?</AlertDialogTitle>
            <AlertDialogDescription>
              {disconnectReview?.email ? `${disconnectReview.email} will be disconnected. ` : ""}Mail and your other calendars stay connected.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="action" disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              size="flow"
              variant="destructive"
              disabled={busy}
              onClick={(event) => {
                event.preventDefault();
                void disconnect(disconnectAccountId, disconnectReview).catch(() => undefined);
              }}
            >
              {busy ? (
                <Loader2 className="size-4 animate-spin" aria-hidden />
              ) : null}
              Disconnect
            </AlertDialogAction>
          </AlertDialogFooter>
        </TaskAlertDialogContent>
      </AlertDialog></NativeCalendarReactOnly>
  );

  const hasWorkspace = (connected || Boolean(status?.accounts?.length)) && journeyVariant === "workspace" && Boolean(user && userId && status);
  const nativeRoot: CalendarNativeSection[] = [{ key: "connection", rows: [
    { key: "status", label: checkingConnection ? "Checking Calendar connection…" : statusError || connectionLabel, detail },
    ...(!status && statusError ? [{ key: "retry", label: "Try again", run: refresh }] : []),
    ...(connected ? [{ key: "chat", label: "Try Calendar Agent with One", enabled: !busy, run: () => openCalendarChat("Summarize my calendar events and help me plan meetings") },
      { key: "disconnect", label: "Disconnect Calendar", enabled: !busy, destructive: true, run: () => reviewDisconnect("default") }] : []),
  ] }];
  if (journeyVariant === "onboarding" && onFinishSetup && onSkipSetup) nativeRoot.push({ key: "setup", rows: [{
    key: "complete", label: connected ? "Finish Calendar setup" : "Skip Calendar setup", enabled: !busy && !(connected ? finishingSetup : skippingSetup),
    pending: connected ? finishingSetup : skippingSetup, run: connected ? onFinishSetup : onSkipSetup,
  }] });
  // The illustrated connection hero owns both the permission disclosure and its Google action.
  const nativeModel = { owner: userId, onboarding: journeyVariant === "onboarding", rootOnly: !hasWorkspace && !showConnectHero, root: nativeRoot,
    webChild: popupWaiting || transitionPending || Boolean(unlockDialog), confirmation: disconnectConfirmOpen ? {
      title: "Disconnect Google Calendar?", description: `${disconnectReview?.email ? `${disconnectReview.email} will be disconnected. ` : "This disconnects the selected Calendar account. "}Your Mail connection and other Calendar accounts stay available.`,
      confirm: { key: "confirm-disconnect", label: "Disconnect", destructive: true, enabled: !busy, pending: busy, run: () => disconnect(disconnectAccountId, disconnectReview) },
      cancelLabel: "Cancel", cancel: () => setDisconnectConfirmOpen(false),
    } : undefined };
  const connectSelectedFollowupMail = async (accountId: string) => {
    if (!user || !userId || busyRef.current) return false;
    const operationOwnerId = userId;
    const operationIdentity = identity;
    if (accountId === "default") {
      const cancel = new AbortController();
      popupCancelRef.current = cancel;
      const started = connectGmailInPlace({
        owner: user, purpose: "read", presentation: "calendar", signal: popupLifetimeRef.current?.signal,
        cancelSignal: cancel.signal,
        isCurrent: () => identityRef.current === operationIdentity && activeOwnerIdRef.current === operationOwnerId,
      });
      setBusy(true); setPopupWaiting(started.surface === "window");
      try {
        const outcome = await started.result;
        if (identityRef.current !== operationIdentity || outcome !== "connected") return false;
        const status = await CalendarFollowupsService.status(operationOwnerId, accountId, await user.getIdToken());
        return status.mail_connected;
      } finally {
        if (identityRef.current === operationIdentity) { setBusy(false); setPopupWaiting(false); }
      }
    }
    if (Capacitor.isNativePlatform()) {
      const redirectUri = new URL(ROUTES.PROFILE_GOOGLE_OAUTH_RETURN, resolveRuntimeFrontendUrl()).toString();
      setBusy(true);
      try {
        const start = await CalendarFollowupsService.post<{
          configured: boolean; authorize_url: string; expires_at: string;
        }>("mail/connect/start", {
          user_id: operationOwnerId, account_id: accountId, redirect_uri: redirectUri,
        }, await user.getIdToken());
        if (!start.configured || identityRef.current !== operationIdentity || activeOwnerIdRef.current !== operationOwnerId) return false;
        await connectNativeGoogleFollowupMail({
          ownerUid: user.uid, accountId, authorizeUrl: start.authorize_url,
          redirectUri, expiresAt: start.expires_at,
        });
        if (identityRef.current !== operationIdentity || activeOwnerIdRef.current !== operationOwnerId) return false;
        return (await CalendarFollowupsService.status(operationOwnerId, accountId, await user.getIdToken())).mail_connected;
      } catch (error) {
        if (identityRef.current === operationIdentity) morphyToast.error(error instanceof Error ? error.message : "Mail connection could not be completed.", { className: presentationStyles.toast });
        return false;
      } finally {
        if (identityRef.current === operationIdentity) setBusy(false);
      }
    }
    const attempt = createGoogleOAuthPopupAttempt("gmail_read", {
      ownerId: operationOwnerId, calendarAdditional: true, targetAccountId: accountId,
    });
    const popup = openGoogleOAuthPopup(attempt);
    if (!popup) { morphyToast.error("Allow a Google sign-in window to connect this Mail account.", { className: presentationStyles.toast }); return false; }
    const cancel = new AbortController();
    popupCancelRef.current = cancel;
    setBusy(true); setPopupWaiting(true);
    try {
      const idToken = await user.getIdToken();
      if (identityRef.current !== operationIdentity || activeOwnerIdRef.current !== operationOwnerId) return false;
      const start = await CalendarFollowupsService.post<{
        configured: boolean; authorize_url: string; expires_at: string;
      }>("mail/connect/start", {
        user_id: operationOwnerId, account_id: accountId,
        redirect_uri: `${window.location.origin}/one/profile/google/oauth/return`,
      }, idToken);
      const authorize = new URL(start.authorize_url);
      if (!start.configured || authorize.origin !== "https://accounts.google.com" || authorize.pathname !== "/o/oauth2/v2/auth")
        throw new Error("Google Mail sign-in could not be started.");
      navigateGoogleOAuthPopup(popup, start.authorize_url);
      const followupSettlement = { current: null as GoogleOAuthPopupSettlement | null };
      await waitForOAuthPopup({
        popup, signal: popupLifetimeRef.current?.signal ?? new AbortController().signal,
        cancelSignal: cancel.signal,
        expiresAt: Math.min(Date.parse(start.expires_at), Date.now() + CALENDAR_OAUTH_POPUP_TIMEOUT_MS),
        matches: value => {
          if (!isGoogleOAuthPopupSettlement(value) || value.service !== "gmail_read" || value.attemptId !== attempt.attemptId) return false;
          followupSettlement.current = value; return true;
        },
        storageValue: readGoogleOAuthPopupSettlement,
      });
      if (identityRef.current !== operationIdentity || activeOwnerIdRef.current !== operationOwnerId) return false;
      if (followupSettlement.current) acknowledgeGoogleOAuthSettlement(attempt.attemptId, popup);
      if (followupSettlement.current?.outcome !== "succeeded") return false;
      const verified = await CalendarFollowupsService.status(operationOwnerId, accountId, await user.getIdToken());
      return verified.mail_connected;
    } catch (error) {
      if (identityRef.current === operationIdentity) morphyToast.error(error instanceof Error ? error.message : "Mail connection could not be completed.", { className: presentationStyles.toast });
      return false;
    } finally {
      popup.close();
      clearGoogleOAuthAttempt(attempt.attemptId);
      if (identityRef.current === operationIdentity) { setBusy(false); setPopupWaiting(false); }
      if (popupCancelRef.current === cancel) popupCancelRef.current = null;
    }
  };

  // A first account and an added account get the same single Google consent:
  // Calendar, Meet files, Drive details and Gmail. Google owns the account
  // chooser and the consent screen; there is no Hussh step in between.
  const firstConnection = status?.status !== "needs_reauth" && !status?.accounts?.length;
  const connectFirstAccount = () => { void connect("manage", true, false, undefined, firstConnection, { mailAccess: firstConnection }); };

  if ((connected || Boolean(status?.accounts?.length)) && journeyVariant === "workspace" && user && userId && status) {
    return <NativeCalendarRoute frame={nativeFrame} model={nativeModel}>
      <CalendarConnectedWorkspace userId={userId} status={status} busy={busy}
        onConnect={(access, includeCalendarList) => { void connect(access, includeCalendarList); }}
        onAddAccount={() => { void connect("manage", true, true, undefined, true, { mailAccess: true }); }}
        onReconnectAccount={(accountId) => {
          if (accountId === "default") void connect("manage", true);
          else void connect("manage", true, true, accountId);
        }}
        onAllowMeetingFiles={(accountId, returnContext) => { void connect("manage", true, accountId !== "default", accountId === "default" ? undefined : accountId, true, { meetingReturn: returnContext }); }}
        onDisconnectAccount={reviewDisconnect}
        onChat={(prompt, slot, invitation, attendance) => openCalendarChat(slot || invitation || attendance ? undefined : prompt?.trim() || "Summarize my calendar events and help me plan meetings", slot, invitation, attendance)}
        onDisconnect={() => { const trigger = document.activeElement; disconnectTriggerRef.current = trigger instanceof HTMLButtonElement ? trigger : null; reviewDisconnect("default"); }}
        onFollowupMailConnect={connectSelectedFollowupMail}
        connectionNotice={popupWaitingNotice} getIdToken={() => user.getIdToken()} connectionRevision={statusRequestRef.current} />
      {disconnectDialog}
      {unlockDialog}
      {transitionDialog}
    </NativeCalendarRoute>;
  }

  const retryConnection = () => {
    void refresh().catch(() => toast.error("Calendar connection couldn’t load. Try again.", { className: presentationStyles.toast }));
  };

  return (
    <NativeCalendarRoute frame={nativeFrame} model={nativeModel}><AppPageShell ref={nativeFrame}
      width="agent"
      headerContentSpacing={journeyVariant === "workspace" ? "compact" : "standard"}
      className={`${CALENDAR_SETUP_SHELL_CLASSNAME} ${presentationStyles.scope}`}
      data-one-type-scale="16-14-12" data-connect-type-scale="page"
      nativeTest={{
        routeId: journeyVariant === "onboarding" ? ROUTES.ONE_SETUP_CALENDAR : ROUTES.CALENDAR,
        marker: journeyVariant === "onboarding" ? "native-route-one-setup-calendar" : "native-route-calendar",
        authState: user ? "authenticated" : loading ? "pending" : "anonymous",
        dataState:
          checkingConnection
            ? "loading"
            : statusError
              ? "error"
              : status === null
                ? "unavailable-valid"
                : connected
                  ? "loaded"
                  : "empty-valid",
        errorCode: statusError && !checkingConnection ? "calendar_status_unavailable" : null,
      }}
    >
      <AppPageContentRegion className={`${CALENDAR_SETUP_REGION_CLASSNAME} ${presentationStyles.setup}`} data-calendar-presentation>
        {unlockDialog}
        {transitionDialog}
        {checkingConnection && !connected ? (
          // On the Calendar tab the check is one quick read whose answer is either the schedule (which
          // has its own placeholder in its final shape) or setup. A spinner here was a third shape that
          // flashed before the schedule's own; the check stays neutral and announced, but draws nothing.
          journeyVariant === "workspace" && !connectionPending ? (
            <div role="status" aria-live="polite" className={presentationStyles.status}>
              <span className="sr-only">Checking Calendar connection…</span>
            </div>
          ) : (
            <div role="status" aria-live="polite" className={`${presentationStyles.status} flex items-center justify-center gap-2 text-muted-foreground`}>
              <Loader2 className="size-4 animate-spin" aria-hidden />
              {connectionPending ? "Finishing Calendar connection…" : "Checking Calendar connection…"}
            </div>
          )
        ) : !status && statusError ? (
          journeyVariant === "onboarding" ? (
            <SurfaceCard className="flex flex-col items-center gap-4 rounded-[18px] p-[18px] text-center">
              <p role="status" className={`${presentationStyles.support} text-muted-foreground`}>{statusError}</p>
              <Button size="flow" type="button" onClick={retryConnection}>Try again</Button>
            </SurfaceCard>
          ) : (
            <div className="flex flex-col items-center gap-4 text-center">
              <p role="status" className={`${presentationStyles.support} text-muted-foreground`}>{statusError}</p>
              <CalendarCompactAction type="button" onClick={retryConnection}>Try again</CalendarCompactAction>
            </div>
          )
        ) : showConnectHero ? (
          <CalendarConnectHero
            journeyVariant={journeyVariant}
            busy={busy || checkingConnection || !user}
            needsReauth={needsReauth}
            onConnect={connectFirstAccount}
            showSetupPermissions={Capacitor.isNativePlatform()}
          >
            {popupWaitingNotice}
          </CalendarConnectHero>
        ) : (
          <div className="flex flex-col items-center text-center max-w-sm mx-auto">
            <div className="mb-6 flex size-24 items-center justify-center rounded-[24px] bg-[#FFF0F1] dark:bg-red-950/40">
              <CalendarConnectIcon className="size-11" style={{ color: "#FF3B30" }} />
            </div>

            <div className="space-y-[var(--page-header-copy-gap)]">
              <h2 className={`${presentationStyles.flowTitle} tracking-tight text-foreground`}>
                {connected ? "Google Calendar" : "Connect Google Calendar"}
              </h2>

              <p className={`${presentationStyles.flowDescription} text-muted-foreground/80 max-w-xs`}>
                {detail}
              </p>
            </div>

            <div className="space-y-4 pt-[var(--page-header-section-gap)] w-full flex flex-col items-center">
              {checkingConnection ? (
                <span className={`${presentationStyles.support} inline-flex items-center gap-2 text-muted-foreground`}>
                  <Loader2 className="size-4 animate-spin" />
                  {connectionPending
                    ? "Finishing Calendar connection…"
                    : "Loading Calendar…"}
                </span>
              ) : (
                <div className="space-y-4 flex flex-col items-center w-full">
                  {/* Connection Status & Permission */}
                  <div className="flex flex-col items-center gap-1.5 text-center px-2">
                    <div
                      className={`inline-flex items-center gap-1.5 ${presentationStyles.status} ${
                        connected
                          ? "text-emerald-600 dark:text-emerald-400"
                          : "text-muted-foreground"
                      }`}
                    >
                      {connected ? (
                        <CheckCircle2 className="size-4 shrink-0" aria-hidden />
                      ) : null}
                      <span>{connectionLabel}</span>
                    </div>
                    {connected ? (
                      <p className={`${presentationStyles.support} text-muted-foreground max-w-sm`}>
                        {permissionLabel}
                      </p>
                    ) : null}
                  </div>

                  {/* Actions */}
                  <div className="flex flex-col items-center gap-2.5 w-full pt-1">
                    {connected && status?.calendar_list_access === false && !Capacitor.isNativePlatform() ? (
                      <button
                        type="button"
                        className={`${presentationStyles.utility} text-[color:var(--app-tint)] underline-offset-4 hover:underline`}
                        disabled={busy}
                        onClick={() => void connect("manage", true)}
                      >
                        Allow One to find subscribed calendars
                      </button>
                    ) : null}
                    {connected ? (
                      <>
                        <AskOneButton
                          disabled={busy}
                          showIcon={false}
                          onClick={() => openCalendarChat("Summarize my calendar events and help me plan meetings")}
                          className="w-full rounded-full"
                        >
                          Try Calendar Agent with One
                        </AskOneButton>
                        <button
                          type="button"
                          className={`${presentationStyles.utility} text-[color:var(--app-destructive)] underline-offset-4 hover:underline focus-visible:underline`}
                          disabled={busy}
                          onClick={() => reviewDisconnect("default")}
                        >
                          Disconnect Calendar
                        </button>
                      </>
                    ) : (
                      <Button
                        type="button"
                        size="prominent"
                        className="w-full rounded-full bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)] hover:bg-[color:var(--app-accent-hover)]"
                        disabled={busy}
                        onClick={connectFirstAccount}
                        data-voice-control-id="open_calendar_connector"
                        data-voice-action-id={
                          journeyVariant === "onboarding"
                            ? "setup.connect_calendar"
                            : undefined
                        }
                        data-voice-label="Connect Calendar"
                        data-voice-purpose="starts Google Calendar authorization from this Calendar agent."
                      >
                        {needsReauth ? "Reconnect Calendar" : "Connect Calendar"}
                      </Button>
                    )}
                  </div>
                </div>
              )}
              {popupWaitingNotice}
            </div>
          </div>
        )}

        {journeyVariant === "onboarding" && onFinishSetup && onSkipSetup ? (
          <SetupCompletionFooter
            label={connected ? "Finish Calendar setup" : "Skip Calendar setup"}
            size={connected ? "prominent" : "standard"}
            variant={connected ? "blue" : "none"}
            effect={connected ? "fill" : "fade"}
            onComplete={connected ? onFinishSetup : onSkipSetup}
            busy={connected ? finishingSetup : skippingSetup}
            disabled={busy}
            controlId={
              connected ? "finish_calendar_setup" : "skip_calendar_setup"
            }
            actionId={
              connected ? "setup.finish_calendar" : "setup.skip_calendar"
            }
            purpose={
              connected
                ? "records the verified Calendar connection and returns to setup."
                : "returns to setup without recording Calendar as complete."
            }
            supportingText={
              connected
                ? undefined
                : "You can connect Calendar from setup whenever you are ready."
            }
          />
        ) : null}
      </AppPageContentRegion>

      {disconnectDialog}
    </AppPageShell></NativeCalendarRoute>
  );
}
