"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SettingsDetailPanel, SettingsGroup } from "@/components/app-ui/settings-ui";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { OneRosterAgentIcon } from "@/components/icons/agents/one-roster-agent-icon";
import { FeedAttentionService, type AttentionCase, type AttentionFeedback, type AttentionPage, type AttentionView } from "@/lib/services/feed-attention-service";
import type { FeedActionable } from "@/lib/feed/use-feed-actionables";
import type { FeedItem } from "@/lib/services/feed-service";
import { presentFeedItem } from "@/lib/feed/feed-item-renderers";
import { feedScopeLabel } from "@/lib/feed/agent-scopes";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { FEED_STATE_CHANGED_EVENT } from "@/lib/feed/feed-events";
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
  return <div className="flex items-center gap-2 px-3 py-2" data-testid="feed-attention-row">
    <button type="button" onClick={open} className="flex min-h-14 min-w-0 flex-1 items-start gap-3 rounded-xl py-2 text-left active:opacity-60">
      <OneRosterAgentIcon agentId={icon} className="mt-0.5 size-[22px] shrink-0" />
      <span className="min-w-0 flex-1 break-words">
        <span className="block text-xs text-muted-foreground">{label}</span>
        <span className="block text-[15px] leading-snug">{attentionTitle(item, actions)}</span>
        <span className="mt-0.5 block text-xs text-muted-foreground">{item.why}</span>
        <span className="mt-1 block text-xs text-muted-foreground">{item.state === "processing" ? "Processing" : item.protected && item.needs_you ? "Blocked" : item.needs_you ? "Needs you" : item.state === "active" ? "Active" : item.state === "partially active" ? "Partially active" : "Done"}</span>
      </span>
      <FeedRowTimestamp timestamp={item.at} />
    </button>
    {!item.protected ? <DropdownMenu open={menu} onOpenChange={setMenu}>
      <DropdownMenuTrigger asChild><Button variant="ghost" size="compact" aria-label="Feed options" data-voice-control-id="feed.attention.options">More</Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={open}>Why this</DropdownMenuItem>
        <DropdownMenuItem disabled={busy} data-voice-control-id="feed.attention.dismiss" onSelect={() => feedback(item, "dismiss")}>Dismiss</DropdownMenuItem>
        {item.person_key ? <DropdownMenuItem disabled={busy} data-voice-control-id="feed.attention.mute_person" onSelect={() => feedback(item, "mute_person")}>Mute person</DropdownMenuItem> : null}
        <DropdownMenuItem disabled={busy} data-voice-control-id="feed.attention.mute_category" onSelect={() => feedback(item, "mute_category")}>Mute {label}</DropdownMenuItem>
        <DropdownMenuItem disabled={busy} data-voice-control-id="feed.attention.not_interested" onSelect={() => feedback(item, "not_interested")}>Not interested in this type</DropdownMenuItem>
        <DropdownMenuItem disabled={busy} data-voice-control-id="feed.attention.snooze" onSelect={() => feedback(item, "snooze")}>Snooze 30 days</DropdownMenuItem>
        <DropdownMenuItem onSelect={open}>See proof</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu> : null}
  </div>;
}

export function FeedAttentionView({ owner, active, getToken, isCurrent, actions, onOpen, onDisabled, caseId, onCaseClose }: {
  owner: string; active: boolean; getToken: () => Promise<string>; isCurrent: () => boolean;
  actions: FeedActionable[]; onOpen: (item: FeedItem) => void; onDisabled: () => void;
  caseId?: string | null; onCaseClose?: () => void;
}) {
  const [view, setView] = useState<AttentionView>("for_you");
  const [page, setPage] = useState<AttentionPage | null>(null);
  const [detail, setDetail] = useState<AttentionCase | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [seenFailed, setSeenFailed] = useState(false);
  const [detailFailed, setDetailFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const pageGeneration = useRef(0);
  const detailGeneration = useRef(0);
  const retirePage = useCallback(() => { pageGeneration.current++; }, []);
  const retireDetail = useCallback(() => { detailGeneration.current++; }, []);
  const closeDetail = useCallback(() => {
    detailGeneration.current++; setDetail(null); setDetailFailed(false); setSeenFailed(false);
    if (caseId) onCaseClose?.();
    return true;
  }, [caseId, onCaseClose]);
  useBackLayer("/one/feed", active && (detail || caseId) ? 2 : 0, closeDetail);
  const selectLegacy = useCallback(() => {
    pageGeneration.current++; detailGeneration.current++;
    setPage(null); setDetail(null); setFailed(false); setDetailFailed(false); setSeenFailed(false);
    onDisabled();
    if (caseId) onCaseClose?.();
  }, [onDisabled, caseId, onCaseClose]);
  const refresh = useCallback(async (cursor?: string | null) => {
    const generation = ++pageGeneration.current;
    const current = () => generation === pageGeneration.current && isCurrent();
    try {
      const next = await FeedAttentionService.page({ idToken: await getToken(), isCurrent: current }, view, cursor);
      if (!current()) return;
      setPage(previous => cursor && previous?.view === view ? { ...next, items: [...previous.items, ...next.items] } : next);
      setFailed(false);
    } catch (error) {
      if (!current()) return;
      if ((error as { code?: string }).code === "FEED_ATTENTION_DISABLED") selectLegacy();
      else setFailed(true);
    } finally { if (current()) setLoading(false); }
  }, [getToken, isCurrent, view, selectLegacy]);
  useEffect(() => {
    if (!active) return;
    let retired = false;
    const reload = () => { if (!retired) void refresh(); };
    setPage(null); setLoading(true); reload();
    const timer = setInterval(reload, 15000);
    window.addEventListener(FEED_STATE_CHANGED_EVENT, reload);
    return () => { retired = true; retirePage(); clearInterval(timer); window.removeEventListener(FEED_STATE_CHANGED_EVENT, reload); };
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
    const covered = new Set(page?.covered_operation_keys ?? []);
    return actions.filter(action => ![action.operationKey, ...(action.operationKeys ?? [])].some(key => key && covered.has(key)));
  }, [actions, page?.covered_operation_keys]);
  if (!active) return null;
  return <section className="space-y-3" aria-label="Feed attention">
    <div className="inline-flex min-h-9 w-full max-w-[var(--app-workspace-content-max-width,var(--container-md))] items-center gap-1 rounded-[11px] bg-[color:var(--app-segmented-track-surface)] p-[3px] text-sm" role="group" aria-label="Feed view">
      <Button variant="ghost" aria-pressed={view === "for_you"} onClick={() => setView("for_you")} data-voice-control-id="feed.attention.for_you" className="h-8 flex-1 rounded-[8px] px-3 text-[13px] font-medium text-muted-foreground shadow-none hover:text-foreground aria-pressed:bg-[color:var(--app-card-surface-default-solid)] aria-pressed:font-semibold aria-pressed:text-[color:var(--app-accent)] aria-pressed:shadow-[0_1px_2.5px_rgba(0,0,0,0.10)] dark:aria-pressed:bg-white/[0.13]">For you</Button>
      <Button variant="ghost" aria-pressed={view === "needs_you"} onClick={() => setView("needs_you")} data-voice-control-id="feed.attention.needs_you" className="h-8 flex-1 rounded-[8px] px-3 text-[13px] font-medium text-muted-foreground shadow-none hover:text-foreground aria-pressed:bg-[color:var(--app-card-surface-default-solid)] aria-pressed:font-semibold aria-pressed:text-[color:var(--app-accent)] aria-pressed:shadow-[0_1px_2.5px_rgba(0,0,0,0.10)] dark:aria-pressed:bg-white/[0.13]">Needs you{page && page.needs_you_count + pending.length ? ` · ${page.needs_you_count + pending.length}` : ""}</Button>
      <Button variant="ghost" onClick={() => window.dispatchEvent(new Event(FEED_SEARCH_OPEN_EVENT))} data-voice-control-id="feed.attention.all_activity" className="h-8 flex-1 rounded-[8px] px-3 text-[13px] font-medium text-muted-foreground shadow-none hover:text-foreground">All activity</Button>
    </div>
    {loading && !page ? <p role="status" className="py-4 text-sm text-muted-foreground">Loading…</p> : null}
    {failed ? <Button variant="ghost" onClick={() => void refresh()}>Refresh Feed</Button> : null}
    {page?.items.length ? <SettingsGroup separatorInset>{page.items.map(item =>
      <AttentionRow key={item.id} item={item} actions={actions} open={() => void open(item.id, item)} feedback={(value, operation) => void feedback(value, operation)} busy={busy} />)}</SettingsGroup> : null}
    {view === "needs_you" && pending.length ? <SettingsGroup separatorInset>{pending.map(action => <FeedActionableRow key={action.id} item={action} />)}</SettingsGroup> : null}
    {!loading && !failed && page?.items.length === 0 && (view !== "needs_you" || pending.length === 0) ? <p className="py-5 text-center text-sm text-muted-foreground">{view === "needs_you" ? "Nothing needs you" : "All clear"}</p> : null}
    {view === "for_you" && Boolean(page?.overflow_count) ? <Button variant="ghost" data-voice-control-id="feed.attention.digest" onClick={() => setView("digest")}>+{page!.overflow_count} in digest</Button> : null}
    {view === "digest" ? <Button variant="ghost" onClick={() => setView("for_you")}>Back to For you</Button> : null}
    {page?.next_cursor ? <Button variant="ghost" onClick={() => void refresh(page.next_cursor)}>More</Button> : null}
    {detail || caseId ? <SettingsDetailPanel open onOpenChange={open => { if (!open) closeDetail(); }} mobilePresentation="sheet" title={detail ? attentionTitle(detail, actions) : "Feed case"} headerTextOverflow="wrap">
      <div className="space-y-4 px-4 pb-5">
        {detail ? <><p className="text-sm text-muted-foreground">{detail.why}</p>
        <p className="text-xs text-muted-foreground">{detail.state} · <time dateTime={detail.at}>{new Date(detail.at).toLocaleString()}</time></p></> : null}
        {detail && seenFailed ? <p role="status" className="text-sm">Couldn’t mark this as read.</p> : null}
        {detailFailed ? <p role="status" className="text-sm">This case is unavailable. Return to Feed.</p> : !detail ? <p role="status">Loading…</p> : <SettingsGroup separatorInset>{detail.children.map(child => {
          const action = detail.needs_you ? actions.find(action => [action.operationKey, ...(action.operationKeys ?? [])].includes(child.operation_key)) : null;
          return action ? <FeedActionableRow key={child.source_id} item={action} /> : child.item ? <FeedRow key={child.source_id} item={child.item} openable onOpen={onOpen} /> : <p key={child.source_id} className="px-3 py-3 text-sm">{child.state}</p>;
        })}</SettingsGroup>}
      </div>
    </SettingsDetailPanel> : null}
  </section>;
}
