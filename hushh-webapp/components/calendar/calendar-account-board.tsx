"use client";

import { BookingWorkspace } from "@/components/calendar/booking-workspace";
import { NativeCalendarLayer, NativeCalendarBoardScope, NativeCalendarReactOnly, calendarNativeDayControls, useNativeCalendarFrame, useNativeCalendarEnabled, type CalendarNativeSection, type CalendarNativeRow } from "./native-calendar-workspace";
import { shiftCalendarDate } from "./calendar-schedule-presentation";
import { Browser } from "@capacitor/browser";
import presentationStyles from "./calendar-presentation.module.css";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Cake, Confetti } from "@/components/icons/ui/calendar-occasion-icons";
import { AppPageContentRegion, AppPageHeaderRegion, AppPageShell } from "@/components/app-ui/app-page-shell";
import { PageHeader } from "@/components/app-ui/page-sections";
import { TopBarRouteExtension } from "@/components/app-ui/top-bar-route-extension";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { TopShellTabs } from "@/components/app-ui/top-shell-tabs";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { userSafeToastErrorMessage } from "@/lib/services/owner-pod-crypto";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { useCoarseClock, usePeriodicTask } from "@/lib/perf/use-periodic-task";
import { SwipeViews } from "@hushh/morphy/ui/swipe-views";
import { notifyCalendarChanged, calendarRefreshKey } from "@/lib/calendar/calendar-refresh";
import { CacheService } from "@/lib/services/cache-service";
import { ROUTES } from "@/lib/navigation/routes";
import { safeMeetingUrl } from "@/lib/calendar/calendar-url";
import { calendarAccountLimit } from "@/lib/calendar/calendar-account-status";
import { canReplyToInvitation, isCalendarEventEnded } from "@/lib/calendar/calendar-event-status";
import { boardOccasionKind, isCountedBoardEvent } from "@/lib/calendar/calendar-board-event";
import { GoogleCalendarError } from "@/lib/services/google-calendar-transport";
import type { GoogleCalendarAccount, GoogleCalendarStatus } from "@/lib/services/google-calendar-service";
import { declineLabel, declinedGuests, personName } from "@/lib/calendar/calendar-decline-label";
import { calendarEventPeople, calendarHusshPerson, verifiedCalendarAccountPhoto, type CalendarHusshPeople } from "@/lib/calendar/calendar-hussh-people";
import type { CalendarSlotHandoff } from "@/lib/calendar/calendar-slot-handoff";
import { type CalendarBoardConflict, type CalendarBoardDay, type CalendarBoardRange, type CalendarEventSummary, type CalendarInvitation } from "@/lib/services/google-calendar-service";
import { CalendarOverlapCard, overlapClusters } from "./calendar-overlap-cards";
import { ownerSession, OWNER_CHANGED, ownsMeeting, removeMeeting } from "@/lib/calendar/calendar-meeting-reply";
import { forgetConfirmedChange, isChangeConfirmed, recordConfirmedChange, settleConfirmedChanges, withConfirmedChanges } from "@/lib/calendar/calendar-confirmed-changes";
import { copiesOf, fullNameOf, meetingCopies, removalMark, removalsFor, removedLines, type Removal } from "@/lib/calendar/calendar-removal";
import { forgetMeeting, rememberMeetings } from "@/lib/calendar/calendar-reminders";
import { safeMeetingUrl as meetingLink } from "@/lib/calendar/calendar-url";
import { CalendarConflictPanel } from "./calendar-conflict-panel";
import { CalendarCompactAction } from "./calendar-compact-action";
import { CalendarInvitationsBoard, type InvitationSummary } from "./calendar-invitations-board";
import { CalendarBannerCount, CalendarBannerSummary, CalendarBannerToday, CalendarHeroBanner } from "./calendar-hero-banner";
import heroStyles from "./calendar-hero-banner.module.css";
import { CalendarPersonAvatar } from "./calendar-person-avatar";
import { CalendarDateDialog, CalendarDateTrigger } from "./calendar-date-dialog";
import { CalendarInsights } from "./calendar-insights";
import { CalendarInsightsActivity } from "./calendar-insights-activity";
import insightsPalette from "./calendar-insights-palette.module.css";
import { CalendarAccountSwitcher } from "./calendar-account-switcher";
import { useCalendarWarmup } from "./use-calendar-warmup";

import { CalendarScheduleView, scopeAccounts, scopedDayEvents, type OverlapConfirmation, type SchedulePeriod } from "./calendar-schedule-view";
import { readScheduleDay, readScheduleRange } from "@/lib/calendar/calendar-schedule-reads";
import { useStaleResource } from "@/lib/cache/use-stale-resource";
import { SCHEDULE_MAX_STALE_MS, calendarConnectionChanges, calendarReadSession, removeCalendarCopies, scheduleDayCacheKey, scheduleDayFreshSnapshot, scheduleRangeCacheKey, scheduleRangeFreshSnapshot, storeScheduleDay, storeScheduleRange, subscribeCalendarReadSession } from "@/lib/calendar/calendar-schedule-resource";
import { snapshotVaultUnlockGeneration } from "@/lib/vault/session-epoch";
import type { BriefItem } from "@/lib/calendar/calendar-schedule-brief";
import { eventIdentity as focusEventIdentity } from "@/lib/calendar/calendar-focus-blocks";
import type { ScheduleTaskActions, ScheduleTasks } from "@/lib/calendar/use-schedule-tasks";
import { prepCandidates, usePrepSourcesState } from "./use-schedule-prep";
import { useFocusBlockState, useScheduleBrief } from "./use-schedule-brief";
import { knownConnectorCustody } from "@/lib/one/connector-custody";
import { dayBounds, dedupeOccurrences, eventInterval, monthGrid, occurrenceKey, shiftDate, weekStart, type ScheduleInterval } from "@/lib/calendar/calendar-schedule-model";
import { CalendarBookingDialog, type BookingOpening } from "./calendar-booking-dialog";
import { CalendarFollowupsService, type FollowupRequest } from "@/lib/services/calendar-followups-service";
import { calendarJoinHref } from "./calendar-join-link";
import { useMailOnScreen, usePrivateMailSession } from "@/lib/mail/private-mail-session";
import { calendarMailRequests } from "@/lib/calendar/calendar-mail-requests";
import { CalendarMailReview } from "./calendar-mail-review";
import { CalendarScheduleRequests, ScheduleRequestList } from "./calendar-schedule-requests";
import { CalendarMeetingInspector } from "./calendar-meeting-inspector";
import { ACCOUNT_DOTS, accountSlot, clashesFor } from "@/lib/calendar/calendar-timeline-model";
import { bookingInstant, bookingLocalFields } from "@/lib/calendar/calendar-booking-time";
import { applyConfirmedChange, applyReply } from "@/lib/calendar/calendar-board-optimistic";
import { calendarFollowupHref } from "@/lib/calendar/calendar-followup-notification";
import { calendarTimeZone } from "@/lib/calendar/calendar-time-zone";
import { consumeCalendarMeetingOAuthReturn, type CalendarMeetingReturnContext } from "@/lib/calendar/calendar-oauth-journey";
import { calendarDate, eventTime, availabilityTimeRangeLabel, calendarResponse, meetingProvider, occasionDateLabel, occasionNote } from "./calendar-schedule-presentation";
import { declineReason, invitationDescription } from "./calendar-invitation-detail";
import styles from "./calendar-account-board.module.css";
import connectTypography from "@hushh/morphy/ui/connect-type-scale.module.css";

type Props = {
  userId: string;
  status: GoogleCalendarStatus;
  calendarPeople: CalendarHusshPeople;
  busy: boolean;
  connectionRevision?: number;
  /** False while `status` is only the last copy: the Schedule paints, and every action waits for the live answer. */
  connectionLive?: boolean;
  connectionNotice?: React.ReactNode;
  /** The owner's own pending tasks with due dates, and the follow-ups they already keep. Empty when the vault is locked. */
  scheduleTasks?: ScheduleTasks;
  /** What the owner may confirm into their tasks from Schedule. Null when the vault is locked. */
  taskActions?: ScheduleTaskActions | null;
  token: string | null;
  getIdToken: () => Promise<string>;
  getVaultOwnerToken?: () => string | null; recoverVaultOwnerToken?: () => Promise<string | null>;
  onAddAccount: () => void;
  /** The signed-in owner's profile name, which signs the emails drafted for them. */
  ownerName?: string | null;
  onReconnectAccount: (accountId: string) => void;
  onAllowMeetingFiles?: (accountId: string, context: CalendarMeetingReturnContext) => void;
  onDisconnectAccount: (accountId: string) => void;
  onConnect: (access: "read" | "manage", includeCalendarList?: boolean) => void;
  onMailConnect?: () => Promise<void>;
  onFollowupMailConnect?: (accountId: string) => Promise<boolean>;
  onChat: (prompt?: string, slot?: CalendarSlotHandoff) => void;
};

const BOARD_TABS = [
  { value: "board", label: "Schedule", href: ROUTES.CALENDAR },
  { value: "invitations", label: "Invitations", href: ROUTES.CALENDAR },
  { value: "insights", label: "Insights", href: ROUTES.CALENDAR },
] as const;
type BoardTab = typeof BOARD_TABS[number]["value"];

/** The two paint sources below only listen to the cache; the reads are the board's own. */
const noRead = async () => null;
/** Google or the agent said this login is gone or was replaced, so what was read with it must not stay. */
const accessEnded = (failure: unknown) => failure instanceof GoogleCalendarError &&
  (failure.recovery === "connect" || failure.recovery === "reconnect" || failure.reasonCode === "calendar_connection_changed");
const NO_TASKS: ScheduleTasks = { tasks: [], followups: [], refresh: () => undefined };
type Selection = { accountId: string; calendarId: string; eventId: string };
type EventRef = { account_id: string; calendar_id: string; event_id: string };
const BOARD_MIN_OPENING_MINUTES = 15;
const identity = (item: Selection | EventRef) => "account_id" in item
  ? `${item.account_id}\u001f${item.calendar_id}\u001f${item.event_id}`
  : `${item.accountId}\u001f${item.calendarId}\u001f${item.eventId}`;
const eventIdentity = (event: CalendarEventSummary) => identity({
  accountId: event.account_id || "default", calendarId: event.calendar_id || "primary", eventId: event.id || "",
});

function responseStatus(event: CalendarEventSummary, email: string): CalendarInvitation["response_status"] {
  const response = calendarResponse(event, email);
  return response === "accepted" || response === "declined" || response === "tentative" ? response : "needsAction";
}

function pairIncludes(pair: CalendarBoardConflict, selection: Selection) {
  return identity(pair.left) === identity(selection) || identity(pair.right) === identity(selection);
}

function accountLabel(email: string | null) { return email || "Google account"; }

function accountEmailParts(email: string | null): [string, string] {
  const value = accountLabel(email);
  const at = value.indexOf("@");
  return at > 0 ? [value.slice(0, at), value.slice(at)] : [value, ""];
}

/** The day is empty only when every connected account on screen has read it and none lists anything. */
export function invitationsEmpty(accounts: GoogleCalendarAccount[], date: string, summaries: Record<string, InvitationSummary>) {
  if (!accounts.length) return false;
  const entries = accounts.map(account => summaries[account.account_id]);
  return entries.every(entry => Boolean(entry) && entry!.date === date && entry!.ready && !entry!.failed && entry!.total === 0);
}

function InvitationsBanner({ accounts, scopeKnown, date, today, summaries, onShow, trailing }: {
  accounts: GoogleCalendarAccount[];
  scopeKnown: boolean;
  date: string;
  today: string;
  summaries: Record<string, InvitationSummary>;
  onShow: () => void;
  trailing: ReactNode;
}) {
  const entries = accounts.map(account => summaries[account.account_id]).filter((entry): entry is InvitationSummary => Boolean(entry) && entry!.date === date);
  const ready = accounts.length === 0 || (entries.length === accounts.length && entries.every(entry => entry.ready));
  const failed = entries.some(entry => entry.failed);
  // The accounts already read count at once; the line under them says while the rest are still being checked.
  const needs = entries.reduce((total, entry) => total + (entry.ready ? entry.needs : 0), 0);
  const overlaps = ready ? entries.reduce((total, entry) => total + entry.overlaps, 0) : null;
  const day = date === today ? null : new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(date));
  const complete = scopeKnown && ready && !failed;
  const badge = !complete ? "clock" : overlaps ? "overlap" : needs ? "clock" : "check";
  return <CalendarHeroBanner kind="invitations" badge={badge} trailing={trailing}>
    <CalendarBannerSummary busy={!ready}
      headline={needs ? <CalendarBannerCount onClick={onShow}>{needs} {needs === 1 ? "invitation" : "invitations"}</CalendarBannerCount>
        : complete ? "No pending invitations" : "Invitations"}
      detail={!ready ? "Checking" : failed ? "Some invitations unavailable" : overlaps ? (day ? day + " · " : "") + overlaps + (overlaps === 1 ? " overlaps your schedule" : " overlap your schedule") : day} />
  </CalendarHeroBanner>;
}

export function CalendarAccountBoard({ userId, status, calendarPeople, busy, connectionRevision, connectionLive = true, connectionNotice, scheduleTasks = NO_TASKS, taskActions = null, token, getIdToken, getVaultOwnerToken, recoverVaultOwnerToken, onAddAccount, ownerName, onReconnectAccount, onDisconnectAccount, onAllowMeetingFiles, onConnect, onMailConnect, onFollowupMailConnect, onChat }: Props) {
  const nativeFrame = useNativeCalendarFrame();
  const nativeEnabled = useNativeCalendarEnabled();
  const [nativeSharedPage, setNativeSharedPage] = useState({ key: "", page: 0 });
  const [nativePage, setNativePage] = useState({ key: "", page: 0 });
  const [restored, setRestored] = useState(() => {
    const value = consumeCalendarMeetingOAuthReturn(userId);
    return value && status.accounts?.some(account => account.account_id === value.accountId) ? value : null;
  });
  const [zone, setZone] = useState(() => calendarTimeZone(restored?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone));
  const now = Math.max(Date.now(), useCoarseClock(60_000));
  const today = calendarDate(now, zone);
  // An unpinned date follows the owner's civil day in the same render as the clock.
  const [scheduleDay, pinScheduleDay] = useState<string | null>(null);
  const [invitationDay, pinInvitationDay] = useState<string | null>(null);
  const date = scheduleDay ?? today;
  const invitationDate = invitationDay ?? today;
  const setDate = (day: string) => pinScheduleDay(day === today ? null : day);
  const setInvitationDate = (day: string) => pinInvitationDay(day === today ? null : day);
  const [tab, setTab] = useState<BoardTab>(restored ? "insights" : "board");
  const selectTab = (value: string) => setTab(value as BoardTab);
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<BoardTab>>(() => new Set([restored ? "insights" : "board"]));
  useEffect(() => {
    setVisitedTabs(previous => previous.has(tab) ? previous : new Set(previous).add(tab));
  }, [tab]);
  const [scope, setScope] = useState(restored?.accountId || "all");
  // What each account's board says about the invitations on screen, for the Invitations hero.
  const [invitationSummaries, setInvitationSummaries] = useState<Record<string, InvitationSummary>>({});
  const [overlapConfirmation, setOverlapConfirmation] = useState<OverlapConfirmation | null>(null);
  const [invitationPicking, setInvitationPicking] = useState(false);
  const invitationList = useRef<HTMLElement>(null);
  const pointedInvitation = useRef(0);
  /** Each tap on the banner's count brings the next invitation that needs a reply into view and lights it. */
  const showInvitations = () => {
    const cards = Array.from(invitationList.current?.querySelectorAll<HTMLElement>("[data-needs-reply]") ?? []);
    if (!cards.length) return;
    const card = cards[pointedInvitation.current % cards.length]!;
    pointedInvitation.current += 1;
    const calm = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    card.scrollIntoView?.({ block: "center", behavior: calm ? "auto" : "smooth" });
    card.querySelector<HTMLElement>("h3 button")?.focus({ preventScroll: true });
    cards.forEach(node => node.removeAttribute("data-flash"));
    void card.offsetWidth;
    card.setAttribute("data-flash", "true");
  };
  const reportInvitations = useCallback((summary: InvitationSummary) => setInvitationSummaries(previous => {
    const old = previous[summary.accountId];
    return old && old.date === summary.date && old.needs === summary.needs && old.overlaps === summary.overlaps && old.ready === summary.ready && old.total === summary.total && old.failed === summary.failed ? previous : { ...previous, [summary.accountId]: summary };
  }), []);
  const visibleAccounts = (status.accounts || []).filter(account => scope === "all" || scope === account.account_id).slice(0, 3);
  const invitationAccounts = visibleAccounts.filter(account => account.connected);
  // The board can show three accounts even when the provider reports more.
  const allAccountsCovered = visibleAccounts.length === status.accounts?.length && status.account_list !== "unavailable"
    && !status.over_limit && !status.unsupported_account_count;
  const invitationScopeKnown = connectionLive && invitationAccounts.length > 0
    && invitationAccounts.length === visibleAccounts.length && (scope !== "all" || allAccountsCovered);
  const invitationAccount = scope === "all" ? undefined : scope;
  const selectedInsightsAccount = visibleAccounts.find(account => account.connected);
  const insightsAccount = selectedInsightsAccount?.account_id ?? scope;
  const [followupIntent, setFollowupIntent] = useState<{ accountId: string; requestId: string } | null>(null);
  const intentRead = useRef(false);
  useEffect(() => {
    if (intentRead.current) return;
    const params = new URLSearchParams(window.location.search);
    const accountId = params.get("followupAccount");
    const requestId = params.get("followupRequest");
    if (!accountId || !requestId) { intentRead.current = true; return; }
    if (!calendarFollowupHref(accountId, requestId) ||
        !status.accounts?.some(account => account.account_id === accountId)) return;
    intentRead.current = true;
    setFollowupIntent({ accountId, requestId });
    setScope(accountId);
    setTab("insights");
  }, [status.accounts]);
  useEffect(() => {
    if (tab === "insights" && restored?.accountId === scope) setRestored(null);
  }, [tab, restored, scope]);
  const [views, setViews] = useState<Record<string, "events" | "free">>({});
  const [revision, setRevision] = useState(0);
  const [period, setPeriod] = useState<SchedulePeriod>("day");
  // Keep a lapsed selection visible with its reconnect action.
  useEffect(() => {
    if (scope !== "all" && !status.accounts?.some(account => account.account_id === scope)) setScope("all");
  }, [scope, status.accounts]);
  const [insightsRefreshRevision, setInsightsRefreshRevision] = useState(0);
  const owner = snapshotValidatedAuthSessionOwner();
  const ownerKey = owner ? `${owner.userId}:${owner.generation}` : userId;
  const accountGeneration = (status.accounts || []).map(account => `${account.account_id}:${account.status}:${account.google_email}:${account.access_level}:${account.calendar_list_access}:${account.grant_generation}`).join("|");
  const unsupportedAccountCount = status.unsupported_account_count ?? 0;
  const coverageWarning = status.over_limit
    ? "Calendar supports up to three accounts. Disconnect extra accounts to check availability."
    : unsupportedAccountCount ? "Only the default account is available on this board. Other accounts were not checked." : null;
  // A private agent reads every connected account on its own login; the accounts it names are read, never guessed.
  const readAccounts = useRef(status.accounts); readAccounts.current = status.accounts;
  const privateOwner = knownConnectorCustody(userId) === true;
  const bookingAccounts = status.accounts || [];
  // What a stored day is found by, now or after a restart. Counters that start again with the app are not part of it.
  const key = `${userId}:${unsupportedAccountCount}:${date}:${zone}:${accountGeneration}`;
  const readSession = useSyncExternalStore(subscribeCalendarReadSession, calendarReadSession, () => "");
  const unlocked = snapshotVaultUnlockGeneration();
  // An answer read before a Calendar login changed is not shown again, even for the same day and accounts.
  const viewKey = `${key}:${ownerKey}:${connectionRevision || 0}:${calendarConnectionChanges()}`;
  const requestKey = `${viewKey}:${readSession}:${revision}`;
  const currentKey = useRef(requestKey); currentKey.current = requestKey;
  const request = useRef(0);
  const tokenGetter = useRef(getIdToken); tokenGetter.current = getIdToken;
  const [snapshot, setSnapshot] = useState<{ key: string; value: CalendarBoardDay | null; error: string | null; /** The unlock its value was read under; null for a copy. */ read: number | null }>({ key: "", value: null, error: null, read: null });
  // Coming back to Calendar, or to a day already seen, shows its last complete answer at once while the
  // read below re-checks it. Only a day with no answer yet shows the loading state. A copy the device
  // restores after this screen opened arrives here too.
  const remembered = useStaleResource<CalendarBoardDay | null>({ cacheKey: scheduleDayCacheKey(key), enabled: false, load: noRead }).data;
  const answered = snapshot.key === viewKey;
  const readBoard = (answered ? snapshot.value : null) ?? remembered;
  // A read that has not caught up yet never brings back what Google already confirmed.
  const board = useMemo(() => readBoard && withConfirmedChanges(ownerKey, readBoard), [readBoard, ownerKey]);
  const error = answered ? snapshot.error : null;
  const loading = !answered && !board;
  // Free time, checks and every action need a read in this session. An old copy only paints.
  const live = connectionLive && answered && snapshot.value !== null && snapshot.read === unlocked;
  // Schedule has something to show: read Invitations and Insights quietly now, so switching to either is instant.
  useCalendarWarmup({ enabled: live, userId, accounts: status.accounts || [], scope, zone, today, connectionRevision, getIdToken,
    mailRevision: privateOwner ? undefined : insightsRefreshRevision + (connectionRevision || 0) });
  const [selected, setSelected] = useState<Selection | null>(null);
  const people = useMemo(() => calendarEventPeople(calendarPeople, board?.people, userId,
    { privateAgent: privateOwner }), [calendarPeople, board?.people, userId, privateOwner]);
  const [booking, setBooking] = useState<(BookingOpening & { mailKey?: string }) | null>(null);
  const [bookedMail, setBookedMail] = useState<ReadonlySet<string>>(new Set());
  const [mailKey, setMailKey] = useState<string | null>(null);
  const mail = usePrivateMailSession();
  useMailOnScreen(privateOwner);
  const mailCurrent = privateOwner && mail?.private && mail.owner === userId && !mail.inventoryFailed;
  const mailDisconnected = Boolean(mailCurrent && !mail.resolving && !mail.revalidating
    && visibleAccounts.some(account => account.connected && account.google_email)
    && Array.isArray(mail.accounts) && !mail.accounts.some(box => box.status === "connected" && box.capabilities.read && (!box.email ||
      visibleAccounts.some(account => account.connected && account.google_email?.toLowerCase() === box.email?.toLowerCase()))));
  const mailView = mailCurrent && mail.decisionsReady
    ? calendarMailRequests(visibleAccounts, mail.readableLanes, mail.mailItems, now) : null;
  const mailRequests = mailView?.requests.filter(item => !bookedMail.has(item.action.id));
  const opened = mailRequests?.find(item => item.action.id === mailKey);
  const suggestions = mailRequests?.filter(item => item.meeting) ?? [];
  const [actionBusy, setActionBusy] = useState(false);
  const [requestsShown, setRequestsShown] = useState(false);
  const mailBusy = busy || !connectionLive || actionBusy || Boolean(booking);
  const privateRequests = suggestions.length ? <ScheduleRequestList busy={mailBusy} key={ownerKey + scope}
    entries={suggestions.map(({ action, person, detail }) => ({
      id: action.id, title: action.title, detail: [person, detail].filter(Boolean).join(" · "),
      open: () => setMailKey(action.id),
    }))}>{null}</ScheduleRequestList> : null;
  const bookingRef = useRef(false); bookingRef.current = Boolean(booking);
  const bookingTrigger = useRef<HTMLButtonElement | null>(null);
  const [occasionAccountId, setOccasionAccountId] = useState<string | null>(null);
  const occasionAccount = board?.accounts.find(account => account.account_id === occasionAccountId);
  const occasionEvents = occasionAccount?.events.filter(event => boardOccasionKind(event) !== null) || [];
  const [resolving, setResolving] = useState(false);
  const [conflictDraft, setConflictDraft] = useState<{ selected: string[]; notes: Record<string, string> }>({ selected: [], notes: {} });
  const selectedRef = useRef<Selection | null>(null); selectedRef.current = selected;
  const refreshOnClose = useRef(false);
  const trigger = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const syncZone = () => {
      const nextZone = calendarTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
      if (nextZone === zone) return;
      setZone(nextZone);
    };
    const onVisibility = () => { if (document.visibilityState === "visible") syncZone(); };
    window.addEventListener("focus", syncZone);
    document.addEventListener("visibilitychange", onVisibility);
    return () => { window.removeEventListener("focus", syncZone); document.removeEventListener("visibilitychange", onVisibility); };
  }, [zone]);

  // The day on screen reads first. The week around it only marks booked days, so it waits for that
  // answer and opening Calendar does not fill the owner's request slots at once.
  const dayRead = useRef<Promise<void>>(Promise.resolve());
  const lastDayRevision = useRef({ revision, connectionRevision });
  useEffect(() => {
    const forced = revision !== lastDayRevision.current.revision || connectionRevision !== lastDayRevision.current.connectionRevision;
    lastDayRevision.current = { revision, connectionRevision };
    if (!forced) {
      const fresh = scheduleDayFreshSnapshot(key);
      if (fresh) {
        setSnapshot({ key: viewKey, value: fresh, error: null, read: snapshotVaultUnlockGeneration() });
        dayRead.current = Promise.resolve();
        return;
      }
    }
    const controller = new AbortController();
    const number = ++request.current;
    const requestOwner = snapshotValidatedAuthSessionOwner();
    // A token renewal, a lock or a connection change overtakes the read, and this effect starts it again.
    const isCurrent = () => !controller.signal.aborted && calendarReadSession() === readSession && currentKey.current === requestKey && number === request.current && (!requestOwner || isValidatedAuthSessionOwnerCurrent(requestOwner));
    dayRead.current = (async () => {
      try {
        const firebaseIdToken = await tokenGetter.current();
        if (!isCurrent()) return;
        const read = await readScheduleDay({ firebaseIdToken, date, timeZone: zone, durationMinutes: BOARD_MIN_OPENING_MINUTES, accounts: readAccounts.current, unsupportedAccountCount, signal: controller.signal, isEffectCurrent: isCurrent });
        if (isCurrent()) {
          settleConfirmedChanges(ownerKey, read);
          const value = withConfirmedChanges(ownerKey, read);
          setSnapshot({ key: viewKey, value, error: null, read: snapshotVaultUnlockGeneration() });
          if (value.complete) storeScheduleDay(key, value);
        }
      } catch (failure) {
        if (!isCurrent()) return;
        const ended = accessEnded(failure);
        if (ended) removeCalendarCopies(userId);
        setSnapshot(previous => ({ key: viewKey, ...(previous.key === viewKey && !ended ? { value: previous.value, read: previous.read } : { value: null, read: null }),
          error: failure instanceof Error ? failure.message : "Calendar could not be checked." }));
      }
    })();
    return () => { controller.abort(); request.current += 1; };
  }, [requestKey, key, viewKey, ownerKey, readSession, date, zone, unsupportedAccountCount, revision, connectionRevision, userId]);
  // Week and Month need the days around the selected one. Re-read only when the visible
  // window, the owner or an account changes, not when another day in it is picked or tabs switch.
  const rangeFrom = period === "month" ? monthGrid(date)[0]! : weekStart(date);
  const rangeTo = period === "month" ? monthGrid(date).at(-1)! : shiftDate(weekStart(date), 6);
  const rangeBase = `${userId}:${unsupportedAccountCount}:${rangeFrom}:${rangeTo}:${zone}:${accountGeneration}`;
  const rangeKey = `${rangeBase}:${ownerKey}:${connectionRevision || 0}:${readSession}:${revision}`;
  const rangeCurrent = useRef(rangeKey); rangeCurrent.current = rangeKey;
  const lastRangeRevision = useRef({ revision, connectionRevision });
  const [rangeSnapshot, setRangeSnapshot] = useState<{ key: string; value: CalendarBoardRange | null; error: string | null }>({ key: "", value: null, error: null });
  useEffect(() => {
    const forced = revision !== lastRangeRevision.current.revision || connectionRevision !== lastRangeRevision.current.connectionRevision;
    lastRangeRevision.current = { revision, connectionRevision };
    if (!forced) {
      const fresh = scheduleRangeFreshSnapshot(rangeBase);
      if (fresh) {
        setRangeSnapshot({ key: rangeKey, value: fresh, error: null });
        return;
      }
    }
    const controller = new AbortController();
    const requestOwner = snapshotValidatedAuthSessionOwner();
    const isCurrent = () => !controller.signal.aborted && calendarReadSession() === readSession && rangeCurrent.current === rangeKey && (!requestOwner || isValidatedAuthSessionOwnerCurrent(requestOwner));
    void (async () => {
      try {
        await dayRead.current;
        if (!isCurrent()) return;
        const firebaseIdToken = await tokenGetter.current();
        if (!isCurrent()) return;
        const value = await readScheduleRange({ firebaseIdToken, startDate: rangeFrom, endDate: rangeTo, timeZone: zone, accounts: readAccounts.current, unsupportedAccountCount, signal: controller.signal, isEffectCurrent: isCurrent });
        if (isCurrent()) { setRangeSnapshot({ key: rangeKey, value, error: null }); if (value.complete) storeScheduleRange(rangeBase, value); }
      } catch (failure) {
        if (isCurrent()) setRangeSnapshot(previous => ({ key: rangeKey, value: previous.key === rangeKey ? previous.value : null, error: failure instanceof Error ? failure.message : "Booked days could not be checked." }));
      }
    })();
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rangeKey, rangeBase, unsupportedAccountCount, revision, connectionRevision]);
  const coversRange = (value: CalendarBoardRange | null): value is CalendarBoardRange => Boolean(value && value.start_date === rangeFrom && value.end_date === rangeTo && value.time_zone === zone);
  const rememberedRange = useStaleResource<CalendarBoardRange | null>({ cacheKey: scheduleRangeCacheKey(rangeBase), enabled: false, load: noRead }).snapshot;
  const answeredRange = rangeSnapshot.key === rangeKey ? rangeSnapshot.value : null;
  const candidateRange = answeredRange ?? rememberedRange?.data ?? null;
  const range = coversRange(candidateRange) ? candidateRange : null;
  // A restored copy has no lifetime of its own (ttl below zero). It marks days; it never proves a Focus block is gone.
  const checkedRange = answeredRange || (rememberedRange && rememberedRange.ttl > 0 && rememberedRange.ageMs <= SCHEDULE_MAX_STALE_MS) ? range : null;
  usePeriodicTask(`calendar-board:${userId}`, 60_000, () => {
    if (tab === "board" && !selectedRef.current && !bookingRef.current && !actionBusy && !busy) setRevision(value => value + 1);
  }, { enabled: tab === "board" });
  useEffect(() => CacheService.getInstance().subscribe(event => {
    if (event.type === "set" && event.key === calendarRefreshKey(userId)) {
      if (selectedRef.current || bookingRef.current) refreshOnClose.current = true;
      else setRevision(value => value + 1);
    }
  }), [userId]);

  useEffect(() => {
    if (!board || !live) return;
    const upcoming: Parameters<typeof rememberMeetings>[1][number][] = [], gone: string[] = [], listed = new Set<string>();
    const copies = board.accounts.flatMap(account => account.events.map(event => ({ event, account })));
    // One meeting on two accounts rings once.
    const ringing = new Set(dedupeOccurrences(copies.filter(({ event, account }) =>
      event.status !== "cancelled" && responseStatus(event, account.google_email) !== "declined").map(copy => copy.event)).map(occurrenceKey));
    for (const { event, account } of copies) {
      const key = occurrenceKey(event), startAt = Date.parse(event.start?.dateTime || "");
      listed.add(key);
      if (!Number.isFinite(startAt)) continue;
      if (!ringing.has(key)) gone.push(key);
      else if (startAt > Date.now()) {
        const endAt = Date.parse(event.end?.dateTime || "");
        const otherAttendees = (event.attendees ?? []).filter(p => !p.self && p.email?.toLowerCase() !== account.google_email.toLowerCase());
        const guestNames = otherAttendees.map(p => (p as { display_name?: string; displayName?: string }).display_name || (p as { displayName?: string }).displayName || p.email?.split("@")[0] || "").filter(Boolean);
        upcoming.push({
          key,
          title: event.title?.trim() || "Untitled meeting",
          startAt,
          endAt: Number.isFinite(endAt) ? endAt : undefined,
          joinUrl: meetingLink(event.conference_url),
          accountEmail: account.google_email,
          guestNames,
          guestCount: otherAttendees.length || event.attendee_count || undefined,
          canManage: ownsMeeting(event, account.google_email) || (event as { can_edit?: boolean }).can_edit !== false,
          eventId: event.id ?? undefined,
          date: board.date,
        });
      }
    }
    // Only a complete day proves a meeting is missing; a partial one says nothing about it.
    rememberMeetings(userId, upcoming, gone, board.complete ? { ...dayBounds(board.date, board.time_zone), listed } : undefined);
  }, [board, live, userId]);

  const accounts = board?.accounts || [];
  const recoverAccount = (account: (typeof accounts)[number]) => {
    const reauth = account.status === "needs_reauth" || account.reason_code?.includes("reauth");
    return reauth ? account.account_id === "default" ? onConnect("manage", true) : onReconnectAccount(account.account_id) : setRevision(value => value + 1);
  };
  const selectedAccount = selected ? accounts.find(account => account.account_id === selected.accountId) : null;
  const selectedEvent = selectedAccount?.events.find(event => eventIdentity(event) === identity(selected!));
  const selectedDeclines = (() => {
    if (!selectedEvent || !selectedAccount) return null;
    const email = selectedAccount.google_email;
    const view = selectedEvent.decline_view;
    const own = selectedEvent.attendees?.find(guest => guest.email?.toLowerCase() === email.toLowerCase());
    const others = declinedGuests(selectedEvent, email).filter(guest => guest.email.toLowerCase() !== view?.email.toLowerCase());
    let main: { title: string; email: string; detail: string | null; reason: string } | null = null;
    if (view?.kind === "only_guest") {
      const name = calendarHusshPerson(people, view.email)?.displayName || personName(view);
      main = { title: `${name} declined this meeting`, email: view.email, detail: name !== view.email ? view.email : null, reason: declineReason(view.comment) };
    } else if (view || calendarResponse(selectedEvent, email) === "declined") {
      main = { title: "You declined this meeting", email, detail: null, reason: declineReason(view?.comment || own?.comment) };
    }
    return main || others.length ? { main, others } : null;
  })();
  const overlaps = selected && board ? board.conflicts.filter(pair => pairIncludes(pair, selected)) : [];
  const open = (event: CalendarEventSummary, button: HTMLButtonElement | null) => {
    trigger.current = button;
    setResolving(false);
    setConflictDraft({ selected: [], notes: {} });
    setSelected({ accountId: event.account_id || "default", calendarId: event.calendar_id || "primary", eventId: event.id || "" });
  };
  const close = useCallback(() => { if (!actionBusy) { setSelected(null); setResolving(false); setConflictDraft({ selected: [], notes: {} }); if (refreshOnClose.current) { refreshOnClose.current = false; setRevision(value => value + 1); } } }, [actionBusy]);
  // The meeting inspector belongs to Schedule alone. Leaving the tab folds the open meeting away, so it can
  // never reappear as a dialog over Invitations or Insights.
  useEffect(() => {
    if (tab === "board" || !selectedRef.current) return;
    setSelected(null); setResolving(false); setConflictDraft({ selected: [], notes: {} });
    if (refreshOnClose.current) { refreshOnClose.current = false; setRevision(value => value + 1); }
  }, [tab]);
  useEffect(() => {
    if (loading || actionBusy) return;
    if (selected && !selectedEvent) close();
    if (occasionAccountId && !occasionEvents.length) setOccasionAccountId(null);
  }, [loading, actionBusy, selected, selectedEvent, close, occasionAccountId, occasionEvents.length]);
  // A copy can be from another day, and then the hour alone would mislead.
  const checkedAt = board?.checked_at ? new Date(board.checked_at).toLocaleString(undefined, { hour: "numeric", minute: "2-digit", ...(calendarDate(Date.parse(board.checked_at), zone) === today ? {} : { day: "numeric", month: "short" }) }) : null;
  const openBooking = (window: { start_at: string; end_at: string }, accountId: string | null, button: HTMLButtonElement | null, titleHint?: string) => {
    const openings = board?.shared_free_windows;
    // A slot is bookable only inside an opening every checked account still shows as free.
    if (busy || !live || !board?.complete || error || board.date !== date || board.time_zone !== zone ||
      !openings?.some(item => Date.parse(item.start_at) <= Date.parse(window.start_at) && Date.parse(item.end_at) >= Date.parse(window.end_at))) {
      morphyToast.error("Refresh Calendar before scheduling from this time.");
      return;
    }
    bookingTrigger.current = button;
    setBooking({ ...window, accountId, scope: accountId ? "account" : "all", ...(titleHint ? { titleHint } : {}) });
  };
  const closeBooking = () => {
    bookingRef.current = false;
    setBooking(null);
    if (refreshOnClose.current) { refreshOnClose.current = false; setRevision(value => value + 1); }
    requestAnimationFrame(() => bookingTrigger.current?.focus());
  };
  const refreshCurrentView = () => {
    if (tab === "insights") setInsightsRefreshRevision(value => value + 1);
    else if (tab === "invitations") notifyCalendarChanged(userId);
    else setRevision(value => value + 1);
  };

  const focusTask = useRef<{ id: string; title: string } | null>(null);
  const scheduleEvents = useMemo(() => scopedDayEvents(board, scope), [board, scope]);
  const briefOn = tab === "board" && period === "day" && date >= today && live;
  // Load 14-day prep history only when opening a meeting rather than on every Schedule render.
  const prep = usePrepSourcesState({ enabled: Boolean(selected) && briefOn && !board?.accounts.some(account => account.status !== "complete"), date, zone, candidates: useMemo(() => selected && briefOn ? prepCandidates(scheduleEvents, now) : [], [selected, briefOn, scheduleEvents, now]), getIdToken });
  const focus = useFocusBlockState({ enabled: tab === "board", tasks: scheduleTasks.tasks, today, zone, getIdToken, revision, existingRange: checkedRange,
    rangePending: !checkedRange && rangeSnapshot.key !== rangeKey });
  const brief = useScheduleBrief({
    // The refresh counter is not part of the key: a refresh re-reads data, and One is asked again only when the facts differ.
    enabled: briefOn, userId, scopeKey: `${date}:${scope}:${zone}:${ownerKey}:${accountGeneration}`, tasksKey: scheduleTasks.tasks.map(task => `${task.id}:${task.focusBlock?.eventRef ?? ""}`).join("|"), getIdToken,
    settled: scheduleTasks.settled !== false && prep.settled && focus.settled,
    date, zone, now, privateOwner, events: scheduleEvents, openings: board?.complete ? board.shared_free_windows : [], tasks: scheduleTasks.tasks, prep: prep.sources, blockEvents: focus.events,
  });
  const openBriefAction = (item: BriefItem, button: HTMLButtonElement) => {
    const action = item.action;
    if (action.kind === "overlap") {
      const first = scheduleEvents.find(event => action.events.includes(occurrenceKey(event)));
      if (first) { open(first, button); } else setRevision(value => value + 1);
    } else if (action.kind === "prep") {
      const { prep: source } = action;
      onChat(`Prepare me for ${source.eventTitle} at ${new Date(source.startAt).toLocaleTimeString(undefined, { timeZone: zone, hour: "numeric", minute: "2-digit" })}. Use my notes from the ${source.sourceLabel} occurrence of this recurring meeting, cite them, and say so if they do not cover something.`);
    } else if (action.kind === "focus") {
      focusTask.current = { id: action.task.id, title: action.task.title };
      // With one calendar in view it is the destination; with several the owner chooses, never the first or primary.
      const only = scopeAccounts(board, scope);
      openBooking({ start_at: new Date(action.slot.start).toISOString(), end_at: new Date(action.slot.end).toISOString() }, only.length === 1 ? only[0]!.account_id : null, button, action.task.title);
    }
  };
  const bookSlot = (slot: ScheduleInterval, accountId: string | null, button: HTMLButtonElement) => {
    focusTask.current = null;
    openBooking({ start_at: new Date(slot.start).toISOString(), end_at: new Date(slot.end).toISOString() }, accountId, button);
  };
  const addMeeting = (button: HTMLButtonElement | null) => {
    if (!connectionLive) return;
    const [chosen, primary, writable] = [
      bookingAccounts.find(account => account.account_id === scope && account.connected && account.access_level === "manage"),
      bookingAccounts.find(account => account.account_id === "default" && account.connected && account.access_level === "manage"),
      bookingAccounts.find(account => account.connected && account.access_level === "manage"),
    ];
    const start = Math.ceil((Date.now() + 15 * 60_000) / (15 * 60_000)) * 15 * 60_000;
    const dateStart = bookingLocalFields(new Date(start).toISOString(), zone).date;
    const value = date > dateStart ? bookingInstant(date, "09:00", zone) : new Date(start).toISOString();
    bookingTrigger.current = button;
    focusTask.current = null;
    setBooking({ start_at: value, end_at: new Date(Date.parse(value) + 30 * 60_000).toISOString(),
      scope: "all", accountId: (chosen || primary || writable || bookingAccounts[0])?.account_id || null, reviewFirst: true });
  };
  /**
   * Moving or cancelling is always reviewed first and confirmed second. The inspector supplies the new time
   * or the cancellation reason it already collected, so the review opens straight on its answer.
   */
  const changeMeeting = (event: CalendarEventSummary, kind: "reschedule" | "cancel", button: HTMLButtonElement | null, asked?: { slot?: ScheduleInterval; reason?: string; guests?: number }) => {
    if (!live || !event.id || !event.start?.dateTime || !event.end?.dateTime) return;
    bookingTrigger.current = button;
    focusTask.current = null;
    setBooking({
      start_at: asked?.slot ? new Date(asked.slot.start).toISOString() : event.start.dateTime,
      end_at: asked?.slot ? new Date(asked.slot.end).toISOString() : event.end.dateTime,
      accountId: event.account_id || "default", scope: "account",
      titleHint: event.title, reviewFirst: true,
      ...(asked?.slot || asked?.reason ? { autoReview: true } : {}),
      ...(asked?.reason ? { cancelReason: asked.reason, guestCount: asked.guests } : {}),
      change: { kind, id: event.id, date, calendarId: event.source_calendar_id || event.calendar_id || "primary" },
    });
  };
  const targetOf = (event: CalendarEventSummary) => {
    const accountId = event.account_id || "default";
    const accountEmail = board?.accounts.find(account => account.account_id === accountId)?.google_email || event.account_email || "";
    return { userId, accountId, accountEmail, event, date, zone, getIdToken, getVaultOwnerToken };
  };
  const showReply = (event: CalendarEventSummary, answer: "accepted" | "declined" | "tentative") => {
    // A day read started before confirmation must not restore or cache the old RSVP.
    request.current += 1;
    const { accountId, accountEmail } = targetOf(event);
    if (answer === "declined") recordConfirmedChange(ownerKey, event, "decline"); else forgetConfirmedChange(ownerKey, event);
    setSnapshot(previous => previous.key !== viewKey || !previous.value ? previous
      : { ...previous, value: applyReply(previous.value, { accountId, calendarId: event.calendar_id || "primary", eventId: event.id || "", email: accountEmail, answer }) });
    if (answer === "declined") rememberMeetings(userId, [], [occurrenceKey(event)]);
  };
  const settleChange = () => {
    refreshOnClose.current = false;
    notifyCalendarChanged(userId);
    setRevision(value => value + 1);
  };
  const canRemoveCopy = (event: CalendarEventSummary) => {
    const { accountEmail } = targetOf(event);
    return Boolean(event.id && event.start?.dateTime) && !isCalendarEventEnded(event, now, zone) && event.status !== "cancelled" &&
      (ownsMeeting(event, accountEmail) || (event.can_decline === true && canReplyToInvitation(calendarResponse(event, accountEmail), "declined")));
  };
  const dayCopies = useMemo(() => {
    const events = scopeAccounts(board, scope).flatMap(account => account.events.map(event => event.account_email ? event : { ...event, account_email: account.google_email }));
    return { byKey: new Map(events.map(event => [occurrenceKey(event), event])), copies: meetingCopies(events) };
  }, [board, scope]);
  /** What the timeline and Keep only this may change: every copy of a meeting still ahead, or nothing at all. */
  const removalsOf = (event: CalendarEventSummary): Removal[] => {
    const list = removalsFor(dayCopies.byKey.get(occurrenceKey(event)) ?? event, dayCopies.copies);
    return list.every(removal => canRemoveCopy(removal.event)) ? list : [];
  };
  /** Whether the day on screen still says what the owner agreed to. Read through a ref: the day can change between two writes. */
  const stillAsked = useRef<(removal: Removal) => boolean>(() => false);
  stillAsked.current = removal => {
    const event = dayCopies.byKey.get(occurrenceKey(removal.event));
    return Boolean(live && event && canRemoveCopy(event) && removalMark([{ event, accountEmail: event.account_email ?? "", action: ownsMeeting(event, event.account_email ?? "") ? "cancel" : "decline" }]) === removalMark([removal]));
  };
  const showRemoved = ({ event, action }: Removal) => {
    if (action === "decline") { showReply(event, "declined"); return; }
    const gone = copiesOf(event, dayCopies.copies);
    for (const copy of gone) recordConfirmedChange(ownerKey, copy, "cancel");
    request.current += 1;
    setSnapshot(previous => previous.key !== viewKey || !previous.value ? previous
      : { ...previous, value: gone.reduce((day, copy) => applyConfirmedChange(day, { action: "cancel", accountId: targetOf(copy).accountId, event: copy }), previous.value) });
    rememberMeetings(userId, [], gone.map(occurrenceKey));
  };
  /**
   * Exactly the changes the owner was shown, one at a time. Each one Google confirms is recorded there and then,
   * and the first that fails stops the rest, so trying again asks only for what is left. One that is already
   * confirmed is never sent again, even while a slow read still shows it as waiting.
   */
  const removeAsked = async (asked: readonly Removal[], owner: () => boolean, reason: string): Promise<{ done: Removal[]; failure: unknown }> => {
    const done: Removal[] = [];
    for (const removal of asked) {
      const check = () => {
        if (!owner()) throw new Error(OWNER_CHANGED);
        if (!stillAsked.current(removal)) throw new Error("This meeting changed. Check it, then try again.");
      };
      try {
        if (!owner()) throw new Error(OWNER_CHANGED);
        if (isChangeConfirmed(ownerKey, removal.event)) { done.push(removal); continue; }
        check();
        await removeMeeting({ ...targetOf(removal.event), check }, reason);
      } catch (failure) {
        return { done, failure };
      }
      done.push(removal);
      showRemoved(removal);
    }
    return { done, failure: null };
  };
  /** A meeting's name, with what tells it from another of the same name on this day. */
  const nameHere = (event: CalendarEventSummary) => fullNameOf(event, [...dayCopies.byKey.values()], zone);
  const changeFailed = (failure: unknown, done: readonly Removal[], asked: readonly Removal[]) => morphyToast.error(
    [...removedLines(done, asked, nameHere).map(line => `${line}.`), userSafeToastErrorMessage(failure, "Calendar couldn't be changed. Try again.")].join(" "),
    { className: presentationStyles.toast });
  const keepMeeting = async (kept: CalendarEventSummary, going: Removal[], owner: () => boolean) => {
    if (busy || actionBusy || !live || !going.length) return;
    setActionBusy(true);
    try {
      const { done, failure } = await removeAsked(going, owner, "Kept another meeting");
      // Someone else is signed in now: none of this is theirs to read.
      if (!owner()) return;
      if (failure) { changeFailed(failure, done, going); return; }
      setOverlapConfirmation({ id: `${occurrenceKey(kept)}:${Date.now()}`, message: `Kept ${nameHere(kept)}; ${removedLines(done, going, nameHere).join(", ")}.` });
    } finally {
      setActionBusy(false);
      settleChange();
    }
  };
  /** What the swipe's own question is about, held from when it opens. */
  const askedRemoval = useRef<{ key: string; going: Removal[]; owner: () => boolean } | null>(null);
  const askRemove = (event: CalendarEventSummary) => {
    askedRemoval.current = { key: occurrenceKey(event), going: removalsOf(event), owner: ownerSession(userId) };
  };
  const removeOne = async (event: CalendarEventSummary) => {
    const asked = askedRemoval.current;
    askedRemoval.current = null;
    if (busy || actionBusy || !live || !asked) return;
    if (asked.key !== occurrenceKey(event) || !asked.going.length || removalMark(removalsOf(event)) !== removalMark(asked.going)) {
      morphyToast.error("This meeting changed. Check it, then try again.", { className: presentationStyles.toast });
      return;
    }
    setActionBusy(true);
    try {
      const { done, failure } = await removeAsked(asked.going, asked.owner, "Removed from Calendar");
      if (!asked.owner()) return;
      if (failure) changeFailed(failure, done, asked.going);
      else morphyToast.success(asked.going[0]!.action === "cancel" ? "Meeting cancelled." : "Meeting declined.", { className: presentationStyles.toast });
    } finally {
      setActionBusy(false);
      settleChange();
    }
  };
  const editMeeting = (event: CalendarEventSummary, details: { description: string; location: string; attendees: string[] }, button: HTMLButtonElement) => {
    if (!live || !event.id || !event.start?.dateTime || !event.end?.dateTime) return;
    bookingTrigger.current = button;
    focusTask.current = null;
    setBooking({
      start_at: event.start.dateTime, end_at: event.end.dateTime, accountId: event.account_id || "default", scope: "account",
      titleHint: event.title, reviewFirst: true,
      original: { title: event.title || "", description: invitationDescription(details.description) || "", location: details.location, attendees: details.attendees },
      change: { kind: "reschedule", id: event.id, date, calendarId: event.source_calendar_id || event.calendar_id || "primary" },
    });
  };
  const readDay = useCallback(async (day: string, signal: AbortSignal, timeZone = zone) => readScheduleDay({
    firebaseIdToken: await tokenGetter.current(), date: day, timeZone, durationMinutes: BOARD_MIN_OPENING_MINUTES,
    accounts: readAccounts.current, unsupportedAccountCount, signal, isEffectCurrent: () => !signal.aborted,
  }), [zone, unsupportedAccountCount]);
  const followupBooking = useMemo(() => new Map((status.accounts || []).map(({ account_id: accountId }) =>
    [accountId, (request: FollowupRequest, startAt: string, endAt: string, timeZone: string) =>
      setBooking({ start_at: startAt, end_at: endAt, accountId, scope: "account", titleHint: request.title,
        timeZoneHint: timeZone, followupRequest: { id: request.id, revision: request.revision } })] as const
  )), [status.accounts]);
  // What the detail has always carried (declines, overlaps, notes, the invitation reply) sits under the
  // inspector's own header, Join, attendees and Move/Cancel, inside the meeting dialog.
  const detailBody = selected && selectedEvent && selectedAccount ? <>
            {resolving && board && live ? <CalendarConflictPanel key={identity(selected)} board={board} keep={{ account_id: selected.accountId, calendar_id: selected.calendarId, event_id: selected.eventId }} getIdToken={getIdToken} initialDraft={conflictDraft} onDraftChange={setConflictDraft} onBusyChange={setActionBusy} onChooseKeep={ref => setSelected({ accountId: ref.account_id, calendarId: ref.calendar_id, eventId: ref.event_id })} onMailConnect={onMailConnect} onConfirmed={() => { refreshOnClose.current = true; }} onDone={close} /> : <>
            {!resolving && selectedDeclines ? <div className={styles.declinedNote} data-testid="calendar-declined-note">
              {selectedDeclines.main ? <section><strong><CalendarPersonAvatar name={selectedDeclines.main.title} photoUrl={calendarHusshPerson(people, selectedDeclines.main.email)?.photoUrl ?? null} className={styles.inlineAvatar} size="xs" source="hussh" />{selectedDeclines.main.title}</strong>{selectedDeclines.main.detail ? <small>{selectedDeclines.main.detail}</small> : null}<p>{selectedDeclines.main.reason}</p></section> : null}
              {selectedDeclines.others.length ? <section><strong>{selectedDeclines.main ? "Also declined" : `Declined (${selectedDeclines.others.length})`}</strong><ul>{selectedDeclines.others.map(guest => <li key={guest.email}><span><CalendarPersonAvatar name={guest.name} photoUrl={calendarHusshPerson(people, guest.email)?.photoUrl ?? null} className={styles.inlineAvatar} size="xs" source="hussh" />{guest.name}</span>{guest.name !== guest.email ? <small>{guest.email}</small> : null}<p className={!guest.comment?.trim() ? styles.noReason : undefined}>{declineReason(guest.comment)}</p></li>)}</ul></section> : null}
            </div> : null}
            {(() => {
              const clash = overlapClusters(scheduleEvents.filter(event => (eventInterval(event)?.end ?? 0) > now)).find(group => group.some(event => eventIdentity(event) === identity(selected)));
              return clash && live ? <div className={styles.overlapDetail}>
                <CalendarOverlapCard userId={userId} events={clash} zone={zone} now={now} disabled={actionBusy || busy} removalsOf={removalsOf} onKeep={async (kept, going, owner) => { await keepMeeting(kept, going, owner); close(); }} />
                {overlaps.length && board?.conflicts_complete && !error ? <CalendarCompactAction disabled={actionBusy || busy} onClick={() => setResolving(true)}>Decline with a note</CalendarCompactAction> : null}
              </div> : null;
            })()}
            </>}
          </> : null;
  const inspectorNode = tab === "board" && selected && selectedEvent && selectedAccount ? <CalendarMeetingInspector key={identity(selected) + accountGeneration} userId={userId} getVaultOwnerToken={getVaultOwnerToken} event={selectedEvent} account={selectedAccount}
    zone={zone} now={now} board={board} people={people}
    followups={scheduleTasks.followups} taskActions={taskActions} privateOwner={privateOwner} getIdToken={getIdToken}
    disabled={busy || actionBusy || !live} resolving={resolving} readDay={readDay}
    onClose={() => { close(); requestAnimationFrame(() => trigger.current?.focus()); }}
    onReviewMove={(slot, button) => changeMeeting(selectedEvent, "reschedule", button, { slot })}
    onReviewCancel={(reason, button, guests) => changeMeeting(selectedEvent, "cancel", button, { reason, guests })}
    onEdit={(details, button) => editMeeting(selectedEvent, details, button)}
    onAnswered={answer => { notifyCalendarChanged(userId); showReply(selectedEvent, answer); refreshOnClose.current = true; }}
    onConnectMail={onMailConnect}>
    {detailBody}
  </CalendarMeetingInspector> : null;

  const scheduleView = <CalendarScheduleView userId={userId} date={date} today={today} zone={zone} now={now} period={period} disabled={busy || actionBusy}
    onPeriod={next => { setPeriod(next); if (next === "free" && date < today) setDate(today); }} onDate={setDate}
    scope={scope} onScope={setScope} status={status} accounts={status.accounts || []}
    board={board} live={live} addDisabled={!connectionLive} loading={loading} error={error} onRetry={() => setRevision(value => value + 1)}
    range={range} rangeError={rangeSnapshot.key === rangeKey ? rangeSnapshot.error : null}
    requests={privateOwner ? privateRequests : <CalendarScheduleRequests key={JSON.stringify([userId, scope, accountGeneration, revision, connectionRevision])}
      userId={userId} accountIds={visibleAccounts.filter(account => account.connected).map(account => account.account_id)}
      now={now} zone={zone} today={today} getIdToken={getIdToken} reviews={followupBooking} busy={busy || !connectionLive || actionBusy || Boolean(booking)} onShown={setRequestsShown} />}
    hasRequests={privateOwner ? suggestions.length > 0 : requestsShown}
    brief={brief} briefKey={`${date}:${scope}`} onBriefAction={openBriefAction} briefBusy={Boolean(booking) || actionBusy}
    selectedKey={selected && selectedEvent ? identity(selected) : null}
    onOpenEvent={open} onOpenGroup={(events, button) => open(events[0]!, button)} onOpenOccasion={setOccasionAccountId}
    onBook={bookSlot} onRecover={recoverAccount} onAdd={addMeeting}
    onKeep={keepMeeting} overlapConfirmation={overlapConfirmation} onDismissOverlapConfirmation={() => setOverlapConfirmation(null)}
    onAskRemove={askRemove} onRemove={removeOne} removalsOf={removalsOf}
    manage={{ onAddAccount, onRefresh: refreshCurrentView, onDisconnect: onDisconnectAccount, busy: busy || !connectionLive || actionBusy }} />;

  const unavailableAccount = (account: GoogleCalendarAccount) => <div key={account.account_id} role="status">
    <p>{account.google_email || "Calendar account"} needs to be reconnected.</p>
    <Button size="compact" variant="outline" onClick={() => onReconnectAccount(account.account_id)}>Reconnect</Button>
  </div>;
  const content = <AppPageShell ref={nativeFrame} width="agent" headerContentSpacing="compact" fitContent className={`${styles.shell} ${presentationStyles.scope} ${insightsPalette.palette} ${styles.canvas}`} data-one-type-scale="16-14-12" data-connect-type-scale="page" nativeTest={{ routeId: ROUTES.CALENDAR, marker: "native-route-calendar", authState: "authenticated", dataState: loading ? "loading" : error ? "error" : board?.complete ? "loaded" : "unavailable-valid" }}>
    <AppPageHeaderRegion>
      {/* The app's top bar names the screen; the account chip and menu sit beside the profile, as in Mail, on every tab. */}
      {coverageWarning && <p role="status">{coverageWarning}</p>}
      <PageHeader title="Calendar" titleRole="agent" titleVisuallyHidden className={styles.accountSummary} />
      <CalendarAccountSwitcher accounts={status.accounts || []} people={people} includeAll disabled={busy || actionBusy} status={status}
        value={scope}
        onSelect={setScope}
        manage={{ onAddAccount, onDisconnect: onDisconnectAccount, onReconnect: onReconnectAccount, busy: busy || !connectionLive || actionBusy }} />
      <NativeCalendarReactOnly>
        <TopBarRouteExtension width="agent" className="pb-0">
          <div data-top-chrome-collapse-consumer="">
            <TopShellTabs disabled={busy || actionBusy} tabSet={{ id: "calendar", label: "Calendar sections", queryParam: null, activeValue: tab,
              tabs: BOARD_TABS }} onValueChange={selectTab} />
          </div>
        </TopBarRouteExtension>
      </NativeCalendarReactOnly>
    </AppPageHeaderRegion>
    <AppPageContentRegion>
    <div className={styles.content} data-calendar-account-board data-calendar-presentation>
      {connectionNotice}
      <SwipeViews className="min-w-0" panelInset="page" tabSetId="calendar" options={BOARD_TABS} activeValue={tab} onSelectionChange={selectTab}
        disabled={busy || actionBusy} viewportMinHeight="fill" heightMode="active">
        <>{visitedTabs.has("board") ? scheduleView : null}</>
        <>{visitedTabs.has("invitations") ? (
          <section ref={invitationList} className={styles.secondary} aria-label="Invitations">
            <InvitationsBanner today={today} accounts={invitationAccounts} scopeKnown={invitationScopeKnown}
              date={invitationDate} summaries={invitationSummaries} onShow={showInvitations}
              trailing={<div className={heroStyles.trailingGroup}>
                {invitationDate !== today ? <CalendarBannerToday onClick={() => setInvitationDate(today)} /> : null}
                <CalendarDateTrigger size="title" disabled={busy || actionBusy} onClick={() => setInvitationPicking(true)}>
                  <time dateTime={invitationDate.slice(0, 7)}>{new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", month: "short", year: "numeric" }).format(new Date(`${invitationDate}T12:00:00Z`))}</time>
                </CalendarDateTrigger>
              </div>} />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[13px] font-medium text-[color:var(--app-secondary-label)]">
                {new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(new Date(`${invitationDate}T12:00:00Z`))}
              </span>
              {connectionLive ? <BookingWorkspace key={userId + String(connectionRevision)} variant="pill" getIdToken={getIdToken} status={status} preferredAccountId={invitationAccount} /> : null}
            </div>
            <CalendarDateDialog open={invitationPicking} onOpenChange={setInvitationPicking} value={invitationDate} today={today} onSelect={next => { setInvitationDate(next); setInvitationPicking(false); }} />
            {invitationScopeKnown && invitationsEmpty(invitationAccounts, invitationDate, invitationSummaries)
              ? <div className="rounded-2xl border border-dashed border-[color:var(--app-separator)] bg-[color:var(--app-card-surface-default-solid)] p-4 text-sm text-[color:var(--app-secondary-label)]">
                <p>No invitations {invitationDate === today ? "today" : "on this day"}. Share a booking link to let people pick a time.</p>
              </div> : null}
            {visibleAccounts.map(account => account.connected ? <CalendarInvitationsBoard key={account.account_id} getVaultOwnerToken={getVaultOwnerToken} userId={userId} knownPeople={calendarPeople}
              accountId={account.account_id} accountEmail={account.google_email} zone={zone} now={now} getIdToken={getIdToken}
              accountDot={ACCOUNT_DOTS[accountSlot((status.accounts || []).map(item => item.account_id), account.account_id)]} hideNeedsTitle onSummary={reportInvitations}
              sharedDate={invitationDate}
              busy={busy || !connectionLive} connectionRevision={connectionRevision} onAddAccount={onAddAccount} ownerName={ownerName}
              onReconnectAccount={id => id === "default" ? onConnect("manage", true) : onReconnectAccount(id)}
              onConnect={account.account_id === "default" ? onConnect : () => onReconnectAccount(account.account_id)}
              onSchedule={value => { setDate(value); setTab("board"); }} onReviewFollowupMeeting={followupBooking.get(account.account_id)} /> : unavailableAccount(account))}
          </section>
        ) : null}</>
        <>{visitedTabs.has("insights") ? (
          <section className={styles.secondary} aria-label="Calendar insights">
            <CalendarInsightsActivity key={`${userId}:${scope}:${zone}`} userId={userId} accounts={status.accounts || []}
              scope={scope} today={today} zone={zone} now={now} revision={insightsRefreshRevision + (connectionRevision || 0)}
              active={tab === "insights"}
              coverageLimited={Boolean(status.over_limit || unsupportedAccountCount)}
              getIdToken={getIdToken} getVaultOwnerToken={getVaultOwnerToken} recoverVaultOwnerToken={recoverVaultOwnerToken}
              onReconnect={id => id === "default" ? onConnect("manage", true) : onReconnectAccount(id)}
              onSchedule={() => addMeeting(null)}
              followups={scheduleTasks.followups} followupsSettled={scheduleTasks.settled !== false} taskActions={taskActions} privateOwner={privateOwner}
              onChat={prompt => onChat(prompt)}
              onOpenMailRequest={(accountId, requestId) => {
                setFollowupIntent({ accountId, requestId });
                setScope(accountId);
              }}
              initialFiles={Boolean(restored?.accountId === insightsAccount || followupIntent?.accountId === insightsAccount)}
              mailDisconnected={mailDisconnected} privateRequests={mailRequests} mailChecking={privateOwner && Boolean(taskActions) && Boolean(mail?.resolving || mailView?.checking || (mailCurrent && mail.readableLanes.length && !mail.decisionsReady && !mail.decisionsFailed))}
              mailIncomplete={privateOwner && Boolean(mail?.inventoryFailed || mail?.decisionsFailed || mailView?.incomplete || mailView?.missing)}
              onPrivateRequest={setMailKey}
              followupsAvailable={!privateOwner}
              files={!privateOwner && selectedInsightsAccount?.connected ? (close, showFollowups) => <CalendarInsights embedded webOnly showFollowups={showFollowups} onClose={close}
                key={`${userId}:${insightsAccount}:${zone}`} userId={userId} account={selectedInsightsAccount}
                today={today} zone={zone} connectionRevision={connectionRevision} refreshRevision={insightsRefreshRevision}
                refreshControl="external" initialLibrary={restored?.accountId === insightsAccount ? restored : null}
                getIdToken={getIdToken} getVaultOwnerToken={getVaultOwnerToken} recoverVaultOwnerToken={recoverVaultOwnerToken}
                onAllowMeetingFiles={onAllowMeetingFiles} onFollowupMailConnect={onFollowupMailConnect}
                followupRequestId={followupIntent?.accountId === insightsAccount ? followupIntent.requestId : null}
                onFollowupIntentHandled={() => setFollowupIntent(null)}
                onReviewFollowupMeeting={followupBooking.get(insightsAccount)} /> : undefined} />
          </section>
        ) : null}</>
      </SwipeViews>
      {opened && !booking && <CalendarMailReview readDay={readDay} key={JSON.stringify([ownerKey, accountGeneration, connectionRevision, opened.action.id])} request={opened} zone={zone} busy={mailBusy}
        onClose={() => setMailKey(null)} onReview={(start, end, timeZone) => {
          if (!opened.meeting || !opened.action.mail) return;
          setMailKey(null);
          setBooking({ start_at: start, end_at: end, timeZoneHint: timeZone, titleHint: opened.action.title,
            accountId: opened.action.mail.accountId, scope: "account", mailKey: opened.action.id });
        }} />}
      {booking ? <CalendarBookingDialog key={`${booking.start_at}:${booking.end_at}:${booking.accountId || "all"}:${booking.followupRequest?.id || ""}`} opening={booking} accounts={bookingAccounts} people={calendarPeople} accountPeople={people} userId={userId} token={token} getIdToken={getIdToken} timeZone={booking.timeZoneHint || zone} privateOwner={privateOwner} alternatives={live && board ? board.shared_free_windows : []} clashFor={(slot, day, tz) => board && live && board.date === day && board.time_zone === tz ? clashesFor(board, slot) : null} onClose={closeBooking} onConflict={() => setRevision(value => value + 1)} onRequireWrite={accountId => accountId === "default" ? onConnect("manage", true) : onReconnectAccount(accountId)} onConfirmed={async (result, startAt, accountId, accountEmail) => {
        const reservedTask = focusTask.current; focusTask.current = null;
        const created = result.event;
        // Remember which task this block is for, only now that Google has acknowledged the booking.
        if (reservedTask && taskActions && created.id && created.start?.dateTime && created.end?.dateTime) {
          void taskActions.recordFocusBlock(reservedTask.id, { eventRef: focusEventIdentity({ id: created.id, event_ref: created.event_ref }) ?? created.id, account: accountId, start: created.start.dateTime, end: created.end.dateTime, status: "confirmed", bookedAt: new Date().toISOString() })
            .catch(() => morphyToast.error("The booking was made, but this task could not be linked to it. It may be suggested again.", { className: presentationStyles.toast }));
        }
        if (booking.mailKey && created.id && booking.accountId === accountId) {
          const booked = booking.mailKey;
          setBookedMail(previous => new Set(previous).add(booked));
          setTab("board");
        }
        const request = booking.followupRequest;
        const selectedAccount = booking.accountId;
        // A confirmed move or cancel shows on the timeline at once; the re-read below quietly settles it.
        if (result.action === "reschedule" || result.action === "cancel") {
          const confirmed = { action: result.action, accountId, event: created };
          setSnapshot(previous => previous.key !== viewKey || !previous.value ? previous : { ...previous, value: applyConfirmedChange(previous.value, confirmed) });
        }
        if (booking.change) forgetMeeting(userId, accountId, booking.change.id);
        closeBooking();
        setDate(bookingLocalFields(startAt, booking.timeZoneHint || zone).date);
        notifyCalendarChanged(userId);
        setRevision(value => value + 1);
        if (request) {
          try {
            if (selectedAccount !== accountId || !result.event.id) throw new Error("Follow-up account or event changed.");
            await CalendarFollowupsService.confirmBooking(userId, accountId, request, result.event.id, await getIdToken());
            setInsightsRefreshRevision(value => value + 1);
          } catch {
            morphyToast.error("Calendar event created, but its follow-up could not be marked booked. Review it again before dismissing reminders.", { className: presentationStyles.toast });
            return;
          }
        }
        morphyToast.success(result.action === "cancel" ? "Meeting cancelled." : result.action === "reschedule" ? "Meeting moved." : result.event.conference_status === "pending" ? `Event created in ${accountEmail}. Google Meet link is still being prepared.` : `Event scheduled in ${accountEmail}.`, { className: presentationStyles.toast });
      }} /> : null}
      <Dialog modal open={Boolean(occasionAccount && occasionEvents.length)} onOpenChange={isOpen => { if (!isOpen) setOccasionAccountId(null); }}>
        <DialogContent className={`${styles.occasionDialog} ${presentationStyles.portal}`} data-one-type-scale="16-14-12" data-connect-type-scale="page">
          {occasionAccount ? <>
            <DialogHeader className={styles.occasionHeader}><DialogTitle>Occasions</DialogTitle><DialogDescription>{accountLabel(occasionAccount.google_email)}</DialogDescription></DialogHeader>
            <ul className={styles.occasionList}>{occasionEvents.map(event => {
              const kind = boardOccasionKind(event);
              const note = occasionNote(invitationDescription(event.description));
              return <li key={eventIdentity(event)} className={styles.occasionItem} data-kind={kind || undefined}>
                <span className={styles.occasionIcon} aria-hidden="true">{kind === "birthday" ? <Cake /> : <Confetti />}</span>
                <div className={styles.occasionCopy}><strong>{event.title}</strong><span>{occasionDateLabel(event, date, zone)}</span>{note ? <span>{note}</span> : null}{event.location ? <span>{event.location}</span> : null}{event.calendar_name ? <span>{event.calendar_name}</span> : null}</div>
              </li>;
            })}</ul>
          </> : null}
        </DialogContent>
      </Dialog>
      {/* Meeting details are a centred dialog at every width. */}
      <Dialog modal open={Boolean(inspectorNode)} onOpenChange={isOpen => { if (!isOpen) close(); }}>
        <DialogContent showCloseButton={false} className={`${styles.detail} ${presentationStyles.portal} ${connectTypography.surface}`} data-one-type-scale="16-14-12" data-connect-type-scale="page" onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus(); }} onEscapeKeyDown={event => { if (actionBusy) event.preventDefault(); }} onInteractOutside={event => { if (actionBusy) event.preventDefault(); }}>
          <DialogDescription className="sr-only">Meeting details</DialogDescription>
          {inspectorNode}
        </DialogContent>
      </Dialog>
    </div>
    </AppPageContentRegion>
  </AppPageShell>;
  if (!nativeEnabled) return content;
  const selectedPaneAccount = scope;
  const selectedPaneConnected = visibleAccounts.some(account => account.connected);
  const base: CalendarNativeSection[] = [{ key: "calendar-controls", title: `${status.accounts?.length || accounts.length} of ${calendarAccountLimit(status)} Google accounts added`, layout: "toolbar", rows: [
    ...(coverageWarning ? [{ key: "coverage", label: coverageWarning }] : []),
    { key: "account-actions", label: "Calendar actions", inlineActions: [
      { key: "add-account", label: "Add account", tone: "primary", symbol: "plus", enabled: !busy && connectionLive && !actionBusy && (status.accounts?.length || 0) < calendarAccountLimit(status), web: true, run: onAddAccount },
      ...(tab === "board" ? [{ key: "add-meeting", label: "Add meeting", tone: "primary" as const, symbol: "plus", web: true, enabled: !busy && connectionLive && !actionBusy, run: () => addMeeting(null) }] : []),
      { key: "refresh", label: "Refresh Calendar", tone: "ghost", symbol: "arrow.clockwise", enabled: !busy && !actionBusy, run: refreshCurrentView },
      { key: "ask-one", label: "Try Calendar Agent with One", tone: "ghost", placement: "menu", enabled: !busy, run: () => onChat() },
    ] },
  ] }];
  {
    const chosen = status.accounts?.find(account => account.account_id === selectedPaneAccount);
    const choices = [{ key: "all", label: "All calendars", selected: scope === "all", run: () => setScope("all") }, ...(status.accounts || []).map(account => ({ key: account.account_id, label: accountLabel(account.google_email), selected: scope === account.account_id, run: () => setScope(account.account_id) }))];
    if (choices.length > 1) base.push({ key: "account-selection", rows: [{ key: "calendar-account", label: "Calendar account", detail: chosen ? accountLabel(chosen.google_email) : "All calendars",
      ...(chosen ? { person: { name: accountLabel(chosen.google_email), photoUrl: verifiedCalendarAccountPhoto(chosen, chosen.google_email ?? "", people) } } : {}),
      ...(choices.length > 1 ? { choices } : {}),
    }] });
  }
  const sections: CalendarNativeSection[] = [];
  const dateControls = calendarNativeDayControls({ enabled: !busy && !actionBusy, previous: () => setDate(shiftCalendarDate(date, -1)), today: () => setDate(today), next: () => setDate(shiftCalendarDate(date, 1)) });
  if (tab === "board") {
    sections.push(dateControls);
    if (loading) sections.push({ key: "loading", rows: [{ key: "loading", label: "Checking all connected calendars", pending: true }] });
    if (error) sections.push({ key: "error", rows: [{ key: "error", label: board ? `Latest refresh failed: ${error}. Times below were last checked ${checkedAt || "earlier"}.` : error }, { key: "retry", label: "Retry", run: () => setRevision(value => value + 1) }] });
    if (board) {
      const confirmed = live && board.complete && !error, checking = !live && !error;
      sections.push({ key: "conflicts", rows: [{ key: "conflicts", label: board.conflicts_complete && !error && live ? `${board.conflicts.length} cross-account overlaps` : live || error ? "Conflict check incomplete" : "Checking for overlaps", detail: checkedAt ? `Checked ${checkedAt}` : "Checking" }] });
      for (const account of accounts.filter(item => scope === "all" || scope === item.account_id)) {
        const id = account.account_id, view = views[id] || "events";
        const [name, domain] = accountEmailParts(account.google_email);
        const verifiedAccount = status.accounts?.find(item => item.account_id === id);
        const rows: CalendarNativeRow[] = [
          { key: `${id}:identity`, label: name, detail: domain || undefined, trailing: account.status === "complete" ? "Connected" : account.status === "needs_reauth" ? "Reconnect needed" : "Check incomplete",
            person: { name, photoUrl: verifiedCalendarAccountPhoto(verifiedAccount, account.google_email, people) }, inlineActions: [
              { key: `${id}:disconnect`, label: "Disconnect", tone: "danger", placement: "menu", enabled: !busy && connectionLive && !actionBusy, run: () => onDisconnectAccount(id) },
            ] },
          { key: `${id}:view`, label: `View for ${accountLabel(account.google_email)}`, choiceStyle: "segmented", choices: (["events", "free"] as const).map(value => ({
            key: value, label: value === "events" ? `Events (${account.events.length})` : "Free time", selected: view === value,
            run: () => setViews(current => ({ ...current, [id]: value })),
          })) },
        ];
        if (account.status !== "complete") {
          const reauth = account.status === "needs_reauth" || account.reason_code?.includes("reauth");
          rows.push({ key: `${id}:error`, label: account.error || "This account could not be checked. Its time is excluded from shared availability." },
            { key: `${id}:retry`, label: reauth ? "Reconnect" : "Retry check", web: Boolean(reauth), enabled: !busy,
              run: () => recoverAccount(account) });
        } else {
          const pageKey = `${date}:${id}:${view}`, page = nativePage.key === pageKey ? nativePage.page : 0;
          const sharedWindows = confirmed ? board.shared_free_windows : [];
          const entries = view === "events" ? account.events.filter(event => boardOccasionKind(event) === null) : sharedWindows;
          const pageCount = Math.ceil(entries.length / 12), visiblePage = Math.min(page, Math.max(0, pageCount - 1));
          if (view === "events") {
            if (account.unreadable_calendars.length) rows.push({ key: `${id}:coverage`, label: `Event details unavailable for ${account.unreadable_calendars.map(calendar => calendar.name || calendar.id).join(", ")}. Busy time is still checked.` });
            const occasions = account.events.filter(event => boardOccasionKind(event) !== null);
            const meetings = account.events.filter(isCountedBoardEvent);
            const otherItems = account.events.filter(event => !isCountedBoardEvent(event) && boardOccasionKind(event) === null);
            rows.push({ key: `${id}:meeting-count`, label: `${meetings.length} meeting${meetings.length === 1 ? "" : "s"}` });
            if (occasions.length) rows.push({ key: `${id}:occasions`, label: `${occasions.length} occasions`, symbol: occasions.some(event => boardOccasionKind(event) === "birthday") ? "birthday.cake" : "party.popper", web: true, run: () => setOccasionAccountId(id) });
            const events = [...meetings, ...otherItems];
            rows.push(...events.slice(visiblePage * 12, (visiblePage + 1) * 12).map(event => {
              const overlaps = board.conflicts.filter(pair => pairIncludes(pair, { accountId: id, calendarId: event.calendar_id || "primary", eventId: event.id || "" })).length;
              const response = calendarResponse(event, account.google_email);
              const ended = isCalendarEventEnded(event, now, zone), provider = meetingProvider(event);
              const sourceIncluded = account.calendar_options?.find(calendar => calendar.id === (event.source_calendar_id || event.calendar_id))?.availability_default_included !== false;
              const state = event.status === "cancelled" ? "Cancelled" : declineLabel(event, account.google_email, response)
                ?? (event.transparency === "transparent" ? "Shown as free time" : !sourceIncluded ? "This calendar is not used for your free time" : response === "tentative" ? "You said maybe" : null);
              const actions: NonNullable<CalendarNativeRow["inlineActions"]> = [];
              if (!ended && safeMeetingUrl(event.conference_url)) actions.push({ key: `${id}:join:${eventIdentity(event)}`, label: "Join", symbol: "video", tone: "primary",
                web: false,
                run: async () => {
                  const href = calendarJoinHref(event.conference_url, account.google_email);
                  if (!href || isCalendarEventEnded(event, Date.now(), zone)) return;
                  await Browser.open({ url: href });
                } });
              if (live && !ended && event.status !== "cancelled" && event.id && event.start?.dateTime && event.end?.dateTime &&
                  (event.can_manage ?? event.organizer?.self)) {
                actions.push({ key: "move", label: "Move", symbol: "calendar", tone: "ghost", web: true, run: () => changeMeeting(event, "reschedule", null) });
                actions.push({ key: "cancel", label: "Cancel", symbol: "xmark", tone: "ghost", web: true, run: () => changeMeeting(event, "cancel", null) });
              }
              if (overlaps && live) actions.push({ key: `${id}:overlaps:${eventIdentity(event)}`, label: `Review ${overlaps} overlapping meeting${overlaps === 1 ? "" : "s"}`, symbol: "exclamationmark.triangle", tone: "ghost", web: true, run: () => open(event, null) });
              return { key: `${id}:event:${eventIdentity(event)}`, label: event.title,
                detail: [eventTime(event, zone), provider || event.calendar_name || "Primary calendar", state, !isCountedBoardEvent(event) ? "Other calendar item" : null].filter(Boolean).join("\n"),
                trailing: ended ? "Ended" : undefined, symbol: provider ? "video" : "calendar", calendarEvent: { muted: Boolean(event.decline_view) || response === "declined" },
                ...(actions.length ? { inlineActions: actions } : {}), web: true, run: () => open(event, null) };
            }));
          } else rows.push(...sharedWindows.slice(visiblePage * 12, (visiblePage + 1) * 12).map(window => ({ key: `${id}:free:${window.start_at}`, label: availabilityTimeRangeLabel(window.start_at, window.end_at, zone, date), enabled: !busy && confirmed, web: true, run: () => openBooking(window, id, null) })));
          if (!entries.length) rows.push({ key: `${id}:empty`, label: view === "events" ? "No readable events on this day." : confirmed ? "No free time on this day." : checking ? "Checking free time" : "Availability is unknown." });
          if (visiblePage > 0) rows.push({ key: `${id}:previous`, label: "Previous entries", run: () => setNativePage({ key: pageKey, page: visiblePage - 1 }) });
          if (visiblePage + 1 < pageCount) rows.push({ key: `${id}:next`, label: "More entries", run: () => setNativePage({ key: pageKey, page: visiblePage + 1 }) });
        }
        sections.push({ key: `account:${id}`, layout: "cards", rows });
      }
      const sharedRows: CalendarNativeRow[] = checking ? [{ key: "shared-checking", label: "Checking free time", pending: true }] : !confirmed ? [{ key: "shared-incomplete", label: "Reconnect or refresh the affected account before relying on shared free time." }] : board.shared_free_windows.map(window => ({ key: `shared:${window.start_at}`, label: availabilityTimeRangeLabel(window.start_at, window.end_at, zone, date), detail: "Schedule this time", enabled: !busy, web: true, run: () => openBooking(window, null, null) }));
      const sharedPage = nativeSharedPage.key === key ? Math.min(nativeSharedPage.page, Math.max(0, Math.ceil(sharedRows.length / 12) - 1)) : 0;
      const openings = sharedRows.slice(sharedPage * 12, (sharedPage + 1) * 12);
      if (sharedPage > 0) openings.push({ key: "shared-previous", label: "Previous openings", run: () => setNativeSharedPage({ key, page: sharedPage - 1 }) });
      if ((sharedPage + 1) * 12 < sharedRows.length) openings.push({ key: "shared-next", label: "More openings", run: () => setNativeSharedPage({ key, page: sharedPage + 1 }) });
      if (scope === "all") sections.push({ key: "shared", title: "Free across all accounts", rows: openings.length ? openings : [{ key: "no-openings", label: "No shared opening on this day." }] });
    }
  } else if (!selectedPaneConnected) sections.push({ key: "reconnect", rows: [{ key: "reconnect-description", label: `Reconnect this account to see its ${tab}.` }, { key: "reconnect-account", label: "Reconnect account", web: true, enabled: !busy, run: () => onReconnectAccount(selectedPaneAccount) }] });
  return <NativeCalendarBoardScope tabs={{ label: "Calendar sections", options: BOARD_TABS.map(({ value, label }) => ({ key: value, label, selected: tab === value, run: () => setTab(value) })) }} sections={base}
    webChild={Boolean(selected && selectedEvent || booking || occasionAccount && occasionEvents.length || actionBusy || tab === "insights" || tab === "invitations" && scope === "all" && visibleAccounts.length > 1)}>
    {content}
    <NativeCalendarLayer active={tab === "board" || !selectedPaneConnected} title="Calendar" sections={sections} calendarDate={tab === "board" ? { key: "board", label: "Calendar board date", value: date, timeZone: zone, enabled: !busy && !actionBusy, change: setDate } : undefined}
      fallback={null} />
  </NativeCalendarBoardScope>;
}
