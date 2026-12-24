"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SettingsDetailPanel, SettingsGroup } from "@/components/app-ui/settings-ui";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { OneRosterAgentIcon } from "@/components/icons/agents/one-roster-agent-icon";
import { FeedAttentionService, type AttentionCase, type AttentionFeedback, type AttentionMoney, type AttentionMutedEntry, type AttentionPage, type AttentionPreferences, type AttentionView } from "@/lib/services/feed-attention-service";
import type { FeedActionable } from "@/lib/feed/use-feed-actionables";
import type { FeedItem } from "@/lib/services/feed-service";
import { presentFeedItem } from "@/lib/feed/feed-item-renderers";
import { feedScopeLabel } from "@/lib/feed/agent-scopes";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { FEED_STATE_CHANGED_EVENT, feedStateChangeReason } from "@/lib/feed/feed-events";
import { FEED_SEARCH_OPEN_EVENT } from "@/lib/feed/feed-search-events";
import { FeedActionableRow } from "./feed-actionable-row";
import { FeedRow } from "./feed-row";
import { FeedRowTimestamp } from "./feed-row-metadata";

function matches(item: AttentionCase, action: FeedActionable): boolean {
  const keys = new Set([action.operationKey, ...(action.operationKeys ?? [])]);
  return item.children.some(child => keys.has(child.operation_key));
}

export function attentionTitle(item: AttentionCase, actions: FeedActionable[]): string {
  if (item.intent === "review_connections") return `${item.child_count} ${item.child_count === 1 ? "request needs" : "requests need"} you`;
  if (item.intent === "connect" && item.child_count > 1) {
    const accepted = item.children.filter(child => child.state === "accepted").length;
    return accepted === item.child_count ? `Connected with ${accepted} people` : `${accepted} of ${item.child_count} connected`;
  }
  if (["location_share", "location_check_in"].includes(item.intent) && item.child_count > 1) {
    const active = item.children.filter(child => child.state === "active").length;
    if (item.intent === "location_check_in") return `Check-In active for ${active} of ${item.child_count}`;
    return active === item.child_count ? `Sharing with ${active} people` : `Sharing with ${active} of ${item.child_count} people`;
  }
  const action = actions.find(action => matches(item, action));
  if (action && item.needs_you && item.child_count === 1) return action.title;
  const child = item.children.find(child => child.item)?.item;
  if (child) {
    const copy = presentFeedItem(child);
    return copy.description && copy.person ? `${copy.person.displayName} ${copy.description}` : copy.label;
  }
  if (item.intent === "advisor_review") return "Advisor request needs you";
  if (item.needs_you) return item.next_action || "Review request";
  return "Requested work confirmed";
}

function formatUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function stateLabel(item: AttentionCase): string {
  if (item.state === "processing") return "Processing";
  if (item.state === "paid") return "Paid";
  if (item.protected && item.needs_you) return "Blocked";
  if (item.protected) return "Active alert";
  if (item.needs_you) return "Needs you";
  if (item.state === "active") return "Active";
  if (item.state === "partially active") return "Partially active";
  return "Done";
}

function payoutLabel(state: string): string {
  const labels: Record<string, string> = {
    awaiting_account: "Payout account needed",
    awaiting_delivery: "Waiting for delivery",
    awaiting_fee: "Settling processor fee",
    due: "Payout scheduled",
    dispatching: "Transfer in progress",
    transferred: "Paid",
    reversed: "Reversed",
    reversal_due: "Reversal pending",
  };
  return labels[state] || state.replaceAll("_", " ");
}

function AttentionMoneySummary({ money, payoutState }: { money: AttentionMoney; payoutState: string | null }) {
  const feePercent = (money.hussh_fee_bps / 100).toFixed(money.hussh_fee_bps % 100 === 0 ? 0 : 1);
  return <div className="space-y-1.5 rounded-xl bg-[color:var(--app-segmented-track-surface)] px-3.5 py-3 text-xs" data-testid="feed-attention-money">
    <div className="flex items-center justify-between gap-2">
      <span className="text-muted-foreground">Price</span>
      <span className="font-medium text-foreground">{formatUsd(money.price_cents)}</span>
    </div>
    <div className="flex items-center justify-between gap-2">
      <span className="text-muted-foreground">Hussh fee ({feePercent}%)</span>
      <span className="text-foreground">-{formatUsd(money.hussh_fee_cents)}</span>
    </div>
    <div className="flex items-center justify-between gap-2">
      <span className="text-muted-foreground">Stripe processing</span>
      <span className="text-foreground">{money.processing_fee_cents !== null ? `-${formatUsd(money.processing_fee_cents)}` : "Settled after payment"}</span>
    </div>
    <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-1.5 font-medium">
      <span className="text-foreground">Net to you</span>
      <span className="text-foreground">{money.net_cents !== null ? formatUsd(money.net_cents) : "Calculated after payment"}</span>
    </div>
    {payoutState ? <div className="flex items-center justify-between gap-2 pt-0.5 text-muted-foreground">
      <span>Payout status</span>
      <span>{payoutLabel(payoutState)}</span>
    </div> : null}
  </div>;
}

function AttentionProofSummary({ detail }: { detail: AttentionCase }) {
  const proof = detail.proof;
  const area = feedScopeLabel(proof?.scope || detail.agent);
  const expiresAt = proof?.term_expires_at || detail.expires_at;
  const peopleCount = proof?.people_count ?? 0;
  return <div className="space-y-3" data-testid="feed-attention-proof">
    <p className="text-sm text-muted-foreground">{detail.why}</p>
    <dl className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-xl border border-border/60 px-3.5 py-3 text-xs">
      <div>
        <dt className="text-muted-foreground">Area</dt>
        <dd className="font-medium text-foreground">{area}</dd>
      </div>
      <div>
        <dt className="text-muted-foreground">Status</dt>
        <dd className="font-medium text-foreground">{stateLabel(detail)}</dd>
      </div>
      {peopleCount > 0 ? <div>
        <dt className="text-muted-foreground">People</dt>
        <dd className="font-medium text-foreground">{peopleCount === 1 ? "1 person" : `${peopleCount} people`}</dd>
      </div> : null}
      <div>
        <dt className="text-muted-foreground">Updated</dt>
        <dd className="font-medium text-foreground"><time dateTime={detail.at}>{new Date(detail.at).toLocaleString()}</time></dd>
      </div>
      {expiresAt ? <div className="col-span-2">
        <dt className="text-muted-foreground">Valid until</dt>
        <dd className="font-medium text-foreground"><time dateTime={expiresAt}>{new Date(expiresAt).toLocaleString()}</time></dd>
      </div> : null}
    </dl>
    {proof?.money ? <AttentionMoneySummary money={proof.money} payoutState={proof.payout_state} /> : null}
    {proof?.history && proof.history.length > 1 ? <div className="space-y-1">
      <p className="text-xs font-medium text-muted-foreground">History</p>
      <ul className="space-y-1 text-xs text-muted-foreground">
        {proof.history.slice(0, 5).map((entry, idx) => <li key={`${entry.at}-${idx}`} className="flex items-center justify-between gap-2">
          <span className="capitalize">{entry.state.replaceAll("_", " ")}</span>
          <time dateTime={entry.at}>{new Date(entry.at).toLocaleString()}</time>
        </li>)}
      </ul>
    </div> : null}
  </div>;
}

function AttentionRow({ item, actions, open, feedback, busy }: {
  item: AttentionCase; actions: FeedActionable[]; open: () => void;
  feedback: (item: AttentionCase, operation: AttentionFeedback) => void; busy: boolean;
}) {
  const [menu, setMenu] = useState(false);
  const closeMenu = useCallback(() => { setMenu(false); return true; }, []);
  useBackLayer("/one/feed", menu ? 3 : 0, closeMenu);
  const label = item.agent === "wallet" ? "Wallet" : feedScopeLabel(item.agent);
  const icon = ({ connections: "marketplace", email: "gmail", mail: "gmail", drive: "files",
    kyc: "identity-verification", advisor: "ria", memory: "pkm", connected_systems: "connected-systems" } as Record<string, string>)[item.agent] || item.agent;
  const priceCents = item.proof?.money?.price_cents ?? null;
  const chip = stateLabel(item);
  const chipTone = item.protected
    ? "bg-[color:var(--app-destructive)]/12 text-[color:var(--app-destructive)]"
    : item.needs_you
      ? "bg-[color:var(--app-accent)]/12 text-[color:var(--app-accent)]"
      : "bg-[color:var(--app-segmented-track-surface)] text-muted-foreground";
  return <div className="flex items-center gap-2 px-3 py-2" data-testid="feed-attention-row">
    <button type="button" onClick={open} className="flex min-h-14 min-w-0 flex-1 items-start gap-3 rounded-xl py-2 text-left active:opacity-60">
      <OneRosterAgentIcon agentId={icon} className="mt-0.5 size-[22px] shrink-0" />
      <span className="min-w-0 flex-1 break-words">
        <span className="block text-xs text-muted-foreground">{label}</span>
        <span className="block text-[15px] leading-snug">{attentionTitle(item, actions)}</span>
        <span className="mt-0.5 block text-xs text-muted-foreground">{item.why}</span>
        <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${chipTone}`}>{chip}</span>
          {priceCents ? <span className="inline-flex items-center rounded-full bg-[color:var(--app-segmented-track-surface)] px-2 py-0.5 text-[11px] font-medium text-foreground">{formatUsd(priceCents)}</span> : null}
        </span>
      </span>
      <FeedRowTimestamp timestamp={item.at} />
    </button>
    {!item.protected ? <DropdownMenu open={menu} onOpenChange={setMenu}>
      <DropdownMenuTrigger asChild><Button variant="ghost" size="compact" aria-label="Feed options" data-voice-control-id="feed.attention.options">More</Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="rounded-[14px] p-1.5">
        <DropdownMenuItem className="rounded-[8px]" onSelect={open}>Why this</DropdownMenuItem>
        <DropdownMenuItem className="rounded-[8px]" disabled={busy} data-voice-control-id="feed.attention.dismiss" onSelect={() => feedback(item, "dismiss")}>Dismiss</DropdownMenuItem>
        {item.person_key ? <DropdownMenuItem className="rounded-[8px]" disabled={busy} onSelect={() => feedback(item, item.is_favourite ? "unfavourite_person" : "favourite_person")}>{item.is_favourite ? "Remove favourite" : "Favourite person"}</DropdownMenuItem> : null}
        {item.person_key ? <DropdownMenuItem className="rounded-[8px]" disabled={busy} data-voice-control-id="feed.attention.mute_person" onSelect={() => feedback(item, "mute_person")}>Mute person</DropdownMenuItem> : null}
        <DropdownMenuItem className="rounded-[8px]" disabled={busy} data-voice-control-id="feed.attention.mute_category" onSelect={() => feedback(item, "mute_category")}>Mute {label}</DropdownMenuItem>
        <DropdownMenuItem className="rounded-[8px]" disabled={busy} data-voice-control-id="feed.attention.not_interested" onSelect={() => feedback(item, "not_interested")}>Not interested in this type</DropdownMenuItem>
        <DropdownMenuItem className="rounded-[8px]" disabled={busy} data-voice-control-id="feed.attention.snooze" onSelect={() => feedback(item, "snooze")}>Snooze 30 days</DropdownMenuItem>
        <DropdownMenuItem className="rounded-[8px]" onSelect={open}>See proof</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu> : null}
  </div>;
}

const DIGEST_PRESETS = ["08:00", "09:00", "13:00", "14:00", "18:00", "19:00", "21:00"] as const;

function mutedKindLabel(entry: AttentionMutedEntry): string {
  if (entry.kind === "mute_person") return "Muted person";
  if (entry.kind === "mute_category") return `Muted ${feedScopeLabel(entry.scope_key)}`;
  return `Hidden type · ${entry.scope_key.replaceAll("_", " ")}`;
}

export function FeedAttentionView({ owner, active, getToken, isCurrent, actions, onOpen, onDisabled, caseId, onCaseClose }: {
  owner: string; active: boolean; getToken: () => Promise<string>; isCurrent: () => boolean;
  actions: FeedActionable[]; onOpen: (item: FeedItem) => void; onDisabled: () => void;
  caseId?: string | null; onCaseClose?: () => void;
}) {
  const [view, setView] = useState<AttentionView>("for_you");
  const [page, setPage] = useState<AttentionPage | null>(null);
  const [detail, setDetail] = useState<AttentionCase | null>(null);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [prefs, setPrefs] = useState<AttentionPreferences | null>(null);
  const [prefsError, setPrefsError] = useState(false);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [seenFailed, setSeenFailed] = useState(false);
  const [detailFailed, setDetailFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const pageGeneration = useRef(0);
  const detailGeneration = useRef(0);
  const paginatedRef = useRef(false);
  const loadingMoreRef = useRef(false);
  const prefsRef = useRef<AttentionPreferences | null>(null);
  const prefsQueueRef = useRef<Promise<void>>(Promise.resolve());
  const prefsMutationSeq = useRef(0);
  const onDisabledRef = useRef(onDisabled);
  const onCaseCloseRef = useRef(onCaseClose);
  const caseIdRef = useRef(caseId);
  const getTokenRef = useRef(getToken);
  const isCurrentRef = useRef(isCurrent);
  onDisabledRef.current = onDisabled;
  onCaseCloseRef.current = onCaseClose;
  caseIdRef.current = caseId;
  getTokenRef.current = getToken;
  isCurrentRef.current = isCurrent;
  prefsRef.current = prefs;
  const retirePage = useCallback(() => { pageGeneration.current++; }, []);
  const retireDetail = useCallback(() => { detailGeneration.current++; }, []);
  const closeDetail = useCallback(() => {
    detailGeneration.current++; setDetail(null); setDetailFailed(false); setSeenFailed(false);
    if (caseIdRef.current) onCaseCloseRef.current?.();
    return true;
  }, []);
  useBackLayer("/one/feed", active && (detail || caseId) ? 2 : 0, closeDetail);
  const selectLegacy = useCallback(() => {
    pageGeneration.current++; detailGeneration.current++;
    paginatedRef.current = false; loadingMoreRef.current = false;
    setPage(null); setDetail(null); setPrefsOpen(false); setFailed(false); setDetailFailed(false); setSeenFailed(false); setLoadingMore(false);
    onDisabledRef.current();
    if (caseIdRef.current) onCaseCloseRef.current?.();
  }, []);
  const refresh = useCallback(async (cursor?: string | null) => {
    if (cursor && loadingMoreRef.current) return;
    const generation = ++pageGeneration.current;
    const current = () => generation === pageGeneration.current && isCurrentRef.current();
    if (cursor) {
      loadingMoreRef.current = true;
      setLoadingMore(true);
    }
    try {
      const next = await FeedAttentionService.page({ idToken: await getTokenRef.current(), isCurrent: current }, view, cursor);
      if (!current()) return;
      paginatedRef.current = Boolean(cursor);
      setPage(previous => cursor && previous?.view === view ? { ...next, items: [...previous.items, ...next.items] } : next);
      setFailed(false);
    } catch (error) {
      if (!current()) return;
      if ((error as { code?: string }).code === "FEED_ATTENTION_DISABLED") selectLegacy();
      else setFailed(true);
    } finally {
      if (cursor) {
        loadingMoreRef.current = false;
        if (isCurrentRef.current()) setLoadingMore(false);
      }
      if (current()) setLoading(false);
    }
  }, [view, selectLegacy]);
  useEffect(() => {
    if (!active) return;
    let retired = false;
    paginatedRef.current = false;
    const reload = () => { if (!retired) void refresh(); };
    const onPoll = () => {
      if (retired) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (paginatedRef.current) return;
      void refresh();
    };
    const onFeedStateChanged = (event: Event) => {
      if (retired) return;
      if (feedStateChangeReason(event) === "read") return;
      void refresh();
    };
    setPage(null); setLoading(true); reload();
    const timer = setInterval(onPoll, 15000);
    window.addEventListener(FEED_STATE_CHANGED_EVENT, onFeedStateChanged);
    return () => { retired = true; retirePage(); clearInterval(timer); window.removeEventListener(FEED_STATE_CHANGED_EVENT, onFeedStateChanged); };
  }, [active, refresh, retirePage]);
  const open = useCallback(async (id: string, item?: AttentionCase) => {
    const generation = ++detailGeneration.current;
    const current = () => generation === detailGeneration.current && isCurrent();
    setDetail(item ?? null); setDetailFailed(false); setSeenFailed(false);
    try {
      const scope = { idToken: await getToken(), isCurrent: current };
      const value = await FeedAttentionService.detail(scope, id);
      if (!current()) return;
      setDetail(value);
      // A stale acknowledgement cannot invalidate an authorized proof read.
      try {
        await FeedAttentionService.feedback(scope, owner, value, "seen");
      } catch (error) {
        if (!current()) return;
        if ((error as { code?: string })?.code === "FEED_ATTENTION_DISABLED") selectLegacy();
        else setSeenFailed(true);
      }
    } catch (error) {
      if (!current()) return;
      if ((error as { code?: string }).code === "FEED_ATTENTION_DISABLED") selectLegacy();
      else setDetailFailed(true);
    }
  }, [getToken, isCurrent, owner, selectLegacy]);
  useEffect(() => {
    if (!active || !caseId) return;
    if (/^[a-f0-9]{64}$/.test(caseId)) void open(caseId);
    else setDetailFailed(true);
    return retireDetail;
  }, [active, caseId, open, retireDetail]);
  useEffect(() => retireDetail, [retireDetail]);
  const feedback = async (item: AttentionCase, operation: AttentionFeedback) => {
    if (busy) return;
    setBusy(true);
    try {
      await FeedAttentionService.feedback({ idToken: await getToken(), isCurrent }, owner, item, operation);
      if (isCurrent()) await refresh();
    } catch (error) {
      if (!isCurrent()) return;
      if ((error as { code?: string }).code === "FEED_ATTENTION_DISABLED") selectLegacy();
      else setFailed(true);
    }
    finally { if (isCurrent()) setBusy(false); }
  };
  const pending = useMemo(() => {
    if (!page) return [];
    const covered = new Set(page.covered_operation_keys ?? []);
    return actions.filter(action => ![action.operationKey, ...(action.operationKeys ?? [])].some(key => key && covered.has(key)));
  }, [actions, page]);
  const persistentNeedsYou = useMemo(() => {
    if (view !== "for_you") return [];
    return page?.needs_you_preview ?? [];
  }, [view, page?.needs_you_preview]);
  const visibleItems = useMemo(() => {
    if (!page?.items.length) return [];
    if (view !== "for_you" || persistentNeedsYou.length === 0) return page.items;
    const pinnedIds = new Set(persistentNeedsYou.map(item => item.id));
    return page.items.filter(item => !pinnedIds.has(item.id));
  }, [page?.items, view, persistentNeedsYou]);
  const totalNeedsYou = (page?.needs_you_count ?? 0) + pending.length;
  const hasAnyVisible = Boolean(
    page?.live?.length ||
    visibleItems.length ||
    persistentNeedsYou.length ||
    pending.length
  );
  const openPrefs = useCallback(async () => {
    setPrefsOpen(true);
    setPrefsError(false);
    try {
      const value = await FeedAttentionService.preferences({ idToken: await getToken(), isCurrent });
      if (isCurrent()) {
        prefsRef.current = value;
        setPrefs(value);
        setPrefsError(false);
      }
    } catch (error) {
      if (!isCurrent()) return;
      if ((error as { code?: string }).code === "FEED_ATTENTION_DISABLED") selectLegacy();
      else setPrefsError(true);
    }
  }, [getToken, isCurrent, selectLegacy]);
  const enqueuePrefsMutation = useCallback((
    optimistic: AttentionPreferences,
    previous: AttentionPreferences,
    task: () => Promise<AttentionPreferences | void>,
  ) => {
    const seq = ++prefsMutationSeq.current;
    prefsRef.current = optimistic;
    setPrefs(optimistic);
    prefsQueueRef.current = prefsQueueRef.current
      .catch(() => undefined)
      .then(async () => {
        try {
          const updated = await task();
          if (!isCurrent()) return;
          if (updated && seq === prefsMutationSeq.current) {
            prefsRef.current = updated;
            setPrefs(updated);
          }
        } catch (error) {
          if (!isCurrent()) return;
          if ((error as { code?: string }).code === "FEED_ATTENTION_DISABLED") {
            selectLegacy();
            return;
          }
          if (seq === prefsMutationSeq.current) {
            prefsRef.current = previous;
            setPrefs(previous);
          }
        }
      });
  }, [isCurrent, selectLegacy]);
  const toggleFocus = useCallback(() => {
    const currentPrefs = prefsRef.current;
    if (!currentPrefs) return;
    const nextFocus = !currentPrefs.focus_mode;
    enqueuePrefsMutation(
      { ...currentPrefs, focus_mode: nextFocus },
      currentPrefs,
      async () => FeedAttentionService.updatePreferences(
        { idToken: await getToken(), isCurrent },
        owner,
        { focus_mode: nextFocus },
      ),
    );
  }, [enqueuePrefsMutation, getToken, isCurrent, owner]);
  const toggleDigestTime = useCallback((slot: string) => {
    const currentPrefs = prefsRef.current;
    if (!currentPrefs) return;
    const exists = currentPrefs.digest_times.includes(slot);
    if (exists && currentPrefs.digest_times.length <= 1) return;
    if (!exists && currentPrefs.digest_times.length >= 4) return;
    const nextTimes = exists
      ? currentPrefs.digest_times.filter(t => t !== slot)
      : [...currentPrefs.digest_times, slot].sort();
    enqueuePrefsMutation(
      { ...currentPrefs, digest_times: nextTimes },
      currentPrefs,
      async () => FeedAttentionService.updatePreferences(
        { idToken: await getToken(), isCurrent },
        owner,
        { digest_times: nextTimes },
      ),
    );
  }, [enqueuePrefsMutation, getToken, isCurrent, owner]);
  const unmute = useCallback((entry: AttentionMutedEntry) => {
    const currentPrefs = prefsRef.current;
    if (!currentPrefs) return;
    const optimistic = {
      ...currentPrefs,
      muted: currentPrefs.muted.filter(m => !(m.kind === entry.kind && m.scope_key === entry.scope_key)),
    };
    enqueuePrefsMutation(
      optimistic,
      currentPrefs,
      async () => {
        await FeedAttentionService.deletePreference(
          { idToken: await getToken(), isCurrent },
          owner,
          entry.kind,
          entry.scope_key,
        );
      },
    );
  }, [enqueuePrefsMutation, getToken, isCurrent, owner]);
  if (!active) return null;
  return <section className="space-y-3" aria-label="Feed attention">
    <div className="flex flex-wrap items-center gap-2">
      <div className="inline-flex min-h-11 flex-1 max-w-[var(--app-workspace-content-max-width,var(--container-md))] items-center gap-1 rounded-[11px] bg-[color:var(--app-segmented-track-surface)] p-[3px] text-sm" role="group" aria-label="Feed view">
        <Button variant="ghost" aria-pressed={view === "for_you"} onClick={() => setView("for_you")} data-voice-control-id="feed.attention.for_you" className="min-h-11 h-auto flex-1 whitespace-normal rounded-[8px] px-2 py-1.5 text-center text-one-heading font-medium text-muted-foreground shadow-none hover:text-foreground aria-pressed:bg-[color:var(--app-card-surface-default-solid)] aria-pressed:font-semibold aria-pressed:text-[color:var(--app-accent)] aria-pressed:shadow-[0_1px_2.5px_rgba(0,0,0,0.10)] dark:aria-pressed:bg-white/[0.13] sm:px-3">For you</Button>
        <Button variant="ghost" aria-pressed={view === "following"} onClick={() => setView("following")} className="min-h-11 h-auto flex-1 whitespace-normal rounded-[8px] px-2 py-1.5 text-center text-one-heading font-medium text-muted-foreground shadow-none hover:text-foreground aria-pressed:bg-[color:var(--app-card-surface-default-solid)] aria-pressed:font-semibold aria-pressed:text-[color:var(--app-accent)] aria-pressed:shadow-[0_1px_2.5px_rgba(0,0,0,0.10)] dark:aria-pressed:bg-white/[0.13] sm:px-3">Following</Button>
        <Button variant="ghost" onClick={() => window.dispatchEvent(new Event(FEED_SEARCH_OPEN_EVENT))} data-voice-control-id="feed.attention.all_activity" className="min-h-11 h-auto flex-1 whitespace-normal rounded-[8px] px-2 py-1.5 text-center text-one-heading font-medium text-muted-foreground shadow-none hover:text-foreground sm:px-3">All activity</Button>
      </div>
      <Button variant="ghost" size="compact" onClick={() => void openPrefs()} aria-label="Feed preferences">Preferences</Button>
    </div>
    <div className="flex items-center justify-between px-1">
      <button type="button" aria-pressed={view === "needs_you"} onClick={() => setView(view === "needs_you" ? "for_you" : "needs_you")} data-voice-control-id="feed.attention.needs_you" className="inline-flex min-h-11 h-auto items-center py-1 text-xs font-semibold text-muted-foreground hover:text-foreground aria-pressed:text-[color:var(--app-accent)]">Needs you{totalNeedsYou ? ` · ${totalNeedsYou}` : ""}</button>
      {view === "needs_you" ? <button type="button" onClick={() => setView("for_you")} className="inline-flex min-h-11 h-auto items-center py-1 text-xs font-medium text-[color:var(--app-accent)]">Back to For you</button> : null}
    </div>
    {loading && !page ? <p role="status" className="py-4 text-sm text-muted-foreground">Loading…</p> : null}
    {failed ? <Button variant="ghost" onClick={() => void refresh()}>Refresh Feed</Button> : null}
    {page?.live?.length ? <div className="space-y-1.5" data-testid="feed-attention-live">
      <p className="px-1 text-xs font-semibold text-[color:var(--app-destructive)]">Active emergency</p>
      <SettingsGroup separatorInset>{page.live.map(item =>
        <AttentionRow key={item.id} item={item} actions={actions} open={() => void open(item.id, item)} feedback={(value, operation) => void feedback(value, operation)} busy={busy} />)}</SettingsGroup>
    </div> : null}
    {view === "for_you" && (persistentNeedsYou.length > 0 || pending.length > 0) ? <div className="space-y-1.5" data-testid="feed-attention-needs-you">
      {totalNeedsYou > persistentNeedsYou.length + pending.length ? <div className="flex justify-end px-1">
        <button type="button" onClick={() => setView("needs_you")} className="inline-flex min-h-11 h-auto items-center py-1 text-xs font-medium text-[color:var(--app-accent)]">View all</button>
      </div> : null}
      <SettingsGroup separatorInset>
        {persistentNeedsYou.map(item =>
          <AttentionRow key={item.id} item={item} actions={actions} open={() => void open(item.id, item)} feedback={(value, operation) => void feedback(value, operation)} busy={busy} />)}
        {pending.map(action => <FeedActionableRow key={action.id} item={action} />)}
      </SettingsGroup>
    </div> : null}
    {visibleItems.length ? <SettingsGroup separatorInset>{visibleItems.map(item =>
      <AttentionRow key={item.id} item={item} actions={actions} open={() => void open(item.id, item)} feedback={(value, operation) => void feedback(value, operation)} busy={busy} />)}</SettingsGroup> : null}
    {(view === "for_you" || view === "digest") && page?.seller_digest ? <div className="rounded-xl border border-border/60 bg-[color:var(--app-card-surface-default-solid)] px-3.5 py-2.5 text-xs text-muted-foreground" data-testid="feed-attention-seller-digest">
      {page.seller_digest.subscriber_count === 1 ? "1 person" : `${page.seller_digest.subscriber_count} people`} accessed {page.seller_digest.scopes.map(feedScopeLabel).join(", ") || "your shared info"} this week · <span className="font-medium text-foreground">{formatUsd(page.seller_digest.earned_cents)} earned</span>
    </div> : null}
    {view === "needs_you" && pending.length ? <SettingsGroup separatorInset>{pending.map(action => <FeedActionableRow key={action.id} item={action} />)}</SettingsGroup> : null}
    {!loading && !failed && !hasAnyVisible ? <p className="py-5 text-center text-sm text-muted-foreground">{view === "needs_you" ? "Nothing needs you" : view === "following" ? "No updates from favourites yet" : "All clear"}</p> : null}
    {view === "for_you" && Boolean(page?.overflow_count) ? <Button variant="ghost" data-voice-control-id="feed.attention.digest" onClick={() => setView("digest")}>+{page!.overflow_count} in digest</Button> : null}
    {view === "digest" ? <Button variant="ghost" onClick={() => setView("for_you")}>Back to For you</Button> : null}
    {page?.next_cursor ? <Button variant="ghost" disabled={loadingMore} aria-busy={loadingMore} onClick={() => void refresh(page.next_cursor)}>More</Button> : null}
    {prefsOpen ? <SettingsDetailPanel open onOpenChange={open => { if (!open) setPrefsOpen(false); }} mobilePresentation="sheet" title="Feed preferences" headerTextOverflow="wrap">
      <div className="space-y-5 px-4 pb-6" data-testid="feed-attention-preferences">
        {!prefs ? (prefsError ? <div className="space-y-2">
          <p role="status" className="text-sm text-muted-foreground">Couldn’t load preferences.</p>
          <Button variant="ghost" size="compact" onClick={() => void openPrefs()}>Retry</Button>
        </div> : <p role="status" className="text-sm text-muted-foreground">Loading…</p>) : <>
          <div className="flex items-center justify-between gap-3 rounded-xl border border-border/60 px-3.5 py-3">
            <div>
              <p className="text-sm font-medium text-foreground">Focus mode</p>
              <p className="text-xs text-muted-foreground">Hold routine updates for your digest. Emergencies and deadlines still come through.</p>
            </div>
            <Button variant={prefs.focus_mode ? "default" : "secondary"} size="compact" aria-pressed={prefs.focus_mode} onClick={toggleFocus}>{prefs.focus_mode ? "On" : "Off"}</Button>
          </div>
          <div className="space-y-2">
            <p className="text-xs font-semibold text-muted-foreground">Digest schedule (2-3 times/day)</p>
            <div className="flex flex-wrap gap-1.5">
              {DIGEST_PRESETS.map(slot => {
                const selected = prefs.digest_times.includes(slot);
                return <Button key={slot} variant={selected ? "default" : "secondary"} size="compact" aria-pressed={selected} onClick={() => toggleDigestTime(slot)}>{slot}</Button>;
              })}
            </div>
          </div>
          <div className="space-y-2">
            <p className="text-xs font-semibold text-muted-foreground">Muted</p>
            {prefs.muted.length === 0 ? <p className="text-xs text-muted-foreground">Nothing muted.</p> : <SettingsGroup separatorInset>{prefs.muted.map(entry =>
              <div key={`${entry.kind}:${entry.scope_key}`} className="flex items-center justify-between gap-2 px-3 py-2.5 text-sm">
                <span className="min-w-0 truncate">{mutedKindLabel(entry)}</span>
                <Button variant="ghost" size="compact" onClick={() => unmute(entry)}>Unmute</Button>
              </div>
            )}</SettingsGroup>}
          </div>
        </>}
      </div>
    </SettingsDetailPanel> : null}
    {detail || caseId ? <SettingsDetailPanel open onOpenChange={open => { if (!open) closeDetail(); }} mobilePresentation="sheet" title={detail ? attentionTitle(detail, actions) : "Feed case"} headerTextOverflow="wrap">
      <div className="space-y-4 px-4 pb-5">
        {detail ? <AttentionProofSummary detail={detail} /> : null}
        {detail && seenFailed ? <p role="status" className="text-sm">Couldn’t mark this as read.</p> : null}
        {detailFailed ? <p role="status" className="text-sm">This case is unavailable. Return to Feed.</p> : !detail ? <p role="status">Loading…</p> : <SettingsGroup separatorInset>{detail.children.map(child => {
          const action = detail.needs_you ? actions.find(action => [action.operationKey, ...(action.operationKeys ?? [])].includes(child.operation_key)) : null;
          return action ? <FeedActionableRow key={child.source_id} item={action} /> : child.item ? <FeedRow key={child.source_id} item={child.item} openable onOpen={onOpen} /> : <p key={child.source_id} className="px-3 py-3 text-sm">{child.state}</p>;
        })}</SettingsGroup>}
      </div>
    </SettingsDetailPanel> : null}
  </section>;
}
