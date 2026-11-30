"use client";

import { NativeCalendarLayer, NativeCalendarBoardScope, calendarNativeDayControls, useNativeCalendarFrame, useNativeCalendarEnabled, type CalendarNativeSection, type CalendarNativeRow } from "./native-calendar-workspace";
import { shiftCalendarDate } from "./calendar-schedule-presentation";
import { Browser } from "@capacitor/browser";
import presentationStyles from "./calendar-presentation.module.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle, ChevronDown, Clock, MoreHorizontal, Plus, RefreshCw } from "@/components/icons";
import { Cake, Confetti } from "@/components/icons/ui/calendar-occasion-icons";
import { AppPageShell } from "@/components/app-ui/app-page-shell";
import { PageHeader } from "@/components/app-ui/page-sections";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { SegmentedTabs } from "@/lib/morphy-ux/ui/segmented-tabs";
import { TopShellTabs } from "@/components/app-ui/top-shell-tabs";
import { morphyToast } from "@/lib/morphy-ux/morphy";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { useCoarseClock, usePeriodicTask } from "@/lib/perf/use-periodic-task";
import { notifyCalendarChanged, calendarRefreshKey } from "@/lib/calendar/calendar-refresh";
import { CacheService } from "@/lib/services/cache-service";
import { ROUTES } from "@/lib/navigation/routes";
import { safeMeetingUrl } from "@/lib/calendar/calendar-url";
import { calendarAccountLimit } from "@/lib/calendar/calendar-account-status";
import { isCalendarEventEnded, isFinalInvitationResponse } from "@/lib/calendar/calendar-event-status";
import { boardOccasionKind, isCountedBoardEvent } from "@/lib/calendar/calendar-board-event";
import type { GoogleCalendarAccount, GoogleCalendarStatus } from "@/lib/services/google-calendar-service";
import { calendarEventPeople, calendarHusshPerson, verifiedCalendarAccountPhoto, type CalendarHusshPeople } from "@/lib/calendar/calendar-hussh-people";
import type { CalendarSlotHandoff } from "@/lib/calendar/calendar-slot-handoff";
import { GoogleCalendarService, type CalendarBoardAccount, type CalendarBoardConflict, type CalendarBoardDay, type CalendarEventSummary, type CalendarInvitation } from "@/lib/services/google-calendar-service";
import { CalendarDateNavigation } from "./calendar-date-navigation";
import { CalendarInvitationActions } from "./calendar-invitation-actions";
import { CalendarConflictPanel } from "./calendar-conflict-panel";
import { CalendarCompactAction } from "./calendar-compact-action";
import { CalendarInvitations } from "./calendar-invitations";
import { connectionAvatarInitials } from "@/components/connections/connection-person-avatar";
import { CalendarPersonAvatar } from "./calendar-person-avatar";
import { CalendarInsights } from "./calendar-insights";
import { CalendarBookingDialog, type BookingOpening } from "./calendar-booking-dialog";
import { CalendarFollowupsService } from "@/lib/services/calendar-followups-service";
import { CalendarJoinLink, calendarJoinHref } from "./calendar-join-link";
import { bookingLocalFields } from "@/lib/calendar/calendar-booking-time";
import { calendarFollowupHref } from "@/lib/calendar/calendar-followup-notification";
import { calendarTimeZone } from "@/lib/calendar/calendar-time-zone";
import { consumeCalendarMeetingOAuthReturn, type CalendarMeetingReturnContext } from "@/lib/calendar/calendar-oauth-journey";
import { calendarDate, eventTime, availabilityTimeRangeLabel, calendarResponse, CalendarMeetingIcon, meetingProvider, occasionDateLabel, occasionNote } from "./calendar-schedule-presentation";
import { declineReason, invitationDescription } from "./calendar-invitation-detail";
import styles from "./calendar-account-board.module.css";
import connectTypography from "@/lib/morphy-ux/ui/connect-type-scale.module.css";

type Props = {
  userId: string;
  status: GoogleCalendarStatus;
  calendarPeople: CalendarHusshPeople;
  busy: boolean;
  connectionRevision?: number;
  connectionNotice?: React.ReactNode;
  token: string | null;
  getIdToken: () => Promise<string>;
  getVaultOwnerToken?: () => string | null; recoverVaultOwnerToken?: () => Promise<string | null>;
  onAddAccount: () => void;
  onReconnectAccount: (accountId: string) => void;
  onAllowMeetingFiles?: (accountId: string, context: CalendarMeetingReturnContext) => void;
  onDisconnectAccount: (accountId: string) => void;
  onConnect: (access: "read" | "manage", includeCalendarList?: boolean) => void;
  onMailConnect?: () => Promise<void>;
  onFollowupMailConnect?: (accountId: string) => Promise<boolean>;
  onChat: (prompt?: string, slot?: CalendarSlotHandoff) => void;
};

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

function toInvitation(event: CalendarEventSummary, account: CalendarBoardAccount): CalendarInvitation {
  return {
    ...event,
    id: event.id || "",
    calendar_id: event.calendar_id || "primary",
    response_status: responseStatus(event, account.google_email),
    can_respond: event.can_decline === true,
    conflicts: [],
  };
}

function pairIncludes(pair: CalendarBoardConflict, selection: Selection) {
  return identity(pair.left) === identity(selection) || identity(pair.right) === identity(selection);
}

function otherSide(pair: CalendarBoardConflict, selection: Selection) {
  return identity(pair.left) === identity(selection) ? pair.right : pair.left;
}

type DeclinedGuest = { email: string; name: string; comment: string | null };

function personName(person: { email?: string | null; display_name?: string | null }) {
  return person.display_name?.trim() || person.email?.trim() || "Someone";
}

/** Guests who said no, other than the person looking at this calendar. */
function declinedGuests(event: CalendarEventSummary, viewingEmail: string): DeclinedGuest[] {
  const organizer = event.organizer?.email?.toLowerCase();
  const viewer = viewingEmail.toLowerCase();
  return (event.attendees || [])
    .filter(guest => guest.response_status === "declined" && !guest.self && guest.email
      && guest.email.toLowerCase() !== organizer && guest.email.toLowerCase() !== viewer)
    .map(guest => ({ email: guest.email!, name: personName(guest), comment: guest.comment?.trim() || null }));
}

/** Plain-language state for a row: says who declined, never a system label. */
function declineLabel(event: CalendarEventSummary, viewingEmail: string, response: string | null | undefined): string | null {
  const view = event.decline_view;
  if (view?.kind === "only_guest") return `${personName(view)} declined`;
  if (view || response === "declined") return "You declined this";
  const count = declinedGuests(event, viewingEmail).length;
  return count ? `${count} ${count === 1 ? "guest" : "guests"} declined` : null;
}

function accountLabel(email: string | null) { return email || "Google account"; }

function accountEmailParts(email: string | null): [string, string] {
  const value = accountLabel(email);
  const at = value.indexOf("@");
  return at > 0 ? [value.slice(0, at), value.slice(at)] : [value, ""];
}

function CalendarAccountPicker({ accounts, value, onChange, people }: {
  accounts: GoogleCalendarAccount[]; value: string; onChange: (accountId: string) => void; people: CalendarHusshPeople;
}) {
  const selected = accounts.find(account => account.account_id === value);
  const selectedEmail = accountLabel(selected?.google_email || null);
  return <div className={styles.accountPicker}>
    <span className={styles.accountPickerLabel}>Calendar account</span>
    <DropdownMenu>
      <DropdownMenuTrigger asChild><button type="button" className={styles.accountPickerTrigger} aria-label={`Calendar account: ${selectedEmail}`} title={selectedEmail}>
        {selected ? <CalendarPersonAvatar name={selectedEmail} photoUrl={verifiedCalendarAccountPhoto(selected, selectedEmail, people)} size="sm" source="hussh" /> : null}
        <span className={styles.accountPickerEmail}>{selectedEmail}</span><ChevronDown aria-hidden="true" className={styles.accountPickerChevron} />
      </button></DropdownMenuTrigger>
      <DropdownMenuContent align="start" className={`${styles.accountPickerMenu} ${presentationStyles.scope}`} data-connect-type-scale="page">
        <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
          {accounts.map(account => {
            const email = accountLabel(account.google_email);
            return <DropdownMenuRadioItem key={account.account_id} value={account.account_id} title={email} className={styles.accountPickerItem}>
              <CalendarPersonAvatar name={email} photoUrl={verifiedCalendarAccountPhoto(account, email, people)} size="sm" source="hussh" />
              <span className={styles.accountPickerEmail}>{email}</span>
            </DropdownMenuRadioItem>;
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  </div>;
}

function JoinVideoIcon() {
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="2.5" y="6" width="13" height="12" rx="2.5" /><path d="m15.5 10 6-3v10l-6-3" /></svg>;
}

export function CalendarAccountBoard({ userId, status, calendarPeople, busy, connectionRevision, connectionNotice, token, getIdToken, getVaultOwnerToken, recoverVaultOwnerToken, onAddAccount, onReconnectAccount, onDisconnectAccount, onAllowMeetingFiles, onConnect, onMailConnect, onFollowupMailConnect, onChat }: Props) {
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
  const [date, setDate] = useState(today);
  const [tab, setTab] = useState<"board" | "invitations" | "insights">(restored ? "insights" : "board");
  const [invitationAccount, setInvitationAccount] = useState(status.accounts?.[0]?.account_id || "default");
  const [insightsAccount, setInsightsAccount] = useState(restored?.accountId || status.accounts?.[0]?.account_id || "default");
  useEffect(() => {
    const accounts = status.accounts;
    if (!accounts?.length) return;
    const remaining = accounts[0]!.account_id;
    setInvitationAccount(current => accounts.some(account => account.account_id === current) ? current : remaining);
    setInsightsAccount(current => accounts.some(account => account.account_id === current) ? current : remaining);
  }, [status.accounts]);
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
    setInsightsAccount(accountId);
    setTab("insights");
  }, [status.accounts]);
  useEffect(() => {
    if (tab === "insights" && restored?.accountId === insightsAccount) setRestored(null);
  }, [tab, restored, insightsAccount]);
  const [views, setViews] = useState<Record<string, "events" | "free">>({});
  const [revision, setRevision] = useState(0);
  const [insightsRefreshRevision, setInsightsRefreshRevision] = useState(0);
  const owner = snapshotValidatedAuthSessionOwner();
  const ownerKey = owner ? `${owner.userId}:${owner.generation}` : userId;
  const accountGeneration = (status.accounts || []).map(account => `${account.account_id}:${account.status}:${account.google_email}:${account.access_level}:${account.calendar_list_access}:${account.grant_generation}`).join("|");
  const key = `${userId}:${date}:${zone}:${ownerKey}:${connectionRevision || 0}:${accountGeneration}`;
  const requestKey = `${key}:${revision}`;
  const currentKey = useRef(requestKey); currentKey.current = requestKey;
  const request = useRef(0);
  const tokenGetter = useRef(getIdToken); tokenGetter.current = getIdToken;
  const [snapshot, setSnapshot] = useState<{ key: string; value: CalendarBoardDay | null; error: string | null }>({ key: "", value: null, error: null });
  const board = snapshot.key === key ? snapshot.value : null;
  const error = snapshot.key === key ? snapshot.error : null;
  const loading = snapshot.key !== key;
  const [selected, setSelected] = useState<Selection | null>(null);
  const people = useMemo(() => calendarEventPeople(calendarPeople, board?.people, userId), [calendarPeople, board?.people, userId]);
  const [booking, setBooking] = useState<BookingOpening | null>(null);
  const bookingRef = useRef(false); bookingRef.current = Boolean(booking);
  const bookingTrigger = useRef<HTMLButtonElement | null>(null);
  const [occasionAccountId, setOccasionAccountId] = useState<string | null>(null);
  const occasionAccount = board?.accounts.find(account => account.account_id === occasionAccountId);
  const occasionEvents = occasionAccount?.events.filter(event => boardOccasionKind(event) !== null) || [];
  const [resolving, setResolving] = useState(false);
  const [conflictDraft, setConflictDraft] = useState<{ selected: string[]; notes: Record<string, string> }>({ selected: [], notes: {} });
  const selectedRef = useRef<Selection | null>(null); selectedRef.current = selected;
  const refreshOnClose = useRef(false);
  const [actionBusy, setActionBusy] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const syncZone = () => {
      const nextZone = calendarTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
      if (nextZone === zone) return;
      if (date === calendarDate(Date.now(), zone)) setDate(calendarDate(Date.now(), nextZone));
      setZone(nextZone);
    };
    const onVisibility = () => { if (document.visibilityState === "visible") syncZone(); };
    window.addEventListener("focus", syncZone);
    document.addEventListener("visibilitychange", onVisibility);
    return () => { window.removeEventListener("focus", syncZone); document.removeEventListener("visibilitychange", onVisibility); };
  }, [date, zone]);

  useEffect(() => {
    const controller = new AbortController();
    const number = ++request.current;
    const requestOwner = snapshotValidatedAuthSessionOwner();
    const isCurrent = () => !controller.signal.aborted && currentKey.current === requestKey && number === request.current && (!requestOwner || isValidatedAuthSessionOwnerCurrent(requestOwner));
    void (async () => {
      try {
        const firebaseIdToken = await tokenGetter.current();
        if (!isCurrent()) return;
        const value = await GoogleCalendarService.boardDay({ firebaseIdToken, date, timeZone: zone, durationMinutes: BOARD_MIN_OPENING_MINUTES, signal: controller.signal, isEffectCurrent: isCurrent });
        if (isCurrent()) setSnapshot({ key, value, error: null });
      } catch (failure) {
        if (isCurrent()) setSnapshot(previous => ({ key, value: previous.key === key ? previous.value : null, error: failure instanceof Error ? failure.message : "Calendar could not be checked." }));
      }
    })();
    return () => { controller.abort(); request.current += 1; };
  }, [requestKey, key, date, zone]);
  usePeriodicTask(`calendar-board:${userId}`, 60_000, () => {
    if (tab === "board" && !selectedRef.current && !bookingRef.current && !actionBusy && !busy) setRevision(value => value + 1);
  }, { enabled: tab === "board" });
  useEffect(() => CacheService.getInstance().subscribe(event => {
    if (event.type === "set" && event.key === calendarRefreshKey(userId)) {
      if (selectedRef.current || bookingRef.current) refreshOnClose.current = true;
      else setRevision(value => value + 1);
    }
  }), [userId]);

  const accounts = board?.accounts || [];
  const recoverAccount = (account: (typeof accounts)[number]) => {
    const reauth = account.status === "needs_reauth" || account.reason_code?.includes("reauth");
    return reauth ? account.account_id === "default" ? onConnect("manage", true) : onReconnectAccount(account.account_id) : setRevision(value => value + 1);
  };
  const selectedAccount = selected ? accounts.find(account => account.account_id === selected.accountId) : null;
  const selectedEvent = selectedAccount?.events.find(event => eventIdentity(event) === identity(selected!));
  const organizerEmail = selectedEvent?.organizer?.email;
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
  const organizerPerson = calendarHusshPerson(people, organizerEmail);
  const selectedOrganizer = organizerPerson?.displayName?.trim() || selectedEvent?.organizer?.displayName?.trim()
    || (organizerEmail && organizerEmail.toLowerCase() === selectedAccount?.google_email?.toLowerCase() ? "you" : organizerEmail);
  const overlaps = selected && board ? board.conflicts.filter(pair => pairIncludes(pair, selected)) : [];
  const findEvent = (item: Selection) => accounts.find(account => account.account_id === item.accountId)?.events.find(event => eventIdentity(event) === identity(item));
  const open = (event: CalendarEventSummary, button: HTMLButtonElement | null) => {
    trigger.current = button;
    setResolving(false);
    setConflictDraft({ selected: [], notes: {} });
    setSelected({ accountId: event.account_id || "default", calendarId: event.calendar_id || "primary", eventId: event.id || "" });
  };
  const close = useCallback(() => { if (!actionBusy) { setSelected(null); setResolving(false); setConflictDraft({ selected: [], notes: {} }); if (refreshOnClose.current) { refreshOnClose.current = false; setRevision(value => value + 1); } } }, [actionBusy]);
  useEffect(() => {
    if (loading || actionBusy) return;
    if (selected && !selectedEvent) close();
    if (occasionAccountId && !occasionEvents.length) setOccasionAccountId(null);
  }, [loading, actionBusy, selected, selectedEvent, close, occasionAccountId, occasionEvents.length]);
  const checkedAt = board?.checked_at ? new Date(board.checked_at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : null;
  const openBooking = (window: { start_at: string; end_at: string }, accountId: string | null, button: HTMLButtonElement | null) => {
    const openings = accountId ? board?.accounts.find(account => account.account_id === accountId)?.free_windows : board?.shared_free_windows;
    if (busy || !board?.complete || error || board.date !== date || board.time_zone !== zone ||
      !openings?.some(item => item.start_at === window.start_at && item.end_at === window.end_at)) {
      morphyToast.error("Refresh Calendar before scheduling from this time.");
      return;
    }
    bookingTrigger.current = button;
    setBooking({ ...window, accountId, scope: accountId ? "account" : "all" });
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

  const content = <AppPageShell ref={nativeFrame} width="agent" headerContentSpacing="compact" className={`${styles.shell} ${presentationStyles.scope}`} data-connect-type-scale="page" nativeTest={{ routeId: ROUTES.CALENDAR, marker: "native-route-calendar", authState: "authenticated", dataState: loading ? "loading" : error ? "error" : board?.complete ? "loaded" : "unavailable-valid" }}>
    <div className={styles.content} data-calendar-account-board data-calendar-presentation>
      <PageHeader title="Calendar" titleRole="agent" titleVisuallyHidden actionsInlineMobile className={styles.accountSummary}
        description={<span className={styles.description}>{status.accounts?.length || accounts.length} of {calendarAccountLimit(status)} Google accounts added</span>}
        actions={<div className={styles.headerActions}>
          <CalendarCompactAction disabled={busy || actionBusy || (status.accounts?.length || 0) >= calendarAccountLimit(status)} onClick={onAddAccount}><Plus aria-hidden className="size-4" />Add account</CalendarCompactAction>
          <Button variant="plain" size="icon" className="text-[color:var(--app-accent)]" aria-label="Refresh Calendar" disabled={busy || actionBusy} onClick={refreshCurrentView}><RefreshCw aria-hidden className="size-5" /></Button>
        </div>} />
      {connectionNotice}
      <div className={styles.topTabs}><TopShellTabs tabSet={{ id: "calendar", label: "Calendar sections", queryParam: null, activeValue: tab,
        tabs: [{ value: "board", label: "Board", href: ROUTES.CALENDAR }, { value: "invitations", label: "Invitations", href: ROUTES.CALENDAR }, { value: "insights", label: "Insights", href: ROUTES.CALENDAR }] }} onValueChange={value => setTab(value as typeof tab)} /></div>
      <div key={tab} className="motion-step-enter" role="tabpanel" id={`top-shell-calendar-panel-${tab}`} aria-labelledby={`top-shell-calendar-tab-${tab}`}>
      {tab === "board" ? <>
        <div className={styles.toolbar}>
          <CalendarDateNavigation date={date} today={today} disabled={busy || actionBusy} onChange={setDate} label="Calendar board date" />
        </div>
        {loading ? <SurfaceCard className={styles.message} role="status">Checking all connected calendars…</SurfaceCard> : !board && error ? <SurfaceCard className={styles.message} role="alert"><p>{error}</p><CalendarCompactAction onClick={() => setRevision(value => value + 1)}>Retry</CalendarCompactAction></SurfaceCard> : board ? <>
          {error ? <SurfaceCard className={styles.message} role="alert"><p>Latest refresh failed: {error}. Times below were last checked {checkedAt || "earlier"}.</p><CalendarCompactAction onClick={() => setRevision(value => value + 1)}>Retry</CalendarCompactAction></SurfaceCard> : null}
          <div className={styles.summary} role="status">
            {board.conflicts_complete && !error ? <>{board.conflicts.length ? <AlertTriangle aria-hidden className="size-4" /> : <CheckCircle aria-hidden className={`${styles.clearIcon} size-4`} />}<strong>{board.conflicts.length} cross-account overlap{board.conflicts.length === 1 ? "" : "s"}</strong></> : <><AlertTriangle aria-hidden className="size-4" /><strong>Conflict check incomplete</strong></>}
            <span>{checkedAt ? `Checked ${checkedAt}` : "Checking"}</span>
          </div>
          <div className={styles.accounts} data-count={accounts.length}>
            {accounts.map((account, index) => {
              const view = views[account.account_id] || "events";
              const meetings = account.events.filter(isCountedBoardEvent);
              const occasions = account.events.filter(event => boardOccasionKind(event) !== null);
              const otherItems = account.events.filter(event => !isCountedBoardEvent(event) && boardOccasionKind(event) === null);
              const scrollEvents = meetings.length + otherItems.length > 3;
              const accountName = accountLabel(account.google_email);
              const verifiedAccount = status.accounts?.find(item => item.account_id === account.account_id);
              const husshPhoto = verifiedCalendarAccountPhoto(verifiedAccount, account.google_email, people);
              const renderEvent = (event: CalendarEventSummary) => {
                const choice: Selection = { accountId: account.account_id, calendarId: event.calendar_id || "primary", eventId: event.id || "" };
                const count = board.conflicts.filter(pair => pairIncludes(pair, choice)).length;
                const join = safeMeetingUrl(event.conference_url);
                const ended = isCalendarEventEnded(event, now, zone);
                const provider = meetingProvider(event);
                const response = calendarResponse(event, account.google_email);
                const sourceIncluded = account.calendar_options?.find(calendar => calendar.id === (event.source_calendar_id || event.calendar_id))?.availability_default_included !== false;
                const source = provider || (event.event_type === "birthday" ? account.google_email : event.calendar_name || "Primary calendar");
                const dimmed = Boolean(event.decline_view) || response === "declined";
                const eventStatus = event.status === "cancelled" ? "Cancelled"
                  : declineLabel(event, account.google_email, response) ?? (event.transparency === "transparent" ? "Shown as free time"
                    : !sourceIncluded ? "This calendar is not used for your free time"
                    : response === "tentative" ? "You said maybe" : null);
                return <li key={eventIdentity(event)} className={styles.eventRow} data-ended={ended || undefined} data-declined={dimmed ? true : undefined}>
                  <button type="button" className={styles.eventMain} onClick={button => open(event, button.currentTarget)} aria-label={`Open ${event.title} in ${accountLabel(account.google_email)}`}>
                    <span className={styles.eventCopy}><strong title={event.title}>{event.title}</strong><span>{eventTime(event, zone)}</span><small className={styles.eventSource}>{provider ? <CalendarMeetingIcon provider={provider} /> : null}<span title={source}>{source}</span></small>{eventStatus ? <small className={styles.eventStatus}>{eventStatus}</small> : null}</span>
                  </button>
                  <div className={styles.eventActions}>
                    {ended ? <span className={styles.eventEnded}><Clock aria-hidden className="size-3" />Ended</span> : join ? <CalendarJoinLink className={styles.eventJoin} url={join} accountEmail={account.google_email} ariaLabel={`Join meeting: ${event.title}`}><JoinVideoIcon />Join</CalendarJoinLink> : null}
                    {count ? <button type="button" className={styles.conflictButton} aria-label={`Review ${count} overlapping meeting${count === 1 ? "" : "s"} for ${event.title} in ${accountLabel(account.google_email)}`} onClick={button => open(event, button.currentTarget)}><AlertTriangle aria-hidden className="size-4" /><span>{count}</span></button> : null}
                  </div>
                </li>;
              };
              return <SurfaceCard key={account.account_id} role="group" aria-label={`Calendar account ${accountLabel(account.google_email)}`} className={styles.account} data-account-index={index}>
                <div className={styles.accountHeader}>
                  <CalendarPersonAvatar name={accountName} photoUrl={husshPhoto} className={styles.accountAvatar} fallbackText={connectionAvatarInitials(accountName)} source="hussh" />
                  <div className={styles.accountIdentity} title={account.google_email}><span className={styles.accountName}>{accountName}</span></div>
                  <DropdownMenu><DropdownMenuTrigger asChild><Button variant="plain" size="icon" className="text-[color:var(--app-accent)]" aria-label={`Actions for ${accountLabel(account.google_email)}`}><MoreHorizontal aria-hidden className="size-5" /></Button></DropdownMenuTrigger><DropdownMenuContent align="end" className={presentationStyles.scope} data-connect-type-scale="page">
                    <DropdownMenuItem variant="destructive" onSelect={() => onDisconnectAccount(account.account_id)}>Disconnect</DropdownMenuItem>
                  </DropdownMenuContent></DropdownMenu>
                </div>
                <p className={styles.connectionState} data-status={account.status}><span aria-hidden="true" />{account.status === "complete" ? "Connected" : account.status === "needs_reauth" ? "Reconnect needed" : "Check incomplete"}</p>
                <div className={styles.accountTabs}><SegmentedTabs ariaLabel={`View for ${accountLabel(account.google_email)}`} variant="filter" value={view} onValueChange={value => setViews(current => ({ ...current, [account.account_id]: value as "events" | "free" }))} options={[{ value: "events", label: `Events (${account.events.length})` }, { value: "free", label: "Free time" }]} /></div>
                {account.status !== "complete" ? <div className={styles.accountError} role="status"><AlertTriangle aria-hidden className="size-4" /><p>{account.error || "This account could not be checked. Its time is excluded from shared availability."}</p><CalendarCompactAction onClick={() => recoverAccount(account)}>{account.status === "needs_reauth" || account.reason_code?.includes("reauth") ? "Reconnect" : "Retry check"}</CalendarCompactAction></div> : view === "events" ? <div className={styles.accountStream}>
                  {account.unreadable_calendars.length ? <p className={styles.coverage}>Event details unavailable for {account.unreadable_calendars.map(calendar => calendar.name || calendar.id).join(", ")}. Busy time is still checked.</p> : null}
                  <div className={styles.eventBreakdown}><span>{meetings.length} meeting{meetings.length === 1 ? "" : "s"}</span>{occasions.length ? <button type="button" onClick={() => setOccasionAccountId(account.account_id)} aria-label={`View ${occasions.length} occasion${occasions.length === 1 ? "" : "s"} for ${accountLabel(account.google_email)}`}><span className={styles.occasionIcons} aria-hidden="true">{occasions.some(event => boardOccasionKind(event) === "birthday") ? <Cake /> : null}{occasions.some(event => boardOccasionKind(event) === "holiday") ? <Confetti /> : null}</span>{occasions.length} occasion{occasions.length === 1 ? "" : "s"}</button> : null}</div>
                  <div className={styles.eventViewport} role="region" aria-label={`Calendar events for ${accountLabel(account.google_email)}`} tabIndex={scrollEvents ? 0 : undefined} data-scrollable={scrollEvents || undefined}>
                  {meetings.length ? <div className={styles.meetingViewport} role="region" aria-label={`Events for ${accountLabel(account.google_email)}`}><ul className={styles.eventList}>{meetings.map(renderEvent)}</ul></div> : !otherItems.length && !occasions.length ? <p className={styles.empty}>No readable events on this day.</p> : null}
                  {otherItems.length ? <div className={styles.otherViewport} role="region" aria-label={`Other calendar items for ${accountLabel(account.google_email)}`}><ul className={styles.eventList}>{otherItems.map(renderEvent)}</ul></div> : null}
                  </div>
                </div> : <div className={styles.freeStream} role="region" tabIndex={0} aria-label={`Free time for ${accountLabel(account.google_email)}`}>
                  {account.free_windows.length ? <ul className={styles.freeList}>{account.free_windows.map(window => <li key={`${window.start_at}:${window.end_at}`}><button type="button" disabled={busy || !board.complete || Boolean(error)} onClick={event => openBooking(window, account.account_id, event.currentTarget)} aria-label={`Schedule from free time ${availabilityTimeRangeLabel(window.start_at, window.end_at, zone, date)} on ${account.google_email}`}><Clock aria-hidden className="size-4" /><span>{availabilityTimeRangeLabel(window.start_at, window.end_at, zone, date)}</span></button></li>)}</ul> : <p className={styles.empty}>No free time on this day.</p>}
                </div>}
              </SurfaceCard>;
            })}
          </div>
          <SurfaceCard className={styles.shared}>
            <div className={styles.sharedTitle}><CheckCircle aria-hidden className="size-5" /><div><h2>Free across all accounts</h2>{!board.complete || error ? <p>Availability is incomplete until every account is checked.</p> : null}</div></div>
            {board.complete && !error ? board.shared_free_windows.length ? <ul className={styles.sharedList}>{board.shared_free_windows.map(window => <li key={`${window.start_at}:${window.end_at}`}><button type="button" disabled={busy} onClick={event => openBooking(window, null, event.currentTarget)} aria-label={`Schedule from shared free time ${availabilityTimeRangeLabel(window.start_at, window.end_at, zone, date)}`}>{availabilityTimeRangeLabel(window.start_at, window.end_at, zone, date)}<span>Schedule this time</span></button></li>)}</ul> : <p>No shared opening on this day.</p> : <p role="alert">Reconnect or refresh the affected account before relying on shared free time.</p>}
          </SurfaceCard>
        </> : null}
      </> : tab === "invitations" ? <section className={styles.secondary} aria-label="Invitations">
        <CalendarAccountPicker accounts={status.accounts || []} value={invitationAccount} onChange={setInvitationAccount} people={people} />
        {status.accounts?.find(account => account.account_id === invitationAccount)?.connected ? <CalendarInvitations key={invitationAccount} workspaceLayout calendarPeople={calendarPeople} userId={userId} accountId={invitationAccount} accountEmail={status.accounts.find(account => account.account_id === invitationAccount)?.google_email} zone={zone} getIdToken={getIdToken} busy={busy} connectionRevision={connectionRevision} onConnect={invitationAccount === "default" ? onConnect : () => onReconnectAccount(invitationAccount)} onMailConnect={onMailConnect} /> : <p role="alert">Reconnect this account to see its invitations.</p>}
      </section> : <section className={styles.secondary} aria-label="Calendar insights">
        <CalendarAccountPicker accounts={status.accounts || []} value={insightsAccount} onChange={setInsightsAccount} people={people} />
        {status.accounts?.find(account => account.account_id === insightsAccount)?.connected ? <CalendarInsights key={`${userId}:${insightsAccount}:${zone}`} userId={userId} account={status.accounts.find(account => account.account_id === insightsAccount)!} today={today} zone={zone} connectionRevision={connectionRevision} refreshRevision={insightsRefreshRevision} refreshControl="external" initialLibrary={restored?.accountId === insightsAccount ? restored : null} getIdToken={getIdToken} getVaultOwnerToken={getVaultOwnerToken} recoverVaultOwnerToken={recoverVaultOwnerToken} onAllowMeetingFiles={onAllowMeetingFiles} onFollowupMailConnect={onFollowupMailConnect} followupRequestId={followupIntent?.accountId === insightsAccount ? followupIntent.requestId : null} onFollowupIntentHandled={() => setFollowupIntent(null)} onReviewFollowupMeeting={(request, startAt, endAt, timeZone) => setBooking({ start_at: startAt, end_at: endAt, accountId: insightsAccount, scope: "account", titleHint: request.title, timeZoneHint: timeZone, followupRequest: { id: request.id, revision: request.revision } })} /> : <p role="alert">Reconnect this account to see its insights.</p>}
      </section>}
      </div>
      <div className={styles.footer}><Button onClick={() => onChat()} disabled={busy}>Try Calendar Agent with One</Button></div>
      {booking ? <CalendarBookingDialog key={`${booking.start_at}:${booking.end_at}:${booking.accountId || "all"}:${booking.followupRequest?.id || ""}`} opening={booking} accounts={status.accounts || []} people={calendarPeople} accountPeople={people} userId={userId} token={token} getIdToken={getIdToken} timeZone={booking.timeZoneHint || zone} alternatives={board?.shared_free_windows || []} onClose={closeBooking} onConflict={() => setRevision(value => value + 1)} onRequireWrite={accountId => accountId === "default" ? onConnect("manage", true) : onReconnectAccount(accountId)} onConfirmed={async (result, startAt, accountId, accountEmail) => {
        const request = booking.followupRequest;
        const selectedAccount = booking.accountId;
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
        morphyToast.success(result.event.conference_status === "pending" ? `Event created in ${accountEmail}. Google Meet link is still being prepared.` : `Event scheduled in ${accountEmail}.`, { className: presentationStyles.toast });
      }} /> : null}
      <Dialog modal open={Boolean(occasionAccount && occasionEvents.length)} onOpenChange={isOpen => { if (!isOpen) setOccasionAccountId(null); }}>
        <DialogContent className={`${styles.occasionDialog} ${presentationStyles.portal}`} data-connect-type-scale="page">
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
      <Dialog modal open={Boolean(selected && selectedEvent)} onOpenChange={isOpen => { if (!isOpen) close(); }}>
        <DialogContent className={`${styles.detail} ${presentationStyles.portal} ${connectTypography.surface}`} data-connect-type-scale="page" onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus(); }} onEscapeKeyDown={event => { if (actionBusy) event.preventDefault(); }} onInteractOutside={event => { if (actionBusy) event.preventDefault(); }}>
          {selected && selectedEvent && selectedAccount ? <>
            <DialogHeader className={styles.detailHeader}>
              <div className={styles.detailTitleRow}>
                <DialogTitle className={styles.detailTitle}>{resolving ? "Resolve overlapping meetings" : selectedEvent.title}</DialogTitle>
                {!resolving && !isCalendarEventEnded(selectedEvent, now, zone) && safeMeetingUrl(selectedEvent.conference_url) ? <CalendarJoinLink className={styles.join} url={selectedEvent.conference_url} accountEmail={selectedAccount.google_email} /> : null}
              </div>
              <DialogDescription>{accountLabel(selectedAccount.google_email)} · {eventTime(selectedEvent, zone)}</DialogDescription>{!resolving && isCalendarEventEnded(selectedEvent, now, zone) ? <span className={styles.detailEnded}><Clock aria-hidden className="size-3" />Ended</span> : null}{!resolving && selectedOrganizer ? <p className={`${styles.detailSource} ${styles.detailOrganizer}`}><span>Organized by</span><span className={styles.detailPerson}><CalendarPersonAvatar name={selectedOrganizer} photoUrl={organizerPerson?.photoUrl ?? null} className={styles.inlineAvatar} source="hussh" /><span>{selectedOrganizer}</span></span></p> : null}</DialogHeader>
            {resolving && board ? <CalendarConflictPanel key={identity(selected)} board={board} keep={{ account_id: selected.accountId, calendar_id: selected.calendarId, event_id: selected.eventId }} getIdToken={getIdToken} initialDraft={conflictDraft} onDraftChange={setConflictDraft} onBusyChange={setActionBusy} onChooseKeep={ref => setSelected({ accountId: ref.account_id, calendarId: ref.calendar_id, eventId: ref.event_id })} onMailConnect={onMailConnect} onConfirmed={() => { refreshOnClose.current = true; }} onDone={close} /> : <>
            {selectedEvent.location ? <p className={styles.detailSource}>Location: {selectedEvent.location}</p> : null}
            {selectedEvent.description ? <p className={styles.detailDescription}>{selectedEvent.description}</p> : null}
            {!resolving && selectedDeclines ? <div className={styles.declinedNote} data-testid="calendar-declined-note">
              {selectedDeclines.main ? <section><strong><CalendarPersonAvatar name={selectedDeclines.main.title} photoUrl={calendarHusshPerson(people, selectedDeclines.main.email)?.photoUrl ?? null} className={styles.inlineAvatar} size="xs" source="hussh" />{selectedDeclines.main.title}</strong>{selectedDeclines.main.detail ? <small>{selectedDeclines.main.detail}</small> : null}<p>{selectedDeclines.main.reason}</p></section> : null}
              {selectedDeclines.others.length ? <section><strong>{selectedDeclines.main ? "Also declined" : `Declined (${selectedDeclines.others.length})`}</strong><ul>{selectedDeclines.others.map(guest => <li key={guest.email}><span><CalendarPersonAvatar name={guest.name} photoUrl={calendarHusshPerson(people, guest.email)?.photoUrl ?? null} className={styles.inlineAvatar} size="xs" source="hussh" />{guest.name}</span>{guest.name !== guest.email ? <small>{guest.email}</small> : null}<p className={!guest.comment?.trim() ? styles.noReason : undefined}>{declineReason(guest.comment)}</p></li>)}</ul></section> : null}
            </div> : null}
            {overlaps.length ? <div className={styles.overlapDetail}><h3><AlertTriangle aria-hidden className="size-4" />Overlapping meetings</h3>{overlaps.map(pair => { const other = otherSide(pair, selected); const event = findEvent({ accountId: other.account_id, calendarId: other.calendar_id, eventId: other.event_id }); const account = accounts.find(item => item.account_id === other.account_id); return <div key={identity(other)} className={styles.overlapItem}><strong>{event?.title || "Another meeting"}</strong><p>{accountLabel(account?.google_email || null)} · {event ? eventTime(event, zone) : "Time unavailable"}</p><p>Overlap: {availabilityTimeRangeLabel(pair.start_at, pair.end_at, zone, date)}</p></div>; })}{!board?.conflicts_complete || error ? <p role="alert">Refresh every account before resolving conflicts.</p> : <CalendarCompactAction disabled={actionBusy || busy} onClick={() => setResolving(true)}>Resolve these overlaps</CalendarCompactAction>}</div> : null}
            {selectedEvent.can_decline ? <CalendarInvitationActions key={eventIdentity(selectedEvent)} event={toInvitation(selectedEvent, selectedAccount)} userId={userId} accountId={selectedAccount.account_id} token={token} zone={zone} getIdToken={getIdToken} workspaceLayout expectedAccountEmail={selectedAccount.google_email} onBusyChange={setActionBusy} onConnect={selectedAccount.account_id === "default" ? onConnect : () => onReconnectAccount(selectedAccount.account_id)} onMailConnect={onMailConnect} onResult={result => {
              if (!isFinalInvitationResponse(result.calendar)) return;
              const response = result.calendar;
              const email = selectedAccount.google_email.toLowerCase();
              setSnapshot(previous => {
                if (previous.key !== key || !previous.value) return previous;
                const accounts = previous.value.accounts.map(account => account.account_id !== selected.accountId ? account : {
                  ...account, events: account.events.map(event => eventIdentity(event) !== identity(selected) ? event : {
                    ...event, attendees: event.attendees?.map(guest => guest.email?.toLowerCase() === email ? { ...guest, response_status: response } : guest),
                  }),
                });
                return { ...previous, value: { ...previous.value, accounts } };
              });
              if (result.email === "sent" || (response === "accepted" && result.email === "not_sent")) {
                refreshOnClose.current = false;
                setSelected(null);
                setRevision(value => value + 1);
              }
            }} /> : <p className={styles.readOnly}>This event stays on its calendar. Attendance changes are available for invitations to this account.</p>}
            </>}
          </> : null}
        </DialogContent>
      </Dialog>
    </div>
  </AppPageShell>;
  if (!nativeEnabled) return content;
  const selectedPaneAccount = tab === "invitations" ? invitationAccount : insightsAccount;
  const selectedPaneConnected = status.accounts?.find(account => account.account_id === selectedPaneAccount)?.connected;
  const base: CalendarNativeSection[] = [{ key: "calendar-controls", title: `${status.accounts?.length || accounts.length} of ${calendarAccountLimit(status)} Google accounts added`, layout: "toolbar", rows: [
    { key: "account-actions", label: "Calendar actions", inlineActions: [
      { key: "add-account", label: "Add account", tone: "primary", symbol: "plus", enabled: !busy && !actionBusy && (status.accounts?.length || 0) < calendarAccountLimit(status), web: true, run: onAddAccount },
      { key: "refresh", label: "Refresh Calendar", tone: "ghost", symbol: "arrow.clockwise", enabled: !busy && !actionBusy, run: refreshCurrentView },
      { key: "ask-one", label: "Try Calendar Agent with One", tone: "ghost", placement: "menu", enabled: !busy, run: () => onChat() },
    ] },
  ] }];
  if (tab !== "board") {
    const chosen = status.accounts?.find(account => account.account_id === selectedPaneAccount);
    const choices = (status.accounts || []).map(account => ({ key: account.account_id, label: accountLabel(account.google_email), selected: selectedPaneAccount === account.account_id,
      run: () => tab === "invitations" ? setInvitationAccount(account.account_id) : setInsightsAccount(account.account_id) }));
    if (chosen && choices.length) base.push({ key: "account-selection", rows: [{ key: "calendar-account", label: "Calendar account", detail: accountLabel(chosen.google_email),
      person: { name: accountLabel(chosen.google_email), photoUrl: verifiedCalendarAccountPhoto(chosen, chosen.google_email ?? "", people) },
      ...(choices.length > 1 ? { choices } : {}),
    }] });
  }
  const sections: CalendarNativeSection[] = [];
  const dateControls = calendarNativeDayControls({ enabled: !busy && !actionBusy, previous: () => setDate(shiftCalendarDate(date, -1)), today: () => setDate(today), next: () => setDate(shiftCalendarDate(date, 1)) });
  if (tab === "board") {
    sections.push(dateControls);
    if (loading) sections.push({ key: "loading", rows: [{ key: "loading", label: "Checking all connected calendars…", pending: true }] });
    if (error) sections.push({ key: "error", rows: [{ key: "error", label: board ? `Latest refresh failed: ${error}. Times below were last checked ${checkedAt || "earlier"}.` : error }, { key: "retry", label: "Retry", run: () => setRevision(value => value + 1) }] });
    if (board) {
      sections.push({ key: "conflicts", rows: [{ key: "conflicts", label: board.conflicts_complete && !error ? `${board.conflicts.length} cross-account overlaps` : "Conflict check incomplete", detail: checkedAt ? `Checked ${checkedAt}` : "Checking" }] });
      for (const account of accounts) {
        const id = account.account_id, view = views[id] || "events";
        const [name, domain] = accountEmailParts(account.google_email);
        const verifiedAccount = status.accounts?.find(item => item.account_id === id);
        const rows: CalendarNativeRow[] = [
          { key: `${id}:identity`, label: name, detail: domain || undefined, trailing: account.status === "complete" ? "Connected" : account.status === "needs_reauth" ? "Reconnect needed" : "Check incomplete",
            person: { name, photoUrl: verifiedCalendarAccountPhoto(verifiedAccount, account.google_email, people) }, inlineActions: [
              { key: `${id}:disconnect`, label: "Disconnect", tone: "danger", placement: "menu", enabled: !busy && !actionBusy, run: () => onDisconnectAccount(id) },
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
          const entries = view === "events" ? account.events.filter(event => boardOccasionKind(event) === null) : account.free_windows;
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
              if (overlaps) actions.push({ key: `${id}:overlaps:${eventIdentity(event)}`, label: `Review ${overlaps} overlapping meeting${overlaps === 1 ? "" : "s"}`, symbol: "exclamationmark.triangle", tone: "ghost", web: true, run: () => open(event, null) });
              return { key: `${id}:event:${eventIdentity(event)}`, label: event.title,
                detail: [eventTime(event, zone), provider || event.calendar_name || "Primary calendar", state, !isCountedBoardEvent(event) ? "Other calendar item" : null].filter(Boolean).join("\n"),
                trailing: ended ? "Ended" : undefined, symbol: provider ? "video" : "calendar", calendarEvent: { muted: Boolean(event.decline_view) || response === "declined" },
                ...(actions.length ? { inlineActions: actions } : {}), web: true, run: () => open(event, null) };
            }));
          } else rows.push(...account.free_windows.slice(visiblePage * 12, (visiblePage + 1) * 12).map(window => ({ key: `${id}:free:${window.start_at}`, label: availabilityTimeRangeLabel(window.start_at, window.end_at, zone, date), enabled: !busy && board.complete && !error, web: true, run: () => openBooking(window, id, null) })));
          if (!entries.length) rows.push({ key: `${id}:empty`, label: view === "events" ? "No readable events on this day." : "No free time on this day." });
          if (visiblePage > 0) rows.push({ key: `${id}:previous`, label: "Previous entries", run: () => setNativePage({ key: pageKey, page: visiblePage - 1 }) });
          if (visiblePage + 1 < pageCount) rows.push({ key: `${id}:next`, label: "More entries", run: () => setNativePage({ key: pageKey, page: visiblePage + 1 }) });
        }
        sections.push({ key: `account:${id}`, layout: "cards", rows });
      }
      const sharedRows: CalendarNativeRow[] = !board.complete || error ? [{ key: "shared-incomplete", label: "Reconnect or refresh the affected account before relying on shared free time." }] : board.shared_free_windows.map(window => ({ key: `shared:${window.start_at}`, label: availabilityTimeRangeLabel(window.start_at, window.end_at, zone, date), detail: "Schedule this time", enabled: !busy, web: true, run: () => openBooking(window, null, null) }));
      const sharedPage = nativeSharedPage.key === key ? Math.min(nativeSharedPage.page, Math.max(0, Math.ceil(sharedRows.length / 12) - 1)) : 0;
      const openings = sharedRows.slice(sharedPage * 12, (sharedPage + 1) * 12);
      if (sharedPage > 0) openings.push({ key: "shared-previous", label: "Previous openings", run: () => setNativeSharedPage({ key, page: sharedPage - 1 }) });
      if ((sharedPage + 1) * 12 < sharedRows.length) openings.push({ key: "shared-next", label: "More openings", run: () => setNativeSharedPage({ key, page: sharedPage + 1 }) });
      sections.push({ key: "shared", title: "Free across all accounts", rows: openings.length ? openings : [{ key: "no-openings", label: "No shared opening on this day." }] });
    }
  } else if (!selectedPaneConnected) sections.push({ key: "reconnect", rows: [{ key: "reconnect-description", label: `Reconnect this account to see its ${tab}.` }, { key: "reconnect-account", label: "Reconnect account", web: true, enabled: !busy, run: () => onReconnectAccount(selectedPaneAccount) }] });
  return <NativeCalendarBoardScope tabs={{ label: "Calendar sections", options: (["board", "invitations", "insights"] as const).map(value => ({ key: value, label: value === "board" ? "Board" : value === "invitations" ? "Invitations" : "Insights", selected: tab === value, run: () => setTab(value) })) }} sections={base}
    webChild={Boolean(selected && selectedEvent || booking || occasionAccount && occasionEvents.length || actionBusy)}>
    {content}
    <NativeCalendarLayer active={tab === "board" || !selectedPaneConnected} title="Calendar" sections={sections} calendarDate={tab === "board" ? { key: "board", label: "Calendar board date", value: date, timeZone: zone, enabled: !busy && !actionBusy, change: setDate } : undefined}
      fallback={null} />
  </NativeCalendarBoardScope>;
}
