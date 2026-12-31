"use client";

import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { DialogTitle } from "@/components/ui/dialog";
import { ProfileConnectorsLink } from "@/components/profile/profile-connectors-link";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { nativeServerLabel } from "@/lib/runtime/environment-boundary";
import { CalendarCompactAction } from "./calendar-compact-action";
import { calendarRefreshKey } from "@/lib/calendar/calendar-refresh";
import { CacheService } from "@/lib/services/cache-service";
import { insightAttendees, insightKey, organiserAddress, type InsightEvent } from "@/lib/calendar/calendar-insights-model";
import {
  buildPastRows, dueWithin, filterRows, groupByDay, meetingActions, rowsWith,
  type MeetingAction, type PastRow, type TaskPeriod,
} from "@/lib/calendar/calendar-insights-library-model";
import { completeMailRequest, followupEmail, holdsMailbox, organiserEmail } from "@/lib/calendar/calendar-request-actions";
import { usePrivateMailSession } from "@/lib/mail/private-mail-session";
import { VaultContext } from "@/lib/vault/vault-context";
import { MailComposer, type MailComposerRequest, type MailPrefill } from "@/components/gmail/mail-composer";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { Button as MorphyButton } from "@hushh/morphy/ui/button";
import { FollowupsDialog, RequestDetail, type FollowupEntry, type FollowupTab } from "./calendar-followups-dialog";
import { shiftDate } from "@/lib/calendar/calendar-schedule-model";
import type { FollowupTask, ScheduleTaskActions } from "@/lib/calendar/use-schedule-tasks";
import type { MailRequest } from "@/lib/calendar/calendar-mail-requests";
import { recentMailActions } from "@/lib/calendar/calendar-mail-actions";
import { readCalendarActivity } from "@/lib/services/calendar-insights-activity-service";
import { activityPageKey, readActivityPage, readActivityPair, rememberedActivityPage, type ActivityPage } from "@/lib/calendar/calendar-warm-reads";
import type { GoogleCalendarAccount } from "@/lib/services/google-calendar-service";
import { GoogleCalendarError } from "@/lib/services/google-calendar-transport";
import { CalendarInsightsView, PAST_PAGE, PAST_PREVIEW, type NextStep, type PastFilter, type PastPaging } from "./calendar-insights-view";
import { InsightsFrame, LibrarySheet, MeetingSheet, SenderSheet } from "./calendar-insights-sheets";
import sheetStyles from "./calendar-insights-sheets.module.css";
import { CalendarConnectorRequiredDialog } from "./calendar-connector-required-dialog";
import { openAgentUpdates } from "./calendar-agent-updates";
import { openDriveConnector } from "./calendar-drive-notice";
import { useMeetingFileIndex } from "./use-meeting-file-index";
import palette from "./calendar-insights-palette.module.css";
import styles from "./calendar-insights-view.module.css";

type Account = Pick<GoogleCalendarAccount, "account_id" | "google_email" | "connected" | "access_level" | "status" | "grant_generation" | "provider_subject_sha256">;
const readModes = ["activity", "history"] as const;
type ReadMode = typeof readModes[number];
type ReadSlice = {
  events: InsightEvent[]; complete: boolean; next: number | null;
  updateRequired: boolean;
};
type State = Record<string, Partial<Record<ReadMode, ReadSlice>>>;
const needsRetry = (slice?: ReadSlice) => !!slice && !slice.complete;
/** A "slow down" answer is never retried on its own; the owner's Retry button is the next attempt. */
const rateLimited = (error: unknown) => (error as { status?: unknown } | null)?.status === 429;
const failedRead: ReadSlice = {
  events: [], complete: false, next: null, updateRequired: false,
};

type Sheet =
  | { kind: "notes" | "recordings" }
  | { kind: "followups"; tab: FollowupTab }
  | { kind: "request"; id: string }
  | { kind: "meeting"; key: string; focus: "notes" | "recording" | null; from: "notes" | "recordings" | "followups" | null };

const emptyState: State = {};
const LIBRARY_LIMIT = 30;
/** How long a partial first read waits before its quiet retries. */
const QUIET_RETRY_DELAYS_MS = [350, 900] as const;
/** One page of activity as the slice the Insights page keeps for an account and mode. */
const sliceOf = (value: ActivityPage): ReadSlice => ({
  events: value.events, complete: value.complete || value.page_limited === true,
  next: value.next_offset, updateRequired: value.schedule_only === true,
});
const label = (item: Pick<Account, "google_email">) => item.google_email || "Google Calendar";
const dueWords = (due: string | null, today: string) => !due ? "" : due === today ? "Due today" : due === shiftDate(today, 1) ? "Due tomorrow"
  : due < today ? "Overdue" : `Due ${shortDay(due)}`;
/** A read this slow is surfaced with a Retry rather than repeated quietly. */
const SLOW_READ_MS = 20_000;
const shortDay = (day: string) => /^\d{4}-\d{2}-\d{2}$/.test(day)
  ? new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`)) : "";

/**
 * Insights: what needs you after meetings, your notes and recordings, and past
 * meetings. Everything is read from what the owner already has: Calendar on every connected
 * account, the follow-ups kept in their own To-do store, and notes or recordings only for
 * accounts that already allowed them. It never asks for a new permission and never opens a
 * sign-in; with Calendar alone the same page renders from Calendar and the owner's saved outcomes.
 */
export function CalendarInsightsActivity({
  userId, accounts, scope, today, zone, now, revision, getIdToken, getVaultOwnerToken,
  privateRequests, mailDisconnected, mailChecking, mailIncomplete, onPrivateRequest,
  onReconnect, onSchedule, files, initialFiles = false, followupsAvailable = false, coverageLimited = false,
  followups = [], followupsSettled = true, taskActions = null, privateOwner = false, onChat, onOpenMailRequest,
  active = true,
}: {
  userId: string; accounts: Account[]; scope: string; today: string; zone: string; now: number; revision?: number;
  getIdToken: () => Promise<string>; getVaultOwnerToken?: () => string | null; recoverVaultOwnerToken?: () => Promise<string | null>;
  mailDisconnected?: boolean; privateRequests?: MailRequest[]; onPrivateRequest?: (id: string) => void; mailChecking?: boolean; mailIncomplete?: boolean;
  onOpenMailRequest?: (accountId: string, requestId: string) => void;
  onReconnect?: (accountId: string) => void; onSchedule?: () => void; files?: (close: () => void, showFollowups: boolean) => ReactNode; initialFiles?: boolean; followupsAvailable?: boolean; coverageLimited?: boolean;
  followups?: readonly FollowupTask[]; followupsSettled?: boolean; taskActions?: ScheduleTaskActions | null; privateOwner?: boolean;
  onChat?: (prompt?: string) => void; active?: boolean;
}) {
  const accountList = useMemo(() => accounts.slice(0, 3), [accounts]);
  const authOwner = snapshotValidatedAuthSessionOwner();
  const epoch = snapshotVaultSessionEpoch();
  const identity = JSON.stringify([userId, authOwner?.generation, epoch, scope, today, zone, revision,
    accountList.map(item => [item.account_id, item.google_email, item.connected, item.grant_generation, item.provider_subject_sha256])]);
  const current = useRef(identity);
  current.current = identity;
  const inputs = useRef({ accountList, getIdToken });
  inputs.current = { accountList, getIdToken };
  const [result, setResult] = useState<{ key: string; data: State }>({ key: "", data: {} });
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [showFiles, setShowFiles] = useState<"files" | "followups" | null>(initialFiles ? "files" : null);
  useEffect(() => {
    if (!active && !initialFiles) setShowFiles(null);
  }, [active, initialFiles]);
  const [reload, setReload] = useState(0);
  const lastReloadRef = useRef(reload);
  const lastRevisionRef = useRef(revision);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [mailRefresh, setMailRefresh] = useState(0);
  const [mailByAccount, setMailByAccount] = useState<{ partial?: boolean; checking?: boolean; key: string; connected: Record<string, boolean>; actions: MeetingAction[]; titles: Record<string, string> }>({ key: "", connected: {}, actions: [], titles: {} });
  const [mailNeeded, setMailNeeded] = useState(false);
  const [period, setPeriod] = useState<TaskPeriod>("week");
  /** A new email being written, and the list to come back to when it closes. */
  const [composer, setComposer] = useState<{ request: MailComposerRequest; boxes: FollowupMailbox[]; back: Sheet | null } | null>(null);
  const [senderPick, setSenderPick] = useState<{ letter: MailPrefill; boxes: FollowupMailbox[]; own: string; back: Sheet | null } | null>(null);
  const mail = usePrivateMailSession();
  // Read again at each save, so a reconnect during one is seen.
  const mailLanes = useRef(mail?.readableLanes);
  useEffect(() => { mailLanes.current = mail?.readableLanes; }, [mail?.readableLanes]);
  // Read without requiring the provider: a follow-up from email can only be saved with an open vault.
  const vault = useContext(VaultContext);
  // The first page of each account's activity and history is remembered (and warmed in the background), so
  // opening Insights again, or for the first time after Schedule, shows what was read a moment ago while the
  // read below re-checks it. Only an account never read yet shows the loading state.
  const pageKey = (account: Account, mode: ReadMode) => activityPageKey({
    userId, accountId: account.account_id, mode, today, zone, ownerGeneration: authOwner?.generation, epoch, grant: [account.grant_generation, account.provider_subject_sha256],
  });
  const pageKeyOf = useRef(pageKey); pageKeyOf.current = pageKey;
  const remembered = useMemo<State>(() => {
    if (result.key === identity) return emptyState;
    const state: State = {};
    for (const account of accountList) for (const mode of readModes) {
      const page = rememberedActivityPage(pageKeyOf.current(account, mode));
      if (page && account.connected) state[account.account_id] = { ...state[account.account_id], [mode]: sliceOf(page) };
    }
    return state;
  }, [result.key, identity, accountList]);
  const rememberedRef = useRef(remembered); rememberedRef.current = remembered;
  const data = result.key === identity ? result.data : remembered;
  const read = useRef<AbortController | null>(null);
  const retryRead = useRef<((account: Account, modes: readonly ReadMode[], deliberate?: boolean) => void) | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    read.current = controller;
    const owner = snapshotValidatedAuthSessionOwner();
    const isCurrent = () => !controller.signal.aborted && current.current === identity &&
      isVaultSessionEpochCurrent(epoch) && (!owner || isValidatedAuthSessionOwnerCurrent(owner));
    const inFlight = new Set<string>();
    const forceRefresh = reload !== lastReloadRef.current || revision !== lastRevisionRef.current;
    lastReloadRef.current = reload;
    lastRevisionRef.current = revision;
    async function load(account: Account, mode: ReadMode, retriesLeft: number = QUIET_RETRY_DELAYS_MS.length, force = forceRefresh) {
      const startedAt = Date.now();
      const accountId = account.account_id;
      const key = JSON.stringify([accountId, mode]);
      if (!isCurrent() || inFlight.has(key)) return;
      inFlight.add(key);
      let slice = failedRead;
      let limited = false;
      try {
        const value = await readActivityPage({
          key: pageKeyOf.current(account, mode), accountId, accountEmail: account.google_email, today, zone, mode,
          getIdToken: inputs.current.getIdToken, signal: controller.signal, force,
        });
        slice = sliceOf(value);
      } catch (error) {
        limited = rateLimited(error);
        if (error instanceof GoogleCalendarError && error.reasonCode === "calendar_insights_update_required") {
          slice = { ...failedRead, updateRequired: true };
        }
      } finally {
        inFlight.delete(key);
      }
      if (!isCurrent()) return;
      // A first read that came back partial is usually a momentary upstream or storage hiccup.
      // Retry quietly with bounded backoff before surfacing any warning banner.
      // A read that already took a long time is not repeated on its own: the owner sees it could not finish
      // and can retry, instead of waiting through more of the same.
      if (retriesLeft > 0 && !limited && needsRetry(slice) && !slice.updateRequired && Date.now() - startedAt < SLOW_READ_MS) {
        const attempt = QUIET_RETRY_DELAYS_MS.length - retriesLeft;
        const delay = QUIET_RETRY_DELAYS_MS[Math.min(attempt, QUIET_RETRY_DELAYS_MS.length - 1)]!;
        await new Promise(resolve => setTimeout(resolve, delay));
        return load(account, mode, retriesLeft - 1, true);
      }
      setResult(previous => {
        const old = previous.key === identity ? previous.data : rememberedRef.current;
        return { key: identity, data: { ...old, [accountId]: { ...old[accountId], [mode]: slice } } };
      });
    }
    async function loadPair(account: Account, deliberate = false) {
      const accountId = account.account_id;
      const actKey = JSON.stringify([accountId, "activity"]);
      const histKey = JSON.stringify([accountId, "history"]);
      if (!isCurrent() || inFlight.has(actKey) || inFlight.has(histKey)) return;
      inFlight.add(actKey);
      inFlight.add(histKey);
      const startedAt = Date.now();
      let activitySlice = failedRead;
      let historySlice = failedRead;
      let limited = false;
      try {
        const pair = await readActivityPair({
          activityKey: pageKeyOf.current(account, "activity"),
          historyKey: pageKeyOf.current(account, "history"),
          accountId, accountEmail: account.google_email, today, zone,
          getIdToken: inputs.current.getIdToken, signal: controller.signal,
          force: deliberate || forceRefresh,
        });
        activitySlice = sliceOf(pair.activity);
        historySlice = sliceOf(pair.history);
      } catch (error) {
        limited = rateLimited(error);
        if (error instanceof GoogleCalendarError && error.reasonCode === "calendar_insights_update_required") {
          activitySlice = { ...failedRead, updateRequired: true };
          historySlice = { ...failedRead, updateRequired: true };
        }
      } finally {
        inFlight.delete(actKey);
        inFlight.delete(histKey);
      }
      if (!isCurrent()) return;
      const retryBudget = deliberate || limited || Date.now() - startedAt >= SLOW_READ_MS ? 0 : QUIET_RETRY_DELAYS_MS.length;
      if (retryBudget > 0 && (needsRetry(activitySlice) || needsRetry(historySlice))) {
        if (!needsRetry(activitySlice) || activitySlice.updateRequired) {
          setResult(previous => {
            const old = previous.key === identity ? previous.data : rememberedRef.current;
            return { key: identity, data: { ...old, [accountId]: { ...old[accountId], activity: activitySlice } } };
          });
        } else {
          void load(account, "activity", retryBudget - 1, true);
        }
        if (!needsRetry(historySlice) || historySlice.updateRequired) {
          setResult(previous => {
            const old = previous.key === identity ? previous.data : rememberedRef.current;
            return { key: identity, data: { ...old, [accountId]: { ...old[accountId], history: historySlice } } };
          });
        } else {
          void load(account, "history", retryBudget - 1, true);
        }
        return;
      }
      setResult(previous => {
        const old = previous.key === identity ? previous.data : rememberedRef.current;
        return { key: identity, data: { ...old, [accountId]: { ...old[accountId], activity: activitySlice, history: historySlice } } };
      });
    }
    // The Retry button is the owner asking again: it reads once, and says so if that fails too.
    retryRead.current = (account, modes, deliberate = false) => {
      if (!account.connected) return;
      if (modes.length === 2 && modes.includes("activity") && modes.includes("history")) {
        void loadPair(account, deliberate);
        return;
      }
      modes.forEach(mode => { void load(account, mode, deliberate ? 0 : QUIET_RETRY_DELAYS_MS.length, deliberate || forceRefresh); });
    };
    for (const account of inputs.current.accountList) retryRead.current(account, readModes);
    return () => { retryRead.current = null; controller.abort(); };
  }, [epoch, identity, reload, revision, today, zone]);

  useEffect(() => CacheService.getInstance().subscribe(event => {
    if (event.type === "set" && event.key === calendarRefreshKey(userId)) setReload(value => value + 1);
  }), [userId]);

  const selected = useMemo(() => accountList.filter(account => scope === "all" || account.account_id === scope), [accountList, scope]);
  const connectedIds = useMemo(() => selected.filter(account => account.connected).map(account => account.account_id), [selected]);
  const historyLoading = selected.some(account => account.connected && !data[account.account_id]?.history);
  const failed = selected.flatMap(account => {
    const slices = data[account.account_id];
    // Optional change receipts affect cache freshness, never Google coverage.
    const modes = readModes.filter(mode => needsRetry(slices?.[mode]));
    const updateRequired = account.connected && modes.some(mode => slices?.[mode]?.updateRequired);
    return !account.connected || modes.length ? [{ account, updateRequired, modes }] : [];
  });
  const activityEvents = useMemo(() => selected.flatMap(account => data[account.account_id]?.activity?.events ?? []), [selected, data]);
  const historyEvents = useMemo(() => selected.flatMap(account => data[account.account_id]?.history?.events ?? []), [selected, data]);
  const historyComplete = selected.length > 0 && selected.every(account => {
    const history = data[account.account_id]?.history;
    return history?.complete;
  }) && (scope !== "all" || !coverageLimited);
  const hasOlder = selected.some(account => data[account.account_id]?.history?.next != null);

  // Notes and recordings: read only from accounts that already allowed them, never a prompt.
  const fileIndex = useMeetingFileIndex({ enabled: connectedIds.length > 0, generation: identity, privateOwner, userId, accountIds: connectedIds, today, zone, getIdToken });
  const actions = useMemo<MeetingAction[]>(() => meetingActions(followups).filter(action =>
    scope === "all" || action.series.startsWith(scope + "\u001f")), [followups, scope]);
  const [visibleCount, setVisibleCount] = useState(PAST_PREVIEW);
  const rows = useMemo(() => buildPastRows([...activityEvents, ...historyEvents], { now, zone, privateOwner, files: fileIndex.files, actions }), [activityEvents, historyEvents, now, zone, privateOwner, fileIndex.files, actions]);
  const [filter, setFilter] = useState<PastFilter>("All");
  const filtered = useMemo(() => {
    const matches = filter === "All" ? rows : filter === "Cancelled" ? rows.filter(row => row.cancelled)
      : rowsWith(rows, filter === "Notes" ? "notes" : "recording");
    return filterRows(matches, query, zone);
  }, [rows, filter, query, zone]);
  const showAll = expanded || query.trim() !== "";
  const visible = useMemo(() => filtered.slice(0, showAll ? Math.max(visibleCount, PAST_PREVIEW) : Math.min(visibleCount, PAST_PREVIEW)), [showAll, filtered, visibleCount]);
  const paging: PastPaging | null = null;
  const goToPage = () => {};
  const handleLoadMore = () => {
    if (visible.length < filtered.length) {
      setVisibleCount(count => count + PAST_PAGE);
      setExpanded(true);
    } else if (hasOlder) {
      void loadEarlier();
    }
  };
  const clearFilters = () => { setQuery(""); setVisibleCount(PAST_PREVIEW); };
  const groups = useMemo(() => groupByDay(visible, today), [visible, today]);
  const notesEntries = rowsWith(rows, "notes").slice(0, LIBRARY_LIMIT);
  const recordingEntries = rowsWith(rows, "recording").slice(0, LIBRARY_LIMIT);
  const [picked, setPicked] = useState("");
  const library = sheet?.kind === "notes" || sheet?.kind === "recordings"
    || (sheet?.kind === "meeting" && (sheet.from === "notes" || sheet.from === "recordings"));
  const day = library ? picked : "";
  const [lookup, setLookup] = useState<{ key: string; day: string; events: InsightEvent[]; partial: boolean }>();
  // Date searches use their own account-scoped read. Do not append earlier pages to the default list.
  const datedIndex = useMeetingFileIndex({ enabled: Boolean(day), days: 1, generation: identity, privateOwner, userId, accountIds: connectedIds, today: day, zone, getIdToken });
  useEffect(() => {
    if (!day) return;
    const lookupOwner = snapshotValidatedAuthSessionOwner();
    const controller = new AbortController();
    const accounts = inputs.current.accountList.filter(item => item.connected && (scope === "all" || item.account_id === scope));
    void Promise.allSettled(accounts.map(account => readActivityPage({
      key: activityPageKey({ userId, accountId: account.account_id, mode: "activity", today: day, zone,
        ownerGeneration: lookupOwner?.generation, epoch, grant: [account.grant_generation, account.provider_subject_sha256] }),
      accountId: account.account_id, accountEmail: account.google_email, today: day, zone, mode: "activity",
      getIdToken: inputs.current.getIdToken, signal: controller.signal,
    }))).then(results => {
      if (controller.signal.aborted || identity !== current.current || !isVaultSessionEpochCurrent(epoch)
        || (lookupOwner && !isValidatedAuthSessionOwnerCurrent(lookupOwner))) return;
      setLookup({ key: identity, day, events: results.flatMap(r => r.status === "fulfilled" ? r.value.events : []),
        partial: results.some(r => r.status === "rejected" || !r.value.complete) });
    });
    return () => controller.abort();
  }, [identity, day, scope, userId, zone, epoch]);
  const dated = day && lookup?.key === identity && lookup.day === day ? lookup : null;
  const datedRows = useMemo(() => !day ? [] : buildPastRows([...(dated?.events ?? []), ...activityEvents, ...historyEvents],
    { now, zone, privateOwner, files: new Map([...fileIndex.files, ...datedIndex.files]), actions }).filter(row => row.day === day),
    [day, dated, activityEvents, historyEvents, now, zone, privateOwner, fileIndex.files, datedIndex.files, actions]);
  const missingDrive = selected.filter(item => (day ? datedIndex : fileIndex).missing.has(item.account_id)).map(label);
  const openLibrary = (kind: "notes" | "recordings") => { setPicked(""); setSheet({ kind }); };

  // Check Mail follow-ups across ALL selected connected accounts (including secondary accounts & All calendars).
  useEffect(() => CacheService.getInstance().subscribe(event => {
    if (event.type === "set" && event.key === "calendar-mail-ready:" + userId) setMailRefresh(value => value + 1);
  }), [userId]);
  // A finished scan, or coming back from the follow-ups view, reads past the remembered requests.
  const mailAsked = useRef("");
  useEffect(() => {
    if (!followupsAvailable || privateOwner || !connectedIds.length) return;
    const controller = new AbortController();
    const asked = `${mailRefresh}:${showFiles}`, force = mailAsked.current !== "" && mailAsked.current !== asked;
    mailAsked.current = asked;
    void Promise.allSettled(connectedIds.map(accountId => {
      const account = inputs.current.accountList.find(item => item.account_id === accountId);
      // The exact connected login, so a reconnected account is read again.
      const grant = `${account?.grant_generation ?? ""}:${account?.provider_subject_sha256 ?? ""}:${revision ?? 0}`;
      return recentMailActions(userId, accountId, grant, () => inputs.current.getIdToken(), today, controller.signal, force);
    })).then(results => {
      if (controller.signal.aborted || current.current !== identity) return;
      const sources = results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
      setMailByAccount({
        key: identity,
        partial: sources.length !== connectedIds.length || sources.some(source => source.partial),
        checking: sources.some(source => source.checking && !source.partial),
        connected: Object.fromEntries(sources.map(source => [source.accountId, source.connected])),
        actions: sources.flatMap(source => source.actions),
        titles: Object.assign({}, ...sources.map(source => source.titles)),
      });
    });
    return () => controller.abort();
  }, [followupsAvailable, privateOwner, connectedIds, identity, userId, today, mailRefresh, showFiles, revision]);
  const mailStateCurrent = !privateOwner && followupsAvailable && mailByAccount.key === identity;
  const mailConnected = mailStateCurrent && Object.values(mailByAccount.connected).some(Boolean);
  const checking = !followupsSettled || Boolean(mailChecking) ||
    (mailStateCurrent && Boolean(mailByAccount.checking) && mailByAccount.actions.length === 0) ||
    (!privateOwner && followupsAvailable && connectedIds.length > 0 && !mailStateCurrent);
  const partialMail = mailIncomplete || (mailStateCurrent && mailByAccount.partial);
  const allActions = useMemo(() => [
    ...actions,
    ...(privateOwner ? privateRequests?.map(item => item.action) ?? [] : mailStateCurrent ? mailByAccount.actions : []),
  ], [actions, privateOwner, privateRequests, mailStateCurrent, mailByAccount.actions]);
  const byDue = (a: MeetingAction, b: MeetingAction) => (a.due ?? "9999").localeCompare(b.due ?? "9999") || b.meetingDate.localeCompare(a.meetingDate);
  // The banner, the card under it and the list behind the count all read the same span.
  const upcoming = allActions.filter(action => !action.done && dueWithin(action.due, period, today)).sort(byDue);
  const needsMail = !checking && !allActions.some(action => !action.done) && (privateOwner ? Boolean(mailDisconnected)
    : mailStateCurrent && connectedIds.length > 0 && !partialMail && !mailConnected);
  const waiting = upcoming.filter(action => action.mail?.waiting);
  const open = upcoming.filter(action => !action.mail?.waiting);
  const titles = useMemo(() => {
    const map = new Map(rows.flatMap(row => row.actions.map(action => [action.id, row.event.title] as const)));
    if (privateOwner) for (const item of privateRequests ?? []) map.set(item.action.id, item.person || "Mail");
    if (mailStateCurrent) {
      for (const [id, subject] of Object.entries(mailByAccount.titles)) {
        if (!map.has(id)) map.set(id, subject);
      }
    }
    return map;
  }, [rows, mailStateCurrent, mailByAccount.titles, privateOwner, privateRequests]);
  // Steps due today count with those already past due: both are waiting on the owner now.
  const dueToday = open.filter(action => action.due !== null && action.due <= today).length;
  const top = open[0];
  const requestFor = (id: string) => privateOwner ? privateRequests?.find(item => item.action.id === id) : undefined;
  const rowFor = (id: string) => rows.find(item => item.actions.some(action => action.id === id));
  const next: NextStep | null = top ? { id: top.id, fromMail: Boolean(top.mail) && !requestFor(top.id), title: top.title, detail: [titles.get(top.id), dueWords(top.due, today)].filter(Boolean).join(" · ") || "Follow-up" } : null;

  const guard = () => {
    const controller = read.current;
    return () => current.current === identity && controller?.signal.aborted === false &&
      isVaultSessionEpochCurrent(epoch) && (!authOwner || isValidatedAuthSessionOwnerCurrent(authOwner));
  };

  async function loadEarlier() {
    const signal = read.current?.signal;
    if (historyBusy || !signal || signal.aborted) return;
    setHistoryBusy(true);
    await Promise.all(selected.map(async account => {
      const page = data[account.account_id]?.history, nextOffset = page?.next;
      if (nextOffset == null) return;
      try {
        const value = await readCalendarActivity({ accountId: account.account_id, accountEmail: account.google_email,
          today, timeZone: zone, getIdToken, mode: "history", offset: nextOffset, signal });
        if (guard()()) {
          setResult(previous => {
            const old = previous.data[account.account_id];
            if (previous.key !== identity || !old?.history || old.history !== page) return previous;
            const merged = new Map([...old.history.events, ...value.events].map(event => [insightKey(event), event]));
            const history = { ...old.history, events: [...merged.values()], next: value.next_offset,
              complete: old.history.complete && (value.complete || value.page_limited === true) };
            return { key: identity, data: { ...previous.data, [account.account_id]: { ...old, history } } };
          });
        }
      } catch {
        if (guard()()) setMessage(`Couldn't check older meetings for ${label(account)}. Try again.`);
      }
    }));
    setHistoryBusy(false);
  }

  async function markDone(id: string) {
    const task = followups.find(item => item.id === id);
    const request = task ? undefined : requestFor(id);
    if (!task?.item.meetingFollowup && !request) return;
    const vaultKey = vault?.getVaultKey();
    const vaultOwnerToken = vault?.vaultOwnerToken;
    if (request ? !vaultKey || !vaultOwnerToken : !taskActions) { setMessage("Unlock your vault to save this."); return; }
    setBusy(id);
    setMessage("");
    try {
      if (request) await completeMailRequest({ userId, vaultKey: vaultKey!, vaultOwnerToken: vaultOwnerToken! }, request, read.current!.signal, () => holdsMailbox(mailLanes.current, request.box));
      else await taskActions!.completeFollowup({ id, title: task!.title, followup: task!.item.meetingFollowup! });
      setSheet(currentSheet => currentSheet?.kind === "request" && currentSheet.id === id ? null : currentSheet);
    }
    catch (error) { setMessage(error instanceof Error ? error.message : "This could not be saved. Try again."); }
    finally { setBusy(null); }
  }

  /**
   * A new email about a meeting. With private Mail the mail window opens here, already laid out and
   * nothing sent; otherwise One drafts it in chat, and with no Mail at all the owner is taken to
   * connect it. No new Calendar permission is ever asked for.
   */
  function writeMail(draft: { subject: string; body: string }, to: string[], meeting: { title: string; day: string; event?: InsightEvent }) {
    if (privateOwner) {
      const boxes = (mail?.readableLanes ?? []).flatMap(({ mailbox }) => mailbox.email
        ? [{ account: mailbox.accountId, connection: mailbox.credentialId, address: mailbox.email }] : []);
      if (!boxes.length) { setMailNeeded(true); return; }
      const own = meeting.event?.account_email?.trim().toLowerCase() ?? "";
      const letter = { ...draft, to: to.join(", "), about: [meeting.title, shortDay(meeting.day)].filter(Boolean).join(" · ") };
      // The meeting's own address, or the only one when Calendar names none. Another is never picked for the owner.
      const sender = own ? boxes.find(box => box.address.toLowerCase() === own) : boxes.length === 1 ? boxes[0] : undefined;
      if (sender) openMail(sender, boxes, letter, sheet);
      else { setSenderPick({ letter, boxes, own, back: sheet }); setSheet(null); }
      return;
    }
    const accountId = meeting.event?.account_id;
    const accountHasMail = accountId && mailStateCurrent ? Boolean(mailByAccount.connected[accountId]) : mailConnected;
    if (accountHasMail && onChat) {
      onChat(`Draft a new email${to.length ? ` to ${to.join(", ")}` : ""} with the subject "${draft.subject}". Lay it out as a greeting by name, one or two short sentences, then "Best regards," and my name. Start from this: ${draft.body} Show me the draft before anything is sent.`);
      return;
    }
    setMailNeeded(true);
  }
  function openMail(box: FollowupMailbox, boxes: FollowupMailbox[], letter: MailPrefill, back: Sheet | null) {
    setComposer({ back, boxes, request: { kind: "new", box, prefill: letter } });
    setSenderPick(null);
    setSheet(null);
  }
  const draftFollowup = (id: string, title: string) => {
    const row = rowFor(id);
    const action = allActions.find(item => item.id === id);
    const meeting = { title: row?.event.title ?? titles.get(id) ?? "our meeting", day: action?.meetingDate ?? row?.day ?? "", event: row?.event };
    const guests = row ? insightAttendees(row.event) : [];
    writeMail(followupEmail({ names: guests.map(guest => guest.label), meeting: meeting.title, day: meeting.day, step: title }), guests.map(guest => guest.key), meeting);
  };
  /** To the organiser only when Calendar names one. Otherwise the To line opens empty, for the owner to fill. */
  const askOrganizer = (row: PastRow) => {
    const organiser = organiserAddress(row.event);
    const named = insightAttendees(row.event).find(guest => guest.key === organiser.toLowerCase());
    const names = organiser ? [row.event.organizer?.displayName?.trim() || named?.label || organiser] : [];
    writeMail(organiserEmail({ names, meeting: row.event.title, day: row.day }), organiser ? [organiser] : [], { title: row.event.title, day: row.day, event: row.event });
  };

  const viewRequest = (id: string) => {
    const fromMail = allActions.find(item => item.id === id)?.mail;
    setMessage("");
    if (fromMail) {
      setSheet(null);
      if (privateOwner) { onPrivateRequest?.(id); return; }
      onOpenMailRequest?.(fromMail.accountId, fromMail.requestId);
      if (scope === fromMail.accountId) setShowFiles("followups");
      return;
    }
    setSheet({ kind: "request", id });
  };
  const openFollowups = (tab: FollowupTab) => { setMessage(""); setSheet({ kind: "followups", tab }); };
  const close = () => setSheet(null);
  const openEntry = (row: PastRow, from: "notes" | "recordings") =>
    setSheet({ kind: "meeting", key: row.key, focus: from === "notes" ? "notes" : "recording", from });

  if (showFiles && files) return <div className={`${palette.palette} ${styles.page}`}>{files(() => setShowFiles(null), showFiles === "followups")}</div>;

  const sources = sheet?.kind === "meeting" ? (day ? datedRows : rows).flatMap(row => [row, ...(row.copies ?? [])]) : [];
  const meetingRow: PastRow | undefined = sheet?.kind === "meeting" ? sources.find(row => row.key === sheet.key) : undefined;
  const account = meetingRow ? accountList.find(item => item.account_id === meetingRow.event.account_id) : undefined;
  const quoteFor = (id: string) => followups.find(task => task.id === id)?.item.meetingFollowup?.quote?.trim() ?? "";
  const entries: FollowupEntry[] = sheet?.kind === "followups" ? upcoming.map(action => {
    const request = requestFor(action.id);
    const row = rowFor(action.id);
    const isWaiting = Boolean(action.mail?.waiting);
    const source = request ? [request.person || "Email", shortDay(request.askedOn)].filter(Boolean).join(" · ")
      : [row?.event.title ?? titles.get(action.id) ?? "Meeting", shortDay(action.meetingDate)].filter(Boolean).join(" · ");
    return {
      id: action.id, title: action.title, waiting: isWaiting,
      eyebrow: [isWaiting ? request?.person || "Them" : "You", dueWords(action.due, today)].filter(Boolean).join(" · "),
      source,
      onOpenSource: action.mail ? () => viewRequest(action.id) : row ? () => setSheet({ kind: "meeting", key: row.key, focus: null, from: "followups" }) : undefined,
      // Someone who asked in their own words has a request to read; a plain next step goes straight to the draft.
      action: action.mail || quoteFor(action.id) ? { label: "View request", run: () => viewRequest(action.id) } : { label: "Draft mail", run: () => draftFollowup(action.id, action.title) },
      canMarkDone: action.mail ? Boolean(request) : true,
    };
  }) : [];
  const requested = sheet?.kind === "request" ? allActions.find(action => action.id === sheet.id && !action.done) : undefined;
  const requestedRow = requested ? rowFor(requested.id) : undefined;
  const requestedQuote = requested ? quoteFor(requested.id) : "";
  // Why Notes or Recordings has nothing to show, and the one tap that moves the owner on.
  const outdated = failed.some(item => item.updateRequired);
  const signedOut = failed.find(({ account }) => !account.connected)?.account;
  const libraryStep = (kind: "notes" | "recordings") =>
    outdated ? { text: `Your private agent needs an update to show your ${kind}.`, label: "Update agent", run: () => { close(); openAgentUpdates(); } }
    : signedOut && onReconnect ? { text: `${label(signedOut)} needs you to sign in again.`, label: "Sign in", run: () => { close(); onReconnect(signedOut.account_id); } }
    : failed.length ? { text: "Couldn’t check all your meetings.", label: "Try again", run: () => failed.forEach(({ account, modes }) => retryRead.current?.(account, modes, true)) }
    : null;
  const server = failed.length ? nativeServerLabel() : null;
  const unsupported = server ? failed.filter(item => item.updateRequired) : [];
  const banner = <>
    {unsupported.length > 0 && <div className={styles.feedback} role="status">
      <span>Your private agent doesn’t support full meeting history yet. App server · {server}</span>
      <CalendarCompactAction onClick={() => unsupported.forEach(({ account, modes }) =>
        retryRead.current?.(account, modes, true))}>Retry</CalendarCompactAction>
    </div>}
    {failed.map(({ account: failure, updateRequired, modes }) => {
      if (server && updateRequired) return null;
      return <div key={failure.account_id} className={styles.feedback} role="status">
        <span>{!failure.connected ? label(failure) + " needs you to sign in again."
          : updateRequired ? "Your private agent needs an update to show past meetings." : "Some meetings may be missing."}</span>
        <CalendarCompactAction onClick={() => !failure.connected ? onReconnect?.(failure.account_id)
          : updateRequired ? openAgentUpdates() : retryRead.current?.(failure, modes, true)}>{!failure.connected ? "Sign in" : updateRequired ? "Update agent" : "Try again"}</CalendarCompactAction>
      </div>;
    })}
    {message && <p className={styles.feedback} role="status">{message}</p>}
  </>;

  return <>
    <CalendarInsightsView mailDisconnected={needsMail} zone={zone} next={next} nextBusy={busy === top?.id} followupsChecking={checking} partialMail={partialMail} openCount={open.length} dueToday={dueToday}
      waitingCount={waiting.length} onOpenWaiting={() => openFollowups("waiting")}
      period={period} onPeriod={setPeriod} onOpenTasks={() => openFollowups("all")}
      notesCount={notesEntries.length} recordingsCount={recordingEntries.length} filesChecking={fileIndex.state === "loading"}
      filter={filter} onFilter={value => { setFilter(value); setVisibleCount(PAST_PREVIEW); }} groups={groups} shown={visible.length} total={filtered.length} query={query} expanded={expanded}
      historyChecking={historyLoading} canLoadEarlier={hasOlder} earlierBusy={historyBusy} paging={paging} onPage={goToPage}
      emptyText={!historyComplete && !historyLoading ? "Some meeting history could not be checked." : query || filter !== "All" ? "No meetings match that search." : "No past meetings in this window."}
      onQuery={setQuery} onToggleAll={() => { setExpanded(value => { const next = !value; if (next) setVisibleCount(Math.max(visibleCount, PAST_PREVIEW + PAST_PAGE)); else setVisibleCount(PAST_PREVIEW); return next; }); }}
      onLoadMore={handleLoadMore} onClearFilters={clearFilters}
      onViewRequest={viewRequest} onMarkDone={id => void markDone(id)} onOpenFollowups={() => openFollowups("you")}
      onOpenNotes={() => openLibrary("notes")} onOpenRecordings={() => openLibrary("recordings")}
      onOpenMeeting={row => setSheet({ kind: "meeting", key: row.key, focus: null, from: null })} banner={banner} />
    {sheet?.kind === "notes" || sheet?.kind === "recordings" ? <LibrarySheet kind={sheet.kind}
      day={day} setDay={value => { if (value !== picked) { setLookup(undefined); setPicked(value); } }} unavailable={Boolean(dated?.partial)}
      rows={day ? rowsWith(datedRows, sheet.kind === "notes" ? "notes" : "recording").slice(0, LIBRARY_LIMIT)
        : sheet.kind === "notes" ? notesEntries : recordingEntries} today={today} zone={zone}
      step={libraryStep(sheet.kind)} onSchedule={onSchedule && (() => { close(); onSchedule(); })}
      missingDrive={missingDrive} onConnect={() => { close(); openDriveConnector(); }}
      checking={day ? !dated || datedIndex.state === "loading" : fileIndex.state === "loading" || historyLoading}
      onClose={close} onOpen={openEntry} /> : null}
    {sheet?.kind === "followups" && needsMail ? <InsightsFrame title="Follow-ups" onClose={close} plain canvas="card">
      <DialogTitle className="sr-only">Follow-ups</DialogTitle>
      <p>Connect Mail to see your follow-ups.</p>
      <div className="flex justify-end"><ProfileConnectorsLink connectorId="gmail" className={sheetStyles.cta + " " + sheetStyles.primary + " inline-flex items-center justify-center font-semibold"} onClick={close}>
        Connect Mail
      </ProfileConnectorsLink></div>
    </InsightsFrame> : sheet?.kind === "followups" ? <FollowupsDialog key={sheet.tab} initialTab={sheet.tab} entries={entries} checking={checking} busy={busy} failed={message}
      onMarkDone={id => void markDone(id)} emailLink={mailConnected && files ? () => { close(); setShowFiles("followups"); } : undefined} onClose={close} /> : null}
    {requested ? <InsightsFrame title={requested.title} onClose={close} plain canvas="card">
      <RequestDetail title={requested.title} failed={message} quote={requestedQuote}
        from={[`From ${requestedRow?.event.title ?? "a meeting"}`, shortDay(requested.meetingDate)].filter(Boolean).join(" · ")}
        sendBy={requested.due ? `Send by ${shortDay(requested.due)}` : ""}
        links={requestedRow ? [{ label: requestedRow.files.includes("notes") ? "View meeting notes" : "View meeting", run: () => setSheet({ kind: "meeting", key: requestedRow.key, focus: "notes", from: null }) }] : []}
        actions={<>
          <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${sheetStyles.pill} ${sheetStyles.soft}`} disabled={busy === requested.id} onClick={() => void markDone(requested.id)}>{busy === requested.id ? "Saving" : "Mark done"}</MorphyButton>
          <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${sheetStyles.pill} ${sheetStyles.primary}`} disabled={busy === requested.id} onClick={() => draftFollowup(requested.id, requested.title)}>{requestedQuote ? "Draft reply" : "Draft mail"}</MorphyButton>
        </>} />
    </InsightsFrame> : null}
    {sheet?.kind === "meeting" && meetingRow ? <MeetingSheet key={meetingRow.key} row={meetingRow} zone={zone} userId={userId} account={account}
      driveMissing={fileIndex.missing.has(meetingRow.event.account_id)} privateOwner={privateOwner}
      onConnectDrive={() => { close(); openDriveConnector(); }}
      onAskOrganizer={() => askOrganizer(meetingRow)}
      getIdToken={getIdToken} getVaultOwnerToken={getVaultOwnerToken}
      onClose={() => setSheet(sheet.from === "followups" ? { kind: "followups", tab: "all" } : sheet.from ? { kind: sheet.from } : null)} /> : null}
    {senderPick ? <SenderSheet own={senderPick.own} boxes={senderPick.boxes}
      onPick={box => openMail(box, senderPick.boxes, senderPick.letter, senderPick.back)}
      onConnect={() => { setSheet(senderPick.back); setSenderPick(null); setMailNeeded(true); }}
      onClose={() => { setSheet(senderPick.back); setSenderPick(null); }} /> : null}
    <MailComposer request={composer?.request ?? null} boxes={composer?.boxes ?? []} mobilePresentation="dialog" showSender
      onClose={() => { setSheet(composer?.back ?? null); setComposer(null); }} />
    <CalendarConnectorRequiredDialog
      open={mailNeeded}
      connector="mail"
      onClose={() => setMailNeeded(false)}
    />
  </>;
}
