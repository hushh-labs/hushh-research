"use client";

import { FeedPrerequisiteDetail } from "./feed-prerequisite-detail";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { FeedSmsSentTime } from "@/components/feed/feed-sms-sent-time";
import { DirectMessageLink } from "@/components/direct-messages/direct-message-link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Loader2, X } from "@/components/icons";

import { SettingsRow } from "@/components/app-ui/settings-ui";
import { AgentUpdateProgress } from "@/components/agent/agent-update-progress";
import { ConnectionPersonAvatar } from "@/components/connections/connection-person-avatar";
import { Button } from "@/components/ui/button";
import { Icon } from "@hushh/morphy/ui";
import { cn } from "@/lib/utils";
import { morphyToast as toast } from "@hushh/morphy/ui/morphy";
import { useArmedAction } from "@/lib/ui/use-armed-action";
import { ownerFacingConsentError } from "@/lib/consent/consent-owner-copy";
import { FeedRowMetadata, FeedRowTimestamp, FEED_INLINE_ROW_CLASSNAME } from "./feed-row-metadata";
import type {
  FeedActionButton,
  FeedActionable,
} from "@/lib/feed/use-feed-actionables";

/** Success is a decision's positive answer, so it takes the primary slot too. */
function isPrimaryTone(action: FeedActionButton): boolean {
  return action.tone === "primary" || action.tone === "success";
}

/**
 * A request that is only Accept (or Confirm) and Decline. Those two keep their
 * labels as accessible names but draw as a check and a cross, so the pair sits
 * beside the request instead of under it.
 */
function isDecisionPair(actions: FeedActionButton[]): boolean {
  if (actions.length !== 2) return false;
  const decline = actions.find((action) => /^decline$/i.test(action.label));
  const accept = actions.find((action) => /^(accept|confirm)$/i.test(action.label));
  return Boolean(decline && accept && decline !== accept && isPrimaryTone(accept));
}

function ActionButton({
  action,
  compact,
  dense,
  glyph,
  mobileLabel,
  runningActionKey,
  runAction,
}: {
  action: FeedActionButton;
  compact?: boolean;
  /** Draw the action as a check ("accept") or a cross ("decline"). */
  glyph?: "accept" | "decline";
  /** Tighter phone padding, for a row that carries a third quiet action. */
  dense?: boolean;
  mobileLabel?: string;
  runningActionKey: string | null;
  runAction: (action: FeedActionButton) => Promise<void>;
}) {
  // Irreversible actions (Deny / Decline / Cancel) require a confirming second
  // tap: the first tap arms the button ("Sure?") and auto-disarms after a few
  // seconds, so a stray tap can't reject a request or abort a running analysis.
  const confirmTap = useArmedAction();
  const { armed, disarm } = confirmTap;

  const runNow = () => {
    void runAction(action);
  };

  const showConfirm = action.confirm && armed;
  const actionsLocked = runningActionKey !== null;
  const isRunning = runningActionKey === action.key;

  useEffect(() => {
    if (!actionsLocked || isRunning) return;
    disarm();
  }, [actionsLocked, disarm, isRunning]);

  return (
    <Button
      type="button"
      size="compact"
      data-profile-role="action"
      title={glyph && !showConfirm ? action.label : undefined}
      variant={
        glyph
          ? "ghost"
          : showConfirm
            ? "destructive"
            : action.tone === "danger"
              ? "danger"
              : action.tone === "success"
                ? "success"
                : isPrimaryTone(action)
                  ? "default"
                  : "secondary"
      }
      disabled={action.disabled || actionsLocked}
      aria-label={
        action.confirm ? confirmTap.ariaLabel(action.label) : action.label
      }
      onClick={(event) => {
        // The row itself may be a link/button; never let an action bubble into it.
        event.stopPropagation();
        event.preventDefault();
        if (actionsLocked) return;
        if (action.confirm) {
          confirmTap.activate(runNow);
          return;
        }
        runNow();
      }}
      className={cn(
        glyph
          ? // The button is the 44px target; the glyph drawn inside is 28px.
            "!size-11 !min-w-11 shrink-0 !bg-transparent !p-0 hover:!bg-transparent"
          : "w-auto min-w-[4.75rem] max-w-full shrink-0 whitespace-nowrap px-3.5 font-semibold",
        !glyph &&
          compact &&
          "min-h-11 min-w-[4.25rem] rounded-full px-3.5 py-2",
        dense && "max-sm:px-3",
        // Below 375px the row itself opens the same Details (see onSelect),
        // so the icon steps aside and the two decisions keep one line.
        action.phoneIcon && "min-w-9 px-0 max-[374px]:hidden sm:px-3.5",
      )}
    >
      {glyph ? (
        <span
          className={cn(
            "inline-flex h-7 min-w-7 items-center justify-center rounded-full",
            showConfirm
              ? "bg-[color:var(--app-destructive)] px-3 text-white"
              : glyph === "accept"
                ? "bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)]"
                : "bg-[color:var(--app-neutral-fill)] text-[color:var(--app-label)]",
          )}
        >
          {isRunning ? (
            <Loader2 aria-hidden="true" className="size-4 animate-spin" />
          ) : showConfirm ? (
            confirmTap.label(action.label)
          ) : glyph === "accept" ? (
            <Check aria-hidden="true" weight="bold" className="size-4" />
          ) : (
            <X aria-hidden="true" weight="bold" className="size-4" />
          )}
        </span>
      ) : null}
      {!glyph && isRunning ? (
        <Icon icon={Loader2} size="xs" className="animate-spin" />
      ) : null}
      {glyph ? null : action.phoneIcon && !isRunning ? (
        <>
          <Icon
            icon={action.phoneIcon}
            size="sm"
            aria-hidden="true"
            className="sm:hidden"
          />
          <span aria-hidden="true" className="hidden sm:inline">
            {action.label}
          </span>
        </>
      ) : mobileLabel && !showConfirm ? (
        <>
          <span aria-hidden="true" className="sm:hidden">
            {mobileLabel}
          </span>
          <span aria-hidden="true" className="hidden sm:inline">
            {action.label}
          </span>
        </>
      ) : action.confirm ? (
        confirmTap.label(action.label)
      ) : (
        action.label
      )}
    </Button>
  );
}

function mobileDecisionLabel(action: FeedActionButton): string | undefined {
  const label = action.label.toLowerCase();
  // "Deny" is already short and pairs with "Allow"; only the longer refusals
  // fold to "Decline" on a phone.
  if (action.tone === "danger" && /\b(decline|reject)\b/.test(label)) {
    return "Decline";
  }
  if (isPrimaryTone(action) && /\b(accept|approve|confirm)\b/.test(label)) {
    if (/\buntil you stop\b/.test(label)) {
      return "Accept · Until off";
    }
    const duration = label.match(
      /\b(\d+)\s*(minute|minutes|min|hour|hours|hr|hrs|day|days)\b/,
    );
    if (duration) {
      const unit =
        duration[2]!.startsWith("hour") || duration[2]!.startsWith("hr")
          ? "h"
          : duration[2]!.startsWith("day")
            ? "d"
            : "m";
      return `Accept · ${duration[1]}${unit}`;
    }
    return "Accept";
  }
  return undefined;
}

function ActionButtons({
  actions,
  compact = false,
  phoneActions,
}: {
  actions: FeedActionButton[];
  compact?: boolean;
  phoneActions?: FeedActionButton[];
}) {
  const runningRef = useRef(false);
  const [runningActionKey, setRunningActionKey] = useState<string | null>(null);

  const runAction = async (action: FeedActionButton) => {
    // State does not update until React renders again. The ref closes the
    // same-tick window in which two sibling buttons could both start work.
    if (runningRef.current) return;
    runningRef.current = true;
    setRunningActionKey(action.key);
    try {
      await action.run();
    } catch (error) {
      toast.error(ownerFacingConsentError(error, "That didn't go through. Try again."));
    } finally {
      runningRef.current = false;
      setRunningActionKey(null);
    }
  };

  if (!actions.length) return null;
  const responsiveActions = (content: ReactNode) => phoneActions?.length ? (
    <>
      <div data-testid="feed-phone-actions" className="flex items-center gap-1.5 sm:hidden">
        {phoneActions.map(action => <ActionButton key={action.key} action={action} compact={compact}
          runningActionKey={runningActionKey} runAction={runAction} />)}
      </div>
      <div className="hidden sm:flex">{content}</div>
    </>
  ) : content;
  if (compact && isDecisionPair(actions)) {
    const decline = actions.find((action) => /^decline$/i.test(action.label))!;
    const accept = actions.find((action) => action !== decline)!;
    return responsiveActions(
      <div
        data-testid="feed-action-buttons"
        data-decision-glyphs=""
        className="flex flex-nowrap items-center justify-end"
      >
        {[
          [decline, "decline"],
          [accept, "accept"],
        ].map(([action, glyph]) => (
          <ActionButton
            key={(action as FeedActionButton).key}
            action={action as FeedActionButton}
            glyph={glyph as "accept" | "decline"}
            runningActionKey={runningActionKey}
            runAction={runAction}
          />
        ))}
      </div>
    );
  }
  const dense = actions.some((action) => Boolean(action.phoneIcon));
  const renderAction = (
    action: FeedActionButton,
    mobileLabel?: string,
  ) => (
    <ActionButton
      key={action.key}
      action={action}
      compact={compact}
      dense={dense}
      mobileLabel={mobileLabel}
      runningActionKey={runningActionKey}
      runAction={runAction}
    />
  );

  if (actions.length <= 2) {
    const primary = actions.find(isPrimaryTone) ?? actions[actions.length - 1]!;
    const secondary = actions.find((action) => action !== primary);
    return responsiveActions(
      <div
        data-testid="feed-action-buttons"
        className="flex w-auto min-w-0 shrink-0 flex-nowrap items-center justify-end gap-1.5"
      >
        {secondary
          ? renderAction(secondary, mobileDecisionLabel(secondary))
          : null}
        {renderAction(primary, mobileDecisionLabel(primary))}
      </div>
    );
  }

  // Keep decisions on one track. Scoped consent requests use their existing
  // full Review surface on phones, where the scope cannot fit beside decisions.
  return responsiveActions(
    <div
      data-testid="feed-action-buttons"
      className={cn(
        "flex w-auto min-w-0 shrink-0 flex-nowrap items-center justify-end gap-1.5",
        dense && "max-sm:flex-nowrap",
      )}
    >
      {actions.map((action) => renderAction(action))}
    </div>
  );
}

function CompactFeedRowCopy({
  source,
  title,
  description,
  indicator,
}: {
  source?: string;
  title: ReactNode;
  description?: ReactNode;
  indicator?: ReactNode;
}) {
  const hasDescription = Boolean(description);
  const hasMetaLine = Boolean(source || hasDescription);
  return (
    <span data-slot="feed-inline-copy" className="flex min-w-0 items-start gap-1.5 whitespace-normal">
      {indicator}
      <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
        <span data-profile-role="name" className="block leading-snug">{title}</span>
        {hasMetaLine ? (
          <span className="mt-0.5 block text-one-caption leading-snug text-[color:var(--app-secondary-label)]">
            {source ? (
              <span data-slot="feed-source-label" className="font-medium text-[color:var(--app-secondary-label)]">
                {source}
              </span>
            ) : null}
            {source && hasDescription ? <span aria-hidden="true"> · </span> : null}
            {hasDescription ? (
              <span data-slot="feed-event-description" data-profile-role="description">
                {description}
              </span>
            ) : null}
          </span>
        ) : null}
      </span>
    </span>
  );
}

function FeedActionableIdentity({
  person,
  compact = false,
}: {
  person: NonNullable<FeedActionable["person"]>;
  compact?: boolean;
}) {
  return (
    <ConnectionPersonAvatar userId={person.userId} personRef={person.personRef} minimumHitArea={compact}
      label={person.displayName}
      photoUrl={person.photoUrl}
      size={compact ? "compact" : "list"}
      className={cn(
        "bg-[color:var(--app-neutral-fill)] text-one-label font-semibold text-[color:var(--app-secondary-label)]",
        compact && "size-[26px]",
      )}
      testId="feed-actionable-avatar"
    />
  );
}

/**
 * A live "Needs you" row: a pending request or in-flight task with its inline
 * actions. Reuses SettingsRow — a consent row is a whole-row Review link; a
 * running debate row taps to resume and keeps a Cancel action; request rows
 * (location / connection) carry their Approve/Deny buttons in the trailing
 * slot. SettingsRow's split-primary handling keeps the row tap and the
 * trailing buttons from nesting.
 */
export function FeedActionableRow({ item, onNavigate }: { item: FeedActionable; onNavigate?: (href: string) => void }) {
  const [prerequisiteOpen, setPrerequisiteOpen] = useState(false);
  const isLive = item.emphasis === "emergency";
  const indicator = item.spinning || isLive ? (
    <span aria-hidden="true" className={cn(
      "h-1.5 w-1.5 shrink-0 rounded-full animate-pulse motion-reduce:animate-none",
      isLive ? "bg-emerald-500" : "bg-accent",
    )} />
  ) : null;
  const router = useRouter();
  const hasActions = item.actions.length > 0;
  const leading = (
    <span className="grid w-[30px] place-items-center">
      {item.person && item.sourceLabel !== "Location" ? (
        <FeedActionableIdentity person={item.person} compact />
      ) : (
        <span data-slot="feed-domain-icon" className="grid size-[22px] place-items-center text-[color:var(--app-label)]" aria-hidden="true">
          <item.icon className="size-[22px]" />
        </span>
      )}
    </span>
  );

  const shared = {
    layout: "settings",
    density: "compact",
    leading,
    leadingInteractive: item.sourceLabel !== "Location" && Boolean(item.person?.userId || item.person?.personRef),
    title: item.smsEmergency ? (
      <span className="block min-w-0 space-y-0.5 py-1">
        {item.sourceLabel ? <span data-slot="feed-source-label" className="block text-xs font-medium text-muted-foreground">{item.sourceLabel}</span> : null}
        <span data-profile-role="name" className="block whitespace-normal [overflow-wrap:anywhere]">{item.title}</span>
        <span data-profile-role="description" data-slot="feed-event-description" className="flex items-center gap-1.5 whitespace-normal text-muted-foreground">{indicator}{item.description}</span>
        <FeedSmsSentTime timestamp={item.displayTimestamp} />
      </span>
    ) : item.updateProgress ? (
      <span className="block min-w-0 space-y-2 py-1">
        <FeedRowMetadata source={item.sourceLabel} title={item.title} description={item.description} indicator={indicator} />
        <AgentUpdateProgress update={item.updateProgress} />
      </span>
    ) : <CompactFeedRowCopy source={item.sourceLabel} title={item.title} description={item.description} indicator={indicator} />,
    ariaLabel: item.smsEmergency ? undefined : [item.title, item.description].filter(Boolean).join(". "),
    textOverflow: "wrap",
    trailing: hasActions ? (
      <div
        data-slot="feed-actionable-trailing"
        className="flex shrink-0 flex-col items-end justify-center gap-1"
      >
        {!item.smsEmergency ? <FeedRowTimestamp timestamp={item.displayTimestamp} /> : null}
        <ActionButtons actions={item.actions} phoneActions={item.phoneActions} compact />
      </div>
    ) : !item.smsEmergency ? (
      <FeedRowTimestamp timestamp={item.displayTimestamp} />
    ) : null,
    trailingInteractive: hasActions,
    className: cn(
      FEED_INLINE_ROW_CLASSNAME,
      "[--settings-row-py:8px] [&>button]:min-h-[64px] [&>a]:min-h-[64px] [&>div.grid]:min-h-[64px]",
    ),
    stackTrailingOnMobile: false,
    testId: `feed-actionable-${item.id}`,
  } as const;

  // A row with inline actions must not also wrap those buttons in a link. For
  // scoped connections the explicit Review action owns navigation; for an
  // imperative row SettingsRow renders the primary action and trailing actions
  // as siblings. Both shapes avoid invalid button-in-link/button DOM.
  const NavigationLink = item.href?.startsWith("/one/messages?") ? DirectMessageLink : Link;
  const row =
    item.href && !hasActions && !shared.leadingInteractive ? (
      <SettingsRow asChild {...shared} chevron={item.chevron}>
        <NavigationLink
          href={item.href}
          onClick={() => onNavigate?.(item.href!)}
          prefetch={false}
          aria-label={item.smsEmergency ? undefined : [item.title, item.description].filter(Boolean).join(". ")}
        />
      </SettingsRow>
    ) : (
      <SettingsRow {...shared} chevron={item.chevron} onClick={item.affectedRequests?.length ? () => setPrerequisiteOpen(true) : item.onSelect ?? (item.href ? () => {
        onNavigate?.(item.href!);
        if (router) router.push(item.href!);
        else if (typeof window !== "undefined") window.location.assign(item.href!);
      } : undefined)} />
    );

  return <>{row}{prerequisiteOpen && item.affectedRequests?.length ? <FeedPrerequisiteDetail
    requests={item.affectedRequests} onClose={() => setPrerequisiteOpen(false)} onNavigate={onNavigate}
    actions={<ActionButtons actions={item.actions.map(action => ({ ...action, run: () => {
      setPrerequisiteOpen(false); return action.run();
    } }))} />} /> : null}</>;
}
