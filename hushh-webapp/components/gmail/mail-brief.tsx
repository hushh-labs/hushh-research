"use client";

import { useId, useRef, useState } from "react";
import {
  ArrowRightLeft,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  FileText,
  Layers,
  Loader2,
  Mail,
  MoreHorizontal,
  PenLine,
  TrendingUp,
  Workflow,
} from "@/components/icons";
import type { PointerEvent, ReactNode } from "react";

import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { SwipeKeepRemoveRow } from "@/components/app-ui/swipe-keep-remove-row";

import type {
  AttentionItem,
  BriefEvidence,
  BriefStage,
  MailBrief,
  Obligation,
  UpdateItem,
} from "@/lib/mail/mail-brief-client";
import { cardBadge, cardNotes, firstName } from "@/lib/mail/mail-card-badge";
import { askedLine, daysUntil, whyLines } from "@/lib/mail/mail-why-lines";
import type { ReminderRow } from "@/lib/mail/mail-reminder-model";
import { foldAttentionRepeats, foldUpdateRepeats } from "@/lib/mail/mail-repeats";
import {
  briefStageLine,
  mailBriefFailureCopy,
  type MailFailureCopy,
} from "@/lib/mail/mail-overview-copy";
import type { ReceiptPriceUpdate } from "@/lib/mail/receipt-price-update";
import type { BriefPart } from "@/lib/mail/use-mail-brief";
import { mailAvatarIdentity, mailReceiverIdentity, type MailboxPortrait } from "@/lib/mail/mail-avatar-identity";
import connectType from "@hushh/morphy/ui/connect-type-scale.module.css";
import styles from "./mail-brief.module.css";
import mailStyles from "./mail-workspace.module.css";
import { MailCardAvatars } from "./mail-card-avatars";
import { MailOverviewBanner, type OverviewBannerProps } from "./mail-overview-banner";
import { MailQuickActions, type ShortcutMailbox } from "./mail-quick-actions";
import { MailReviewDialog } from "./mail-review-dialog";
import { MailDraftGuidance } from "./mail-draft-guidance";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { MailAttentionRail } from "./mail-attention-rail";
import { MailCardMenu, type CardActions } from "./mail-card-menu";
import { MailReminders, type ReminderActions } from "./mail-reminders";
import { MailOriginTag } from "./mail-origin-tag";
import type { WhyTarget } from "./mail-brief-why";

/** What a draft button asks for. `key` ties the button to its busy and failure state. */
export type DraftRequest = { tone?: import("@/lib/services/mail-followups-service").DraftTone; instructions?: string; key: string; sourceId: string; draft: string | null };

/** How many attention cards the Overview shows before "Show all N". */
export const OVERVIEW_ATTENTION_LIMIT = 4;

/** How many Recent updates are drawn at once. Each "Show more" adds one more page, so a long week stays light to scroll. */
export const UPDATES_PAGE_SIZE = 10;

const DRAFT_LABEL = { draft_reply: "Draft reply", draft_followup: "Draft follow-up" } as const;

/** The proof behind some obligations, each message and quote once. A settled one adds what settled it. */
function obligationEvidence(obligations: Obligation[]): BriefEvidence[] {
  const seen = new Set<string>();
  return obligations
    .flatMap(obligation => [...obligation.evidence, ...(obligation.resolution ? [obligation.resolution] : [])])
    .filter(row => {
      const key = `${row.sourceId}\u0000${row.quote}`;
      return seen.has(key) ? false : (seen.add(key), true);
    });
}

/**
 * Hint handlers for a draft button: the owner is about to press it. A mouse hovering, the keyboard
 * focusing it and a finger going down all say so before the click lands.
 */
function draftIntent(hint: ((request: DraftRequest) => void) | undefined, request: DraftRequest) {
  if (!hint) return {};
  return {
    onPointerEnter: (event: PointerEvent<HTMLElement>) => {
      if (event.pointerType === "mouse") hint(request);
    },
    onPointerDown: () => hint(request),
    onFocus: () => hint(request),
  };
}

/** Same hint for opening a card's email: the pointer arrives, the key focus lands, a finger goes down. */
function openIntent(hint: ((sourceId: string) => void) | undefined, sourceId: string) {
  if (!hint) return {};
  return {
    onPointerEnter: (event: PointerEvent<HTMLElement>) => {
      if (event.pointerType === "mouse") hint(sourceId);
    },
    onPointerDown: () => hint(sourceId),
    onFocus: () => hint(sourceId),
  };
}

export function AttentionCard({
  item,
  primary = false,
  mailboxAddress,
  mailboxPortrait,
  now,
  busy,
  failure,
  onWhy,
  onDraft,
  onGuide,
  onDraftIntent,
  onOpenIntent,
  onMore,
}: {
  item: AttentionItem;
  primary?: boolean;
  mailboxAddress?: string | null;
  mailboxPortrait?: MailboxPortrait | null;
  now?: Date;
  busy: boolean;
  failure: string | null;
  onWhy: (target: WhyTarget) => void;
  onDraft: (request: DraftRequest) => void;
  onGuide?: (trigger: HTMLButtonElement) => void;
  /** The owner is reaching for the draft button (hover, focus, the start of a tap). Only a hint. */
  onDraftIntent?: (request: DraftRequest) => void;
  /** The owner is reaching for the card's email. Only a hint, so it can be read ahead. */
  onOpenIntent?: (sourceId: string) => void;
  /** Opens the additional actions from the card detail. */
  onMore?: (item: AttentionItem) => void;
}) {
  const label = item.context
    ? `${item.context} · ${item.kind === "follow_up" ? "Follow-up" : "Reply"}`
    : item.person;
  const titleId = useId();
  const mailboxId = useId();
  const mailbox = item.origin?.address;
  const mailboxDescription = mailbox ? mailboxId : undefined;
  const [detailOpen, setDetailOpen] = useState<boolean | null>(null);
  const detailTrigger = useRef<HTMLButtonElement>(null);
  const restoreDetailFocus = useRef(true);
  // A conversation can hold several independent requests. They share one card; each keeps its own
  // proof, due date and state, and settling one never removes the others.
  const several = item.obligations.length > 1;
  const open = item.obligations.filter(obligation => obligation.status === "open");
  const openMail = () => {
    const source = item.evidence.find(row => row.sourceId === item.action.sourceId);
    onWhy(source ? { title: item.title, evidence: [source], openFirst: true } : { title: item.title, evidence: item.evidence });
  };
  // The detail shows the strongest badge, with all supporting notes in "Why this?".
  const badge = cardBadge(item.priority, item.signals);
  const why = () =>
    onWhy({
      title: item.title,
      reason: [
        several ? `${open.length} of ${item.obligations.length} requests in this conversation still need you.` : item.reason,
        // Who asked whom, what is owed and why that date, counted from today when this opens.
        ...(several ? [askedLine(item)] : whyLines(item, new Date())),
        ...cardNotes(item.priority, item.signals),
      ]
        .filter(Boolean)
        .join(" "),
      evidence: several ? obligationEvidence(open) : item.evidence,
    });
  const today = now ?? new Date();
  const overdue = several && open.some(({ due }) => due && (daysUntil(due.date, today) ?? 0) < 0);
  const meta = several
    ? `${open.length} ${open.length === 1 ? "task" : "tasks"}${overdue ? " · overdue" : ""}`
    : item.due?.label ?? item.term ?? (item.kind === "follow_up" ? "Follow-up" : "Reply");
  const followup = item.action.kind === "draft_followup";
  const draft = { key: item.id, sourceId: item.action.sourceId, draft: item.action.draft };
  const handOff = (action: () => void) => {
    if (detailOpen) {
      restoreDetailFocus.current = false;
      setDetailOpen(false);
    }
    action();
  };
  const sender = item.evidence.find(row => row.sourceId === item.action.sourceId && row.direction === "received");
  const senderIdentity = mailAvatarIdentity(sender?.from ?? item.person, sender?.senderAddress);
  const receiverIdentity = mailReceiverIdentity(item.origin, mailboxAddress, mailboxPortrait);
  function openDetails(trigger: HTMLButtonElement) {
    detailTrigger.current = trigger;
    restoreDetailFocus.current = true;
    setDetailOpen(true);
  }
  const whyButton = (
    <button type="button" className={styles.link} aria-describedby={!detailOpen ? mailboxDescription : undefined} onClick={() => handOff(why)} data-testid="why-this">
      <Workflow aria-hidden="true" className="size-4 shrink-0" />
      Why this?
    </button>
  );
  const draftButton = (
    <button
      type="button"
      className={`${styles.pill} ${primary || detailOpen ? styles.pillPrimary : ""}`}
      disabled={busy}
      aria-busy={busy}
      aria-describedby={!detailOpen ? mailboxDescription : undefined}
      onClick={event => {
        const trigger = detailOpen ? detailTrigger.current : event.currentTarget;
        if (detailOpen) setDetailOpen(false);
        if (onGuide && trigger) onGuide(trigger);
        else onDraft(draft);
      }}
      {...draftIntent(onDraftIntent, draft)}
      data-testid="attention-action"
    >
      {busy ? (
        <Loader2 aria-hidden="true" className="size-4 shrink-0 animate-spin" />
      ) : followup ? (
        <Mail aria-hidden="true" className="size-4 shrink-0" />
      ) : (
        <PenLine aria-hidden="true" className="size-4 shrink-0" />
      )}
      {busy ? "Preparing…" : DRAFT_LABEL[item.action.kind]}
    </button>
  );
  return (
    <li className={styles.cardItem}>
      <article className={styles.card} aria-labelledby={titleId} data-testid="attention-card">
        <p className={styles.cardSender}>
          <span className={styles.cardLabel} data-testid="attention-sender">{label}</span>
        </p>
        {mailbox ? <span id={mailboxId} hidden>Mailbox: {mailbox}</span> : null}
        <h3 id={titleId} className={styles.cardTitle} data-testid="attention-title">{item.title}</h3>
        <button
          type="button"
          className={styles.cardOpen}
          aria-label={`View details: ${item.title}`}
          aria-describedby={mailboxDescription}
          aria-haspopup="dialog"
          onClick={event => openDetails(event.currentTarget)}
          {...openIntent(onOpenIntent, item.action.sourceId)}
          data-testid="attention-open"
        />
        <hr className={styles.rule} />
        <div className={styles.metaFoot}>
          <MailCardAvatars sender={senderIdentity} receiver={receiverIdentity} onOpen={openDetails} />
          <div className={styles.cardMeta}>
            <span className={styles.fact} data-testid="attention-meta">
              <Clock aria-hidden="true" className="size-4 shrink-0" />
              <span>{meta}</span>
            </span>
            {whyButton}
          </div>
        </div>
        <div className={styles.actionRow}>{draftButton}</div>
      </article>
      {failure ? <p className={styles.fail} role="alert">{failure}</p> : null}
      {detailOpen !== null ? (
        <AdaptiveDetailSurface
          open={detailOpen === true}
          onOpenChange={setDetailOpen}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const nextDialogFocused = document.activeElement?.closest('[role="dialog"][data-state="open"]');
            if (restoreDetailFocus.current && !nextDialogFocused) {
              detailTrigger.current?.focus({ preventScroll: true });
            }
          }}
          eyebrow={<span className={styles.detailSender}>{label}</span>}
          title={item.title}
          headerTextOverflow="wrap"
          mobilePresentation="sheet"
          desktopMaxWidthClassName="sm:!max-w-[520px]"
          surfaceClassName={`${connectType.surface} ${mailStyles.typography} ${mailStyles.portal}`}
        >
          <div className={styles.detail} data-testid="attention-detail">
            <MailOriginTag origin={item.origin} wrap showLabel />
            {badge ? (
              <button
                type="button"
                className={styles.badge}
                onClick={() => handOff(why)}
                aria-label={`${badge.label}. Why this?`}
                data-testid="attention-badge"
                data-badge={badge.kind}
              >
                {badge.label}
              </button>
            ) : null}
            {item.summary ? (
              <p className={styles.cardSummary} data-testid="attention-summary">
                {item.summary}
              </p>
            ) : null}
            <hr className={styles.rule} />
            {several ? (
              <ul className={styles.obligations} data-testid="attention-obligations" aria-label="Requests in this conversation">
                {item.obligations.map(obligation => (
                  <li
                    key={obligation.id}
                    className={styles.obligation}
                    data-status={obligation.status}
                    data-testid="attention-obligation"
                  >
                    <span className={styles.obligationMark} aria-hidden="true">
                      {obligation.status === "resolved" ? <CheckCircle2 className="size-4" /> : <span className={styles.obligationDot} />}
                    </span>
                    <button
                      type="button"
                      className={styles.obligationText}
                      onClick={() =>
                        handOff(() => onWhy({
                          title: obligation.title,
                          reason: obligation.reason,
                          evidence: obligationEvidence([obligation]),
                        }))
                      }
                      aria-label={`${obligation.status === "resolved" ? (obligation.closedBy?.outcome === "cancelled" ? "Withdrawn" : "Done") : "Open"}: ${obligation.title}. Why this?`}
                    >
                      <span className={styles.obligationTitle}>{obligation.title}</span>
                      <span className={styles.obligationNote}>
                        {obligation.status === "resolved"
                          ? [obligation.closedBy?.outcome === "cancelled" ? "Withdrawn" : "Done", obligation.due?.label ?? obligation.term].filter(Boolean).join(" · ")
                          : obligation.due?.label ?? obligation.term ?? "Open"}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            <div className={styles.facts}>
              {item.due ? (
                <span className={styles.fact} data-testid="attention-due">
                  <FileText aria-hidden="true" className="size-4 shrink-0" />
                  <span>{item.due.label}</span>
                </span>
              ) : null}
              {item.term ? (
                <span className={styles.fact} data-testid="attention-term">
                  {!item.due ? <FileText aria-hidden="true" className="size-4 shrink-0" /> : null}
                  <span>{item.term}</span>
                </span>
              ) : null}
              {item.repeatCount ? (
                <span className={styles.fact} data-testid="attention-repeat">
                  <Layers aria-hidden="true" className="size-4 shrink-0" />
                  <span>Repeated {item.repeatCount} times</span>
                </span>
              ) : null}
            </div>
            <div className={styles.metaFoot}>
              <MailCardAvatars sender={senderIdentity} receiver={receiverIdentity} />
              {whyButton}
            </div>
            <div className={styles.actionRow}>
              {draftButton}
              {onMore ? (
                <button
                  type="button"
                  className={styles.moreButton}
                  aria-label={`More for ${item.title}`}
                  aria-haspopup="dialog"
                  onClick={() => handOff(() => onMore(item))}
                  data-testid="attention-more"
                >
                  <MoreHorizontal aria-hidden="true" className="size-5" />
                </button>
              ) : (
                <button type="button" className={styles.link} onClick={() => handOff(openMail)}>
                  View email
                </button>
              )}
            </div>
          </div>
        </AdaptiveDetailSurface>
      ) : null}
    </li>
  );
}

function SectionState({
  failure,
  children,
  onRetry,
  onReconnect,
  onUnlock,
}: {
  failure?: MailFailureCopy | null;
  children?: ReactNode;
  onRetry: () => void;
  onReconnect: () => void;
  onUnlock: () => void;
}) {
  return (
    <div className={styles.state} role={failure ? "alert" : "status"}>
      <p>{failure ? failure.message : children}</p>
      {failure?.action ? (
        <button
          type="button"
          className={styles.link}
          onClick={
            failure.action === "retry" ? onRetry : failure.action === "reconnect" ? onReconnect : onUnlock
          }
        >
          {failure.action === "retry" ? "Try again" : failure.action === "reconnect" ? "Reconnect" : "Unlock"}
        </button>
      ) : null}
    </div>
  );
}

/** What the update is, drawn so it can be told apart at a glance: a tick, a change, a document. */
const UPDATE_ICON = {
  approval: Check,
  confirmation: Check,
  change: ArrowRightLeft,
  received: FileText,
} as const;

function UpdateRow({
  item,
  busy,
  failure,
  onWhy,
  onDraft,
  onDraftIntent,
  onRemove,
}: {
  item: UpdateItem;
  busy: boolean;
  failure: string | null;
  onWhy: (target: WhyTarget) => void;
  onDraft: (request: DraftRequest) => void;
  onDraftIntent?: (request: DraftRequest) => void;
  /** Takes the update off the Overview. Given, the row can be held and moved, like a row of the Feed. */
  onRemove?: (item: UpdateItem) => Promise<void>;
}) {
  const Icon = UPDATE_ICON[item.kind];
  // Informational notices have no reply action, even if Gmail marked them important.
  const badge = item.action.kind === "thank" ? cardBadge(item.priority, item.signals) : null;
  const thank = item.action.kind === "thank" ? item.action : null;
  // The message the update is about, shown as the owner's own mail. The line above already says why.
  const source = item.evidence[0];
  const reason = [item.line, ...cardNotes(item.priority, item.signals)].join(" ");
  const body = (
    <>
      <span className={styles.rowIcon} data-kind={item.kind} aria-hidden="true">
        <Icon className="size-5" />
      </span>
      <div className={styles.rowText}>
        <div className={styles.rowHead}>
          <h3 className={styles.rowTitle}>{item.title}</h3>
          {badge ? (
            <button
              type="button"
              className={styles.badge}
              onClick={() => onWhy({ title: item.title, reason, evidence: item.evidence })}
              aria-label={`${badge.label}. Why this?`}
              data-testid="update-badge"
              data-badge={badge.kind}
            >
              {badge.label}
            </button>
          ) : null}
        </div>
        <p className={styles.rowLine}>{item.line}</p>
        {item.repeatCount ? (
          <p className={styles.rowStamp} data-testid="update-repeat">
            Repeated {item.repeatCount} times
          </p>
        ) : null}
        <MailOriginTag origin={item.origin} />
        {source ? (
          <button
            type="button"
            className={styles.link}
            onClick={() => onWhy({ title: item.title, reason, evidence: [source], openFirst: true })}
            data-testid="update-view-email"
          >
            View email
          </button>
        ) : null}
        {failure ? (
          <p className={styles.fail} role="alert">
            {failure}
          </p>
        ) : null}
      </div>
      {thank ? (
        <div className={styles.rowAction}>
          <button
            type="button"
            className={styles.link}
            disabled={busy}
            aria-busy={busy}
            onClick={() => onDraft({ key: item.id, sourceId: thank.sourceId, draft: thank.draft })}
            {...draftIntent(onDraftIntent, { key: item.id, sourceId: thank.sourceId, draft: thank.draft })}
            data-testid="update-action"
          >
            {busy ? (
              <Loader2 aria-hidden="true" className="size-4 animate-spin" />
            ) : (
              <PenLine aria-hidden="true" className="size-4" />
            )}
            {busy ? "Preparing…" : `Thank ${firstName(item.person)}`}
          </button>
        </div>
      ) : null}
    </>
  );
  if (!onRemove) {
    return (
      <li className={styles.row} data-testid="update-row">
        {body}
      </li>
    );
  }
  // Swipe one way to remove, the other to keep, or hold to confirm: the Feed's gesture. The buttons on the row keep their taps.
  return (
    <SwipeKeepRemoveRow
      region
      label={item.title}
      confirmTitle="Remove this update?"
      className={styles.rowShell}
      surfaceClassName={styles.row}
      testId="update-row"
      onRemove={() => onRemove(item)}
    >
      {body}
    </SwipeKeepRemoveRow>
  );
}

function ReceiptUpdateRow({
  update,
  onOpen,
}: {
  update: ReceiptPriceUpdate;
  onOpen: (findingId: string) => void;
}) {
  return (
    <li className={styles.row} data-testid="receipt-update-row">
      <span className={styles.rowIcon} aria-hidden="true">
        <TrendingUp className="size-5" />
      </span>
      <div className={styles.rowText}>
        <h3 className={styles.rowTitle}>{update.title}</h3>
        <p className={styles.rowLine}>{update.line}</p>
      </div>
      <div className={styles.rowAction}>
        <button
          type="button"
          className={styles.link}
          onClick={() => onOpen(update.findingId)}
          data-testid="open-in-receipts"
        >
          Open in Receipts
          <ChevronRight aria-hidden="true" className="size-4" />
        </button>
      </div>
    </li>
  );
}

export type MailBriefSectionsProps = {
  inlineSuggestions?: boolean;
  banner?: OverviewBannerProps;
  verifiedMailbox?: FollowupMailbox;
  mailboxes?: readonly ShortcutMailbox[];
  onCompose?: () => void;
  brief: BriefPart<MailBrief>;
  receiptUpdates: ReceiptPriceUpdate[];
  mailboxAddress?: string | null;
  mailboxPortrait?: MailboxPortrait | null;
  /** The draft being prepared, by card key. Only one runs at a time. */
  draftBusy: string | null;
  draftFailure: { key: string; message: string } | null;
  onWhy: (target: WhyTarget) => void;
  onDraft: (request: DraftRequest) => void;
  /** The owner is reaching for a draft button; the shared path uses it to have the reply ready. */
  onDraftIntent?: (request: DraftRequest) => void;
  /** The owner is reaching for a card's email; the private path reads it ahead. */
  onOpenIntent?: (sourceId: string) => void;
  onOpenReceipt: (findingId: string) => void;
  onOpenFollowups: () => void;
  onRetry: () => void;
  onReconnect: () => void;
  onUnlock: () => void;
  /**
   * The cards to show, already ranked, with what the owner snoozed or dismissed taken out. Without
   * it every card in the brief is shown.
   */
  attention?: AttentionItem[];
  /**
   * The Recent updates to show, already folded, with what the owner removed taken out. Without it every update in the
   * brief is shown, a notice that came several times as one row.
   */
  updates?: UpdateItem[];
  /** Removing a Recent update. Without it the rows cannot be held and moved. */
  updateActions?: { remove: (item: UpdateItem) => Promise<void> };
  /** The step the hub is on while the brief loads, so the wait says what is happening. */
  stage?: BriefStage | null;
  /** The owner's "…" menu on each card. Without it a card has none. */
  cardActions?: CardActions;
  /** Reminders and what can be done with them. Without it there is no Reminders section. */
  reminders?: { rows: ReminderRow[]; actions: ReminderActions; canWrite: boolean };
  /** The time the menus count from. Defaults to the moment of rendering. */
  now?: Date;
};

/** While a mailbox is read for the first time: how far it has got, when the size is known. */
export function scanLine(brief: MailBrief): string {
  const progress = brief.scanProgress;
  if (!progress || progress.checked <= 0) return "Checking…";
  const done = progress.checked.toLocaleString("en-US");
  // The server sends no total for the whole mailbox: only the recent window is read, and a total
  // would promise far more than the check will ever reach.
  return progress.total
    ? `Checking… ${done} of about ${progress.total.toLocaleString("en-US")} conversations`
    : `Checking… ${done} conversations read`;
}

export function MailBriefSections(props: MailBriefSectionsProps) {
  const { brief, receiptUpdates } = props;
  const failureOf = (part: BriefPart<unknown>) =>
    part.error ? mailBriefFailureCopy(part.error, { kept: Boolean(part.data) }) : null;
  const briefFailure = failureOf(brief);
  // The same ask or notice that came more than once is one row that says how many times.
  const attention = props.attention ?? foldAttentionRepeats(brief.data?.attention ?? []);
  const updates = props.updates ?? foldUpdateRepeats(brief.data?.updates ?? []);
  const [reviewing,setReviewing]=useState(false);
  const [guidance, setGuidance] = useState<{ id: string; source: string; trigger: HTMLButtonElement } | null>(null);
  const guided = guidance && attention.find(card =>
    card.id === guidance.id && card.action.sourceId === guidance.source
  );
  const select=(item:AttentionItem,instructions?:string,tone?:DraftRequest["tone"])=>{
    setReviewing(false);
    setGuidance(null);
    props.onDraft({key:item.id,sourceId:item.action.sourceId,draft:item.action.draft,...(instructions ? {instructions}: {}), ...(tone ? {tone} : {})});
  };
  const [expanded, setExpanded] = useState(false);
  const [updatesShown, setUpdatesShown] = useState(UPDATES_PAGE_SIZE);
  const [menuCard, setMenuCard] = useState<AttentionItem | null>(null);
  const shown = props.inlineSuggestions && expanded ? attention : attention.slice(0, OVERVIEW_ATTENTION_LIMIT);
  const updatesTotal = updates.length + receiptUpdates.length;
  const updatesVisible = Math.min(updatesShown, updatesTotal);
  const state = { onRetry: props.onRetry, onReconnect: props.onReconnect, onUnlock: props.onUnlock };
  const briefLoading = brief.status === "loading" && !brief.data;

  return (
    <div className={styles.brief} data-testid="mail-brief">
      <MailOverviewBanner {...props.banner} brief={brief.data} failed={!!briefFailure} needsInput={new Set(attention.map(item=>item.action.sourceId)).size} review={()=>setReviewing(true)} />
      <MailQuickActions mailboxes={props.mailboxes} mailbox={props.verifiedMailbox} accountEmail={props.mailboxAddress} onCompose={props.onCompose}/>
      {reviewing && <MailReviewDialog mailbox={props.verifiedMailbox} guidance={!!props.verifiedMailbox} items={attention} address={props.mailboxAddress} onClose={()=>setReviewing(false)} onSelect={select}/>}
      {guided && guidance && (
        <MailDraftGuidance
          mailbox={props.verifiedMailbox}
          item={guided}
          address={guided.origin?.address ?? props.mailboxAddress}
          returnFocus={guidance.trigger}
          onClose={() => setGuidance(null)}
          onSelect={select}
        />
      )}
      <section className={styles.section} aria-labelledby="brief-attention-title">
        <div className={styles.head}>
          <h2 id="brief-attention-title" className={styles.h2}>
            Needs your attention
          </h2>
          {attention.length > OVERVIEW_ATTENTION_LIMIT ? (
            <button
              type="button"
              className={styles.link}
              onClick={props.inlineSuggestions ? () => setExpanded(!expanded) : props.onOpenFollowups}
              aria-expanded={props.inlineSuggestions ? expanded : undefined}
              data-testid="all-in-followups"
            >
              {props.inlineSuggestions ? (expanded ? "Show fewer" : `Show all ${attention.length}`) : `All ${attention.length} in Follow-ups`}
            </button>
          ) : null}
        </div>
        {brief.data?.scanInProgress && !briefFailure && !attention.length ? <p className={styles.state} role="status">{scanLine(brief.data)}</p> : null}
        {briefLoading ? (
          <p className={styles.state} role="status" aria-label="Checking recent mail">{briefStageLine(props.stage ?? null)}</p>
        ) : null}
        {briefFailure && !brief.data ? <SectionState failure={briefFailure} {...state} /> : null}
        {briefFailure && brief.data ? (
          <p className={styles.note} role="status" data-testid="brief-kept-note">
            <span>{briefFailure.message}</span>
            {briefFailure.action === "retry" ? (
              <button type="button" className={styles.link} onClick={props.onRetry}>
                Try again
              </button>
            ) : null}
          </p>
        ) : null}
        {brief.data && shown.length ? (
          <MailAttentionRail>
            {shown.map((item, index) => (
              <AttentionCard
                key={`${item.origin?.account ?? ""}/${item.id}`}
                primary={index === 0}
                item={item}
                mailboxAddress={props.mailboxAddress}
                mailboxPortrait={props.mailboxPortrait}
                now={props.now}
                busy={props.draftBusy === item.id}
                failure={props.draftFailure?.key === item.id ? props.draftFailure.message : null}
                onWhy={props.onWhy}
                onDraft={props.onDraft}
                onGuide={props.verifiedMailbox ? trigger => setGuidance({
                  id: item.id, source: item.action.sourceId, trigger,
                }) : undefined}
                onDraftIntent={props.verifiedMailbox ? undefined : props.onDraftIntent}
                onOpenIntent={props.onOpenIntent}
                {...(props.cardActions ? { onMore: setMenuCard } : {})}
              />
            ))}
          </MailAttentionRail>
        ) : null}
        {/* A conversation One could not settle is looked at again on its own. The owner is never shown a
            failure for it: only what was verified is drawn, and an empty section never claims "nothing". */}
        {brief.data && !briefFailure && !brief.data.coverage.mayBePartial && !brief.data.scanInProgress && !brief.data.incomplete?.includes("attention") && !attention.length ? (
          <SectionState {...state}>
            {brief.data.coverage.messages === 0 ? "No recent mail to check yet." : "No action found."}
          </SectionState>
        ) : null}
      </section>

      {props.reminders && brief.data ? (
        <MailReminders
          rows={props.reminders.rows}
          now={props.now ?? new Date()}
          actions={props.reminders.actions}
          canWrite={props.reminders.canWrite}
          onUnlock={props.onUnlock}
        />
      ) : null}

      <div className={styles.lower}>
        <section className={styles.section} aria-labelledby="brief-updates-title">
          <div className={styles.head}>
            <h2 id="brief-updates-title" className={styles.h2}>
              Recent updates
            </h2>
          </div>

          {briefFailure && !brief.data ? <SectionState failure={briefFailure} {...state} /> : null}
          {!briefFailure && ((briefLoading && !receiptUpdates.length) || (brief.data?.scanInProgress && !updates.length && !receiptUpdates.length)) ? (
            <p className={styles.state} role="status">Checking…</p>
          ) : null}
          {briefFailure && brief.data?.scanInProgress && !updates.length && !receiptUpdates.length ? (
            <SectionState failure={{ message: "Not checked yet.", action: "retry" }} {...state} />
          ) : null}
          {(brief.data || receiptUpdates.length) && (updates.length || receiptUpdates.length) ? (
            <ul className={styles.panel} data-testid="updates-list">
              {updates.slice(0, updatesVisible).map((item) => (
                <UpdateRow
                  key={`${item.origin?.account ?? ""}/${item.id}`}
                  item={item}
                  busy={props.draftBusy === item.id}
                  failure={props.draftFailure?.key === item.id ? props.draftFailure.message : null}
                  onWhy={props.onWhy}
                  onDraft={props.onDraft}
                  onDraftIntent={props.verifiedMailbox ? undefined : props.onDraftIntent}
                  {...(props.updateActions ? { onRemove: props.updateActions.remove } : {})}
                />
              ))}
              {receiptUpdates.slice(0, Math.max(0, updatesVisible - updates.length)).map((update) => (
                <ReceiptUpdateRow key={update.findingId} update={update} onOpen={props.onOpenReceipt} />
              ))}
              {updatesTotal > UPDATES_PAGE_SIZE ? (
                <li className={styles.pager} data-testid="updates-pager">
                  <span className={styles.pagerCount} role="status" aria-live="polite">
                    Showing {updatesVisible} of {updatesTotal}
                  </span>
                  <span className={styles.pagerActions}>
                    {updatesVisible > UPDATES_PAGE_SIZE ? (
                      <button type="button" className={styles.link} onClick={() => setUpdatesShown(UPDATES_PAGE_SIZE)} data-testid="updates-fewer">
                        Show fewer
                      </button>
                    ) : null}
                    {updatesVisible < updatesTotal ? (
                      <button
                        type="button"
                        className={styles.link}
                        onClick={() => setUpdatesShown(updatesVisible + UPDATES_PAGE_SIZE)}
                        data-testid="updates-more"
                      >
                        Show {Math.min(UPDATES_PAGE_SIZE, updatesTotal - updatesVisible)} more
                      </button>
                    ) : null}
                  </span>
                </li>
              ) : null}
            </ul>
          ) : null}
          {brief.data && !brief.data.scanInProgress && !brief.data.incomplete?.includes("updates") && !updates.length && !receiptUpdates.length ? (
            <SectionState {...state}>No changes to report.</SectionState>
          ) : null}
        </section>

      </div>

      {props.cardActions ? (
        <MailCardMenu
          card={menuCard}
          now={props.now ?? new Date()}
          actions={props.cardActions}
          canWrite={props.reminders?.canWrite ?? true}
          onUnlock={props.onUnlock}
          onClose={() => setMenuCard(null)}
        />
      ) : null}
    </div>
  );
}
