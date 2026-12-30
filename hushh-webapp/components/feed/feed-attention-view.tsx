"use client";

import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SettingsDetailPanel, SettingsGroup } from "@/components/app-ui/settings-ui";
import { RowDescription, RowLabel } from "@/components/app-ui/typography";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { CaretRightIcon as ChevronRight, ChevronDown, Loader2 } from "@/components/icons";
import { OneRosterAgentIcon } from "@/components/icons/agents/one-roster-agent-icon";
import { FeedAttentionService, type AttentionCase, type AttentionFeedback, type AttentionMoney, type AttentionMutedEntry, type AttentionPage, type AttentionPreferences, type AttentionView } from "@/lib/services/feed-attention-service";
import type { FeedActionButton, FeedActionable } from "@/lib/feed/use-feed-actionables";
import type { FeedItem } from "@/lib/services/feed-service";
import { presentFeedItem } from "@/lib/feed/feed-item-renderers";
import { feedScopeLabel } from "@/lib/feed/agent-scopes";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { FEED_STATE_CHANGED_EVENT, feedStateChangeReason } from "@/lib/feed/feed-events";
import { FEED_SEARCH_OPEN_EVENT } from "@/lib/feed/feed-search-events";
import { useArmedAction } from "@/lib/ui/use-armed-action";
import { ownerFacingConsentError } from "@/lib/consent/consent-owner-copy";
import { FeedActionableRow } from "./feed-actionable-row";
import { FeedRow } from "./feed-row";
import { FeedRowTimestamp } from "./feed-row-metadata";

function matches(item: AttentionCase, action: FeedActionable): boolean {
  const keys = new Set([action.operationKey, ...(action.operationKeys ?? [])]);
  return item.children.some(child => keys.has(child.operation_key));
}

export function attentionTitle(item: AttentionCase, actions: FeedActionable[]): string {
  const action = actions.find(action => matches(item, action));
  if (action && item.needs_you && item.child_count === 1) return action.title;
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
  const validExpiresAt = expiresAt && Number.isFinite(Date.parse(expiresAt)) ? expiresAt : null;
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
      {validExpiresAt ? <div className="col-span-2">
        <dt className="text-muted-foreground">Valid until</dt>
        <dd className="font-medium text-foreground"><time dateTime={validExpiresAt}>{new Date(validExpiresAt).toLocaleString()}</time></dd>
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

const MUTATING_CONFIRM_VERB_PATTERN = /\b(pay|price|set price|send|share|allow|approve|accept|grant|confirm|revoke|stop|decline|deny|reject|cancel|update now)\b/i;

function isNavigationActionKey(key: string): boolean {
  return (
    key.startsWith("open:") ||
    key.startsWith("review-group:") ||
    key.startsWith("review") ||
    key.startsWith("view") ||
    key.startsWith("setup-") ||
    key === "allow-answer" ||
    key === "details" ||
    key === "schedule"
  );
}

function requiresCardConfirm(action: FeedActionButton): boolean {
  if (isNavigationActionKey(action.key)) return false;
  return Boolean(action.confirm) || MUTATING_CONFIRM_VERB_PATTERN.test(action.label);
}

function InlineCardActionButton({
  action,
  runningKey,
  onRun,
}: {
  action: FeedActionButton;
  runningKey: string | null;
  onRun: (action: FeedActionButton) => Promise<void>;
}) {
  const confirmTap = useArmedAction();
  const mustConfirm = requiresCardConfirm(action);
  const locked = runningKey !== null;
  const isRunning = runningKey === action.key;
  const armed = mustConfirm && confirmTap.armed;

  useEffect(() => {
    if (!locked || isRunning) return;
    confirmTap.disarm();
  }, [locked, isRunning, confirmTap]);

  const variant = armed
    ? "destructive"
    : action.tone === "danger"
      ? "danger"
      : action.tone === "success"
        ? "success"
        : action.tone === "primary"
          ? "default"
          : "secondary";

  return (
    <Button
      type="button"
      size="compact"
      variant={variant}
      disabled={action.disabled || locked}
      aria-busy={isRunning}
      aria-label={mustConfirm ? confirmTap.ariaLabel(action.label) : action.label}
      className="min-h-10 rounded-full px-3.5 text-xs font-semibold"
      onClick={(event) => {
        event.stopPropagation();
        event.preventDefault();
        if (locked) return;
        const execute = () => {
          void onRun(action);
        };
        if (mustConfirm) {
          confirmTap.activate(execute);
          return;
        }
        execute();
      }}
    >
      {isRunning ? <Loader2 aria-hidden="true" className="mr-1.5 size-3.5 animate-spin" /> : null}
      {mustConfirm ? confirmTap.label(action.label) : action.label}
    </Button>
  );
}

function RetryInlineButton({
  action,
  locked,
  onRun,
}: {
  action: FeedActionButton;
  locked: boolean;
  onRun: (action: FeedActionButton) => Promise<void>;
}) {
  const confirmTap = useArmedAction();
  const mustConfirm = requiresCardConfirm(action);

  useEffect(() => {
    if (locked) confirmTap.disarm();
  }, [locked, confirmTap]);

  return (
    <Button
      type="button"
      variant={mustConfirm && confirmTap.armed ? "destructive" : "ghost"}
      size="compact"
      disabled={action.disabled || locked}
      aria-label={mustConfirm ? confirmTap.ariaLabel(`Retry ${action.label}`) : `Retry ${action.label}`}
      className="h-7 px-2 text-xs"
      onClick={(event) => {
        event.stopPropagation();
        event.preventDefault();
        if (locked || action.disabled) return;
        const execute = () => {
          void onRun(action);
        };
        if (mustConfirm) {
          confirmTap.activate(execute);
          return;
        }
        execute();
      }}
    >
      {mustConfirm ? confirmTap.label("Retry") : "Retry"}
    </Button>
  );
}

function AttentionInlineActions({
  buttons,
  onResolved,
}: {
  buttons: FeedActionButton[];
  onResolved: () => void;
}) {
  const runningRef = useRef(false);
  const [runningKey, setRunningKey] = useState<string | null>(null);
  const [status, setStatus] = useState<{ kind: "done" | "error"; message: string; retryKey?: string } | null>(null);

  const retryAction = useMemo(
    () => (status?.kind === "error" && status.retryKey
      ? buttons.find(button => button.key === status.retryKey && !button.disabled) ?? null
      : null),
    [status, buttons],
  );

  useEffect(() => {
    if (status?.kind === "error" && status.retryKey && !retryAction) {
      setStatus(null);
    }
  }, [status, retryAction]);

  const runAction = useCallback(async (action: FeedActionButton) => {
    if (runningRef.current) return;
    runningRef.current = true;
    setRunningKey(action.key);
    setStatus(null);
    try {
      const outcome = action.run();
      const isAsync = outcome !== null && typeof outcome === "object" && typeof (outcome as Promise<unknown>).then === "function";
      const resolved = isAsync ? await outcome : outcome;
      // Only explicitly settled server mutations show "Done" and trigger inbox backfill.
      if (resolved !== "settled") {
        return;
      }
      setStatus({ kind: "done", message: "Done" });
      onResolved();
    } catch (error) {
      setStatus({
        kind: "error",
        message: ownerFacingConsentError(error, "Action failed. Try again."),
        retryKey: action.key,
      });
    } finally {
      runningRef.current = false;
      setRunningKey(null);
    }
  }, [onResolved]);

  if (buttons.length === 0) return null;
  return (
    <div className="mt-2 space-y-1.5 pl-[34px]" data-testid="feed-attention-inline-actions">
      <div className="flex flex-wrap items-center gap-2">
        {buttons.map(action => (
          <InlineCardActionButton key={action.key} action={action} runningKey={runningKey} onRun={runAction} />
        ))}
      </div>
      {status ? (
        <div role="status" className="flex items-center gap-2 text-xs">
          <span className={status.kind === "error" ? "text-[color:var(--app-destructive)]" : "text-muted-foreground"}>
            {status.message}
          </span>
          {status.kind === "error" && retryAction ? (
            <RetryInlineButton action={retryAction} locked={runningKey !== null} onRun={runAction} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function attentionCategoryKey(agent?: string | null): string {
  const raw = (agent || "general").trim().toLowerCase();
  if (raw === "email" || raw === "mail") return "mail";
  return raw || "general";
}

function attentionCategoryLabel(agent?: string | null): string {
  const key = attentionCategoryKey(agent);
  if (key === "mail") return "Mail";
  if (key === "wallet") return "Wallet";
  if (key === "general") return "Updates";
  return feedScopeLabel(key);
}

function attentionAgentIconId(agent?: string | null): string {
  const key = attentionCategoryKey(agent);
  return ({
    connections: "marketplace",
    email: "gmail",
    mail: "gmail",
    drive: "files",
    kyc: "identity-verification",
    advisor: "ria",
    memory: "pkm",
    connected_systems: "connected-systems",
  } as Record<string, string>)[key] || key;
}

function AttentionRow({ item, actions, open, onOpenItem, onResolved, feedback, busy, inCategory = false }: {
  item: AttentionCase; actions: FeedActionable[]; open: () => void;
  onOpenItem: (item: FeedItem) => void; onResolved: () => void;
  feedback: (item: AttentionCase, operation: AttentionFeedback) => void; busy: boolean;
  inCategory?: boolean;
}) {
  const [menu, setMenu] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const closeMenu = useCallback(() => { setMenu(false); return true; }, []);
  useBackLayer("/one/feed", menu ? 3 : 0, closeMenu);
  const label = attentionCategoryLabel(item.agent);
  const icon = attentionAgentIconId(item.agent);
  const priceCents = item.proof?.money?.price_cents ?? null;
  const expiresAt = item.proof?.term_expires_at || item.expires_at;
  const formattedExpiresAt = expiresAt && Number.isFinite(Date.parse(expiresAt))
    ? new Date(expiresAt).toLocaleString()
    : null;
  const peopleCount = item.proof?.people_count ?? 0;
  const chip = stateLabel(item);
  const chipTone = item.protected
    ? "bg-[color:var(--app-destructive)]/12 text-[color:var(--app-destructive)]"
    : item.needs_you
      ? "bg-[color:var(--app-accent)]/12 text-[color:var(--app-accent)]"
      : "bg-[color:var(--app-segmented-track-surface)] text-[color:var(--app-secondary-label)]";
  const matchedActions = useMemo(
    () => actions.filter(action => matches(item, action)),
    [actions, item],
  );
  const inlineButtons = useMemo<FeedActionButton[]>(() => {
    // Only unresolved action-needed cards may mount inline buttons.
    if (!item.needs_you) return [];
    // Grouped cards (multiple children or multiple matched actions) must never
    // bind an inline mutation to an unspecified child; open grouped review instead.
    if (item.child_count > 1 || matchedActions.length > 1) {
      return [{
        key: `review-group:${item.id}`,
        label: item.intent === "review_connections" ? `Review ${item.child_count} requests` : "Review",
        tone: "primary",
        run: () => { open(); return "navigated"; },
      }];
    }
    const singleAction = matchedActions[0];
    if (singleAction && singleAction.actions.length > 0) return singleAction.actions;
    const childItem = item.children.find(child => child.item)?.item;
    if (item.next_action && childItem) {
      return [{
        key: `open:${item.id}`,
        label: item.next_action,
        tone: "primary",
        run: () => { onOpenItem(childItem); return "navigated"; },
      }];
    }
    return [];
  }, [matchedActions, item, onOpenItem, open]);
  const showFullCopy = expanded || inlineButtons.length > 0;
  return <div className={inCategory ? "py-2.5" : "px-3 py-2"} data-testid="feed-attention-row" data-expanded={expanded ? "true" : "false"}>
    <div className="flex items-center gap-1.5">
      <button type="button" onClick={open} className="relative isolate touch-manipulation active:enabled:duration-0 flex min-h-[56px] min-w-0 flex-1 items-start gap-2.5 rounded-xl py-1 text-left text-[color:var(--app-label)] active:opacity-75">
        {!inCategory ? (
          <span className="mt-0.5 grid w-[30px] shrink-0 place-items-center">
            <OneRosterAgentIcon agentId={icon} className="size-[22px]" />
          </span>
        ) : null}
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-1.5 text-one-caption text-[color:var(--app-secondary-label)]">
            {!inCategory ? <span className="truncate font-medium">{label}</span> : null}
            {item.is_urgent && !item.protected ? <span className="inline-flex shrink-0 items-center rounded-full bg-[color:var(--app-destructive)]/12 px-1.5 py-0.5 text-[11px] font-semibold text-[color:var(--app-destructive)]">Urgent</span> : null}
            <span className={`inline-flex shrink-0 items-center rounded-full px-1.5 py-0.5 text-[11px] font-medium ${chipTone}`}>{chip}</span>
            {priceCents ? <span className="inline-flex shrink-0 items-center rounded-full bg-[color:var(--app-segmented-track-surface)] px-1.5 py-0.5 text-[11px] font-medium text-[color:var(--app-label)]">{formatUsd(priceCents)}</span> : null}
          </span>
          <RowLabel
            as="span"
            data-slot="settings-row-title"
            data-profile-role="name"
            className={showFullCopy ? "mt-0.5 block leading-snug break-words" : "mt-0.5 block truncate leading-snug"}
          >
            {attentionTitle(item, actions)}
          </RowLabel>
          <RowDescription
            as="span"
            className={showFullCopy ? "mt-0.5 block leading-snug break-words text-[color:var(--app-secondary-label)]" : "mt-0.5 block truncate leading-snug text-[color:var(--app-secondary-label)]"}
          >
            {item.why}
          </RowDescription>
        </span>
        <FeedRowTimestamp timestamp={item.at} />
        <MaterialRipple variant="none" effect="glass" disableHover />
      </button>
      <Button
        type="button"
        variant="ghost"
        size="compact"
        aria-expanded={expanded}
        aria-label={expanded ? "Collapse details" : "Expand details"}
        data-testid="feed-attention-expand-toggle"
        className="size-11 shrink-0 rounded-full p-0 text-[color:var(--app-tertiary-label)] hover:text-[color:var(--app-label)]"
        onClick={(event) => {
          event.stopPropagation();
          setExpanded(prev => !prev);
        }}
      >
        <ChevronDown className={`size-4 transition-transform motion-reduce:transition-none ${expanded ? "rotate-180" : ""}`} />
      </Button>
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
    </div>
    {expanded ? (
      <div className={inCategory ? "mt-2 space-y-2 rounded-xl border border-[color:var(--app-separator)] bg-[color:var(--app-segmented-track-surface)]/45 px-3 py-2.5 text-one-caption" : "mt-2 ml-[38px] space-y-2 rounded-xl border border-[color:var(--app-separator)] bg-[color:var(--app-segmented-track-surface)]/45 px-3 py-2.5 text-one-caption"} data-testid="feed-attention-expanded-panel">
        <p className="line-clamp-2 text-[color:var(--app-secondary-label)]">{item.why}</p>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[color:var(--app-secondary-label)]">
          <span>Area: <strong className="font-medium text-[color:var(--app-label)]">{label}</strong></span>
          <span>Status: <strong className="font-medium text-[color:var(--app-label)]">{chip}</strong></span>
          {peopleCount > 0 ? <span>People: <strong className="font-medium text-[color:var(--app-label)]">{peopleCount === 1 ? "1 person" : `${peopleCount} people`}</strong></span> : null}
          {formattedExpiresAt ? <span>Valid until: <strong className="font-medium text-[color:var(--app-label)]">{formattedExpiresAt}</strong></span> : null}
        </div>
        <div>
          <Button type="button" variant="ghost" size="compact" className="min-h-11 px-2 text-one-caption text-[color:var(--app-accent)]" onClick={open}>
            See full proof
          </Button>
        </div>
      </div>
    ) : null}
    {inlineButtons.length > 0 ? (
      <AttentionInlineActions
        key={`${item.material_version}:${item.children.map(child => child.operation_key).sort().join(",")}`}
        buttons={inlineButtons}
        onResolved={onResolved}
      />
    ) : null}
  </div>;
}

const DIGEST_PRESETS = ["08:00", "09:00", "13:00", "14:00", "18:00", "19:00", "21:00"] as const;
const FEED_ATTENTION_MAX_LIMIT = 50;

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
  const [openCategories, setOpenCategories] = useState<Record<string, boolean>>({});
  const [categoryShowAll, setCategoryShowAll] = useState<Record<string, boolean>>({});
  const [page, setPage] = useState<AttentionPage | null>(null);
  const [detail, setDetail] = useState<AttentionCase | null>(null);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [prefs, setPrefs] = useState<AttentionPreferences | null>(null);
  const [prefsError, setPrefsError] = useState(false);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [totalBudget, setTotalBudget] = useState(5);
  const [seenFailed, setSeenFailed] = useState(false);
  const [detailFailed, setDetailFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const pageGeneration = useRef(0);
  const detailGeneration = useRef(0);
  const totalBudgetRef = useRef(5);
  const loadingMoreRef = useRef(false);
  const prefsRef = useRef<AttentionPreferences | null>(null);
  const prefsQueueRef = useRef<Promise<void>>(Promise.resolve());
  const prefsMutationSeq = useRef(0);
  const onDisabledRef = useRef(onDisabled);
  const onCaseCloseRef = useRef(onCaseClose);
  const caseIdRef = useRef(caseId);
  const getTokenRef = useRef(getToken);
  const isCurrentRef = useRef(isCurrent);
  const viewRef = useRef<AttentionView>(view);
  onDisabledRef.current = onDisabled;
  onCaseCloseRef.current = onCaseClose;
  caseIdRef.current = caseId;
  getTokenRef.current = getToken;
  isCurrentRef.current = isCurrent;
  viewRef.current = view;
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
    loadingMoreRef.current = false;
    setPage(null); setDetail(null); setPrefsOpen(false); setFailed(false); setDetailFailed(false); setSeenFailed(false); setLoadingMore(false);
    onDisabledRef.current();
    if (caseIdRef.current) onCaseCloseRef.current?.();
  }, []);
  const refresh = useCallback(async (cursor?: string | null, limit?: number): Promise<boolean> => {
    if (cursor && loadingMoreRef.current) return false;
    const generation = ++pageGeneration.current;
    const current = () => generation === pageGeneration.current && isCurrentRef.current();
    const wanted =
      typeof limit === "number" && Number.isFinite(limit) && limit >= 1
        ? Math.floor(limit)
        : undefined;
    const clampedLimit =
      wanted !== undefined ? Math.min(FEED_ATTENTION_MAX_LIMIT, wanted) : undefined;
    if (cursor) {
      loadingMoreRef.current = true;
      setLoadingMore(true);
    }
    try {
      const scope = { idToken: await getTokenRef.current(), isCurrent: current };
      let next = await FeedAttentionService.page(
        scope,
        view,
        cursor,
        clampedLimit,
      );
      // Preserve expanded server tails beyond one 50-row page while keeping each read <= 50.
      while (
        !cursor &&
        wanted !== undefined &&
        current() &&
        next.next_cursor &&
        (next.live?.length ?? 0) + next.items.length < wanted
      ) {
        const remaining = wanted - ((next.live?.length ?? 0) + next.items.length);
        const more = await FeedAttentionService.page(
          scope,
          view,
          next.next_cursor,
          Math.min(FEED_ATTENTION_MAX_LIMIT, remaining),
        );
        if (!more.items.length || more.next_cursor === next.next_cursor) break;
        next = { ...more, items: [...next.items, ...more.items] };
      }
      if (!current()) return false;
      setPage(previous => cursor && previous?.view === view ? { ...next, items: [...previous.items, ...next.items] } : next);
      setFailed(false);
      return true;
    } catch (error) {
      if (!current()) return false;
      if ((error as { code?: string }).code === "FEED_ATTENTION_DISABLED") selectLegacy();
      else setFailed(true);
      return false;
    } finally {
      if (cursor) {
        loadingMoreRef.current = false;
        if (isCurrentRef.current()) setLoadingMore(false);
      }
      if (current()) setLoading(false);
    }
  }, [view, selectLegacy]);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const baseCap = Math.min(FEED_ATTENTION_MAX_LIMIT, page?.config?.act_today_cap ?? 5);
  const expandedLimit = useCallback((): number | undefined => {
    return totalBudgetRef.current > baseCap ? totalBudgetRef.current : undefined;
  }, [baseCap]);
  const handleResolved = useCallback((originView: AttentionView) => {
    if (originView !== viewRef.current) return;
    void refreshRef.current(null, expandedLimit());
  }, [expandedLimit]);
  useEffect(() => {
    if (!active) return;
    let retired = false;
    totalBudgetRef.current = 5;
    setTotalBudget(5);
    const reload = () => {
      if (!retired) {
        void refresh(null, totalBudgetRef.current > 5 ? totalBudgetRef.current : undefined);
      }
    };
    const onPoll = () => {
      if (retired) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (loadingMoreRef.current) return;
      reload();
    };
    const onFeedStateChanged = (event: Event) => {
      if (retired) return;
      if (feedStateChangeReason(event) === "read") return;
      reload();
    };
    setPage(null); setLoading(true); void refresh();
    const timer = setInterval(onPoll, 15000);
    window.addEventListener(FEED_STATE_CHANGED_EVENT, onFeedStateChanged);
    return () => { retired = true; retirePage(); clearInterval(timer); window.removeEventListener(FEED_STATE_CHANGED_EVENT, onFeedStateChanged); };
  }, [active, refresh, retirePage]);
  useEffect(() => {
    setOpenCategories({});
    setCategoryShowAll({});
  }, [owner, view]);
  const open = useCallback(async (id: string, item?: AttentionCase) => {
    const generation = ++detailGeneration.current;
    const originView = viewRef.current;
    const originPageGeneration = pageGeneration.current;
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
        // Informational notifications automatically disappear from the originating view once seen.
        if (
          current() &&
          originPageGeneration === pageGeneration.current &&
          viewRef.current === originView &&
          !value.needs_you &&
          !value.protected
        ) {
          setPage(previous => previous && previous.view === originView
            ? { ...previous, items: previous.items.filter(entry => entry.id !== value.id) }
            : previous);
        }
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
    const origin = view;
    setBusy(true);
    try {
      await FeedAttentionService.feedback({ idToken: await getToken(), isCurrent }, owner, item, operation);
      // After a tab change, the active tab's own effect already owns its rows.
      if (isCurrent() && viewRef.current === origin) await refresh(null, expandedLimit());
    } catch (error) {
      if (!isCurrent()) return;
      if ((error as { code?: string }).code === "FEED_ATTENTION_DISABLED") selectLegacy();
      else if (viewRef.current === origin) setFailed(true);
    }
    finally { if (isCurrent()) setBusy(false); }
  };
  const pending = useMemo(() => {
    if (!page) return [];
    const covered = new Set(page.covered_operation_keys ?? []);
    return actions.filter(action => ![action.operationKey, ...(action.operationKeys ?? [])].some(key => key && covered.has(key)));
  }, [actions, page]);
  const visibleItems = useMemo(() => page?.items ?? [], [page?.items]);
  const pendingVisible = useMemo(() => {
    if (view !== "for_you") return pending;
    const budget = Math.max(baseCap, totalBudget);
    const usedSlots = (page?.live?.length ?? 0) + visibleItems.length;
    const allowance = Math.max(0, budget - usedSlots);
    return pending.slice(0, allowance);
  }, [view, baseCap, totalBudget, page?.live?.length, visibleItems.length, pending]);
  const urgentVisibleItems = useMemo(
    () => visibleItems.filter(item => item.is_urgent || item.protected),
    [visibleItems],
  );
  const standardVisibleItems = useMemo(
    () => visibleItems.filter(item => !item.is_urgent && !item.protected),
    [visibleItems],
  );
  const groupedStandardItems = useMemo(() => {
    const groups = new Map<string, { key: string; label: string; iconId: string; items: AttentionCase[] }>();
    for (const item of standardVisibleItems) {
      const key = attentionCategoryKey(item.agent);
      const existing = groups.get(key);
      if (existing) existing.items.push(item);
      else groups.set(key, { key, label: attentionCategoryLabel(item.agent), iconId: attentionAgentIconId(item.agent), items: [item] });
    }
    return Array.from(groups.values());
  }, [standardVisibleItems]);
  const pendingRemaining = Math.max(0, pending.length - pendingVisible.length);
  const serverRemaining = page?.remaining_count ?? (page?.next_cursor ? 1 : 0);
  const totalRemaining = serverRemaining + (view === "for_you" ? pendingRemaining : 0);
  const handleShowMore = useCallback(async () => {
    if (loadingMore) return;
    const currentTotal = (page?.live?.length ?? 0) + visibleItems.length + pendingVisible.length;
    const nextBudget = Math.max(baseCap, currentTotal) + 1;
    if (page?.next_cursor) {
      const ok = await refresh(page.next_cursor, 1);
      if (ok && isCurrentRef.current()) {
        totalBudgetRef.current = nextBudget;
        setTotalBudget(nextBudget);
      }
      return;
    }
    if (pendingRemaining > 0) {
      totalBudgetRef.current = nextBudget;
      setTotalBudget(nextBudget);
    }
  }, [loadingMore, baseCap, page?.live?.length, page?.next_cursor, visibleItems.length, pendingVisible.length, refresh, pendingRemaining]);
  const totalNeedsYou = (page?.needs_you_count ?? 0) + pending.length;
  const hasAnyVisible = Boolean(
    page?.live?.length ||
    visibleItems.length ||
    pendingVisible.length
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
      <div data-app-measured className="inline-flex min-h-11 flex-1 max-w-[var(--app-workspace-content-max-width,var(--container-md))] items-center gap-1 rounded-[11px] bg-[color:var(--app-segmented-track-surface)] p-[3px] text-sm" role="group" aria-label="Feed view">
        <Button variant="ghost" aria-pressed={view === "for_you"} onClick={() => setView("for_you")} data-voice-control-id="feed.attention.for_you" className="min-h-11 h-auto flex-1 whitespace-normal rounded-[8px] px-2 py-1.5 text-center text-one-heading font-medium text-muted-foreground shadow-none hover:text-foreground aria-pressed:bg-[color:var(--app-card-surface-default-solid)] aria-pressed:font-semibold aria-pressed:text-[color:var(--app-accent)] aria-pressed:shadow-[0_1px_2.5px_rgba(0,0,0,0.10)] dark:aria-pressed:bg-white/[0.13] sm:px-3">Priority</Button>
        <Button variant="ghost" aria-pressed={view === "following"} onClick={() => setView("following")} className="min-h-11 h-auto flex-1 whitespace-normal rounded-[8px] px-2 py-1.5 text-center text-one-heading font-medium text-muted-foreground shadow-none hover:text-foreground aria-pressed:bg-[color:var(--app-card-surface-default-solid)] aria-pressed:font-semibold aria-pressed:text-[color:var(--app-accent)] aria-pressed:shadow-[0_1px_2.5px_rgba(0,0,0,0.10)] dark:aria-pressed:bg-white/[0.13] sm:px-3">Following</Button>
        <Button variant="ghost" onClick={() => window.dispatchEvent(new Event(FEED_SEARCH_OPEN_EVENT))} data-voice-control-id="feed.attention.all_activity" className="min-h-11 h-auto flex-1 whitespace-normal rounded-[8px] px-2 py-1.5 text-center text-one-heading font-medium text-muted-foreground shadow-none hover:text-foreground sm:px-3">All activity</Button>
      </div>
      <Button variant="ghost" size="compact" onClick={() => void openPrefs()} aria-label="Feed preferences">Preferences</Button>
    </div>
    <div className="flex items-center justify-between px-1">
      <button
        type="button"
        aria-pressed={view === "needs_you"}
        onClick={() => setView(view === "needs_you" ? "for_you" : "needs_you")}
        data-voice-control-id="feed.attention.needs_you"
        className="relative isolate touch-manipulation active:enabled:duration-0 active:enabled:opacity-[0.86] rounded-lg inline-flex min-h-11 h-auto items-center py-1 text-xs font-semibold text-muted-foreground hover:text-foreground aria-pressed:text-[color:var(--app-accent)]"
      >
        Needs you{totalNeedsYou ? ` · ${totalNeedsYou}` : ""}
        <MaterialRipple variant="none" effect="glass" disableHover />
      </button>
      {view === "needs_you" ? (
        <button
          type="button"
          onClick={() => setView("for_you")}
          className="relative isolate touch-manipulation active:enabled:duration-0 active:enabled:opacity-[0.86] rounded-lg inline-flex min-h-11 h-auto items-center py-1 text-xs font-medium text-[color:var(--app-accent)]"
        >
          Back to Priority
          <MaterialRipple variant="none" effect="glass" disableHover />
        </button>
      ) : null}
    </div>
    {page && !loading && (view === "for_you" || view === "needs_you") ? (
      <p className="px-1 text-sm text-[color:var(--app-secondary-label)]" data-testid="feed-attention-summary">
        {totalNeedsYou === 0 && !(page.live?.length) ? (
          "All caught up. Nothing needs you."
        ) : (
          <>
            {totalNeedsYou > 0 ? (
              <strong className="font-semibold text-[color:var(--app-label)]">{totalNeedsYou} need you</strong>
            ) : null}
            {totalNeedsYou > 0 && page.live?.length ? " · " : null}
            {page.live?.length ? (
              <span className="font-semibold text-[color:var(--app-destructive)]">
                {page.live.length === 1 ? "1 emergency" : `${page.live.length} emergencies`}
              </span>
            ) : null}
          </>
        )}
      </p>
    ) : null}
    {loading && !page ? <p role="status" className="py-4 text-sm text-muted-foreground">Loading…</p> : null}
    {failed ? <Button variant="ghost" onClick={() => void refresh(null, expandedLimit())}>Refresh Feed</Button> : null}
    {page?.live?.length ? <div className="space-y-1.5" data-testid="feed-attention-live">
      <p className="px-1 text-one-caption font-semibold text-[color:var(--app-destructive)]">Active emergency</p>
      <SettingsGroup
        separatorInset
        shellClassName="shadow-[inset_3px_0_0_var(--app-destructive),var(--app-card-shadow-standard)]"
      >{page.live.map(item =>
        <AttentionRow key={item.id} item={item} actions={actions} open={() => void open(item.id, item)} onOpenItem={onOpen} onResolved={() => handleResolved(view)} feedback={(value, operation) => void feedback(value, operation)} busy={busy} />)}</SettingsGroup>
    </div> : null}
    {urgentVisibleItems.length ? <div className="space-y-1.5" data-testid="feed-attention-urgent-section">
      <SettingsGroup
        separatorInset
        shellClassName="shadow-[inset_3px_0_0_var(--app-destructive),var(--app-card-shadow-standard)]"
      >{urgentVisibleItems.map(item =>
        <AttentionRow key={item.id} item={item} actions={actions} open={() => void open(item.id, item)} onOpenItem={onOpen} onResolved={() => handleResolved(view)} feedback={(value, operation) => void feedback(value, operation)} busy={busy} />)}</SettingsGroup>
    </div> : null}
    {groupedStandardItems.length > 1 ? (
      <SettingsGroup title="Today" headingClassName="mt-3 mb-2" separatorInset={false}>
        {groupedStandardItems.map(group => {
          const isOpen = Boolean(openCategories[group.key]);
          const firstItem = group.items[0]!;
          const topSummary = attentionTitle(firstItem, actions) + (group.items.length > 1 ? ` · +${group.items.length - 1} more` : "");
          const showAll = Boolean(categoryShowAll[group.key]);
          const visibleGroupItems = showAll ? group.items : group.items.slice(0, 5);
          const hiddenCount = Math.max(0, group.items.length - visibleGroupItems.length);
          return (
            <div key={group.key} data-testid={`feed-attention-category-group-${group.key}`} data-open={isOpen ? "true" : "false"}>
              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() => setOpenCategories(prev => ({ ...prev, [group.key]: !prev[group.key] }))}
                className="relative isolate touch-manipulation active:enabled:duration-0 grid min-h-[64px] w-full grid-cols-[30px_minmax(0,1fr)_auto_14px] items-center gap-x-2.5 bg-transparent px-3 py-2.5 text-left text-[color:var(--app-label)] transition-colors hover:bg-[color:var(--app-accent-tint)] active:opacity-75"
              >
                <span className="grid w-[30px] place-items-center">
                  <OneRosterAgentIcon agentId={group.iconId} className="size-[22px]" />
                </span>
                <span className="min-w-0 flex-1">
                  <RowLabel as="span" data-slot="settings-row-title" data-profile-role="name" className="block truncate leading-snug">
                    {topSummary}
                  </RowLabel>
                  <RowDescription as="span" className="mt-0.5 block truncate text-one-caption leading-snug text-[color:var(--app-secondary-label)]">
                    {group.label}
                  </RowDescription>
                </span>
                <span className="inline-flex shrink-0 items-center gap-1.5 text-one-caption font-medium text-[color:var(--app-secondary-label)]">
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-[color:var(--app-accent)]" />
                  <span>{group.items.length}</span>
                </span>
                <ChevronRight
                  aria-hidden="true"
                  className={`size-[14px] text-[color:var(--app-tertiary-label)] transition-transform motion-reduce:transition-none ${isOpen ? "rotate-90" : ""}`}
                />
                <MaterialRipple variant="none" effect="glass" disableHover />
              </button>
              {isOpen ? (
                <div className="border-t border-[color:var(--app-separator)] px-3 pb-2 sm:pl-[46px]" data-testid={`feed-attention-category-body-${group.key}`}>
                  <div className="divide-y divide-[color:var(--app-separator)]">
                    {visibleGroupItems.map(item => (
                      <AttentionRow
                        key={item.id}
                        item={item}
                        actions={actions}
                        open={() => void open(item.id, item)}
                        onOpenItem={onOpen}
                        onResolved={() => handleResolved(view)}
                        feedback={(value, operation) => void feedback(value, operation)}
                        busy={busy}
                        inCategory
                      />
                    ))}
                  </div>
                  {group.items.length > 5 ? (
                    <button
                      type="button"
                      data-testid={`feed-attention-category-show-more-${group.key}`}
                      onClick={() => setCategoryShowAll(prev => ({ ...prev, [group.key]: !prev[group.key] }))}
                      className="relative isolate touch-manipulation active:enabled:duration-0 active:enabled:opacity-[0.86] flex min-h-11 w-full items-center gap-1 border-t border-[color:var(--app-separator)] py-2.5 text-left text-one-caption font-medium text-[color:var(--app-accent)] hover:opacity-80"
                    >
                      {showAll ? "Show less" : `Show more · ${hiddenCount} more`}
                      <MaterialRipple variant="none" effect="glass" disableHover />
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </SettingsGroup>
    ) : standardVisibleItems.length ? (
      <SettingsGroup title="Today" headingClassName="mt-3 mb-2" separatorInset>{standardVisibleItems.map(item =>
        <AttentionRow key={item.id} item={item} actions={actions} open={() => void open(item.id, item)} onOpenItem={onOpen} onResolved={() => handleResolved(view)} feedback={(value, operation) => void feedback(value, operation)} busy={busy} />)}</SettingsGroup>
    ) : null}
    {view === "for_you" && pendingVisible.length ? <SettingsGroup separatorInset>{pendingVisible.map(action => <FeedActionableRow key={action.id} item={action} />)}</SettingsGroup> : null}
    {view === "digest" && page?.seller_digest ? <div className="rounded-xl border border-border/60 bg-[color:var(--app-card-surface-default-solid)] px-3.5 py-2.5 text-xs text-muted-foreground" data-testid="feed-attention-seller-digest">
      {page.seller_digest.subscriber_count === 1 ? "1 person" : `${page.seller_digest.subscriber_count} people`} accessed {page.seller_digest.scopes.map(feedScopeLabel).join(", ") || "your shared info"} this week · <span className="font-medium text-foreground">{formatUsd(page.seller_digest.earned_cents)} earned</span>
    </div> : null}
    {view === "needs_you" && pending.length ? <SettingsGroup separatorInset>{pending.map(action => <FeedActionableRow key={action.id} item={action} />)}</SettingsGroup> : null}
    {!loading && !failed && !hasAnyVisible ? <p className="py-5 text-center text-sm text-muted-foreground">{view === "needs_you" ? "Nothing needs you" : view === "following" ? "No updates from favourites yet" : "All clear"}</p> : null}
    {view === "digest" ? <Button variant="ghost" onClick={() => setView("for_you")}>Back to Priority</Button> : null}
    {totalRemaining > 0 ? <Button variant="ghost" disabled={loadingMore} aria-busy={loadingMore} data-testid="feed-attention-show-more" onClick={() => void handleShowMore()}>Show more ({totalRemaining} remaining)</Button> : null}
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
