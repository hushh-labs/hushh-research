"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { SectionCard } from "@/lib/morphy-ux/ui/surface-primitives";
import { buildInviteToOneUrl } from "@/lib/connect/invite-to-one";
import { coalescedInsightsRead, insightsResourceKey } from "@/lib/calendar/calendar-insights-resource";
import { markCalendarMeetingOAuthReturn, type CalendarMeetingReturnContext } from "@/lib/calendar/calendar-oauth-journey";
import { eventInterval, occurrenceKey } from "@/lib/calendar/calendar-schedule-model";
import { privateMeetingFileLink, readPrivateMeetingFiles } from "@/lib/calendar/calendar-schedule-reads";
import { knownConnectorCustody } from "@/lib/one/connector-custody";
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
import styles from "./calendar-meeting-workspace.module.css";

const RECHECK_MS = [30_000, 60_000, 120_000, 240_000];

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

/**
 * Recordings and notes for one exact occurrence, never matched by title. The shared hub resolves
 * them through its Insights library and detail; a private agent resolves the same files on its own
 * Google login and names the meeting by a keyed id. Either way a file is offered only when it is
 * generated, available and readable by the selected account, and every other state says why.
 * Choosing which occurrence of a recurring meeting to show belongs to the workspace around this.
 */
export function CalendarMeetingFiles({ userId, account, event, date, zone, kind, onFiles, getIdToken, getVaultOwnerToken, onAllowMeetingFiles }: {
  userId: string; account: GoogleCalendarAccount; event: CalendarEventSummary; date: string; zone: string; kind: "notes" | "recording";
  /** The states this occurrence's files are in, once known, so the workspace can word them. */
  onFiles?: (files: { notes: string; recording: string; done: boolean }) => void;
  getIdToken: () => Promise<string>; getVaultOwnerToken?: () => string | null;
  onAllowMeetingFiles?: (accountId: string, context: CalendarMeetingReturnContext) => void;
}) {
  const privateOwner = knownConnectorCustody(userId) === true;
  const current = { event, date };
  const [state, setState] = useState<{ key: string; meeting: Meeting | null; detail: MeetingDetail | null; error: string; done: boolean }>({ key: "", meeting: null, detail: null, error: "", done: false });
  const [sent, setSent] = useState<MeetingRequestState[]>([]);
  const [recheck, setRecheck] = useState(0);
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
        if (privateOwner) {
          if (!current.event.id) { setState({ key, meeting: null, detail: null, error: "Meeting files could not be checked.", done: true }); return; }
          const files = await readPrivateMeetingFiles({ firebaseIdToken: await tokenGetter.current(), id: current.event.id, date: current.date, timeZone: zone, signal: controller.signal, isEffectCurrent: valid });
          if (!valid()) return;
          const detail = { event: current.event as Meeting, calendar_id: current.event.calendar_id ?? "", discovery: files.discovery ?? "unverified", complete: files.complete, availability: files.availability,
            artifacts: files.artifacts.map(item => ({ file_id: item.artifact_ref, kind: item.kind, state: item.state, title: item.title, url: item.url ?? undefined, mime_type: item.mime_type,
              can_download: item.can_download, download_reason: item.download_reason as MeetingArtifact["download_reason"], provenance: "calendar_linked" as const })) } satisfies MeetingDetail;
          setState({ key, meeting: null, detail, error: "", done: true });
          return;
        }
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
  }, [key, userId, account.account_id, current.date, current.event, zone, privateOwner, recheck]);

  const here = state.key === key ? state : null;
  const meeting = here?.meeting ?? null, detail = here?.detail ?? null;
  const files = (detail?.artifacts ?? []).filter(item => item.state === "available" && (item.kind === "recording" || item.kind === "notes"));
  const verified = new Set<string>(files.map(item => item.kind));
  const stateOf = (which: "notes" | "recording"): string => verified.has(which) ? "available" : detail?.availability?.[which]
    ?? detail?.artifacts.find(item => item.kind === which)?.state ?? (meeting?.availability?.[which] || meeting?.file_state) ?? "unavailable";
  const onFilesRef = useRef(onFiles); onFilesRef.current = onFiles;
  const notesState = stateOf("notes"), recordingState = stateOf("recording"), settled = Boolean(here?.done);
  useEffect(() => { onFilesRef.current?.({ notes: notesState, recording: recordingState, done: settled }); }, [notesState, recordingState, settled]);
  // Files Google is still preparing: look again a bounded number of times, with growing waits.
  const preparing = settled && (notesState === "processing" || recordingState === "processing");
  const checks = useRef({ key: "", count: 0 });
  useEffect(() => {
    if (!preparing) return;
    if (checks.current.key !== key) checks.current = { key, count: 0 };
    const wait = RECHECK_MS[checks.current.count];
    if (wait === undefined) return;
    const timer = setTimeout(() => { if (document.visibilityState === "visible") { checks.current.count += 1; setRecheck(value => value + 1); } }, wait);
    return () => clearTimeout(timer);
  }, [preparing, key, recheck]);
  const outcome = meeting ? { occurrence_id: meeting.occurrence_id, requests: sent, artifacts: [] } : undefined;
  const missing = (["recording", "notes"] as const).filter(item => !verified.has(item));
  const offered = missing.filter(item => !askedKinds(outcome).includes(item));
  const ended = (eventInterval(current.event)?.end ?? Infinity) <= Date.now();
  const returnContext = (): CalendarMeetingReturnContext => ({ accountId: account.account_id, day: current.date, timeZone: zone, filter: "all", query: "", ...(meeting ? { occurrenceId: meeting.occurrence_id } : {}) });
  const request = useMeetingRequest({
    selection: meeting ? selectionOf(meeting, account.account_id, current.date, zone) : null, contextKey: key,
    getIdToken: () => tokenGetter.current(), getVaultOwnerToken: () => vaultGetter.current?.() ?? null,
    onSent: (_occurrence, request) => setSent(previous => [...previous.filter(item => item.requestId !== request.requestId), request]),
  });
  const open = useCallback((item: MeetingArtifact, action: "open" | "download") => {
    if (action === "download" && !item.can_download) return;
    if (!privateOwner && !meeting) return;
    const popup = window.open("about:blank", "_blank");
    if (!popup) return;
    popup.opener = null;
    void (async () => {
      try {
        const token = await tokenGetter.current(), vaultToken = vaultGetter.current?.() ?? null;
        let url: string;
        if (privateOwner) url = await privateMeetingFileLink({ firebaseIdToken: token, id: current.event.id!, date: current.date, timeZone: zone, artifactRef: item.file_id, download: action === "download" });
        else {
          const selection = { ...selectionOf(meeting!, account.account_id, current.date, zone), file_id: item.file_id };
          url = item.provenance === "approved_request" && vaultToken ? await CalendarInsightsService.approvedFileAction(action, selection, token, vaultToken) : await CalendarInsightsService.fileAction(action, selection, token);
        }
        const target = new URL(url);
        if (account.google_email) target.searchParams.set("authuser", account.google_email);
        popup.location.replace(target.toString());
      } catch { popup.close(); setState(previous => ({ ...previous, error: "Google file access could not be checked." })); }
    })();
  }, [meeting, account, current.date, current.event.id, zone, privateOwner]);

  const statusText = meeting ? requestStatusText(outcome, verified.size > 0, false) : null;
  const permissionNeeded = detail?.artifacts.some(item => item.state === "permission_required") || meeting?.file_state === "permission_required";
  const copyText = `Could you share the recording or notes for ${current.event.title} (${current.date}) with ${account.google_email || "my selected Google Calendar account"}?${buildInviteToOneUrl() ? ` If you'd like to review the request in One, join here: ${buildInviteToOneUrl()}` : ""}`;
  const mine = files.filter(item => item.kind === kind);
  return <div className={styles.fileStack} data-meeting-files data-kind={kind}>
    {!here?.done ? <p role="status" className={styles.empty}>Checking meeting files…</p> : null}
    {here?.error ? <p role="alert" className={styles.empty}>{here.error}</p> : null}
    {mine.map(item => <Artifact key={item.file_id} item={item} onOpen={file => open(file, "open")} onDownload={file => open(file, "download")} />)}
    {here?.done && !here.error && !mine.length ? <p className={styles.empty} role="status" aria-label={`${kind} status`}>{fileStateCopy(kind, kind === "notes" ? notesState : recordingState, ended)}</p> : null}
    {detail && !detail.complete && !mine.length && detail.discovery !== "checked" ? <p role="status" className={styles.empty}>{limitationText[detail.discovery] || "Some files could not be checked. Refresh later."}</p> : null}
    {permissionNeeded && onAllowMeetingFiles ? <SectionCard>
      <p className={styles.empty}>The selected Google account needs permission to check shared file names and metadata. File content stays in Google Drive.</p>
      <CalendarCompactAction onClick={() => { markCalendarMeetingOAuthReturn(userId, returnContext()); onAllowMeetingFiles(account.account_id, returnContext()); }}>Allow recording and notes access</CalendarCompactAction>
    </SectionCard> : null}
    {meeting && ended && !mine.length && offered.includes(kind) ? <CalendarRequestSection request={request} offered={offered} statusText={statusText} copyText={copyText}
      contextGuard={() => { const started = live.current; return () => live.current === started; }} onConnect={() => markCalendarMeetingOAuthReturn(userId, returnContext())} /> : null}
  </div>;
}

/** Why a file is not offered, in the words of what is actually known. Never a claim it does not exist when that is unknown. */
export function fileStateCopy(kind: "notes" | "recording", state: string, ended: boolean): string {
  const noun = kind === "recording" ? "recording" : "notes";
  if (!ended) return `The ${noun} ${kind === "notes" ? "appear" : "appears"} after the meeting.`;
  if (state === "processing") return `Preparing the ${noun}.`;
  if (state === "access_required" || state === "resource_denied") return `The ${noun} ${kind === "notes" ? "haven't" : "hasn't"} been shared with you.`;
  if (state === "permission_required") return `Allow recording and notes access to check for the ${noun}.`;
  if (state === "not_generated") return kind === "recording" ? "This meeting was not recorded." : "No notes were generated for this meeting.";
  if (state === "temporarily_unavailable" || state === "unknown" || state === "unverified" || state === "attendee_discovery_limited" || state === "meet_discovery_denied") return `The ${noun} could not be checked right now.`;
  return kind === "recording" ? "No recording is available for this meeting." : "No notes are available for this meeting.";
}
