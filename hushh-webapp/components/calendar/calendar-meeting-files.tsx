"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Download, ExternalLink, FileText } from "@/components/icons";
import { SectionCard } from "@hushh/morphy/ui/surface-primitives";
import { buildInviteToOneUrl } from "@/lib/connect/invite-to-one";
import { coalescedInsightsRead, insightsResourceKey, mergeLibrary } from "@/lib/calendar/calendar-insights-resource";
import { markCalendarMeetingOAuthReturn, type CalendarMeetingReturnContext } from "@/lib/calendar/calendar-oauth-journey";
import { eventInterval, occurrenceKey } from "@/lib/calendar/calendar-schedule-model";
import { privateMeetingFileLink, readPrivateMeetingFiles } from "@/lib/calendar/calendar-schedule-reads";
import { CacheService } from "@/lib/services/cache-service";
import { knownConnectorCustody } from "@/lib/one/connector-custody";
import {
  CalendarInsightsRequestError, CalendarInsightsService, type Meeting, type MeetingArtifact, type MeetingDetail, type MeetingLibrary, type MeetingRequestState, type VerifiedMeetingSelection,
} from "@/lib/services/calendar-insights-service";
import type { CalendarEventSummary, GoogleCalendarAccount } from "@/lib/services/google-calendar-service";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { CalendarCompactAction } from "./calendar-compact-action";
import { askedKinds, limitationText, requestStatusText, selectionOf } from "./calendar-insights-presentation";
import { CalendarRequestSection } from "./calendar-request-section";
import { useMeetingRequest } from "./use-meeting-request";
import styles from "./calendar-meeting-workspace.module.css";

const RECHECK_MS = [30_000, 60_000, 120_000, 240_000];

/** The library row for one exact occurrence: same calendar and event id, never the same title. */
export function meetingFor(library: MeetingLibrary | null, event: CalendarEventSummary): Meeting | null {
  return library?.meetings.find(meeting =>
    (meeting.calendar_id === event.calendar_id && meeting.id === event.id) ||
    meeting.sources.some(source => source.calendar_id === event.calendar_id && source.event_id === event.id)) ?? null;
}

/** One account's meeting library for a civil day or bounded multi-day summary, shared through the same cache. */
export function readLibrary(userId: string, accountId: string, date: string, zone: string, getIdToken: () => Promise<string>, signal: AbortSignal, days = 1): Promise<MeetingLibrary> {
  const key = insightsResourceKey(userId, ["schedule-library", accountId, date, zone, days]);
  return coalescedInsightsRead(key, signal, async inner => {
    const token = await getIdToken();
    const page = async (cursor: string | null) => {
      const result = await CalendarInsightsService.read<MeetingLibrary>("meetings",
        { account_id: accountId, date, time_zone: zone, cursor, query: "", kind: "all", ...(days > 1 ? { days } : {}) }, token, inner);
      if (result.account_id !== accountId || result.date !== date || result.time_zone !== zone) {
        throw new Error("The calendar selection changed. Refresh and try again.");
      }
      return result;
    };
    let library = await page(null);
    const seen = new Set<string>();
    while (library.next_cursor && seen.size < 10 && !seen.has(library.next_cursor) && library.meeting_file_access === "ready") {
      seen.add(library.next_cursor);
      const next = await page(library.next_cursor);
      if (next.meeting_file_access !== "ready") return next;
      library = mergeLibrary(library, next);
    }
    return library;
  });
}

/** One occurrence's checked files. `complete` says the answer is whole, so it may be remembered. */
type MeetingRead = {
  meeting: Meeting | null; detail: MeetingDetail | null; error: string; complete: boolean;
  sources: [MeetingArtifact, VerifiedMeetingSelection][];
};
const REMEMBER_MS = 60_000;
const stillPreparing = (read: MeetingRead) => Object.values(read.detail?.availability ?? {}).includes("processing")
  || Boolean(read.detail?.artifacts.some(item => item.state === "processing"));

/**
 * Recordings and notes for one exact occurrence, never matched by title. The shared hub resolves
 * them through its Insights library and detail; a private agent resolves the same files on its own
 * Google login and names the meeting by a keyed id. Either way a file is offered only when it is
 * generated, available and readable by the selected account, and every other state says why.
 * Choosing which occurrence of a recurring meeting to show belongs to the workspace around this.
 */
export function CalendarMeetingFiles({ userId, account, event, date, zone, kind, onFiles, getIdToken, getVaultOwnerToken, onAllowMeetingFiles, remember = false }: {
  userId: string; account: Pick<GoogleCalendarAccount, "account_id" | "google_email">; event: CalendarEventSummary; date: string; zone: string; kind: "notes" | "recording" | "brief";
  /** The states this occurrence's files are in, once known, so the workspace can word them. */
  onFiles?: (files: { notes: string; recording: string; done: boolean }) => void;
  getIdToken: () => Promise<string>; getVaultOwnerToken?: () => string | null;
  onAllowMeetingFiles?: (accountId: string, context: CalendarMeetingReturnContext) => void;
  /** Keep a whole answer for a minute and share one read between the views of the same meeting. */
  remember?: boolean;
}) {
  const privateOwner = knownConnectorCustody(userId) === true;
  const current = { event, date };
  const fileSources = useRef(new WeakMap<MeetingArtifact, VerifiedMeetingSelection>());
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
    const load = async (signal: AbortSignal): Promise<MeetingRead> => {
      const nothing: MeetingRead = { meeting: null, detail: null, error: "", complete: true, sources: [] };
      if (privateOwner) {
        if (!current.event.id) return { ...nothing, error: "Meeting files could not be checked.", complete: false };
        const files = await readPrivateMeetingFiles({ accountId: account.account_id, firebaseIdToken: await tokenGetter.current(), id: current.event.id, date: current.date, timeZone: zone, signal, isEffectCurrent: () => !signal.aborted });
        signal.throwIfAborted();
        const detail = { event: current.event as Meeting, calendar_id: current.event.calendar_id ?? "", discovery: files.discovery ?? "unverified", complete: files.complete, availability: files.availability,
          artifacts: files.artifacts.map(item => ({ file_id: item.artifact_ref, kind: item.kind, state: item.state, title: item.title, url: item.url ?? undefined, mime_type: item.mime_type,
            can_download: item.can_download, download_reason: item.download_reason as MeetingArtifact["download_reason"], provenance: "calendar_linked" as const })) } satisfies MeetingDetail;
        return { ...nothing, detail, complete: files.complete };
      }
      const library = await readLibrary(userId, account.account_id, current.date, zone, () => tokenGetter.current(), signal);
      signal.throwIfAborted();
      const meeting = meetingFor(library, current.event);
      if (!meeting) return { ...nothing, complete: library.complete };
      const idToken = await tokenGetter.current();
      const artifacts = new Map<string, MeetingArtifact>();
      const sources = new Map<MeetingArtifact, VerifiedMeetingSelection>();
      let first: MeetingDetail | null = null, complete = true;
      for (const source of (meeting.sources.length ? meeting.sources : [{ calendar_id: meeting.calendar_id, event_id: meeting.id }]).slice(0, 12)) {
        const selection: VerifiedMeetingSelection = { ...selectionOf(meeting, account.account_id, current.date, zone), ...source };
        const vaultToken = vaultGetter.current?.() ?? null;
        try {
          const detail = vaultToken ? await CalendarInsightsService.approvedDetail(selection, idToken, vaultToken, signal)
            : await CalendarInsightsService.read<MeetingDetail>("meetings/detail", selection, idToken, signal);
          signal.throwIfAborted();
          first ??= detail; complete &&= detail.complete;
          for (const artifact of detail.artifacts) {
            const id = `${artifact.kind}:${artifact.file_id}`;
            if (!artifacts.has(id) || artifact.state === "available") {
              artifacts.set(id, artifact);
              sources.set(artifact, selection);
            }
          }
        } catch (failure) {
          if (signal.aborted || (failure instanceof CalendarInsightsRequestError && [401, 403, 409, 429].includes(failure.status))) throw failure;
          complete = false;
        }
      }
      return { meeting, detail: first ? { ...first, artifacts: [...artifacts.values()], complete } : null, complete: Boolean(first) && complete,
        error: first ? "" : "Meeting files could not be checked. Try again.", sources: [...sources] };
    };
    const show = (read: MeetingRead) => {
      for (const [artifact, selection] of read.sources) fileSources.current.set(artifact, selection);
      setState({ key, meeting: read.meeting, detail: read.detail, error: read.error, done: true });
    };
    // Metadata only, dropped with the vault or sign-in session. Opening a file always checks access again.
    const memory = remember ? insightsResourceKey(userId, ["meeting-files", account.account_id, account.google_email, occurrenceKey(current.event), current.date, zone, privateOwner, owner?.generation]) : "";
    const kept = memory ? CacheService.getInstance().peek<MeetingRead>(memory) : null;
    if (kept?.isFresh) { show(kept.data); return () => controller.abort(); }
    void (async () => {
      try {
        const read = memory ? await coalescedInsightsRead(memory, controller.signal, load) : await load(controller.signal);
        if (!valid()) return;
        if (memory && read.complete && !read.error && !stillPreparing(read)) CacheService.getInstance().set(memory, read, REMEMBER_MS);
        show(read);
      } catch (failure) {
        if (valid()) setState({ key, meeting: null, detail: null, done: true, error: failure instanceof Error ? failure.message : "Meeting files could not be checked." });
      }
    })();
    return () => controller.abort();
  }, [key, userId, account.account_id, account.google_email, current.date, current.event, zone, privateOwner, recheck, remember]);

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
  /** The Google link for one file, checked against the account again at the moment it is used. */
  const resolveLink = useCallback(async (item: MeetingArtifact, action: "open" | "download"): Promise<string> => {
    const token = await tokenGetter.current(), vaultToken = vaultGetter.current?.() ?? null;
    let url: string;
    if (privateOwner) url = await privateMeetingFileLink({ accountId: account.account_id, firebaseIdToken: token, id: current.event.id!, date: current.date, timeZone: zone, artifactRef: item.file_id, download: action === "download" });
    else {
      const selection = { ...(fileSources.current.get(item) ?? selectionOf(meeting!, account.account_id, current.date, zone)), file_id: item.file_id };
      url = item.provenance === "approved_request" && vaultToken ? await CalendarInsightsService.approvedFileAction(action, selection, token, vaultToken) : await CalendarInsightsService.fileAction(action, selection, token);
    }
    const target = new URL(url);
    if (account.google_email) target.searchParams.set("authuser", account.google_email);
    return target.toString();
  }, [meeting, account, current.date, current.event.id, zone, privateOwner]);
  const open = useCallback((item: MeetingArtifact, action: "open" | "download") => {
    if (action === "download" && !item.can_download) return;
    if (!privateOwner && !meeting) return;
    const popup = window.open("about:blank", "_blank");
    if (!popup) return;
    popup.opener = null;
    void resolveLink(item, action).then(url => popup.location.replace(url)).catch(() => { popup.close(); setState(previous => ({ ...previous, error: "Google file access could not be checked." })); });
  }, [meeting, privateOwner, resolveLink]);

  const statusText = meeting ? requestStatusText(outcome, verified.size > 0, false) : null;
  const permissionNeeded = detail?.artifacts.some(item => item.state === "permission_required") || meeting?.file_state === "permission_required";
  const copyText = `Could you share the recording or notes for ${current.event.title} (${current.date}) with ${account.google_email || "my selected Google Calendar account"}?${buildInviteToOneUrl() ? ` If you'd like to review the request in One, join here: ${buildInviteToOneUrl()}` : ""}`;
  const mine = files.filter(item => item.kind === kind);
  const embeddable = !privateOwner ? Boolean(meeting) : Boolean(current.event.id);
  if (kind === "brief") {
    if (!files.length) return null;
    return <div className={styles.fileStack}>
      {here?.error ? <p role="status">{here.error}</p> : null}
      <ul className={styles.fileList}>{files.map(item =>
      <li key={item.kind + item.file_id}>
        <button type="button" className={styles.fileRow} onClick={() => open(item, "open")}>
          <FileText aria-hidden size={16} />
          <span className={styles.fileName}>{item.title || (item.kind === "notes" ? "Meeting notes" : "Recording")}</span>
          <ExternalLink aria-hidden size={14} />
        </button>
      </li>)}</ul>
    </div>;
  }
  return <div className={styles.fileStack} data-meeting-files data-kind={kind}>
    {!here?.done ? <p role="status" className={styles.empty}>Checking meeting files…</p> : null}
    {here?.error ? <p role="alert" className={styles.empty}>{here.error}</p> : null}
    {kind === "notes" && mine.length ? <details className={styles.source}><summary>Original notes</summary>
      <ul className={styles.fileList}>{mine.map(item => {
        const download = Boolean(item.can_download);
        const type = fileTypeLabel(item.mime_type);
        return <li key={item.file_id}><button type="button" className={styles.fileRow} aria-label={`${download ? "Download" : "Open"} ${item.title || "notes"}`} onClick={() => open(item, download ? "download" : "open")}>
          <span className={styles.fileIcon} aria-hidden="true"><FileText /></span>
          <span className={styles.fileName}><strong>{item.title || "Meeting notes"}</strong><small>{type}</small></span>
          {download ? <Download aria-hidden className={styles.fileAction} /> : <ExternalLink aria-hidden className={styles.fileAction} />}
        </button></li>;
      })}</ul></details> : null}
    {kind === "recording" ? mine.map(item => <RecordingPlayer key={item.file_id} item={item} title={current.event.title} date={current.date} start={eventInterval(current.event)?.start ?? null} zone={zone}
      accountEmail={account.google_email || null} canEmbed={embeddable} resolve={resolveLink} onOpen={() => open(item, "open")} />) : null}
    {here?.done && !here.error && !mine.length ? <p className={styles.empty} role="status" aria-label={`${kind} status`}>{fileStateCopy(kind, kind === "notes" ? notesState : recordingState, ended, { organizerEmail: current.event.organizer?.email ?? null, accountEmail: account.google_email || null })}</p> : null}
    {detail && !detail.complete && !mine.length && detail.discovery !== "checked" ? <p role="status" className={styles.empty}>{limitationText[detail.discovery] || "Some files could not be checked. Refresh later."}</p> : null}
    {permissionNeeded && onAllowMeetingFiles ? <SectionCard>
      <p className={styles.empty}>The selected Google account needs permission to check shared file names and metadata. File content stays in Google Drive.</p>
      <CalendarCompactAction onClick={() => { markCalendarMeetingOAuthReturn(userId, returnContext()); onAllowMeetingFiles(account.account_id, returnContext()); }}>Allow recording and notes access</CalendarCompactAction>
    </SectionCard> : null}
    {meeting && ended && !mine.length && offered.includes(kind) ? <CalendarRequestSection request={request} offered={offered} statusText={statusText} copyText={copyText}
      contextGuard={() => { const started = live.current; return () => live.current === started; }} onConnect={() => markCalendarMeetingOAuthReturn(userId, returnContext())} /> : null}
  </div>;
}

function fileTypeLabel(mime: string | undefined): string {
  if (mime === "application/pdf") return "PDF";
  if (mime === "application/vnd.google-apps.document") return "Google Doc";
  if (mime === "text/plain") return "Text";
  return "File";
}

/**
 * A Drive recording opens only as Google's own embedded player, and only for a file link that really is a
 * Drive file. Anything else is not framed; the Open recording action is the supported way in.
 */
export function recordingEmbedUrl(url: string, accountEmail: string | null): string | null {
  try {
    const link = new URL(url);
    if (link.protocol !== "https:" || link.hostname !== "drive.google.com") return null;
    const match = link.pathname.match(/^\/file\/d\/([^/]+)\/(?:view|preview)\/?$/);
    if (!match) return null;
    const frame = new URL(`https://drive.google.com/file/d/${match[1]}/preview`);
    if (accountEmail) frame.searchParams.set("authuser", accountEmail);
    return frame.toString();
  } catch { return null; }
}

/** The selected occurrence's real recording in Google's player, with the title and date it belongs to. */
function RecordingPlayer({ item, title, date, start, zone, accountEmail, canEmbed, resolve, onOpen }: {
  item: MeetingArtifact; title: string; date: string; start: number | null; zone: string; accountEmail: string | null; canEmbed: boolean;
  resolve: (item: MeetingArtifact, action: "open" | "download") => Promise<string>; onOpen: () => void;
}) {
  const [frame, setFrame] = useState<{ id: string; src: string | null } | null>(null);
  useEffect(() => {
    if (!canEmbed) return;
    let live = true;
    void resolve(item, "open").then(url => { if (live) setFrame({ id: item.file_id, src: recordingEmbedUrl(url, accountEmail) }); }).catch(() => { if (live) setFrame({ id: item.file_id, src: null }); });
    return () => { live = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.file_id, canEmbed, accountEmail]);
  const src = frame?.id === item.file_id ? frame.src : null;
  // "Wednesday 25 Nov 2026", the same on every engine (some put a comma after the weekday).
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "short", year: "numeric" }).formatToParts(new Date(`${date}T12:00:00Z`));
  const part = (type: string) => parts.find(item => item.type === type)?.value ?? "";
  const day = `${part("weekday")} ${part("day")} ${part("month")} ${part("year")}`;
  const time = start === null ? "" : ` · ${new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(new Date(start)).replace(" AM", " am").replace(" PM", " pm")}`;
  return <figure className={styles.player} data-recording-player>
    <figcaption><strong>{title}</strong><small>{day}{time}</small></figcaption>
    {src ? <iframe className={styles.playerFrame} src={src} title={`Recording of ${title}, ${day}`} allow="autoplay; fullscreen" allowFullScreen referrerPolicy="no-referrer" sandbox="allow-scripts allow-same-origin allow-presentation allow-popups" loading="lazy" />
      : <div className={styles.playerFrame} data-pending={frame ? "unavailable" : "loading"} role="status">{frame ? "Playback opens in Google." : "Loading the recording…"}</div>}
    <button type="button" className={styles.openRecording} onClick={onOpen}>Open recording<ExternalLink aria-hidden /></button>
  </figure>;
}

/**
 * Why a file is not offered, in the words of what is actually known. Never a claim it does not exist when
 * that is unknown. A recording the account cannot open is, in the usual case, one the organizer's
 * Workspace keeps to itself, and the copy says so only when the two addresses really are on different
 * organizations.
 */
export function fileStateCopy(kind: "notes" | "recording", state: string, ended: boolean, who?: { organizerEmail: string | null; accountEmail: string | null }): string {
  const noun = kind === "recording" ? "recording" : "notes";
  if (!ended) return `The ${noun} ${kind === "notes" ? "appear" : "appears"} after the meeting.`;
  if (state === "processing") return `Preparing the ${noun}.`;
  if (state === "access_required" || state === "resource_denied") {
    if (kind === "recording" && differentWorkspace(who?.organizerEmail, who?.accountEmail)) return "Only the organizer’s workspace can view this recording.";
    return `The ${noun} ${kind === "notes" ? "haven't" : "hasn't"} been shared with you.`;
  }
  if (state === "permission_required") return `Allow recording and notes access to check for the ${noun}.`;
  if (state === "not_generated") return kind === "recording" ? "This meeting was not recorded." : "No notes were generated for this meeting.";
  if (state === "temporarily_unavailable" || state === "unknown" || state === "unverified" || state === "attendee_discovery_limited" || state === "meet_discovery_denied") return `The ${noun} could not be checked right now.`;
  return kind === "recording" ? "No recording is available for this meeting." : "No notes are available for this meeting.";
}

const PERSONAL_MAIL = new Set(["gmail.com", "googlemail.com"]);
/** True only when both addresses are known, are on different domains, and the viewer is on a company domain. */
function differentWorkspace(organizer: string | null | undefined, account: string | null | undefined): boolean {
  const domain = (email: string | null | undefined) => String(email ?? "").split("@")[1]?.toLowerCase() ?? "";
  const theirs = domain(organizer), mine = domain(account);
  return Boolean(theirs && mine && theirs !== mine && !PERSONAL_MAIL.has(theirs));
}
