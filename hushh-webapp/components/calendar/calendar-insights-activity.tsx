"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertTriangle } from "@/components/icons";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { CalendarCompactAction } from "./calendar-compact-action";
import { calendarRefreshKey } from "@/lib/calendar/calendar-refresh";
import { CacheService } from "@/lib/services/cache-service";
import { useCalendarSplit } from "@/lib/calendar/use-calendar-split";
import { insightKey, insightsWeek, type InsightEvent } from "@/lib/calendar/calendar-insights-model";
import {
  buildPastRows, filterRows, groupByDay, meetingActions, rowsWith, weekSummary,
  type MeetingAction, type PastRow,
} from "@/lib/calendar/calendar-insights-library-model";
import { ACCOUNT_DOTS, accountSlot } from "@/lib/calendar/calendar-timeline-model";
import { archiveDay } from "@/lib/calendar/calendar-insights-model";
import { shiftDate } from "@/lib/calendar/calendar-schedule-model";
import type { FollowupTask, ScheduleTaskActions } from "@/lib/calendar/use-schedule-tasks";
import type { MailRequest } from "@/lib/calendar/calendar-mail-requests";
import { readMailActions } from "@/lib/calendar/calendar-mail-actions";
import { readCalendarActivity, saveCalendarOutcome } from "@/lib/services/calendar-insights-activity-service";
import { activityPageKey, readActivityPage, readActivityPair, rememberedActivityPage, type ActivityPage } from "@/lib/calendar/calendar-warm-reads";
import type { GoogleCalendarAccount } from "@/lib/services/google-calendar-service";
import { GoogleCalendarError } from "@/lib/services/google-calendar-transport";
import { CalendarInsightsView, PAST_PAGE, PAST_PREVIEW, type NextStep, type PastPaging } from "./calendar-insights-view";
import { FollowupsSheet, LibrarySheet, MeetingSheet, WeekSheet } from "./calendar-insights-sheets";
import type { CalendarHusshPeople } from "@/lib/calendar/calendar-hussh-people";
import { CalendarConnectorRequiredDialog, type CalendarRequiredConnector } from "./calendar-connector-required-dialog";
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
const failedRead: ReadSlice = {
  events: [], complete: false, next: null, updateRequired: false,
};

type Sheet =
  | { kind: "notes" | "recordings" | "week" | "followups" | "waiting" }
  | { kind: "meeting"; key: string; focus: "notes" | "recording" | null; from: "notes" | "recordings" | null };

const emptyState: State = {};
/** How long a partial first read waits before its quiet retries. */
const QUIET_RETRY_DELAYS_MS = [350, 900] as const;
/** One page of activity as the slice the Insights page keeps for an account and mode. */
const sliceOf = (value: ActivityPage): ReadSlice => ({
  events: value.events, complete: value.complete,
  next: value.next_offset, updateRequired: value.schedule_only === true,
});
const label = (item: Pick<Account, "google_email">) => item.google_email || "Google Calendar";
const dueWords = (due: string | null, today: string) => !due ? "" : due === today ? "Due today" : due === shiftDate(today, 1) ? "Due tomorrow"
  : due < today ? "Overdue" : `Due ${new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(`${due}T12:00:00Z`))}`;

/**
 * Insights: what needs you after meetings, your notes and recordings, this week, and past
 * meetings. Everything is read from what the owner already has: Calendar on every connected
 * account, the follow-ups kept in their own To-do store, and notes or recordings only for
 * accounts that already allowed them. It never asks for a new permission and never opens a
 * sign-in; with Calendar alone the same page renders from Calendar and the owner's saved outcomes.
 */
export function CalendarInsightsActivity({
  userId, accounts, scope, today, zone, now, revision, getIdToken, getVaultOwnerToken, recoverVaultOwnerToken,
  privateRequests, mailChecking, mailIncomplete, onPrivateRequest,
  onReconnect, files, initialFiles = false, followupsAvailable = false, coverageLimited = false,
  followups = [], followupsSettled = true, taskActions = null, privateOwner = false, onChat, onOpenMailRequest,
  active = true, people,
}: {
  /** Who has a Hushh photo, by exact email. */
  people?: CalendarHusshPeople;
  userId: string; accounts: Account[]; scope: string; today: string; zone: string; now: number; revision?: number;
  getIdToken: () => Promise<string>; getVaultOwnerToken?: () => string | null; recoverVaultOwnerToken?: () => Promise<string | null>;
  privateRequests?: MailRequest[]; onPrivateRequest?: (id: string) => void; mailChecking?: boolean; mailIncomplete?: boolean;
  onOpenMailRequest?: (accountId: string, requestId: string) => void;
  onReconnect?: (accountId: string) => void; files?: (close: () => void, showFollowups: boolean) => ReactNode; initialFiles?: boolean; followupsAvailable?: boolean; coverageLimited?: boolean;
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
  const wide = useCalendarSplit();
  const [result, setResult] = useState<{ key: string; data: State }>({ key: "", data: {} });
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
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
  const [connectorDialog, setConnectorDialog] = useState<CalendarRequiredConnector | null>(null);
  const [pinnedSeries, setPinnedSeries] = useState<ReadonlySet<string>>(new Set());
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
      const accountId = account.account_id;
      const key = JSON.stringify([accountId, mode]);
      if (!isCurrent() || inFlight.has(key)) return;
      inFlight.add(key);
      let slice = failedRead;
      try {
        const value = await readActivityPage({
          key: pageKeyOf.current(account, mode), accountId, accountEmail: account.google_email, today, zone, mode,
          getIdToken: inputs.current.getIdToken, signal: controller.signal, force,
        });
        slice = sliceOf(value);
      } catch (error) {
        if (error instanceof GoogleCalendarError && error.reasonCode === "calendar_insights_update_required") {
          slice = { ...failedRead, updateRequired: true };
        }
      } finally {
        inFlight.delete(key);
      }
      if (!isCurrent()) return;
      // A first read that came back partial is usually a momentary upstream or storage hiccup.
      // Retry quietly with bounded backoff before surfacing any warning banner.
      if (retriesLeft > 0 && needsRetry(slice) && !slice.updateRequired) {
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
      let activitySlice = failedRead;
      let historySlice = failedRead;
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
        if (error instanceof GoogleCalendarError && error.reasonCode === "calendar_insights_update_required") {
          activitySlice = { ...failedRead, updateRequired: true };
          historySlice = { ...failedRead, updateRequired: true };
        }
      } finally {
        inFlight.delete(actKey);
        inFlight.delete(histKey);
      }
      if (!isCurrent()) return;
      const retryBudget = deliberate ? 0 : QUIET_RETRY_DELAYS_MS.length;
      if (retryBudget > 0 && (needsRetry(activitySlice) || needsRetry(historySlice))) {
        if (!needsRetry(activitySlice)) {
          setResult(previous => {
            const old = previous.key === identity ? previous.data : rememberedRef.current;
            return { key: identity, data: { ...old, [accountId]: { ...old[accountId], activity: activitySlice } } };
          });
        } else if (!activitySlice.updateRequired) {
          void load(account, "activity", retryBudget - 1, true);
        }
        if (!needsRetry(historySlice)) {
          setResult(previous => {
            const old = previous.key === identity ? previous.data : rememberedRef.current;
            return { key: identity, data: { ...old, [accountId]: { ...old[accountId], history: historySlice } } };
          });
        } else if (!historySlice.updateRequired) {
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
    return !account.connected || modes.length ? [{ account, slices, modes }] : [];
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
  const rows = useMemo(() => buildPastRows([...activityEvents, ...historyEvents], { now, zone, privateOwner, files: fileIndex.files, actions }), [activityEvents, historyEvents, now, zone, privateOwner, fileIndex.files, actions]);
  const filtered = useMemo(() => filterRows(rows, query, zone), [rows, query, zone]);
  const showAll = expanded || query.trim() !== "";
  // The open list is read ten meetings at a time; a new search or a closed list always starts on page one.
  const [pageState, setPageState] = useState({ key: "", page: 1 });
  const pageScope = `${identity}|${query.trim()}|${expanded}`;
  const pages = Math.max(1, Math.ceil(filtered.length / PAST_PAGE));
  const page = Math.min(pageState.key === pageScope ? pageState.page : 1, pages);
  const visible = useMemo(() => showAll ? filtered.slice((page - 1) * PAST_PAGE, page * PAST_PAGE) : filtered.slice(0, PAST_PREVIEW), [showAll, filtered, page]);
  const paging: PastPaging | null = showAll && pages > 1 ? { page, pages, from: (page - 1) * PAST_PAGE + 1, to: Math.min(page * PAST_PAGE, filtered.length) } : null;
  const goToPage = (next: number) => setPageState({ key: pageScope, page: Math.min(Math.max(next, 1), pages) });
  const groups = useMemo(() => groupByDay(visible, today), [visible, today]);
  const notesEntries = rowsWith(rows, "notes");
  const recordingEntries = rowsWith(rows, "recording");
  const missingDrive = selected.filter(item => fileIndex.missing.has(item.account_id)).map(label);
  const openLibrary = (kind: "notes" | "recordings", entries: PastRow[]) => {
    if (!entries.length && !historyLoading && missingDrive.length && missingDrive.length === connectedIds.length) setConnectorDialog("drive");
    else setSheet({ kind });
  };
  const week = useMemo(() => weekSummary(activityEvents, actions, today, zone, now), [activityEvents, actions, today, zone, now]);
  const weekDays = useMemo(() => insightsWeek(activityEvents, today, zone).week.map(day => ({ date: day.date, meetings: day.meetings, minutes: day.meetingMinutes })), [activityEvents, today, zone]);

  // Check Mail follow-ups across ALL selected connected accounts (including secondary accounts & All calendars).
  useEffect(() => CacheService.getInstance().subscribe(event => {
    if (event.type === "set" && event.key === "calendar-mail-ready:" + userId) setMailRefresh(value => value + 1);
  }), [userId]);
  useEffect(() => {
    if (!followupsAvailable || privateOwner || !connectedIds.length) return;
    const controller = new AbortController();
    void Promise.allSettled(connectedIds.map(async accountId =>
      readMailActions(userId, accountId, await inputs.current.getIdToken(), today, controller.signal)
    )).then(results => {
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
  }, [followupsAvailable, privateOwner, connectedIds, identity, userId, today, mailRefresh, showFiles]);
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
  const waiting = allActions.filter(action => !action.done && action.mail?.waiting);
  const open = useMemo(() => allActions.filter(action => !action.done && !action.mail?.waiting)
    .sort((a, b) => (a.due ?? "9999").localeCompare(b.due ?? "9999") || b.meetingDate.localeCompare(a.meetingDate)), [allActions]);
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
  const next: NextStep | null = top ? { id: top.id, fromMail: Boolean(top.mail), title: top.title, detail: [titles.get(top.id), dueWords(top.due, today)].filter(Boolean).join(" · ") || "Follow-up" } : null;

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
              complete: old.history.complete && value.complete };
            return { key: identity, data: { ...previous.data, [account.account_id]: { ...old, history } } };
          });
        }
      } catch {
        if (guard()()) setMessage(`Couldn't check older meetings for ${label(account)}. Try again.`);
      }
    }));
    setHistoryBusy(false);
  }

  /** The owner's own outcome for a meeting, saved to their Hushh record. Returns whether it was saved. */
  async function saveOutcome(event: InsightEvent, value: string): Promise<boolean> {
    if (saving) return false;
    setSaving(true);
    setMessage("");
    const isCurrent = guard();
    try {
      const saved = await saveCalendarOutcome({
        userId, accountId: event.account_id, zone, getVaultOwnerToken, recoverVaultOwnerToken, isCurrent,
      }, event, archiveDay(event, zone) || today, value);
      if (!isCurrent()) return false;
      setResult(previous => {
        const entry = previous.data[event.account_id];
        if (previous.key !== identity || !entry?.history) return previous;
        const history = { ...entry.history, events: entry.history.events.map(row =>
          insightKey(row) === insightKey(event) ? { ...row, outcome: saved } : row) };
        return { ...previous, data: { ...previous.data, [event.account_id]: { ...entry, history } } };
      });
      setMessage("Outcome saved.");
      return true;
    } catch (error) {
      if (isCurrent()) setMessage(error instanceof Error ? error.message : "The outcome could not be saved.");
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function markDone(id: string) {
    const task = followups.find(item => item.id === id);
    if (!task?.item.meetingFollowup) return;
    if (!taskActions) { setMessage("Unlock your vault to save this."); return; }
    setBusy(id);
    setMessage("");
    try { await taskActions.completeFollowup({ id, title: task.title, followup: task.item.meetingFollowup }); }
    catch (error) { setMessage(error instanceof Error ? error.message : "This could not be saved. Try again."); }
    finally { setBusy(null); }
  }

  /** Draft mail uses already-connected Mail; if Mail is not connected, guides cleanly to Connectors (zero new Calendar scopes). */
  function draftMail(subject: string, body: string, to: string[], accountId?: string) {
    const accountHasMail = accountId && mailStateCurrent ? Boolean(mailByAccount.connected[accountId]) : mailConnected;
    if (accountHasMail && onChat) {
      onChat(`Draft an email${to.length ? ` to ${to.join(", ")}` : ""} with the subject "${subject}". Say: ${body}. Show me the draft before anything is sent.`);
      return;
    }
    setConnectorDialog("mail");
  }

  const viewRequest = (id: string) => {
    const mail = allActions.find(item => item.id === id)?.mail;
    if (mail) {
      setSheet(null);
      if (privateOwner) { onPrivateRequest?.(id); return; }
      onOpenMailRequest?.(mail.accountId, mail.requestId);
      if (scope === mail.accountId) setShowFiles("followups");
      return;
    }
    const row = rows.find(item => item.actions.some(action => action.id === id));
    setSheet(row ? { kind: "meeting", key: row.key, focus: null, from: null } : { kind: "followups" });
  };
  const close = () => setSheet(null);
  const openEntry = (row: PastRow, from: "notes" | "recordings") =>
    setSheet({ kind: "meeting", key: row.key, focus: from === "notes" ? "notes" : "recording", from });

  if (showFiles && files) return <div className={`${palette.palette} ${styles.page}`}>{files(() => setShowFiles(null), showFiles === "followups")}</div>;

  const sources = sheet?.kind === "meeting" ? rows.flatMap(row => [row, ...(row.copies ?? [])]) : [];
  const meetingRow: PastRow | undefined = sheet?.kind === "meeting" ? sources.find(row => row.key === sheet.key) : undefined;
  const account = meetingRow ? accountList.find(item => item.account_id === meetingRow.event.account_id) : undefined;
  const dot = (id: string) => ACCOUNT_DOTS[accountSlot(accountList.map(item => item.account_id), id)] ?? "currentColor";
  const banner = <>
    {failed.map(({ account: failure, slices, modes }) => {
      const missing = [
        slices?.activity && !slices.activity.complete ? "this week" : "",
        needsRetry(slices?.history) ? "meeting history" : "",
      ].filter(Boolean);
      const updateRequired = modes.some(mode => slices?.[mode]?.updateRequired);
      return <div key={failure.account_id} className={styles.banner} role="status">
        <AlertTriangle size={16} strokeWidth={1.75} aria-hidden="true" />
        <span>{label(failure)} {failure.connected
          ? <>could only be checked in part. Limited coverage for {missing.join(", ")}.{updateRequired ? " More details need a private agent update." : ""}</>
          : "needs you to sign in again."}</span>
        <CalendarCompactAction onClick={() => failure.connected
          ? retryRead.current?.(failure, modes, true) : onReconnect?.(failure.account_id)}>Retry</CalendarCompactAction>
      </div>;
    })}
    {message && <p className={styles.feedback} role="status">{message}</p>}
  </>;

  return <>
    <CalendarInsightsView zone={zone} next={next} nextBusy={busy === top?.id} followupsChecking={checking} partialMail={partialMail} openCount={open.length} dueToday={dueToday}
      waitingCount={waiting.length} onOpenWaiting={() => setSheet({ kind: "waiting" })}
      notesCount={notesEntries.length} recordingsCount={recordingEntries.length} filesChecking={fileIndex.state === "loading"}
      week={week} groups={groups} shown={visible.length} total={filtered.length} query={query} expanded={expanded}
      historyChecking={historyLoading} canLoadEarlier={hasOlder} earlierBusy={historyBusy} paging={paging} onPage={goToPage}
      emptyText={!historyComplete && !historyLoading ? "Some meeting history could not be checked." : query ? "No meetings match that search." : "No past meetings in this window."}
      onQuery={setQuery} onToggleAll={() => setExpanded(value => !value)} onLoadEarlier={() => void loadEarlier()}
      onViewRequest={viewRequest} onMarkDone={id => void markDone(id)} onOpenFollowups={() => setSheet({ kind: "followups" })}
      onOpenNotes={() => openLibrary("notes", notesEntries)} onOpenRecordings={() => openLibrary("recordings", recordingEntries)} onOpenWeek={() => setSheet({ kind: "week" })}
      onOpenMeeting={row => setSheet({ kind: "meeting", key: row.key, focus: null, from: null })} banner={banner} />
    {sheet?.kind === "notes" || sheet?.kind === "recordings" ? <LibrarySheet kind={sheet.kind}
      rows={sheet.kind === "notes" ? notesEntries : recordingEntries} today={today} zone={zone} wide={wide}
      missingDrive={missingDrive} onConnect={() => setConnectorDialog("drive")} checking={fileIndex.state === "loading" || historyLoading}
      onClose={close} onOpen={openEntry} /> : null}
    {sheet?.kind === "week" ? <WeekSheet week={week} days={weekDays} scope={scope === "all" ? "All calendars" : label(selected[0] ?? { google_email: "" })} zone={zone} now={now} wide={wide} onClose={close} /> : null}
    {sheet?.kind === "followups" || sheet?.kind === "waiting" ? <FollowupsSheet waiting={sheet.kind === "waiting"}
      onViewRequest={viewRequest} actions={sheet.kind === "waiting" ? waiting : open} titles={titles} wide={wide} checking={checking} busy={busy}
      emailAvailable={mailConnected && Boolean(files)} onMarkDone={id => void markDone(id)} onOpenEmail={() => { close(); setShowFiles("followups"); }} onClose={close} /> : null}
    {sheet?.kind === "meeting" && meetingRow ? <MeetingSheet key={meetingRow.key} row={meetingRow} people={people}
      series={meetingRow.series ? sources.filter(row => row.series === meetingRow.series) : [meetingRow]}
      zone={zone} today={today} userId={userId} account={account} accountDot={dot(meetingRow.event.account_id)}
      calendarLabel={meetingRow.event.calendar_name || meetingRow.event.account_email || label(account ?? { google_email: "" })}
      actions={meetingRow.actions} taskActions={taskActions} filesFor={row => row.files} focus={sheet.focus} busy={busy} wide={wide}
      driveMissing={fileIndex.missing.has(meetingRow.event.account_id)}
      pinned={pinnedSeries.has(meetingRow.series ?? meetingRow.key)}
      onTogglePin={() => {
        const key = meetingRow.series ?? meetingRow.key;
        setPinnedSeries(prev => {
          const nextSet = new Set(prev);
          if (nextSet.has(key)) nextSet.delete(key); else nextSet.add(key);
          return nextSet;
        });
      }}
      onConnectorRequired={connector => setConnectorDialog(connector)}
      onSaveOutcome={saveOutcome} onMarkDone={id => void markDone(id)}
      onDraftMail={(subject, body, to) => draftMail(subject, body, to, meetingRow.event.account_id)}
      getIdToken={getIdToken} getVaultOwnerToken={getVaultOwnerToken}
      onClose={() => setSheet(sheet.from ? { kind: sheet.from } : null)} /> : null}
    <CalendarConnectorRequiredDialog
      open={Boolean(connectorDialog)}
      connector={connectorDialog}
      onClose={() => setConnectorDialog(null)}
    />
  </>;
}
