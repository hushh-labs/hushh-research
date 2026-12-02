"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SectionCard } from "@/lib/morphy-ux/ui/surface-primitives";
import { buildInviteToOneUrl } from "@/lib/connect/invite-to-one";
import { bookingLocalFields } from "@/lib/calendar/calendar-booking-time";
import { coalescedInsightsRead, insightsResourceKey } from "@/lib/calendar/calendar-insights-resource";
import { markCalendarMeetingOAuthReturn, type CalendarMeetingReturnContext } from "@/lib/calendar/calendar-oauth-journey";
import { eventInterval, occurrenceKey } from "@/lib/calendar/calendar-schedule-model";
import {
  CalendarInsightsRequestError, CalendarInsightsService, type Meeting, type MeetingArtifact, type MeetingDetail, type MeetingLibrary, type MeetingRequestState, type VerifiedMeetingSelection,
} from "@/lib/services/calendar-insights-service";
import type { CalendarEventSummary, GoogleCalendarAccount } from "@/lib/services/google-calendar-service";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { Artifact } from "./calendar-insights";
import { CalendarCompactAction } from "./calendar-compact-action";
import { askedKinds, limitationText, requestStatusText, selectionOf } from "./calendar-insights-presentation";
import { CalendarRequestSection } from "./calendar-request-section";
import { useMeetingRequest } from "./use-meeting-request";
import styles from "./calendar-schedule-view.module.css";

type Occurrence = { event: CalendarEventSummary; date: string };

/** The library row for one exact occurrence: same calendar and event id, never the same title. */
export function meetingFor(library: MeetingLibrary | null, event: CalendarEventSummary): Meeting | null {
  return library?.meetings.find(meeting => meeting.calendar_id === event.calendar_id &&
    (meeting.id === event.id || meeting.sources.some(source => source.calendar_id === event.calendar_id && source.event_id === event.id))) ?? null;
}

/** One account's meeting library for a civil day, shared with Insights through the same cache. */
export function readLibrary(userId: string, accountId: string, date: string, zone: string, getIdToken: () => Promise<string>, signal: AbortSignal): Promise<MeetingLibrary> {
  const key = insightsResourceKey(userId, ["schedule-library", accountId, date, zone]);
  return coalescedInsightsRead(key, signal, async inner => CalendarInsightsService.read<MeetingLibrary>("meetings",
    { account_id: accountId, date, time_zone: zone, cursor: null, query: "", kind: "all" }, await getIdToken(), inner));
}

function dayChip(date: string) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(`${date}T12:00:00Z`));
}

/**
 * Recordings and notes for the opened meeting, for the exact occurrence only. Other
 * occurrences of a recurring series are offered as dates; each resolves its own files.
 * Insights keeps the searchable collections.
 */
export function CalendarMeetingFiles({ userId, account, event, occurrences, zone, initialKind, getIdToken, getVaultOwnerToken, onAllowMeetingFiles }: {
  userId: string; account: GoogleCalendarAccount; event: CalendarEventSummary; occurrences: CalendarEventSummary[]; zone: string; initialKind: "notes" | "recording" | null;
  getIdToken: () => Promise<string>; getVaultOwnerToken?: () => string | null;
  onAllowMeetingFiles?: (accountId: string, context: CalendarMeetingReturnContext) => void;
}) {
  const [chosen, setChosen] = useState<string>(occurrenceKey(event));
  const choices: Occurrence[] = useMemo(() => {
    // The opened occurrence, then the ones before it: later occurrences have no files yet.
    const opened = eventInterval(event)?.start ?? 0;
    const earlier = occurrences
      .filter(item => occurrenceKey(item) !== occurrenceKey(event) && item.account_id === event.account_id && (eventInterval(item)?.start ?? Infinity) < opened)
      .sort((a, b) => eventInterval(b)!.start - eventInterval(a)!.start).slice(0, 7);
    return [event, ...earlier].filter(item => eventInterval(item))
      .map(item => ({ event: item, date: bookingLocalFields(new Date(eventInterval(item)!.start).toISOString(), zone).date }));
  }, [event, occurrences, zone]);
  const current = choices.find(item => occurrenceKey(item.event) === chosen) ?? choices[0]!;
  const [state, setState] = useState<{ key: string; meeting: Meeting | null; detail: MeetingDetail | null; error: string; done: boolean }>({ key: "", meeting: null, detail: null, error: "", done: false });
  const [sent, setSent] = useState<MeetingRequestState[]>([]);
  const key = `${userId}:${account.account_id}:${occurrenceKey(current.event)}:${current.date}:${zone}`;
  const live = useRef(key); live.current = key;
  const tokenGetter = useRef(getIdToken); tokenGetter.current = getIdToken;
  const vaultGetter = useRef(getVaultOwnerToken); vaultGetter.current = getVaultOwnerToken;

  useEffect(() => {
    const controller = new AbortController();
    const owner = snapshotValidatedAuthSessionOwner();
    const valid = () => !controller.signal.aborted && live.current === key && (!owner || isValidatedAuthSessionOwnerCurrent(owner));
    void (async () => {
      try {
        const library = await readLibrary(userId, account.account_id, current.date, zone, () => tokenGetter.current(), controller.signal);
        if (!valid()) return;
        const meeting = meetingFor(library, current.event);
        if (!meeting) { setState({ key, meeting: null, detail: null, error: "", done: true }); return; }
        const idToken = await tokenGetter.current();
        const artifacts = new Map<string, MeetingArtifact>();
        let first: MeetingDetail | null = null, complete = true;
        for (const source of (meeting.sources.length ? meeting.sources : [{ calendar_id: meeting.calendar_id, event_id: meeting.id }]).slice(0, 12)) {
          const selection: VerifiedMeetingSelection = { ...selectionOf(meeting, account.account_id, current.date, zone), ...source };
          const vaultToken = vaultGetter.current?.() ?? null;
          try {
            const detail = vaultToken ? await CalendarInsightsService.approvedDetail(selection, idToken, vaultToken, controller.signal)
              : await CalendarInsightsService.read<MeetingDetail>("meetings/detail", selection, idToken, controller.signal);
            if (!valid()) return;
            first ??= detail; complete &&= detail.complete;
            for (const artifact of detail.artifacts) if (!artifacts.has(`${artifact.kind}:${artifact.file_id}`) || artifact.state === "available") artifacts.set(`${artifact.kind}:${artifact.file_id}`, artifact);
          } catch (failure) {
            if (failure instanceof CalendarInsightsRequestError && [401, 403, 409].includes(failure.status)) throw failure;
            complete = false;
          }
        }
        if (valid()) setState({ key, meeting, detail: first ? { ...first, artifacts: [...artifacts.values()], complete } : null, error: first ? "" : "Meeting files could not be checked. Try again.", done: true });
      } catch (failure) {
        if (valid()) setState({ key, meeting: null, detail: null, done: true, error: failure instanceof Error ? failure.message : "Meeting files could not be checked." });
      }
    })();
    return () => controller.abort();
  }, [key, userId, account.account_id, current.date, current.event, zone]);

  const here = state.key === key ? state : null;
  const meeting = here?.meeting ?? null, detail = here?.detail ?? null;
  const files = (detail?.artifacts ?? []).filter(item => item.state === "available" && (item.kind === "recording" || item.kind === "notes"));
  const verified = new Set<string>(files.map(item => item.kind));
  const missing = (["recording", "notes"] as const).filter(kind => !verified.has(kind));
  const outcome = meeting ? { occurrence_id: meeting.occurrence_id, requests: sent, artifacts: [] } : undefined;
  const offered = missing.filter(kind => !askedKinds(outcome).includes(kind));
  const ended = (eventInterval(current.event)?.end ?? Infinity) <= Date.now();
  const returnContext = (): CalendarMeetingReturnContext => ({ accountId: account.account_id, day: current.date, timeZone: zone, filter: "all", query: "", ...(meeting ? { occurrenceId: meeting.occurrence_id } : {}) });
  const request = useMeetingRequest({
    selection: meeting ? selectionOf(meeting, account.account_id, current.date, zone) : null, contextKey: key,
    getIdToken: () => tokenGetter.current(), getVaultOwnerToken: () => vaultGetter.current?.() ?? null,
    onSent: (_occurrence, request) => setSent(previous => [...previous.filter(item => item.requestId !== request.requestId), request]),
  });
  const open = useCallback((item: MeetingArtifact, kind: "open" | "download") => {
    if (!meeting || (kind === "download" && !item.can_download)) return;
    const popup = window.open("about:blank", "_blank");
    if (!popup) return;
    popup.opener = null;
    const selection = { ...selectionOf(meeting, account.account_id, current.date, zone), file_id: item.file_id };
    void (async () => {
      try {
        const token = await tokenGetter.current(), vaultToken = vaultGetter.current?.() ?? null;
        const url = item.provenance === "approved_request" && vaultToken
          ? await CalendarInsightsService.approvedFileAction(kind, selection, token, vaultToken)
          : await CalendarInsightsService.fileAction(kind, selection, token);
        const target = new URL(url);
        if (account.google_email) target.searchParams.set("authuser", account.google_email);
        popup.location.replace(target.toString());
      } catch { popup.close(); setState(previous => ({ ...previous, error: "Google file access could not be checked." })); }
    })();
  }, [meeting, account, current.date, zone]);

  const statusText = meeting ? requestStatusText(outcome, verified.size > 0, false) : null;
  const permissionNeeded = detail?.artifacts.some(item => item.state === "permission_required") || meeting?.file_state === "permission_required";
  const copyText = `Could you share the recording or notes for ${current.event.title} (${current.date}) with ${account.google_email || "my selected Google Calendar account"}?${buildInviteToOneUrl() ? ` If you'd like to review the request in One, join here: ${buildInviteToOneUrl()}` : ""}`;
  return <div style={{ display: "grid", gap: ".75rem" }} data-meeting-files>
    {choices.length > 1 ? <div role="group" aria-label="Meeting occurrences" style={{ display: "flex", flexWrap: "wrap", gap: ".4rem" }}>
      {choices.map(item => <button key={occurrenceKey(item.event)} type="button" className={styles.slot} aria-pressed={occurrenceKey(item.event) === occurrenceKey(current.event)}
        onClick={() => { setChosen(occurrenceKey(item.event)); setSent([]); }}>{dayChip(item.date)}</button>)}
    </div> : null}
    {!here?.done ? <p role="status" className={styles.empty}>Checking meeting files…</p> : null}
    {here?.error ? <p role="alert" className={styles.empty}>{here.error}</p> : null}
    {detail && !detail.complete ? <p role="status" className={styles.empty}>{limitationText[detail.discovery] || "Some files could not be checked. Refresh later."}</p> : null}
    {here?.done && !meeting && !here.error ? <p className={styles.empty}>{ended ? "No recording or notes are linked to this meeting yet." : "Recording and notes appear after the meeting."}</p> : null}
    {(initialKind === "recording" ? ["recording", "notes"] as const : ["notes", "recording"] as const).filter(kind => files.some(item => item.kind === kind)).map(kind =>
      <SectionCard key={kind} title={kind === "recording" ? "Recordings" : "Meeting notes"}>
        {files.filter(item => item.kind === kind).map(item => <Artifact key={item.file_id} item={item} onOpen={file => open(file, "open")} onDownload={file => open(file, "download")} />)}
      </SectionCard>)}
    {permissionNeeded && onAllowMeetingFiles ? <SectionCard>
      <p className={styles.empty}>The selected Google account needs permission to check shared file names and metadata. File content stays in Google Drive.</p>
      <CalendarCompactAction onClick={() => { markCalendarMeetingOAuthReturn(userId, returnContext()); onAllowMeetingFiles(account.account_id, returnContext()); }}>Allow recording and notes access</CalendarCompactAction>
    </SectionCard> : null}
    {meeting && ended && (offered.length > 0 || statusText) ? <CalendarRequestSection request={request} offered={offered} statusText={statusText} copyText={copyText}
      contextGuard={() => { const started = live.current; return () => live.current === started; }} onConnect={() => markCalendarMeetingOAuthReturn(userId, returnContext())} /> : null}
  </div>;
}
