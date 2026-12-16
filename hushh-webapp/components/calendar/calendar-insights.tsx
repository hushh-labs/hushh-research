"use client";

import { isNetworkOnline } from "@/lib/runtime/network-status";
import { NativeCalendarLayer, calendarNativeDayControls, useNativeCalendarEnabled, type CalendarNativeSection, type CalendarNativeRow } from "./native-calendar-workspace";
import { shiftCalendarDate } from "./calendar-schedule-presentation";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Bar, BarChart, XAxis } from "recharts";
import { ChevronLeft, ChevronRight, FileText, CameraIcon as Video, ExternalLink, Search } from "@/components/icons";
import { SectionCard } from "@/lib/morphy-ux/ui/surface-primitives";
import { SegmentedTabs } from "@/lib/morphy-ux/ui/segmented-tabs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CHART_TOOLTIP_TRIGGER, ChartContainer, ChartTooltip, ChartTooltipContent } from "@/components/ui/chart";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { CalendarInsightsRequestError, CalendarInsightsService, safeMeetingProviderUrl, type CalendarInsights as Overview, type MeetingLibrary, type MeetingDetail, type Meeting, type MeetingArtifact, type MeetingSource, type MeetingRequestOutcome, type VerifiedMeetingSelection } from "@/lib/services/calendar-insights-service";
import type { GoogleCalendarAccount } from "@/lib/services/google-calendar-service";
import { CalendarDateNavigation } from "./calendar-date-navigation";
import { CalendarCompactAction } from "./calendar-compact-action";
import { CalendarFollowups } from "./calendar-followups";
import type { FollowupRequest } from "@/lib/services/calendar-followups-service";
import { coalescedInsightsRead, insightsResourceKey, insightsSnapshot, invalidateInsightsSnapshots, mergeLibrary, storeInsightsSnapshot } from "@/lib/calendar/calendar-insights-resource";
import { calendarRefreshKey } from "@/lib/calendar/calendar-refresh";
import { CacheService } from "@/lib/services/cache-service";
import { askedKinds, focusedStatus, limitationText, meetingTime, requestStatusText, selectionOf, visibleLimitation } from "./calendar-insights-presentation";
import { CalendarRequestSection } from "./calendar-request-section";
import { choiceKinds, useMeetingRequest } from "./use-meeting-request";
import { useAccessWatch } from "@/lib/calendar/use-access-watch";
import { useFeedRefresh } from "@/lib/calendar/use-feed-refresh";
import { buildInviteToOneUrl } from "@/lib/connect/invite-to-one";
import { markCalendarMeetingOAuthReturn, type CalendarMeetingReturnContext } from "@/lib/calendar/calendar-oauth-journey";
import presentationStyles from "./calendar-presentation.module.css";
import styles from "./calendar-insights.module.css";

const hours = (minutes: number) => String(Math.round(minutes / 6) / 10) + " hr";
const noVaultToken = () => null;
type SourcedArtifact = MeetingArtifact & { source?: MeetingSource };
function NotePreview({ item }: { item: MeetingArtifact }) {
  if (!item.text) return null;
  if (item.text_format !== "markdown") return <div className={styles.notes}>{item.text}</div>;
  return <div className={styles.notes}><ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml
    allowedElements={["p", "br", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "strong", "em", "blockquote", "code", "pre", "table", "thead", "tbody", "tr", "th", "td", "a"]}
    components={{ a: ({ children }) => <span>{children}</span> }}>{item.text}</ReactMarkdown></div>;
}

export function Artifact({ item, onOpen, onDownload }: { item: MeetingArtifact; onOpen: (item: MeetingArtifact) => void; onDownload: (item: MeetingArtifact) => void }) {
  if (item.state !== "available" || (item.kind !== "recording" && item.kind !== "notes")) return null;
  const link = safeMeetingProviderUrl(item.url);
  return <div className="space-y-2 border-b py-3 last:border-0">
    <strong className={`${styles.rowTitle} block break-words`}>{item.title || (item.kind === "recording" ? "Meeting recording" : "Meeting notes")}</strong>
    {item.provenance === "calendar_linked" ? <span className={styles.muted}>Linked from this Calendar event</span> : item.provenance === "approved_request" ? <span className={styles.muted}>Shared after the organizer approved your request</span> : null}
    <div className="flex flex-wrap items-center gap-3">
      {link ? <Button variant="ghost" size="compact" className={presentationStyles.utility} onClick={() => onOpen(item)}>Open<ExternalLink className="size-3" /></Button> : <span className={styles.muted}>Google did not provide an opening link.</span>}
      {item.can_download ? <Button variant="ghost" size="compact" className={presentationStyles.utility} onClick={() => onDownload(item)}>Download</Button> : <span className={styles.muted}>{item.download_reason === "app_permission" ? "Open in Google to use any download your account permits." : item.download_reason === "link_unavailable" ? "Google did not provide a download link." : "The file owner does not allow downloads."}</span>}
    </div>
    <NotePreview item={item} />
    {item.truncated ? <p className={styles.muted}>Preview shortened. Open or download the full note.</p> : null}
    {item.preview_state && !item.text ? <p className={styles.muted}>Preview unavailable. Open the source to read it.</p> : null}
  </div>;
}

export function CalendarInsights({ userId, account, today, zone, connectionRevision, refreshRevision = 0, refreshControl = "inline", webOnly = false, privateOwner = false, initialLibrary, getIdToken, getVaultOwnerToken = noVaultToken, onAllowMeetingFiles, onFollowupMailConnect, onReviewFollowupMeeting, followupRequestId, onFollowupIntentHandled, embedded, showFollowups, onClose }: {
  userId: string; account: GoogleCalendarAccount; today: string; zone: string; webOnly?: boolean; privateOwner?: boolean;
  connectionRevision?: number; refreshRevision?: number; refreshControl?: "inline" | "external"; initialLibrary?: CalendarMeetingReturnContext | null;
  getIdToken: () => Promise<string>; getVaultOwnerToken?: () => string | null; recoverVaultOwnerToken?: () => Promise<string | null>;
  onAllowMeetingFiles?: (accountId: string, context: CalendarMeetingReturnContext) => void;
  onFollowupMailConnect?: (accountId: string) => Promise<boolean>;
  onReviewFollowupMeeting?: (request: FollowupRequest, startAt: string, endAt: string, timeZone: string) => void;
  followupRequestId?: string | null;
  onFollowupIntentHandled?: () => void;
  embedded?: boolean;
  showFollowups?: boolean;
  onClose?: () => void;
}) {
  const nativeLayerEnabled = useNativeCalendarEnabled();
  const nativeEnabled = nativeLayerEnabled && !webOnly;
  const [nativePage, setNativePage] = useState({ key: "", page: 0 });
  const [view, setView] = useState<"overview" | "followups" | "library" | "meeting">(embedded && (followupRequestId || showFollowups) ? "followups" : initialLibrary || embedded ? "library" : "overview");
  const [day, setDay] = useState(initialLibrary?.day || today);
  const previousToday = useRef(today);
  useEffect(() => {
    if (day === previousToday.current) setDay(today);
    previousToday.current = today;
  }, [today, day]);
  const [query, setQuery] = useState(initialLibrary?.query || "");
  const [queryInput, setQueryInput] = useState(initialLibrary?.query || "");
  const [filter, setFilter] = useState<"all" | "recording" | "notes">(initialLibrary?.filter || "all");
  const [selected, setSelected] = useState<Meeting | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [overviewState, setOverviewState] = useState<{ key: string; value: Overview } | null>(null);
  const [libraryState, setLibraryState] = useState<{ key: string; value: MeetingLibrary } | null>(null);
  const [detailState, setDetailState] = useState<{ key: string; value: MeetingDetail & { artifacts: SourcedArtifact[] } } | null>(null);
  const [outcomesState, setOutcomesState] = useState<{ key: string; value: Record<string, MeetingRequestOutcome> } | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const [canRefresh, setCanRefresh] = useState(() => typeof document === "undefined" || (document.visibilityState !== "hidden" && isNetworkOnline()));
  const refreshBudget = useRef(5);
  const autoAdvance = useRef(0);
  const lastForeground = useRef(0);
  const lifetime = useRef<AbortController | null>(null);
  const action = useRef<{ controller: AbortController; popup: Window } | null>(null);
  const loadedPageCount = useRef(0);
  const refreshTarget = useRef(0);
  const refreshChecked = useRef(0);
  const refreshStage = useRef<MeetingLibrary | null>(null);
  const getToken = useRef(getIdToken); getToken.current = getIdToken;
  const epoch = snapshotVaultSessionEpoch();
  const owner = snapshotValidatedAuthSessionOwner();
  const context = [userId, account.account_id, account.grant_generation || "", account.provider_subject_sha256 || "", day, zone, epoch, owner?.generation || "", connectionRevision || 0].join(":");
  const overviewKey = insightsResourceKey(userId, ["overview", context]);
  const libraryKey = insightsResourceKey(userId, ["library", context, query, filter]);
  const searchPending = queryInput !== query;
  const overview = overviewState?.key === overviewKey ? overviewState.value : insightsSnapshot<Overview>(overviewKey);
  const library = searchPending ? null : libraryState?.key === libraryKey ? libraryState.value : insightsSnapshot<MeetingLibrary>(libraryKey);
  const actionContext = context + ":" + (selected?.occurrence_id || "");
  const detail = detailState?.key === actionContext ? detailState.value : null;
  const outcomes = outcomesState?.key === context ? outcomesState.value : {};
  const setDetail = useCallback((next: (MeetingDetail & { artifacts: SourcedArtifact[] }) | null | ((previous: (MeetingDetail & { artifacts: SourcedArtifact[] }) | null) => (MeetingDetail & { artifacts: SourcedArtifact[] }) | null)) =>
    setDetailState(previous => {
      const current = previous?.key === actionContext ? previous.value : null;
      const value = typeof next === "function" ? next(current) : next;
      return value ? { key: actionContext, value } : null;
    }), [actionContext]);
  const setOutcomes = useCallback((next: Record<string, MeetingRequestOutcome> | ((previous: Record<string, MeetingRequestOutcome>) => Record<string, MeetingRequestOutcome>)) =>
    setOutcomesState(previous => ({ key: context, value: typeof next === "function" ? next(previous?.key === context ? previous.value : {}) : next })), [context]);
  const libraryRef = useRef<MeetingLibrary | null>(library); libraryRef.current = library;
  const viewRef = useRef(view); viewRef.current = view;
  const requestKey = [context, view, query, filter, cursor || "", selected?.id || "", revision].join("|");
  const current = useRef(requestKey); current.current = requestKey;
  const currentActionContext = useRef(actionContext); currentActionContext.current = actionContext;
  useEffect(() => {
    if (!searchPending) return;
    const timer = window.setTimeout(() => {
      setQuery(queryInput);
      setCursor(null);
      loadedPageCount.current = 0;
      refreshTarget.current = 0;
      autoAdvance.current = 0;
    }, 250);
    return () => window.clearTimeout(timer);
  }, [queryInput, searchPending]);
  useEffect(() => () => { action.current?.controller.abort(); action.current?.popup.close(); action.current = null; }, [actionContext]);
  const entryRef = useRef<HTMLButtonElement>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const lastSelectedId = useRef<string | null>(null);

  const refresh = useCallback(() => {
    if (document.visibilityState === "hidden" || !isNetworkOnline()) return;
    lifetime.current?.abort();
    refreshTarget.current = viewRef.current === "library" && libraryRef.current ? Math.max(1, loadedPageCount.current) : 0;
    refreshChecked.current = 0;
    refreshStage.current = null;
    setCursor(null);
    setRevision(value => value + 1);
  }, []);
  const previousRefreshRevision = useRef(refreshRevision);
  useEffect(() => {
    if (previousRefreshRevision.current === refreshRevision) return;
    previousRefreshRevision.current = refreshRevision;
    refreshBudget.current = 5;
    autoAdvance.current = 0;
    refresh();
  }, [refreshRevision, refresh]);
  useEffect(() => {
    const resume = () => {
      const active = document.visibilityState !== "hidden" && isNetworkOnline();
      setCanRefresh(active);
      if (!active) { lifetime.current?.abort(); setLoading(false); return; }
      if (Date.now() - lastForeground.current < 1000) return;
      lastForeground.current = Date.now(); refreshBudget.current = 5; refresh();
    };
    window.addEventListener("focus", resume);
    window.addEventListener("online", resume);
    window.addEventListener("offline", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", resume);
      window.removeEventListener("offline", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [refresh]);
  useEffect(() => {
    if (!canRefresh || loading || error || view === "overview" || refreshBudget.current <= 0) return;
    const timer = window.setTimeout(() => { refreshBudget.current -= 1; refresh(); }, 60_000);
    return () => window.clearTimeout(timer);
  }, [canRefresh, loading, error, view, revision, refresh]);
  useFeedRefresh(refresh, viewRef, refreshBudget);
  useEffect(() => CacheService.getInstance().subscribe(event => {
    if (event.type === "set" && event.key === calendarRefreshKey(userId)) refresh();
  }), [userId, refresh]);

  const back = useCallback(() => {
    if (view === "overview") return false;
    setError("");
    if (view === "meeting") {
      setView("library"); setSelected(null);
      requestAnimationFrame(() => rowRefs.current.get(lastSelectedId.current || "")?.focus());
    } else if (embedded) {
      onClose?.();
    } else {
      setView("overview");
      if (view === "library") requestAnimationFrame(() => entryRef.current?.focus());
    }
    return true;
  }, [view, embedded, onClose]);
  useBackLayer("/one/calendar", view === "meeting" ? 2 : view === "library" || view === "followups" ? 1 : 0, back);

  useEffect(() => {
    if (!canRefresh || view === "followups") return;
    const controller = new AbortController();
    lifetime.current = controller;
    const requestOwner = snapshotValidatedAuthSessionOwner();
    const valid = () => !controller.signal.aborted && current.current === requestKey &&
      isVaultSessionEpochCurrent(epoch) && (!requestOwner || isValidatedAuthSessionOwnerCurrent(requestOwner));
    setLoading(true); setError("");
    const load = async () => {
      try {
        const idToken = await getToken.current();
        if (!valid()) return;
        if (view === "overview") {
          const value = await coalescedInsightsRead(overviewKey, controller.signal, signal =>
            privateOwner ? CalendarInsightsService.privateOverview({ date: day, time_zone: zone, account_id: account.account_id }, signal)
              : CalendarInsightsService.read<Overview>("insights", { date: day, time_zone: zone, account_id: account.account_id }, idToken, signal));
          if (valid()) {
            setOverviewState({ key: overviewKey, value });
            storeInsightsSnapshot(overviewKey, value);
          }
        } else if (view === "library") {
          const value = await coalescedInsightsRead(libraryKey + ":" + (cursor || "first"), controller.signal, signal =>
            CalendarInsightsService.read<MeetingLibrary>("meetings",
              { date: day, time_zone: zone, account_id: account.account_id, cursor, query, kind: filter },
              idToken, signal));
          if (!valid()) return;
          if (value.date !== day || value.time_zone !== zone || value.account_id !== account.account_id) {
            throw new Error("Meeting page changed. Refresh this day.");
          }
          if (refreshTarget.current) {
            refreshStage.current = mergeLibrary(refreshStage.current, value);
            refreshChecked.current += 1;
            if (value.next_cursor && refreshChecked.current < refreshTarget.current) {
              setCursor(value.next_cursor);
              return;
            }
            setLibraryState({ key: libraryKey, value: refreshStage.current });
            storeInsightsSnapshot(libraryKey, refreshStage.current);
            loadedPageCount.current = refreshChecked.current;
            refreshTarget.current = 0;
            refreshStage.current = null;
          } else {
            const next = cursor && libraryRef.current ? mergeLibrary(libraryRef.current, value) : value;
            setLibraryState({ key: libraryKey, value: next });
            storeInsightsSnapshot(libraryKey, next);
            loadedPageCount.current = cursor ? loadedPageCount.current + 1 : 1;
          }
          if (value.next_cursor && !value.meetings.length && autoAdvance.current < 4) {
            autoAdvance.current += 1;
            setCursor(value.next_cursor);
          }
          const vaultToken = getVaultOwnerToken();
          if (vaultToken && value.meetings.length) {
            const selections = value.meetings.map(meeting => selectionOf(meeting, account.account_id, day, zone));
            try {
              const replacements: MeetingRequestOutcome[] = [];
              for (let index = 0; index < selections.length; index += 20) {
                const page = await CalendarInsightsService.requestStatuses(selections.slice(index, index + 20), idToken, vaultToken, controller.signal);
                if (!valid()) return;
                replacements.push(...page);
              }
              setOutcomes(previous => ({ ...previous, ...Object.fromEntries(replacements.map(item => [item.occurrence_id, item] as const)) }));
            } catch {
              if (valid()) setOutcomes(previous => ({ ...previous, ...Object.fromEntries(selections.map(item => [item.occurrence_id, {
                occurrence_id: item.occurrence_id, status: "unverified" as const, requests: [], artifacts: [],
              }] as const)) }));
            }
          } else if (value.meetings.length) {
            setOutcomes(previous => {
              const next = { ...previous };
              for (const meeting of value.meetings) delete next[meeting.occurrence_id];
              return next;
            });
          }
        } else if (selected) {
          const sources = selected.sources.length ? selected.sources : [{ calendar_id: selected.calendar_id, event_id: selected.id }];
          const details: (MeetingDetail & { source: MeetingSource })[] = [];
          let failedSource = false;
          for (const source of sources.slice(0, 12)) {
            const selection: VerifiedMeetingSelection = {
              account_id: account.account_id, ...source,
              occurrence_id: selected.occurrence_id, expected_grant: selected.grant_id, date: day, time_zone: zone,
            };
            let value: MeetingDetail;
            try {
              const vaultToken = getVaultOwnerToken();
              value = vaultToken
                ? await CalendarInsightsService.approvedDetail(selection, idToken, vaultToken, controller.signal)
                : await CalendarInsightsService.read<MeetingDetail>("meetings/detail", selection, idToken, controller.signal);
            } catch (failure) {
              if (failure instanceof CalendarInsightsRequestError && [401, 403, 409].includes(failure.status)) throw failure;
              failedSource = true;
              continue;
            }
            if (!valid()) return;
            details.push({ ...value, source });
          }
          const files = new Map<string, SourcedArtifact>();
          for (const item of details.flatMap(value => value.artifacts.map(artifact => ({ ...artifact, source: value.source })))) {
            const key = `${item.kind}:${item.file_id}`;
            if (!files.has(key) || (files.get(key)?.state !== "available" && item.state === "available")) files.set(key, item);
          }
          const first = details[0];
          if (!first && failedSource) throw new Error("Meeting files could not be checked. Try again.");
          if (valid() && first) setDetail({ ...first, artifacts: [...files.values()],
            complete: !failedSource && sources.length <= 12 && details.every(value => value.complete),
            discovery: details.find(value => !value.complete)?.discovery || (failedSource || sources.length > 12 ? "files_incomplete" : first.discovery),
          });
          // The status line and the quick follow-up read the request outcome, so a
          // meeting opened from the library refreshes it as well as its files.
          const statusToken = getVaultOwnerToken();
          // A failed read keeps the last known status; the files above were verified on their own.
          const [fresh] = valid() && statusToken ? await CalendarInsightsService.requestStatuses(
            [selectionOf(selected, account.account_id, day, zone)], idToken, statusToken, controller.signal).catch(() => []) : [];
          if (valid() && fresh) setOutcomes(previous => ({ ...previous, [fresh.occurrence_id]: fresh }));
        }
      } catch (failure) {
        if (valid()) {
          setError(failure instanceof Error ? failure.message : "Calendar could not be checked.");
          if (view === "overview" && failure instanceof CalendarInsightsRequestError && [401, 403, 409].includes(failure.status)) {
            setOverviewState(null);
            CacheService.getInstance().invalidate(overviewKey);
          }
          if (failure instanceof CalendarInsightsRequestError && [401, 403, 409].includes(failure.status)) {
            if (view === "library") setLibraryState(null);
            if (view === "meeting") setDetail(null);
            setOutcomesState(null);
            invalidateInsightsSnapshots(userId);
          }
        }
      } finally {
        if (valid()) setLoading(false);
      }
    };
    void load();
    return () => controller.abort();
  }, [requestKey, canRefresh, view, selected, day, zone, account.account_id, cursor, query, filter, epoch, libraryKey, overviewKey, getVaultOwnerToken, setDetail, setOutcomes, userId, privateOwner]);

  const changeDay = (next: string) => {
    setDay(next); setSelected(null); setDetail(null); setCursor(null);
    loadedPageCount.current = 0; refreshTarget.current = 0;
    setLibraryState(null); setError(""); autoAdvance.current = 0;
  };
  const changeQuery = (next: string) => { setQueryInput(next.slice(0, 120)); setError(""); };
  const changeFilter = (next: string) => {
    setFilter(next as typeof filter); setCursor(null); setError(""); loadedPageCount.current = 0; refreshTarget.current = 0; autoAdvance.current = 0;
  };
  const fileAction = (item: SourcedArtifact, kind: "open" | "download") => {
    if (!selected || (kind === "download" && !item.can_download)) return;
    const popup = window.open("about:blank", "_blank");
    if (!popup) { setError("Allow this Google file window and try again."); return; }
    popup.opener = null;
    action.current?.controller.abort(); action.current?.popup.close();
    const controller = new AbortController(); action.current = { controller, popup };
    const startedContext = actionContext;
    const selection: VerifiedMeetingSelection & { file_id: string } = {
      account_id: account.account_id, calendar_id: item.source?.calendar_id || selected.calendar_id, event_id: item.source?.event_id || selected.id,
      occurrence_id: selected.occurrence_id, expected_grant: selected.grant_id, date: day, time_zone: zone, file_id: item.file_id,
    };
    void getToken.current().then(token => {
      const vaultToken = getVaultOwnerToken();
      if (item.provenance === "approved_request") {
        if (!vaultToken) throw new Error("Unlock your vault to verify this shared file.");
        return CalendarInsightsService.approvedFileAction(kind, selection, token, vaultToken, controller.signal);
      }
      return CalendarInsightsService.fileAction(kind, selection, token, controller.signal);
    })
      .then(url => {
        if (controller.signal.aborted || currentActionContext.current !== startedContext || popup.closed) { popup.close(); return; }
        const target = new URL(url);
        if (account.google_email) target.searchParams.set("authuser", account.google_email);
        popup.location.replace(target.toString());
        action.current = null;
      })
      .catch(failure => {
        popup.close();
        if (controller.signal.aborted || currentActionContext.current !== startedContext) return;
        setDetail(previous => previous ? { ...previous, artifacts: previous.artifacts.map(file =>
          file.file_id === item.file_id ? { ...file, state: "unavailable" } : file) } : previous);
        setError(failure instanceof Error ? failure.message : "Google file access could not be checked.");
        if (failure instanceof CalendarInsightsRequestError && [401, 403, 409].includes(failure.status)) {
          invalidateInsightsSnapshots(userId);
          setLibraryState(null);
        }
      });
  };
  const visibleArtifacts = (detail?.artifacts || []).filter(item =>
    item.state === "available" && (item.kind === "recording" || item.kind === "notes") &&
    (filter === "all" || item.kind === filter));
  const withVerifiedRequest = (meeting: Meeting): Meeting => {
    const verified = outcomes[meeting.occurrence_id]?.artifacts.filter(item => item.state === "available").map(item => item.kind) || [];
    if (!verified.length) return meeting;
    const kinds = Array.from(new Set([...meeting.artifact_kinds, ...verified]));
    return { ...meeting, artifact_kinds: kinds, file_state: "available", availability: { ...meeting.availability,
      ...Object.fromEntries(verified.map(kind => [kind, "available"])) } };
  };
  const displayedMeetings = library?.meetings.map(withVerifiedRequest) || [];
  const availableMeetings = displayedMeetings.filter(meeting => meeting.artifact_kinds.length > 0);
  const unavailableMeetings = displayedMeetings.filter(meeting => meeting.artifact_kinds.length === 0);
  const selectedDisplayed = selected ? withVerifiedRequest(selected) : null;
  const requestOutcome = selected ? outcomes[selected.occurrence_id] : null;
  const accessExhausted = useAccessWatch({ meetings: displayedMeetings, outcomes, revision, refresh,
    active: canRefresh && !loading && view !== "overview" });
  // Per type, the opened meeting's own live check decides. A library row is a snapshot from
  // when the list was scanned, so a type it lists can have lost access since (revoked, moved,
  // unshared); once this meeting's files have been verified only that check counts, and the
  // snapshot merely stands in while it runs, so Ask does not flash on and off. Files a
  // request made available are verified by the same selected account, so they always count.
  const liveKinds = detail?.artifacts.filter(item => item.state === "available")
    .map(item => item.kind === "recording" ? "recording" : "notes");
  const requestVerified = (selected && outcomes[selected.occurrence_id]?.artifacts || [])
    .filter(item => item.state === "available").map(item => item.kind);
  const verifiedKinds = new Set<string>([...(liveKinds ?? selected?.artifact_kinds ?? []), ...requestVerified]);
  const missingKinds = (["recording", "notes"] as const).filter(kind => !verifiedKinds.has(kind));
  const requestStatus = (meeting: Meeting, hasFiles = meeting.artifact_kinds.length > 0) =>
    requestStatusText(outcomes[meeting.occurrence_id], hasFiles, accessExhausted);
  // Only what is still outstanding can be asked for: not verified, not already
  // asked for, and not already answered by the organizer.
  const asked = askedKinds(requestOutcome || undefined);
  const offeredKinds = missingKinds.filter(kind => !asked.includes(kind));
  const requestSectionShown = view === "meeting" && Boolean(selected) && missingKinds.length > 0 &&
    (offeredKinds.length > 0 || requestStatus(selectedDisplayed || selected!, verifiedKinds.size > 0) !== null);
  const request = useMeetingRequest({
    selection: selected ? { account_id: account.account_id, calendar_id: selected.calendar_id, event_id: selected.id,
      occurrence_id: selected.occurrence_id, expected_grant: selected.grant_id, date: day, time_zone: zone } : null,
    contextKey: actionContext, getIdToken: () => getToken.current(), getVaultOwnerToken,
    // Keep every request for the meeting: a later ask for the other type must not hide the first.
    onSent: (occurrenceId, sent) => setOutcomes(previous => ({ ...previous, [occurrenceId]: {
      occurrence_id: occurrenceId,
      requests: [...(previous[occurrenceId]?.requests || []).filter(item => item.requestId !== sent.requestId), sent],
      artifacts: previous[occurrenceId]?.artifacts || [] } })),
  });
  // The meeting, account, day and chosen files to come back to after Connect or Google.
  const returnContext = (): CalendarMeetingReturnContext => ({ accountId: account.account_id, day, timeZone: zone, filter, query,
    ...(view === "meeting" && selected ? { occurrenceId: selected.occurrence_id, ...(request.choice ? { requestedTypes: choiceKinds(request.choice) } : {}) } : {}) });
  const restoreChoice = request.restore;
  const pendingReturn = useRef(initialLibrary?.occurrenceId ? { occurrenceId: initialLibrary.occurrenceId, types: initialLibrary.requestedTypes || [], pages: 0 } : null);
  useEffect(() => {
    const target = pendingReturn.current;
    if (!target || !library) return;
    const meeting = library.meetings.find(item => item.occurrence_id === target.occurrenceId);
    if (!meeting && library.next_cursor && target.pages++ < 8) { setCursor(library.next_cursor); return; }
    pendingReturn.current = null;
    if (!meeting) return;
    restoreChoice(meeting.occurrence_id, target.types);
    lastSelectedId.current = meeting.occurrence_id; setSelected(meeting); setDetail(null); setView("meeting");
  }, [library, restoreChoice, setDetail]);
  const contextGuard = () => { const started = currentActionContext.current; return () => currentActionContext.current === started; };
  const copyRequestText = selected ? `Could you share the ${choiceKinds(request.choice).join(" and ") || "recording or notes"} for ${selected.title} (${day}) with ${account.google_email || "my selected Google Calendar account"}?${buildInviteToOneUrl() ? ` If you'd like to review the request in One, join here: ${buildInviteToOneUrl()}` : ""}` : "";
  const meetingRow = (meeting: Meeting) => <button className={styles.row} type="button" key={meeting.occurrence_id}
    ref={node => { if (node) rowRefs.current.set(meeting.occurrence_id, node); else rowRefs.current.delete(meeting.occurrence_id); }}
    onClick={() => { lastSelectedId.current = meeting.occurrence_id; setSelected(meeting); setDetail(null); setView("meeting"); }}>
    <span className={styles.icon}><FileText className="size-5" /></span>
    <span className={styles.copy}>
      <strong>{meeting.title}</strong>
      <span className={styles.muted}>{meetingTime(meeting, zone)} · Organizer: {meeting.organizer?.displayName || meeting.organizer?.email || "Unavailable"}</span>
      <span className={styles.tags}>
        {meeting.artifact_kinds.map(kind => <span key={kind} className={styles.tag}>{kind === "recording" ? "Recording" : "Notes"}</span>)}
      </span>
      <span className={styles.muted}>{requestStatus(meeting) || focusedStatus(meeting, filter)}</span>
    </span><ChevronRight className="size-4" />
  </button>;
  const errorCard = error ? <SectionCard><p role="alert" className={styles.muted}>{error}</p><CalendarCompactAction onClick={refresh}>Try again</CalendarCompactAction></SectionCard> : null;

  const renderPresentation = (followups: ReactNode, followupSection?: CalendarNativeSection, followupCovered = false) => {
  const content = <div className={styles.insights} data-one-type-scale="16-14-12" data-connect-type-scale="page" data-view={view} aria-busy={loading}>
    {refreshControl === "inline" ? <div className="flex justify-end"><Button variant="ghost" size="compact" className={presentationStyles.utility}
      disabled={loading || !canRefresh} onClick={() => { refreshBudget.current = 5; autoAdvance.current = 0; refresh(); }}>Refresh</Button></div> : null}
    {!canRefresh ? <p role="status" className={styles.muted}>Updates paused while this page is hidden or offline.</p> : null}
    {view !== "overview" ? <div className={styles.breadcrumb}><Button variant="ghost" size="icon-touch"
      aria-label={view === "meeting" ? "Back to recordings and notes" : "Back to Insights"} onClick={back}>
      <ChevronLeft className="size-4" /></Button>Insights / {view === "meeting" ? "Recordings & Notes" : view === "followups" ? "Follow-ups" : "Meeting library"}</div> : null}
    {followups}
    {view === "overview" ? <>
      {loading && !overview ? <p role="status" className={styles.muted}>Checking Insights…</p> : null}
      {errorCard}
      {webOnly ? <h2 className={styles.heading}>{account.google_email}</h2> : null}
      <SectionCard title="Executive snapshot" description="This week · scheduled time, not attendance statistics">
        {overview ? <><div className={styles.metrics}><div><strong>{overview.meeting_count}</strong><span>Scheduled events</span></div><div><strong>{hours(overview.meeting_minutes)}</strong><span>Scheduled time</span></div><div><strong>{hours(overview.recurring.reduce((sum, row) => sum + row.minutes, 0))}</strong><span>Recurring time</span></div></div>{!overview.complete ? <p className={styles.muted}>Partial calendar coverage. Totals include only loaded events.</p> : null}</> : null}
      </SectionCard>
      {overview ? <SectionCard title="Your week at a glance">
        {overview ? <ChartContainer className={`${styles.chart} h-40 w-full`} config={{ minutes: { label: "Scheduled minutes", color: "var(--app-accent)" } }}><BarChart accessibilityLayer data={overview.days}><XAxis dataKey="date" tickFormatter={value => new Date(String(value) + "T12:00:00").toLocaleDateString(undefined, { weekday: "short" })} tickLine={false} axisLine={false} /><ChartTooltip trigger={CHART_TOOLTIP_TRIGGER} content={<ChartTooltipContent className={styles.chartTooltip} labelClassName={styles.rowTitle} />} /><Bar dataKey="minutes" fill="var(--color-minutes)" radius={[4, 4, 0, 0]} isAnimationActive={false} /></BarChart></ChartContainer> : null}
      </SectionCard> : null}
      <SectionCard title="Schedule risks"><p>{overview ? String(overview.overlaps) + " overlapping pairs · " + String(overview.back_to_back) + " back-to-back pairs" : "Schedule risks have not been checked."}</p><p className={styles.muted}>Based on scheduled, timed events in calendars you can read.</p></SectionCard>
      <SectionCard title="Recurring commitments">{overview?.recurring.length ? overview.recurring.map((row, index) => <div className={styles.row} key={index}><span className={`${styles.copy} ${styles.rowTitle}`}>{row.title}</span><span className={styles.muted}>{hours(row.minutes)}/week</span></div>) : <p className={styles.muted}>No recurring commitments in the loaded events.</p>}</SectionCard>
      {!privateOwner ? <button ref={entryRef} type="button" className={styles.entry} onClick={() => { autoAdvance.current = 0; setCursor(null); setView("library"); }}><span className={styles.icon}><Video className="size-5" /></span><span className={styles.copy}><strong>Recordings &amp; Notes</strong><span className={styles.muted}>Find recordings and notes by meeting day</span></span><ChevronRight className="size-4" /></button> : null}
    </> : view === "followups" ? null : view === "library" ? <>
      <div><h2 className={styles.heading}>Recordings &amp; Notes</h2><p className={styles.muted}>Every timed meeting on this day, with file access checked separately.</p></div>
      <CalendarDateNavigation date={day} today={today} onChange={changeDay} label="Recording and notes date" />
      <label className="relative"><Search aria-hidden className="absolute left-3 top-3 size-4 text-muted-foreground" /><Input className="pl-10" type="search" aria-label="Search meetings on this day" placeholder="Search meetings on this day" maxLength={120} value={queryInput} onChange={event => changeQuery(event.target.value)} /></label>
      <SegmentedTabs variant="filter" ariaLabel="Recording and notes filters" value={filter} onValueChange={changeFilter} options={[{ value: "all", label: "All" }, { value: "recording", label: "Recordings" }, { value: "notes", label: "Notes" }]} />
      {filter !== "all" ? <p className={styles.muted}>All meetings remain listed. The {filter === "recording" ? "recording" : "notes"} filter focuses the file detail.</p> : null}
      {searchPending ? <p role="status" className={styles.muted}>Searching meetings…</p> : !library && !error && canRefresh ? <p role="status" className={styles.muted}>Checking meetings…</p> : null}
      {loading && library ? <p role="status" className={styles.muted}>Checking for updates…</p> : null}
      {errorCard}
      {visibleLimitation(library?.limitations) ? <div role="status" className={styles.muted}><p>{visibleLimitation(library?.limitations)}</p>{library?.meeting_file_access === "missing" && onAllowMeetingFiles ? <CalendarCompactAction onClick={() => onAllowMeetingFiles(account.account_id, returnContext())}>Allow recording and notes access</CalendarCompactAction> : null}</div> : library && !library.limitations.length && !library.complete && !library.next_cursor ? <p role="status" className={styles.muted}>This check is incomplete. Refresh to try again.</p> : null}
      {library ? <p role="status" className={styles.muted}>
        {query ? "Search results: " : ""}{library.meetings.length} meetings loaded · {availableMeetings.length} Available · {unavailableMeetings.length} Not available yet.
        {query ? " Clear search to see all meetings." : null}
        {!library.calendar_complete ? " Calendar coverage is incomplete; totals reflect loaded meetings only." : null}
      </p> : null}
      {availableMeetings.length ? <SectionCard title={`Available (${availableMeetings.length})`}>{availableMeetings.map(meetingRow)}</SectionCard> : null}
      {unavailableMeetings.length ? <SectionCard title={`Not available yet (${unavailableMeetings.length})`}>{unavailableMeetings.map(meetingRow)}</SectionCard> : null}
      {library?.calendar_complete && !library.meetings.length && !loading && !error ? <SectionCard><p className={styles.muted}>{query ? "No matching meetings for this day. Clear search to see all meetings." : "No timed meetings for this day."}</p></SectionCard> : null}
      {library?.next_cursor ? <CalendarCompactAction disabled={loading} onClick={() => setCursor(library.next_cursor)}>Continue checking this day</CalendarCompactAction> : null}
      {library?.next_cursor ? <p className={styles.muted}>More Calendar pages remain. Continue this day for complete totals.</p> : null}
    </> : <>
      <h2 className={styles.heading}>{detail?.event?.title || selected?.title}</h2>
      {!detail && !error && canRefresh ? <p role="status" className={styles.muted}>Checking meeting files…</p> : null}
      {errorCard}
      {detail && !detail.complete ? <p role="status" className={styles.muted}>{limitationText[detail.discovery] || "Some files could not be checked. Refresh later."}</p> : null}
      {!visibleArtifacts.length && selectedDisplayed && !requestSectionShown ? <SectionCard><p className={styles.muted}>{requestStatus(selectedDisplayed, verifiedKinds.size > 0) || focusedStatus(selectedDisplayed, filter)}</p></SectionCard> : null}
      {detail ? <div className={styles.details}>{visibleArtifacts.some(item => item.kind === "recording") ? <SectionCard title="Recordings">{visibleArtifacts.filter(item => item.kind === "recording").map(item => <Artifact key={item.file_id} item={item} onOpen={file => fileAction(file, "open")} onDownload={file => fileAction(file, "download")} />)}</SectionCard> : null}
        {visibleArtifacts.some(item => item.kind === "notes") ? <SectionCard title="Meeting notes">{visibleArtifacts.filter(item => item.kind === "notes").map(item => <Artifact key={item.file_id} item={item} onOpen={file => fileAction(file, "open")} onDownload={file => fileAction(file, "download")} />)}</SectionCard> : null}</div> : null}
      {requestOutcome?.requests.length && !requestSectionShown ? <p role="status" className={styles.muted}>{requestStatus(selectedDisplayed || selected!, verifiedKinds.size > 0) || "Only files verified for the selected Google account appear above."}</p> : null}
      {(requestOutcome?.artifacts.some(item => item.state === "permission_required") ||
        detail?.artifacts.some(item => item.state === "permission_required")) && onAllowMeetingFiles ?
        <SectionCard><p className={styles.muted}>The selected Google account needs permission to check shared file names and metadata. File content stays in Google Drive.</p>
          <CalendarCompactAction onClick={() => onAllowMeetingFiles(account.account_id, returnContext())}>Allow recording and notes access</CalendarCompactAction>
        </SectionCard> : null}
      {requestSectionShown && selected ? <CalendarRequestSection request={request} offered={offeredKinds}
        statusText={requestStatus(selectedDisplayed || selected, verifiedKinds.size > 0)} copyText={copyRequestText} contextGuard={contextGuard}
        onConnect={() => markCalendarMeetingOAuthReturn(userId, returnContext())} /> : null}
    </>}
  </div>;
  if (!nativeEnabled) return content;
  const sections: CalendarNativeSection[] = [];
  if (refreshControl === "inline") sections.push({ key: "insights-refresh", rows: [{ key: "refresh-insights", label: "Refresh", enabled: !loading && canRefresh, run: () => { refreshBudget.current = 5; autoAdvance.current = 0; refresh(); } }] });
  if (!canRefresh) sections.push({ key: "paused", rows: [{ key: "paused", label: "Updates paused while this page is hidden or offline." }] });
  if (error) sections.push({ key: "insights-error", rows: [{ key: "error", label: error }, { key: "retry", label: "Try again", run: refresh }] });
  if (canRefresh && loading && view !== "followups" && (view === "overview" ? !overview : view === "library" ? !library : !detail)) sections.push({ key: "insights-loading", rows: [{ key: "loading", label: "Insights loading", pending: true }] });
  const pageRows = (key: string, title: string, rows: CalendarNativeRow[]) => {
    const page = nativePage.key === key ? Math.min(nativePage.page, Math.max(0, Math.ceil(rows.length / 20) - 1)) : 0;
    const visible = rows.slice(page * 20, (page + 1) * 20);
    if (page > 0) visible.push({ key: `${key}:previous`, label: "Previous entries", run: () => setNativePage({ key, page: page - 1 }) });
    if ((page + 1) * 20 < rows.length) visible.push({ key: `${key}:next`, label: "More entries", run: () => setNativePage({ key, page: page + 1 }) });
    if (visible.length) sections.push({ key, title, rows: visible });
  };
  if (view === "overview") {
    if (followupSection?.rows.length) sections.push(followupSection);
    sections.push({ key: "snapshot", title: "Executive snapshot · This week", layout: "metrics", rows: [
      { key: "scheduled", label: overview ? String(overview.meeting_count) : "—", detail: "Scheduled events", pending: !overview && !error },
      { key: "time", label: overview ? hours(overview.meeting_minutes) : "—", detail: "Scheduled time", pending: !overview && !error },
      { key: "recurring-time", label: overview ? hours(overview.recurring.reduce((sum, row) => sum + row.minutes, 0)) : "—", detail: "Recurring time", pending: !overview && !error },
    ] });
    sections.push({ key: "snapshot-scope", rows: [{ key: "snapshot-scope", label: "Scheduled time, not attendance statistics",
      detail: overview && !overview.complete ? "Partial calendar coverage. Totals include only loaded events." : undefined }] });
    sections.push({ key: "risks", title: "Schedule risks", rows: [{ key: "risks", label: overview ? `${overview.overlaps} overlapping pairs · ${overview.back_to_back} back-to-back pairs` : "Schedule risks have not been checked.", detail: "Based on scheduled, timed events in calendars you can read." }] });
    pageRows("recurring", "Recurring commitments", overview?.recurring.length ? overview.recurring.map((row, index) => ({ key: `recurring:${index}`, label: row.title, detail: `${hours(row.minutes)}/week` })) : [{ key: "no-recurring", label: "No recurring commitments in the loaded events." }]);
    sections.push({ key: "library-entry", rows: [{ key: "recordings-notes", label: "Recordings & Notes", detail: "Find recordings and notes by meeting day", run: () => { autoAdvance.current = 0; setCursor(null); setView("library"); } }] });
    pageRows("focus", "Focus opportunities", overview?.focus.length ? overview.focus.map((window, index) => ({ key: `focus:${index}`, label: `${new Date(window.start_at).toLocaleString(undefined, { timeZone: zone, weekday: "short", hour: "numeric", minute: "2-digit" })}–${new Date(window.end_at).toLocaleTimeString(undefined, { timeZone: zone, hour: "numeric", minute: "2-digit" })}`, detail: "Weekdays, 9 AM–5 PM · at least one hour" })) : [{ key: "no-focus", label: "No verified focus windows to show." }]);
  } else if (view === "library") {
    sections.push({ key: "library-navigation", rows: [{ key: "back-insights", label: "Back to Insights", run: back }] },
      calendarNativeDayControls({ previous: () => changeDay(shiftCalendarDate(day, -1)), today: () => changeDay(today), next: () => changeDay(shiftCalendarDate(day, 1)) }),
      { key: "library-filters", rows: [{ key: "library-filter", label: "Recording and notes filters", choiceStyle: "segmented", choices: (["all", "recording", "notes"] as const).map(value => ({
        key: value, label: value === "all" ? "All" : value === "recording" ? "Recordings" : "Notes", selected: filter === value, run: () => changeFilter(value),
      })) }] });
    const statusRows: CalendarNativeRow[] = [{ key: "library-scope", label: "Every timed meeting on this day, with file access checked separately." }];
    if (library) statusRows.push({ key: "library-count", label: `${query ? "Search results: " : ""}${library.meetings.length} meetings loaded · ${availableMeetings.length} Available · ${unavailableMeetings.length} Not available yet.`, detail: !library.calendar_complete ? "Calendar coverage is incomplete; totals reflect loaded meetings only." : undefined });
    if (loading && library) statusRows.push({ key: "checking", label: "Checking for updates…", pending: true });
    if (filter !== "all") statusRows.push({ key: "filter-detail", label: `All meetings remain listed. The ${filter === "recording" ? "recording" : "notes"} filter focuses the file detail.` });
    if (library?.limitations.length) statusRows.push({ key: "limitations", label: limitationText[library.limitations[0] || ""] || "Some meeting files could not be checked." });
    else if (library && !library.complete && !library.next_cursor) statusRows.push({ key: "incomplete", label: "This check is incomplete. Refresh to try again." });
    if (library?.meeting_file_access === "missing" && onAllowMeetingFiles) statusRows.push({ key: "allow-files", label: "Allow recording and notes access", web: true, run: () => onAllowMeetingFiles(account.account_id, { accountId: account.account_id, day, timeZone: zone, filter, query }) });
    if (library?.calendar_complete && !library.meetings.length && !loading && !error) statusRows.push({ key: "library-empty", label: query ? "No matching meetings for this day. Clear search to see all meetings." : "No timed meetings for this day." });
    sections.push({ key: "library-status", rows: statusRows });
    for (const [group, label, meetings] of [["available", "Available", availableMeetings], ["unavailable", "Not available yet", unavailableMeetings]] as const)
      pageRows(`${group}:${libraryKey}`, `${label} (${meetings.length})`, meetings.map(meeting => ({ key: `meeting:${meeting.occurrence_id}`, label: meeting.title,
        symbol: meeting.artifact_kinds.includes("recording") ? "video" : "doc.text", trailing: meeting.artifact_kinds.map(kind => kind === "recording" ? "Recording" : "Notes").join(" · ") || undefined,
        detail: [meetingTime(meeting, zone), `Organizer: ${meeting.organizer?.displayName || meeting.organizer?.email || "Unavailable"}`, requestStatus(meeting) || focusedStatus(meeting, filter)].filter(Boolean).join(" · "),
        web: true, run: () => { lastSelectedId.current = meeting.occurrence_id; setSelected(meeting); setDetail(null); setView("meeting"); },
      })));
    if (library?.next_cursor) sections.push({ key: "library-next", rows: [{ key: "continue-checking", label: "Continue checking this day", detail: "More Calendar pages remain. Continue this day for complete totals.", enabled: !loading, run: () => setCursor(library.next_cursor) }] });
  }
  return <NativeCalendarLayer key={view === "followups" ? "overview" : view} active title={view === "overview" ? "Insights" : view === "followups" ? "Follow-ups" : "Recordings & Notes"} sections={sections}
    search={view === "library" ? { query, label: "Search meetings on this day", change: changeQuery } : undefined}
    calendarDate={view === "library" ? { key: "library", label: "Recording and notes date", value: day, timeZone: zone, enabled: true, change: changeDay } : undefined}
    calendarWeek={view === "overview" ? { key: account.account_id, afterSection: "snapshot-scope", title: "Your week at a glance", state: overview ? "ready" : error ? "unavailable" : "loading",
      days: overview?.days.map(day => ({ date: day.date, minutes: day.minutes, meetings: day.meetings, label: new Date(`${day.date}T12:00:00`).toLocaleDateString(undefined, { weekday: "short" }) })) ?? [] } : undefined}
    webChild={view === "meeting" || view === "followups" || followupCovered} fallback={content} />;
  };
  if (privateOwner || view !== "overview" && view !== "followups") return renderPresentation(null);
  const followups = <CalendarFollowups
    key={`${userId}:${account.account_id}:${connectionRevision}:${account.grant_generation}:${account.provider_subject_sha256}`}
    userId={userId} accountId={account.account_id} accountEmail={account.google_email || "this account"}
    zone={zone} expanded={view === "followups"} getIdToken={getIdToken}
    connectionRevision={connectionRevision} providerBinding={`${account.grant_generation}:${account.provider_subject_sha256}`}
    onConnectMail={onFollowupMailConnect}
    refreshRevision={refreshRevision} onViewAll={() => setView("followups")}
    onReviewMeeting={(request, startAt, endAt, timeZone) => onReviewFollowupMeeting?.(request, startAt, endAt, timeZone)}
    deepLinkRequestId={followupRequestId} onDeepLinkHandled={onFollowupIntentHandled}
    renderPresentation={nativeEnabled ? renderPresentation : undefined} />;
  return nativeEnabled ? followups : renderPresentation(followups);
}
