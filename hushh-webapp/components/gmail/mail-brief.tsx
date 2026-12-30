"use client";

import { useId, useRef, useState } from "react";
import {
  CheckCircle2,
  FileText,
  Layers,
  Loader2,
  MoreHorizontal,
  QuestionIcon,
} from "@/components/icons";
import type { ReactNode, RefObject } from "react";

import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";

import type {
  AttentionItem,
  BriefEvidence,
  BriefStage,
  MailBrief,
  Obligation,
  UpdateItem,
} from "@/lib/mail/mail-brief-client";
import { cardBadge, cardNotes } from "@/lib/mail/mail-card-badge";
import { askedLine, daysUntil, orderLine, whyLines } from "@/lib/mail/mail-why-lines";
import { openIntent } from "@/lib/mail/open-intent";
import { cardStamp, type ReminderRow } from "@/lib/mail/mail-reminder-model";
import { mailStamp, withLocalDues } from "@/lib/mail/mail-time";
import { foldAttentionRepeats, foldUpdateRepeats } from "@/lib/mail/mail-repeats";
import {
  briefStageLine,
  mailBriefFailureCopy,
  type MailFailureCopy,
} from "@/lib/mail/mail-overview-copy";
import type { BriefPart } from "@/lib/mail/use-mail-brief";
import { mailAvatarIdentity, mailReceiverIdentity, type MailboxPortrait } from "@/lib/mail/mail-avatar-identity";
import connectType from "@hushh/morphy/ui/connect-type-scale.module.css";
import styles from "./mail-brief.module.css";
import { useSpots } from "./mail-list";
import list from "./mail-list.module.css";
import mailStyles from "./mail-workspace.module.css";
import { MailCardAvatars, MailRowFace } from "./mail-card-avatars";
import { MailOverviewBanner, type OverviewBannerProps } from "./mail-overview-banner";
import { MailLine } from "./mail-hero";
import { MailReviewDialog } from "./mail-review-dialog";
import { MailDraftGuidance } from "./mail-draft-guidance";
import { ownerActs, type FollowupMailbox } from "@/lib/mail/mail-followup-model";
import type { FollowupsBoard, TrackedRow } from "./mail-followups-board";
import board from "./mail-followups-board.module.css";
import { MailCardMenu, type CardActions } from "./mail-card-menu";
import { MailReminders, type ReminderActions } from "./mail-reminders";
import { MailOriginTag } from "./mail-origin-tag";
import { draftIntent } from "./mail-draft-intent";
import { dismissWithUndo } from "./mail-undo";
import { MailUpdates, type UpdateActions } from "./mail-updates";
import { threadTarget, type WhyTarget } from "./mail-brief-why";
import { MailboxName } from "./mailbox-name";

/** What a draft button asks for. `key` ties the button to its busy and failure state. */
export type DraftRequest = {
  tone?: import("@/lib/services/mail-followups-service").DraftTone; instructions?: string; key: string; sourceId: string; draft: string | null;
  /** The button that asked, so focus returns to it when the draft closes. */
  trigger?: HTMLElement;
};

/** How many rows of Needs your attention the Overview shows before "Show all N", and of Follow-ups, which can wait. */
export const OVERVIEW_ATTENTION_LIMIT = 4;
const OVERVIEW_FOLLOWUPS_LIMIT = 2;
/** A card due today, within this many days, or already overdue is as pressing as an urgent one. */
const SOON_DAYS = 2;

export const DRAFT_LABEL = { draft_reply: "Draft reply", draft_followup: "Draft follow-up" } as const;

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

const cardKey = (item: AttentionItem) => `${item.origin?.account ?? ""}/${item.id}`;
/** One card as the owner sees it now. A new message in the conversation is a new one, so it can come back. */
export const cardVersion = (item: AttentionItem) => `${cardKey(item)}/${cardStamp(item)}`;

/** "Why this?" for a card: who asked whom, what is owed and why that date, counted from today when this opens. */
export function attentionWhy(item: AttentionItem): WhyTarget {
  const several = item.obligations.length > 1;
  const open = item.obligations.filter(obligation => obligation.status === "open");
  return {
    title: item.title,
    reason: [
      several ? `${open.length} of ${item.obligations.length} requests in this conversation still need you.` : item.reason,
      askedLine(item),
    ]
      .filter(Boolean)
      .join(" "),
    // Several requests each keep their own.
    lines: [...(several ? [] : whyLines(item, new Date())), ...cardNotes(item.priority, item.signals)],
    evidence: several ? obligationEvidence(open) : item.evidence,
  };
}

export function AttentionCard({
  item,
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
  /** Opens everything else the owner can do with the card: "Why this?", Snooze, Dismiss and more. */
  onMore?: (item: AttentionItem) => void;
}) {
  // Who it is, always. The name is enough on a row; the details have the address.
  const label = [item.person.replace(/\s*<[^>]*>\s*$/, "") || item.person, item.context].filter(Boolean).join(" · ");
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
  const openThread = () => {
    const source = item.evidence.find(row => row.sourceId === item.action.sourceId);
    onWhy(source ? threadTarget(item.title, source) : { title: item.title, evidence: item.evidence });
  };
  // The detail shows the strongest badge, with all supporting notes in "Why this?".
  const badge = cardBadge(item.priority, item.signals);
  const why = () => onWhy(attentionWhy(item));
  const today = now ?? new Date();
  const overdue = several && open.some(({ due }) => due && (daysUntil(due.date, today) ?? 0) < 0);
  const email = item.evidence.find(row => row.sourceId === item.action.sourceId);
  const came = email && mailStamp(email.at, email.on, today);
  const what = several
    ? `${open.length} ${open.length === 1 ? "task" : "tasks"}${overdue ? " · overdue" : ""}`
    : item.due?.label ?? item.term;
  const meta = [came && `${email.direction === "sent" ? "Sent" : "Received"} ${came}`, what].filter(Boolean).join(" · ")
    || (item.kind === "follow_up" ? "Follow-up" : "Reply");
  // Nobody asked the owner directly, or what was promised is not due yet: there is something to read, not to
  // answer. The details still offer the draft.
  const readFirst = item.kind === "follow_up" ? (daysUntil(item.due?.date ?? "", today) ?? 0) > 0 : item.askedRole === "cc_only";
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
  const draftButton = (
    <button
      type="button"
      className={detailOpen ? `${styles.pill} ${styles.pillPrimary}` : list.action}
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
      {busy ? <Loader2 aria-hidden="true" className="size-4 shrink-0 animate-spin" /> : null}
      {busy ? "Preparing…" : DRAFT_LABEL[item.action.kind]}
    </button>
  );
  const moreButton = (
    <button
      type="button"
      className={styles.iconButton}
      aria-label={`More for ${item.title}`}
      aria-describedby={!detailOpen ? mailboxDescription : undefined}
      aria-haspopup="dialog"
      onClick={() => handOff(() => onMore?.(item))}
      data-testid="attention-more"
    >
      <MoreHorizontal aria-hidden="true" className="size-5" />
    </button>
  );
  return (
    <li className={styles.cardItem}>
      <article className={styles.card} aria-labelledby={titleId} data-testid="attention-card">
        {/* The row opens the details; the title opens the conversation. */}
        <button
          type="button"
          className={styles.cardOpen}
          aria-label={`View details: ${item.title}`}
          aria-describedby={mailboxDescription}
          aria-haspopup="dialog"
          onClick={event => openDetails(event.currentTarget)}
          {...openIntent(onOpenIntent && (() => onOpenIntent(item.action.sourceId)))}
          data-testid="attention-open"
        />
        <MailRowFace identity={senderIdentity} />
        <p className={styles.cardSender} data-testid="attention-sender">
          <span>{label}</span>
          {mailbox ? <><span aria-hidden="true">·</span><span id={mailboxId} data-testid="attention-mailbox"><span className="sr-only">Mailbox: </span><MailboxName address={mailbox} /></span></> : null}
        </p>
        <h3 id={titleId} className={styles.cardTitle} data-testid="attention-title">
          <button type="button" title="View conversation" aria-describedby={mailboxDescription} aria-haspopup="dialog" onClick={openThread} {...openIntent(onOpenIntent && (() => onOpenIntent(item.action.sourceId)))} data-testid="attention-thread"><span>{item.title}</span></button>
        </h3>
        <p className={`${styles.fact} ${styles.cardMeta}`} data-testid="attention-meta"><span>{meta}</span></p>
        {/* One thing to do, and everything else behind the dots. */}
        <div className={styles.cardActions}>
          {readFirst && !busy ? (
            <button type="button" className={list.action} aria-label={`View email: ${item.title}`} aria-describedby={mailboxDescription} aria-haspopup="dialog" onClick={openThread} data-testid="attention-action">View email</button>
          ) : draftButton}
          {onMore ? moreButton : null}
        </div>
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
                aria-label={`${badge.label}. Why am I seeing this?`}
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
                      aria-label={`${obligation.status === "resolved" ? (obligation.closedBy?.outcome === "cancelled" ? "Withdrawn" : "Done") : "Open"}: ${obligation.title}. Why am I seeing this?`}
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
              <button type="button" className={styles.link} onClick={() => handOff(why)} data-testid="why-this">
                <QuestionIcon aria-hidden="true" className="size-4 shrink-0" />
                Why am I seeing this?
              </button>
            </div>
            <div className={styles.actionRow}>
              {draftButton}
              {onMore ? moreButton : (
                <button type="button" className={styles.link} onClick={() => handOff(openThread)}>
                  View conversation
                </button>
              )}
            </div>
          </div>
        </AdaptiveDetailSurface>
      ) : null}
    </li>
  );
}

export function SectionState({
  failure,
  children,
  reserved,
  onRetry,
  onReconnect,
  onUnlock,
}: {
  /** The space of a full list, see `useSpots`. */
  reserved?: boolean;
  failure?: MailFailureCopy | null;
  children?: ReactNode;
  onRetry: () => void;
  onReconnect: () => void;
  onUnlock: () => void;
}) {
  return (
    <div className={styles.state} data-reserved={reserved || undefined} role={failure ? "alert" : "status"}>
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

export type MailBriefSectionsProps = {
  banner?: OverviewBannerProps;
  verifiedMailbox?: FollowupMailbox;
  /** The mailboxes these sections were read from. Another choice of mailboxes is another list. */
  mailboxes?: readonly { connection: string }[];
  /** Not used here: the Inbox writes mail. Goes when gmail-receipts-page stops passing it. */
  onCompose?: () => void;
  brief: BriefPart<MailBrief>;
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
  onRetry: () => void;
  onReconnect: () => void;
  onUnlock: () => void;
  /**
   * The cards to show, already ranked, with what the owner snoozed or dismissed taken out. Without
   * it every card in the brief is shown.
   */
  attention?: AttentionItem[];
  /** What One tracks, on a private mailbox. Without it Follow-ups lists only the emails that wait on someone else. */
  followups?: FollowupsBoard;
  followupsFailed?: boolean;
  /**
   * The Recent updates to show, already folded, with what the owner removed taken out. Without it every update in the
   * brief is shown, a notice that came several times as one row.
   */
  updates?: UpdateItem[];
  /** Dismissing Recent updates and bringing them back. Without it no row offers it. */
  updateActions?: UpdateActions<UpdateItem>;
  /** The name the owner gave their agent. */
  agentName?: string;
  /** The step the hub is on while the brief loads, so the wait says what is happening. */
  stage?: BriefStage | null;
  /** The owner's "…" menu on each card. Without it a card has none. */
  cardActions?: CardActions;
  /** Reminders and what can be done with them. Without it there is no Reminders section. */
  reminders?: { rows: ReminderRow[]; actions: ReminderActions; canWrite: boolean };
  /**
   * Which of the two tabs drawn from this brief is open. Both stay mounted, so neither is read again. Null while a
   * list of mail is open: then what was found late can simply take its place.
   */
  view?: "overview" | "followups" | null;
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

/** The agent's number goes on from one check to the next, so it says how far a check is only while mail is first read or older mail is added. */
const countsUp = ({ scanProgress, coverage }: MailBrief) =>
  Boolean(scanProgress?.checked && (coverage.initialBootstrapCompleted !== true || coverage.extendingSince));

/** One row of a list of conversations: an email One found, or a follow-up it tracks. */
type ConversationRow = { id: string; pressing: boolean; node: ReactNode; card?: AttentionItem };

/** Rows that keep their place while mail is still being checked, then "Show all N". */
function useConversationRows(rows: readonly ConversationRow[], limit: number, heading: RefObject<HTMLElement | null>, filling: { reserve: boolean; loading: boolean; away: boolean; grows?: boolean }) {
  // A list with a tab of its own opens whole, so its count and its rows agree.
  const [expanded, setExpanded] = useState(filling.grows ?? false);
  const pressing = rows.filter((row) => row.pressing).map(({ id }) => id);
  // Those get a place first, so none is left behind "Show all" for one that can wait. The order stays as given.
  const given = rows.map(({ id }) => id);
  const chosen = [...pressing, ...given.filter((id) => !pressing.includes(id))].slice(0, limit);
  const best = given.filter((id) => chosen.includes(id));
  const ids = [...best, ...given.filter((id) => !chosen.includes(id))];
  const { reserved, release, ...spots } = useSpots(ids, { limit, ...filling, pressing: (id) => pressing.includes(id) });
  // The others are one tap away. Only one that belongs among the best is announced.
  const waiting = spots.waiting.filter((id) => best.includes(id)).length;
  const placed = spots.shown.flatMap((id) => rows.find((row) => row.id === id) ?? []);
  const shown = expanded ? [...placed, ...rows.filter((row) => !placed.includes(row))] : placed;
  const tools = (
    <div className={list.tools}>
      <span aria-live="polite">
        {waiting ? (
          <button type="button" className={list.fresh} data-testid="attention-new" onClick={() => {
            release();
            heading.current?.focus({ preventScroll: true });
          }}>
            {waiting} new
          </button>
        ) : null}
      </span>
      {rows.length > limit ? (
        <button type="button" className={styles.link} onClick={() => setExpanded(!expanded)} aria-expanded={expanded} data-testid="show-all">
          {expanded ? "Show fewer" : `Show all ${rows.length}`}
        </button>
      ) : null}
    </div>
  );
  return { shown, reserved, waiting, tools };
}

function ConversationRows({ shown, limit, reserved, left, testId }: { shown: readonly ConversationRow[]; limit: number; reserved: boolean; left: string | null; testId: string }) {
  return (
    <ul className={styles.cards} data-reserved={reserved || undefined} data-testid={testId}>
      {shown.map((row) => row.node)}
      {reserved && shown.length < limit ? <li className={list.left}>{left}</li> : null}
    </ul>
  );
}

type ConversationSectionProps = MailBriefSectionsProps & {
  rows: ConversationRow[];
  /** The first check still runs, see `useSpots`. */
  reserve: boolean;
  loading: boolean;
  /** Another tab is open, or there is no answer or nothing below it yet, so rows can simply take their place. */
  away: boolean;
  /** Only a check that covered everything can say that there is nothing. */
  covered: boolean;
  heading: RefObject<HTMLHeadingElement | null>;
};

function AttentionSection({ rows, reserve, loading, away, covered, failure: briefFailure, heading, ...props }: ConversationSectionProps & { failure: MailFailureCopy | null }) {
  const { brief } = props;
  const { shown, reserved, waiting, tools } = useConversationRows(rows, OVERVIEW_ATTENTION_LIMIT, heading, { reserve, loading, away });
  const briefLoading = brief.status === "loading" && !brief.data;
  const state = { onRetry: props.onRetry, onReconnect: props.onReconnect, onUnlock: props.onUnlock };
  // Every row in the order it is listed, then the ones behind "Show all".
  const order = [...shown, ...rows.filter((row) => !shown.includes(row))];
  const cards = order.flatMap(({ card }) => card ?? []);
  const why = order[0]?.card ? orderLine(cards, cards.length < order.length, props.now ?? new Date()) : null;
  return (
    <section className={`${styles.section} ${styles.needs}`} aria-labelledby="brief-attention-title">
      <div className={styles.head}>
        <h2 id="brief-attention-title" ref={heading} tabIndex={-1} className={`${styles.h2} ${styles.focusHeading}`}>
          Needs your attention
        </h2>
        {tools}
      </div>
      {/* Its line is kept while it has nothing true to say, so the cards do not move. */}
      {briefLoading || reserved || shown.length > 1 ? <p className={styles.order} data-testid="attention-order">{why}</p> : null}
      {briefLoading || (brief.data?.scanInProgress && !briefFailure && !rows.length) ? (
        <div className={styles.state} data-reserved={reserved || undefined} role="status" aria-label="Checking recent mail" data-testid="brief-checking">
          <p>{briefLoading && props.stage ? briefStageLine(props.stage) : `${props.agentName ?? "One"} is looking over your mail`}</p>
          {brief.data && countsUp(brief.data) ? <p>{scanLine(brief.data)}</p> : null}
        </div>
      ) : null}
      {waiting && !shown.length ? (
        <p className={styles.state} role="status">{rows.length} {rows.length === 1 ? "email needs" : "emails need"} you.</p>
      ) : null}
      {briefFailure && !brief.data ? <SectionState failure={briefFailure} {...state} /> : null}
      {!briefLoading && shown.length ? (
        <ConversationRows shown={shown} limit={OVERVIEW_ATTENTION_LIMIT} reserved={reserved} testId="attention-list" left={loading ? "Still looking" : covered ? "Nothing else needs you." : null} />
      ) : null}
      {props.followups?.drop}
      {/* A conversation One could not settle is looked at again on its own. The owner is never shown a
          failure for it: only what was verified is drawn, and an empty section never claims "nothing". */}
      {brief.data && covered && !rows.length ? (
        <SectionState {...state} reserved={reserved}>
          {brief.data.coverage.messages === 0 ? "No recent mail to check yet." : "No action found."}
        </SectionState>
      ) : null}
    </section>
  );
}

const NOTHING_WAITS = "Nothing is waiting on someone else.";

/** What someone else has to do next, then what is done. */
function FollowupsSection({ rows, reserve, loading, away, covered, heading, followups, followupsFailed, brief }: ConversationSectionProps) {
  // What the owner moves or tracks here shows at once, so this list always has room for a full one.
  const { shown, reserved, tools } = useConversationRows(rows, OVERVIEW_FOLLOWUPS_LIMIT, heading, { reserve, loading, away, grows: true });
  const ready = !followupsFailed && followups?.ready !== false;
  const { windowDays = 0, historySince, historyZone, mixedWindows } = brief.data?.coverage ?? {};
  // One number of days is only true when every mailbox was read that far back.
  const nothing = <>{NOTHING_WAITS}{windowDays > 0 && !historySince && !mixedWindows ? <span>{historyZone ? " One checked today’s mail." : ` One checked the last ${windowDays === 1 ? "day" : `${windowDays} days`} of mail.`}</span> : null}</>;
  return (
    <section className={`${styles.section} ${styles.needs} ${styles.waits}`} aria-labelledby="brief-followups-title" data-testid="mail-followups">
      <div className={`${styles.head} ${board.board} ${board.head}`}>
        <h2 id="brief-followups-title" ref={heading} tabIndex={-1} className={`${styles.h2} ${styles.focusHeading}`}>
          {/* With nothing waiting, the line above already says "Your follow-ups". */}
          <span className={rows.length ? undefined : "sr-only"}>Follow-ups</span>
        </h2>
        {followups?.track}
      </div>
      {/* While the first check runs this has the height it will have, so nothing below it moves. */}
      {rows.length || reserved ? (
        <section className={styles.group} aria-label="In progress">
          <div className={styles.head}>
            <h3 className={styles.h3}>In progress{rows.length ? <span>{" "}{rows.length}</span> : null}</h3>
            {tools}
          </div>
          {rows.length ? (
            <ConversationRows shown={shown} limit={OVERVIEW_FOLLOWUPS_LIMIT} reserved={reserved} testId="followups-list" left={loading ? "Still looking" : ready && covered ? "Nothing else is waiting." : null} />
          ) : <p className={styles.state} data-reserved="true" role="status">{ready && covered ? nothing : loading ? "Still looking" : null}</p>}
        </section>
      ) : ready ? <p className={styles.state} role="status">{covered ? nothing : "Some mail has not been checked yet, so follow-ups may be missing."}</p> : null}
      {followups?.done}
      {followups?.note}
    </section>
  );
}

export function MailBriefSections(props: MailBriefSectionsProps) {
  const { brief } = props;
  const failureOf = (part: BriefPart<unknown>) =>
    part.error ? mailBriefFailureCopy(part.error, { kept: Boolean(part.data) }) : null;
  const briefFailure = failureOf(brief);
  // The same ask or notice that came more than once is one row that says how many times.
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const attentionHeading = useRef<HTMLHeadingElement>(null);
  const followupsHeading = useRef<HTMLHeadingElement>(null);
  const now = props.now ?? new Date();
  const found = (props.attention ?? foldAttentionRepeats(brief.data?.attention ?? []))
    .filter(item => !dismissed.has(cardVersion(item)))
    .map(item => withLocalDues(item, now));
  // What the owner has to do is listed first, and counted. What someone else has to do is only in the Follow-ups tab.
  const { mine: attention, owed, waiting, moving } = props.followups?.split(found)
    ?? { mine: found.filter(ownerActs), owed: [], waiting: found.filter((item) => !ownerActs(item)), moving: [] };
  const updates = props.updates ?? foldUpdateRepeats(brief.data?.updates ?? []);
  const [reviewing,setReviewing]=useState(false);
  const [guidance, setGuidance] = useState<{ id: string; source: string; trigger: HTMLButtonElement } | null>(null);
  const guided = guidance && found.find(card =>
    card.id === guidance.id && card.action.sourceId === guidance.source
  );
  const select=(item:AttentionItem,instructions?:string,tone?:DraftRequest["tone"])=>{
    setReviewing(false);
    setGuidance(null);
    props.onDraft({key:item.id,sourceId:item.action.sourceId,draft:item.action.draft,...(instructions ? {instructions}: {}), ...(tone ? {tone} : {}), trigger: guidance?.trigger});
  };
  const [menuCard, setMenuCard] = useState<AttentionItem | null>(null);
  const state = { onRetry: props.onRetry, onReconnect: props.onReconnect, onUnlock: props.onUnlock };
  const { cardActions } = props;
  /** The heading that takes the focus once the menu closes, because the card it was opened from is gone. */
  const dismissedFrom = useRef<HTMLElement | null>(null);
  const dismissCard = (card: AttentionItem) => {
    const hide = (on: boolean) => setDismissed(current => {
      const next = new Set(current);
      if (on) next.add(cardVersion(card)); else next.delete(cardVersion(card));
      return next;
    });
    dismissWithUndo(`Dismissed: ${card.title}`, {
      hide: () => hide(true),
      show: () => hide(false),
      remove: () => cardActions!.dismiss(card),
      restore: (isCurrent) => cardActions!.restore(card, isCurrent),
    });
    dismissedFrom.current = (ownerActs(card) ? attentionHeading : followupsHeading).current;
  };
  const { reminders } = props;
  const view = props.view === undefined ? "overview" : props.view;
  const away = view !== "overview";
  const mailboxes = props.mailboxes?.map((box) => box.connection).join();
  // A check under way shows what it has at once, in lists that hold their full space.
  const checking = !briefFailure && Boolean(brief.data?.scanInProgress);
  const [begun, setBegun] = useState(false);
  const drawn = begun || Boolean(brief.data || briefFailure);
  if (drawn && !begun) setBegun(true);
  // Only a check that covered everything, the owner's saved choices included, can say that there is nothing.
  const covered = Boolean(!props.followupsFailed && brief.data && !briefFailure && !brief.data.coverage.mayBePartial && !brief.data.scanInProgress && !brief.data.incomplete?.includes("attention"));
  const soon = (date: string | null | undefined) => (daysUntil(date ?? "", now) ?? Infinity) <= SOON_DAYS;
  const cardRow = (item: AttentionItem): ConversationRow => ({
    id: cardKey(item),
    card: item,
    pressing: item.priority?.level === "urgent" || soon(item.due?.date),
    node: (
      <AttentionCard
        key={cardKey(item)}
        item={item}
        mailboxAddress={props.mailboxAddress}
        mailboxPortrait={props.mailboxPortrait}
        now={props.now}
        busy={props.draftBusy === item.id}
        failure={props.draftFailure?.key === item.id ? props.draftFailure.message : null}
        onWhy={props.onWhy}
        onDraft={props.onDraft}
        onGuide={props.verifiedMailbox ? trigger => setGuidance({ id: item.id, source: item.action.sourceId, trigger }) : undefined}
        onDraftIntent={props.verifiedMailbox ? undefined : props.onDraftIntent}
        onOpenIntent={props.onOpenIntent}
        onMore={cardActions && setMenuCard}
      />
    ),
  });
  const trackedRow = ({ id, due, arrived, row }: TrackedRow): ConversationRow => ({
    id: `task/${id}`, pressing: arrived || soon(due), node: <li key={`task/${id}`} className={`${styles.cardItem} ${styles.tracked}`}>{row}</li>,
  });
  const waitingRows = [...waiting.map(cardRow), ...moving.map(trackedRow)];
  const attentionRows = [...attention.map(cardRow), ...owed.map(trackedRow)];
  const listing = { reserve: checking, loading: checking, covered };
  const settling = !drawn || !brief.data || props.followups?.ready === false;
  const filling = { reserve: checking, loading: checking };

  return (
    <div className={styles.brief} data-testid="mail-brief">
      <div className={styles.view} hidden={view === "followups"}>
      <MailOverviewBanner {...props.banner} brief={brief.data} failed={!!briefFailure} needsInput={attentionRows.length} reviewable={attention.length > 0} review={()=>setReviewing(true)} retry={props.onRetry} />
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
      <AttentionSection
        {...props}
        {...listing}
        away={away || settling}
        rows={attentionRows}
        failure={briefFailure}
        heading={attentionHeading}
      />
      {drawn && reminders && brief.data ? (
        <MailReminders
          key={`reminders/${mailboxes}`}
          rows={reminders.rows}
          {...filling}
          ended={Boolean(brief.data && !briefFailure && !brief.data.scanInProgress && !brief.data.coverage.mayBePartial && !brief.data.incomplete?.includes("reminders"))}
          away={away}
          now={now}
          actions={reminders.actions}
          canWrite={reminders.canWrite}
          onUnlock={props.onUnlock}
        />
      ) : null}
      {drawn ? <MailUpdates
        key={`updates/${mailboxes}`}
        updates={updates}
        {...filling}
        away={!brief.data}
        ended={Boolean(brief.data && !brief.data.scanInProgress && !brief.data.coverage.mayBePartial && !brief.data.incomplete?.includes("updates"))}
        now={now}
        state={briefFailure && !brief.data ? (
          <SectionState failure={briefFailure} {...state} />
        ) : briefFailure && brief.data?.scanInProgress ? (
          <SectionState failure={{ message: "Not checked yet.", action: "retry" }} {...state} />
        ) : null}
        actions={props.updateActions}
        draftBusy={props.draftBusy}
        draftFailure={props.draftFailure}
        onWhy={props.onWhy}
        onDraft={props.onDraft}
        onDraftIntent={props.verifiedMailbox ? undefined : props.onDraftIntent}
      /> : null}
      </div>
      <div className={styles.view} hidden={view !== "followups"}>
        <MailLine variant="followups">
          <h2>{waitingRows.length ? `${waitingRows.length} waiting on someone else` : "Your follow-ups"}</h2>
        </MailLine>
        {drawn && (brief.data || props.followups) ? (
          <FollowupsSection {...props} {...listing} away={view !== "followups" || settling}
            rows={waitingRows} heading={followupsHeading} />
        ) : briefFailure ? <SectionState failure={briefFailure} {...state} /> : (
          <p className={styles.state} role="status">{`${props.agentName ?? "One"} is looking over your mail`}</p>
        )}
      </div>

      {/* Last, so a check that fails late moves nothing. The banner above says that Mail is not complete. */}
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

      {cardActions ? (
        <MailCardMenu
          card={menuCard}
          now={now}
          // A dismissal leaves an Undo behind.
          actions={{ ...cardActions, why: (card) => props.onWhy(attentionWhy(card)), dismiss: async (card) => dismissCard(card), done: props.followups?.finish }}
          canWrite={props.reminders?.canWrite ?? true}
          onUnlock={props.onUnlock}
          onClose={() => setMenuCard(null)}
          onCloseAutoFocus={(event) => {
            if (!dismissedFrom.current) return;
            event.preventDefault();
            dismissedFrom.current.focus({ preventScroll: true });
            dismissedFrom.current = null;
          }}
        />
      ) : null}
    </div>
  );
}
