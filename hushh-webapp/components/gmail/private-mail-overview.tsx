"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";

import { useAuth } from "@/hooks/use-auth";
import { MailOverviewError } from "@/lib/mail/mail-overview-client";
import type { AttentionItem, BriefEvidence, MailBrief, MailOrigin, UpdateItem } from "@/lib/mail/mail-brief-client";
import { mergeAttention, mergeBriefs, mergeReminderRows, mergeUpdates } from "@/lib/mail/mail-all-mail";
import {
  cardStamp,
  dismissalsByPerson,
  localInstant,
  rankAttention,
  CARD_DUE_ITEM,
  reconcileMailItems,
  reminderInstant,
  reminderRows,
  updateStamp,
  visibleAttention,
  visibleUpdates,
  type MailReminder,
  type ReminderRow,
} from "@/lib/mail/mail-reminder-model";
import type { BriefPart } from "@/lib/mail/use-mail-brief";
import { usePrivateMailSession, type LaneError } from "@/lib/mail/private-mail-session";
import { MailFollowupsService, type DraftObligation, type KnownPromise } from "@/lib/services/mail-followups-service";
import { ownerActs } from "@/lib/mail/mail-followup-model";
import { usableSavedDraft } from "@/lib/mail/mail-draft-text";
import { keepDraftOnCard, recordSentOnCard, removeDraftFromCard, trackedFor } from "@/lib/mail/mail-card-record";
import { ownerSignatureName } from "@/lib/mail/owner-signature-name";
import type { PrivateMailAccount } from "@/lib/services/private-google-connections";
import { TodoListPkmService } from "@/lib/services/todo-list-pkm-service";
import { useVault } from "@/lib/vault/vault-context";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { AlertDialog, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { TaskAlertDialogContent } from "@hushh/morphy/ui/task-surfaces";
import { EmailDeliveryError, EmailDeliveryService } from "@/lib/services/email-delivery-service";
import type { TodoItem } from "@/lib/services/todo-list-pkm-service";
import { MailUnreadNotice } from "@/components/gmail/mail-unread-notice";
import { MailThread } from "./mail-thread";
import { MailComposer, type MailComposerRequest } from "./mail-composer";
import { MailTrackDialog } from "./mail-track-dialog";
import type { DraftRequest } from "./mail-brief";
import { emailDays, type FollowupsBoard } from "./mail-followups-board";
import { MailFollowupsScreen } from "./mail-followups-screen";
import { MailBriefPanel } from "./mail-brief-panel";
import styles from "./mail-brief.module.css";
import type { UpdateActions } from "./mail-updates";
import { MailWhySheet, threadTarget, type WhyTarget } from "./mail-brief-why";
import { MailMailboxStatus } from "./mail-mailbox-status";
import { useMailboxNames } from "@/lib/mail/use-mailbox-names";
import type { CardActions } from "./mail-card-menu";
import type { ReminderActions } from "./mail-reminders";

type Mailbox = MailOrigin;
type CardMessage = { box: Mailbox; evidence: BriefEvidence; title: string; scope: string };
/** One mailbox as this screen shows it: its brief, and whether that is being refreshed or could not be read. */
type Lane = { mailbox: PrivateMailAccount; box: Mailbox; brief?: MailBrief; updating: boolean; error: LaneError };

const boxOf = (mailbox: PrivateMailAccount): Mailbox => ({ account: mailbox.accountId, connection: mailbox.credentialId, address: mailbox.email ?? "" });
const placeOf = (box: Mailbox) => ({ account: box.account, connection: box.connection });
const sameBox = (a: Mailbox, b: Mailbox) => a.account === b.account && a.connection === b.connection;

function briefPart(session: NonNullable<ReturnType<typeof usePrivateMailSession>>): BriefPart<MailBrief> {
  const data = session.brief ?? null;
  return {
    status: data ? "ready" : session.briefError ? "error" : "loading",
    data,
    error: session.briefError && session.briefError !== "waking" ? new MailOverviewError(session.briefError === "no_credit" ? "no_credit" : "retryable") : null,
    refreshing: Boolean(data && session.briefUpdating),
    fetchedAt: data ? Date.parse(data.generatedAt) || 0 : 0,
  };
}

type Decision = Parameters<typeof TodoListPkmService.decideMailItem>[1];

/** The email behind a reminder, shown as the owner's own mail. A written reminder has no quote to mark. */
function sourceEvidence(row: ReminderRow): BriefEvidence | null {
  if (!row.source) return null;
  return (
    row.suggestion?.evidence.find((item) => item.sourceId === row.source) ?? {
      sourceId: row.source,
      from: "",
      on: "",
      direction: "received",
      quote: "",
    }
  );
}

/**
 * The private mailbox's Overview: Needs your attention, Follow-ups, Reminders and Recent updates, filled from this one
 * mailbox on the owner's private runtime, and nothing else. Reading, searching and opening mail
 * stay available to what needs them (a card's evidence, Track a conversation); they are no longer
 * a list on this screen. A section that cannot be filled says why; none is shown as empty when it
 * merely failed.
 */
export function PrivateMailOverview({
  mailbox,
  view,
  onReconnect,
  onUnlock,
}: {
  mailbox: PrivateMailAccount;
  view?: ComponentProps<typeof MailBriefPanel>["view"];
  onReconnect: () => void;
  onUnlock: () => void;
}) {
  const session = usePrivateMailSession();
  const { fullOf } = useMailboxNames();
  const box = useMemo<Mailbox>(
    () => ({ account: mailbox.accountId, connection: mailbox.credentialId, address: mailbox.email ?? "" }),
    [mailbox.accountId, mailbox.credentialId, mailbox.email],
  );
  const [why, setWhy] = useState<WhyTarget | null>(null);
  /** An email opened from a list names its own mailbox: no card quotes it. */
  const [listed, setListed] = useState<{ source: string; box: Mailbox } | null>(null);
  const [request, setRequest] = useState<MailComposerRequest | null>(null);
  /** Any email in an open conversation can be answered. It opens empty, over the conversation. */
  const reply = (from: Mailbox) => (source: string) => setRequest({ kind: "reply", box: from, source, subject: "", to: null });
  const { user, userId } = useAuth();
  const { isVaultUnlocked, vaultKey, vaultOwnerToken } = useVault();
  const persistence = useMemo(
    () => (userId && isVaultUnlocked && vaultKey && vaultOwnerToken ? { userId, vaultKey, vaultOwnerToken } : null),
    [userId, isVaultUnlocked, vaultKey, vaultOwnerToken],
  );
  // What is shown depends on the time (a snooze ends, a day passes), so the screen keeps its own clock.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const decided = session?.mailItems;
  // All Mail reads every mailbox on its own and shows them together; otherwise it is the one mailbox.
  const viewAll = session?.viewAll === true;
  const sessionLanes = session?.lanes;
  const sessionBrief = session?.brief;
  const sessionUpdating = session?.briefUpdating ?? true;
  const sessionError = session?.briefError ?? false;
  const lanes = useMemo<Lane[]>(
    () =>
      viewAll && sessionLanes
        ? sessionLanes.map((lane) => ({ ...lane, box: boxOf(lane.mailbox) }))
        : [{ mailbox, box, brief: sessionBrief, updating: sessionUpdating, error: sessionError }],
    [viewAll, sessionLanes, mailbox, box, sessionBrief, sessionUpdating, sessionError],
  );
  // Which mailbox a message belongs to, from what each mailbox's own brief quotes. Never guessed.
  const originOf = useMemo(() => {
    const map = new Map<string, Mailbox>();
    for (const lane of lanes) {
      const brief = lane.brief;
      if (!brief) continue;
      const mark = (id: string | null | undefined) => { if (id && !map.has(id)) map.set(id, lane.box); };
      for (const card of brief.attention) { mark(card.action?.sourceId); card.evidence?.forEach((row) => mark(row.sourceId)); }
      for (const update of brief.updates) { mark(update.action?.sourceId); update.evidence?.forEach((row) => mark(row.sourceId)); }
      for (const reminder of brief.reminders) reminder.evidence?.forEach((row) => mark(row.sourceId));
    }
    return (sourceId: string): Mailbox => (listed?.source === sourceId ? listed.box : map.get(sourceId) ?? box);
  }, [lanes, box, listed]);
  const cards = useMemo(() => {
    const read = lanes.filter((lane) => lane.brief);
    if (!read.length) return undefined;
    const items = decided ?? [];
    if (!viewAll) {
      const only = read[0]!;
      return rankAttention(
        visibleAttention(only.brief!.attention, items, placeOf(only.box), now),
        dismissalsByPerson(only.brief!.attention, items, placeOf(only.box)),
      );
    }
    return mergeAttention(
      read.map((lane) => ({ origin: lane.box, items: visibleAttention(lane.brief!.attention, items, placeOf(lane.box), now) })),
      now,
      (origin) => {
        const lane = read.find((row) => sameBox(row.box, origin));
        return lane ? dismissalsByPerson(lane.brief!.attention, items, placeOf(origin)) : new Map();
      },
    );
  }, [lanes, viewAll, decided, now]);
  // Recent updates: a notice that came several times is one row, and one the owner removed stays off.
  const updates = useMemo(() => {
    const read = lanes.filter((lane) => lane.brief);
    const items = decided ?? [];
    if (!viewAll) return read[0] ? visibleUpdates(read[0].brief!.updates, items, placeOf(read[0].box)) : [];
    return mergeUpdates(read.map((lane) => ({ origin: lane.box, items: visibleUpdates(lane.brief!.updates, items, placeOf(lane.box)) })));
  }, [lanes, viewAll, decided]);
  const rows = useMemo(() => {
    const read = lanes.filter((lane) => lane.brief);
    const items = decided ?? [];
    if (!viewAll) return read[0] ? reminderRows(read[0].brief!.reminders, items, placeOf(read[0].box), now) : [];
    return mergeReminderRows(read.map((lane) => ({ origin: lane.box, items: reminderRows(lane.brief!.reminders, items, placeOf(lane.box), now) })));
  }, [lanes, viewAll, decided, now]);
  const brief = useMemo<BriefPart<MailBrief> | null>(() => {
    if (!session) return null;
    if (!viewAll) return briefPart(session);
    const read = lanes.filter((lane) => lane.brief);
    const data = read.length
      ? mergeBriefs(
          read.map((lane) => ({ origin: lane.box, brief: lane.brief! })),
          cards ?? [],
          mergeUpdates(read.map((lane) => ({ origin: lane.box, items: lane.brief!.updates }))),
          read.length !== lanes.length || lanes.some(lane => lane.error),
        )
      : null;
    const failed = lanes.length > 0 && lanes.every((lane) => lane.error);
    return {
      status: data ? "ready" : failed ? "error" : "loading",
      data,
      error: !data && failed ? new MailOverviewError("retryable") : null,
      refreshing: Boolean(data && lanes.some((lane) => lane.updating)),
      fetchedAt: data ? Date.parse(data.generatedAt) || 0 : 0,
    };
  }, [session, viewAll, lanes, cards]);
  // Until the owner's own choices are read, a card they put away would show for a moment and then pull the others up.
  const deciding = session?.decisionsReady === false && !session.decisionsFailed;
  const retry = session?.retryBrief;
  const scope = JSON.stringify([userId, box.account, box.connection, viewAll]);
  const liveScope = useRef<string | null>(scope);
  useEffect(() => {
    liveScope.current = scope;
    return () => { liveScope.current = null; };
  }, [scope]);
  const [trackTarget, setTrackTarget] = useState<CardMessage | null>(null);
  const [savedTasks, setSavedTasks] = useState<readonly TodoItem[]>([]);
  useEffect(() => {
    let active = true;
    setSavedTasks([]);
    void session?.savedTasks?.then(
      (value) => { if (active) setSavedTasks(value.tasks); },
      () => undefined,
    );
    return () => { active = false; };
  }, [session?.savedTasks]);
  const [deleteTarget, setDeleteTarget] = useState<CardMessage | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const deleteFlight = useRef(false);
  const [deleteError, setDeleteError] = useState("");
  const [trashBlocked, setTrashBlocked] = useState(new Set<string>());

  const cardMessage = useCallback((card: AttentionItem): CardMessage | null => {
    const origin = card.origin ?? (viewAll ? null : box);
    const evidence = card.evidence.find((row) => row.sourceId === card.action.sourceId);
    if (!origin || !evidence || !lanes.some((lane) => sameBox(lane.box, origin))) return null;
    return { box: origin, evidence, title: card.title, scope };
  }, [box, lanes, scope, viewAll]);

  async function moveToTrash() {
    const target = deleteTarget;
    if (!target || !persistence || target.scope !== scope || deleteFlight.current) return;
    const source = target.evidence.sourceId;
    if (trashBlocked.has(source)) return;
    const epoch = snapshotVaultSessionEpoch();
    const current = () => liveScope.current === target.scope && isVaultSessionEpochCurrent(epoch);
    deleteFlight.current = true;
    setDeleteBusy(true);
    setDeleteError("");
    try {
      await EmailDeliveryService.trashOverviewMessage({
        userId: persistence.userId, ...placeOf(target.box), source, isCurrent: current,
      });
      if (current()) {
        setTrashBlocked(previous => new Set(previous).add(source));
        setDeleteTarget(null);
        retry?.();
      }
    } catch (failure) {
      if (!current()) return;
      if (failure instanceof EmailDeliveryError && failure.code === "GMAIL_MAILBOX_OUTCOME_UNKNOWN") {
        setTrashBlocked(previous => new Set(previous).add(source));
      }
      setDeleteError(failure instanceof EmailDeliveryError ? failure.message : "Couldn’t review this message. Try again.");
    } finally {
      deleteFlight.current = false;
      setDeleteBusy(false);
    }
  }

  // Every decision is one Task; saving it is the whole effect. None of them touches an email.
  const decide = useCallback(
    async (input: Decision, isCurrent?: () => boolean) => {
      if (!persistence) throw new Error("Unlock your vault to save this.");
      const result = await TodoListPkmService.decideMailItem(persistence, input, isCurrent);
      if (!result.success) throw new Error("That did not save. Try again.");
    },
    [persistence],
  );
  // A decision belongs to the mailbox its item came from, never to whichever one is open.
  const metaOf = useCallback(
    (from: Mailbox | undefined, subject: MailReminder["subject"], item: string, state: MailReminder["state"], stamp: string | null, source: string | null, manual?: boolean): MailReminder => ({
      account: (from ?? box).account,
      connection: (from ?? box).connection,
      subject,
      item: item.slice(0, 64),
      state,
      stamp,
      source,
      ...(manual ? { manual: true } : {}),
    }),
    [box],
  );
  const reminderActions = useMemo<ReminderActions>(
    () => ({
      set: (row, when) =>
        decide({
          meta: metaOf(row.origin, "reminder", row.key, "set", row.date, row.source, row.manual),
          title: row.title,
          date: row.date,
          notes: row.reason,
          remindAt: reminderInstant(when),
          status: "pending",
        }),
      dismiss: (row) =>
        decide({
          meta: metaOf(row.origin, "reminder", row.key, "dismissed", row.date, row.source, row.manual),
          title: row.title,
          date: row.date,
          notes: row.reason,
          status: "deleted",
        }),
      // The time it had, when that is still ahead. A plain suggestion only needs its marker lifted.
      restore: (row, isCurrent) => {
        const again = row.remindAt && row.remindAt.getTime() > Date.now() ? row.remindAt : null;
        return decide({
          meta: metaOf(row.origin, "reminder", row.key, "set", row.date, row.source, row.manual),
          title: row.title,
          date: row.date,
          time: row.task?.time,
          notes: row.reason,
          ...(again ? { remindAt: reminderInstant(again) } : {}),
          status: again || row.manual ? "pending" : "deleted",
        }, isCurrent);
      },
      add: ({ title, day, time }) => {
        const when = localInstant(day, time);
        if (!when || when.getTime() <= Date.now()) return Promise.reject(new Error("Choose a time that has not passed."));
        return decide({
          meta: metaOf(undefined, "reminder", `own_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`, "set", day, null, true),
          title,
          date: day,
          time,
          remindAt: reminderInstant(when),
          status: "pending",
        });
      },
      openEmail: (row) => {
        const evidence = sourceEvidence(row);
        if (evidence) setWhy(threadTarget(row.title, evidence));
      },
    }),
    [decide, metaOf],
  );
  // Removing a Recent update only hides it. It never touches the email, and it returns if the same notice comes again.
  // Bringing it back replaces that marker with one that hides nothing. Many are one save.
  const updateActions = useMemo<UpdateActions<UpdateItem>>(() => {
    const mark = (state: MailReminder["state"]) => async (items: UpdateItem[], isCurrent?: () => boolean) => {
      if (!persistence) throw new Error("Unlock your vault to save this.");
      const result = await TodoListPkmService.decideMailItems(persistence, items.map((update) => ({
        meta: metaOf(update.origin, "update", update.id, state, updateStamp(update), update.evidence[0]?.sourceId ?? null),
        title: update.title,
        status: "deleted" as const,
      })), isCurrent);
      if (!result.success) throw new Error("That did not save. Try again.");
    };
    return { remove: mark("dismissed"), restore: mark("set") };
  }, [persistence, metaOf]);
  const cardActions = useMemo<CardActions>(
    () => ({
      snooze: (card, when) =>
        decide({
          meta: metaOf(card.origin, "attention", card.id, "snoozed", cardStamp(card), card.action.sourceId),
          title: card.title,
          remindAt: reminderInstant(when),
          status: "pending",
        }),
      dismiss: (card) =>
        decide({
          meta: metaOf(card.origin, "attention", card.id, "dismissed", cardStamp(card), card.action.sourceId),
          title: card.title,
          status: "deleted",
        }),
      restore: (card, isCurrent) =>
        decide({
          meta: metaOf(card.origin, "attention", card.id, "set", cardStamp(card), card.action.sourceId),
          title: card.title,
          status: "deleted",
        }, isCurrent),
      remindDue: (card, when) =>
        decide({
          meta: metaOf(card.origin, "reminder", `${CARD_DUE_ITEM}${card.id}`, "set", card.due?.date ?? null, card.action.sourceId, true),
          title: card.title,
          date: card.due?.date ?? null,
          notes: card.reason,
          remindAt: reminderInstant(when),
          status: "pending",
        }),
      track: (card) => {
        const message = cardMessage(card);
        if (!message) return;
        if (!persistence) { onUnlock(); return; }
        setTrackTarget(message);
      },
      deleteEmail: (card) => {
        const message = cardMessage(card);
        if (!message) return;
        if (!persistence) { onUnlock(); return; }
        setDeleteError(trashBlocked.has(message.evidence.sourceId)
          ? "Check Gmail for the result before trying this change again."
          : "");
        setDeleteTarget(message);
      },
      openEmail: (card: AttentionItem) => {
        const source = card.evidence.find((row) => row.sourceId === card.action.sourceId);
        setWhy(source ? threadTarget(card.title, source) : { title: card.title, evidence: card.evidence });
      },
    }),
    [cardMessage, decide, metaOf, onUnlock, persistence, trashBlocked],
  );

  // A decision stays true to the mail: a snooze whose conversation moved on is lifted, and a reminder
  // whose date the mail moved moves with it. Only against a finished, current brief, one write at a
  // time, each tried once per screen, so a failing save can never loop.
  const reconciled = useRef(new Set<string>());
  const settled = useMemo(
    () =>
      lanes.flatMap((lane) =>
        lane.brief && !lane.updating && !lane.error && !lane.brief.scanInProgress && !lane.brief.incomplete?.length
          ? [{ box: lane.box, brief: lane.brief }]
          : [],
      ),
    [lanes],
  );
  useEffect(() => {
    if (!settled.length || !persistence || !decided?.length) return;
    const keyOf = (change: ReturnType<typeof reconcileMailItems>[number]) =>
      `${change.task.id}:${change.kind}:${change.kind === "revise" ? change.suggestion.eventDate : change.kind === "move" ? change.card.due?.date : change.task.mailReminder?.stamp}`;
    // Each mailbox is reconciled against its own brief and its own decisions only.
    const changes = settled
      .flatMap((lane) => reconcileMailItems(lane.brief, decided, placeOf(lane.box), new Date()))
      .filter((change) => !reconciled.current.has(keyOf(change)));
    if (!changes.length) return;
    let live = true;
    void (async () => {
      for (const change of changes.slice(0, 5)) {
        if (!live) return;
        const key = keyOf(change);
        if (reconciled.current.has(key)) continue;
        // Marked before it is tried: a save that fails is not tried again until this screen reopens.
        reconciled.current.add(key);
        const meta = change.task.mailReminder;
        if (!meta) continue;
        try {
          if (change.kind === "clear") {
            await decide({ meta, title: change.task.title, date: change.task.date, notes: change.task.notes, status: "deleted" });
          } else if (change.kind === "move") {
            await decide({
              meta: { ...meta, stamp: change.card.due?.date ?? meta.stamp },
              title: change.card.title,
              date: change.card.due?.date ?? null,
              notes: change.card.reason,
              remindAt: reminderInstant(change.remindAt),
              status: "pending",
            });
          } else {
            await decide({
              meta: { ...meta, stamp: change.suggestion.eventDate },
              title: change.suggestion.title,
              date: change.suggestion.eventDate,
              notes: change.suggestion.reason,
              remindAt: reminderInstant(change.remindAt),
              status: "pending",
            });
          }
        } catch {
          // Left as it was; the next time this screen opens it is tried again.
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [settled, decided, persistence, decide]);

  const draftInfo = useMemo(() => {
    const all = new Map<string, Map<string, { title: string; expectation: string; obligations: DraftObligation[]; known?: KnownPromise; purpose?: "reply" | "follow_up" }>>();
    for (const lane of lanes) {
    const map = new Map<string, { title: string; expectation: string; obligations: DraftObligation[]; known?: KnownPromise; purpose?: "reply" | "follow_up" }>();
    all.set(`${lane.box.account}/${lane.box.connection}`, map);
    for (const item of lane.brief?.attention ?? []) {
      const open = item.obligations.filter((obligation) => obligation.status === "open");
      const lead = open.length ? open : item.obligations;
      // One reply can cover every request still open in the conversation, so it is asked for as one.
      const asked = lead.map((obligation) => obligation.title).join("; ");
      map.set(item.id, {
        title: item.title,
        purpose: item.kind === "follow_up" ? "follow_up" : "reply",
        expectation: (
          lead.length > 1
            ? `Reply covering these open requests: ${asked}`
            : item.kind === "follow_up" ? `Ask for this outstanding item: ${item.title}` : `Reply to this message: ${item.title}`
        ).slice(0, 500),
        obligations: item.obligations.slice(0, 12).map((obligation) => ({
          title: obligation.title,
          reason: obligation.reason,
          ...(obligation.due ? { due: obligation.due.label } : {}),
          status: obligation.status,
          ...(obligation.rescheduleMissed && { reschedule_missed: true }),
        })),
        // The finding the brief already checked against the email, so the follow-up is recorded from it.
        ...(() => {
          const quote = (lead[0]?.evidence[0]?.quote ?? "").trim();
          return lead[0] && quote.length >= 3
            ? { known: {
                kind: lead[0].kind,
                title: lead[0].title.slice(0, 160),
                reason: (lead[0].reason || lead[0].title).slice(0, 220),
                quote: quote.slice(0, 500),
                ...(lead[0].due?.date ? { due_date: lead[0].due.date } : {}),
              } satisfies KnownPromise }
            : {};
        })(),
      });
    }
    for (const item of lane.brief?.updates ?? []) map.set(item.id, { title: item.title, expectation: `Thank them: ${item.title}`, obligations: [] });
    }
    return all;
  }, [lanes]);

  if (!session || !brief) return null;
  const pending = lanes.flatMap(lane => lane.brief?.pending ? [{ ...lane.brief.pending, box: lane.box }] : []);
  const stopped = lanes.some(lane => lane.error && !lane.updating && lane.brief?.coverage?.extendingSince);
  const sections = (followups?: FollowupsBoard) => (
    <MailBriefPanel
      followups={followups}
      followupsFailed={session.decisionsFailed}
      view={view}
      banner={{
        name: user?.displayName,
        snapshot: session.overviewBanner,
        extendHistory: session.extendHistory,
        mailboxCount: viewAll ? lanes.length : 1,
        checkingMailbox: lanes.some(lane => !lane.brief && lane.updating),
        mailboxFailed: lanes.some(lane => lane.error),
        historyStopped: stopped,
        unchecked: pending.reduce((sum, row) => sum + row.count, 0),
      }}
      verifiedMailbox={box}
      mailboxes={lanes.map(({ box }) => box)}
      // A history check that stopped is said once, below, with its own Resume.
      brief={deciding ? { ...brief, status: "loading", data: null } : stopped && brief.error?.reason !== "no_credit" ? { ...brief, error: null } : brief}
      attention={deciding ? undefined : cards}
      updates={deciding ? [] : updates}
      updateActions={persistence ? updateActions : undefined}
      now={now}
      cardActions={cardActions}
      reminders={{ rows: deciding ? [] : rows, actions: reminderActions, canWrite: persistence !== null }}
      mailboxAddress={box.address}
      draftBusy={null}
      draftFailure={null}
      onWhy={setWhy}
      onOpenIntent={(sourceId: string) => MailFollowupsService.conversationAhead(originOf(sourceId), sourceId)}
      // The owner reaching for Draft (hover, focus or the start of a tap) starts the draft already, with
      // the same ask the click will make, so the click finds it written. Nothing is sent or saved.
      onDraftIntent={(request: DraftRequest) => {
        const from = originOf(request.sourceId);
        if (!from.address || !persistence) return;
        // A card from All Mail can belong to another connected mailbox. Use only
        // its own verified source mapping, and never start a board check here.
        if (from !== box && !lanes.some(lane => lane.box === from &&
            (lane.brief?.attention.some(card => card.action.sourceId === request.sourceId) ||
             lane.brief?.updates.some(item => item.action.sourceId === request.sourceId)))) return;
        const info = draftInfo.get(`${from.account}/${from.connection}`)?.get(request.key);
        MailFollowupsService.draftAhead(
          from,
          request.sourceId,
          info?.expectation ?? "Reply to this message.",
          { obligations: info?.obligations ?? [], signer: ownerSignatureName(user, from.address) },
        );
      }}
      onDraft={(request: DraftRequest) => {
        const from = originOf(request.sourceId);
        const info = draftInfo.get(`${from.account}/${from.connection}`)?.get(request.key);
        const base = info?.expectation ?? "Reply to this message.";
        const instruction = request.instructions?.trim();
        // Keep the owner's instruction whole. All open obligations travel separately.
        const expectation = instruction && !request.tone
          ? `${base.slice(0, 499 - instruction.length)} ${instruction}`
          : base;
        if (!persistence) return onUnlock();
        const known = info?.known;
        const target = known && { source: request.sourceId, expectation, known };
        const stored = known && !request.tone ? trackedFor(savedTasks, from, request.sourceId, known.quote)?.mailFollowup?.draft : undefined;
        const kept = usableSavedDraft(stored);
        // Saving the draft turns what One found into a follow-up, with a row of its own.
        let followup = "";
        const opener = () => (request.trigger?.isConnected ? request.trigger
          : followup ? document.querySelector<HTMLElement>(`[data-task="${CSS.escape(followup)}"] button`) : null);
        setRequest({
          kind: "reply", box: from, source: request.sourceId, subject: "", to: null, opener,
          ask: {
            expectation,
            obligations: info?.obligations ?? [],
            ...(request.tone ? { writing: {
              tone: request.tone,
              purpose: info?.purpose ?? "reply",
              ...(instruction ? { note: instruction } : {}),
            } } : {}),
          },
          // A thank-you has no follow-up to keep or record.
          ...(target ? { card: {
            draft: kept,
            remove: kept && (() => removeDraftFromCard(persistence, from, target, stored!)),
            canWait: info.purpose === "reply",
            keep: async (draft, signal) => { followup = (await keepDraftOnCard(persistence, from, target, draft, signal)).task.id; },
            sent: async (draft, sent) => Boolean(await recordSentOnCard(persistence, from, target, draft, sent)),
          } } : {}),
        });
      }}
      onRetry={() => {
        retry?.();
      }}
      onReconnect={onReconnect}
      onUnlock={onUnlock}
    />
  );
  // In All Mail the mailbox chosen last can be one that has to be connected again.
  const followed = viewAll ? lanes.find((lane) => sameBox(lane.box, box))?.box ?? lanes[0]?.box : box;
  return (
    <>
      {persistence && followed ? (
        <MailFollowupsScreen
          session={persistence}
          account={followed.account}
          connection={followed.connection}
          verifiedAddress={followed.address || undefined}
          allMailAccounts={viewAll ? lanes.map((lane) => lane.mailbox) : undefined}
          savedTasks={viewAll ? session.allMailTasks : session.savedTasks}
          known={decided}
          days={emailDays([...(cards ?? []), ...(brief.data?.attention ?? [])])}
          draw={sections}
        />
      ) : sections()}
      {session.decisionsFailed ? (
        <p role="status" className={styles.note}>
          One could not read your saved choices. Items you put away may appear again.
          <button type="button" className={styles.link} disabled={session.decisionsRetrying} onClick={session.retryChoices}>
            {session.decisionsRetrying ? "Trying again…" : "Try again"}
          </button>
        </p>
      ) : null}
      <MailUnreadNotice
        key={JSON.stringify([scope, lanes.map(({ box }) => placeOf(box))])}
        pending={pending}
        needs={(cards ?? []).filter(ownerActs).map(card => `${card.origin?.account ?? ""}/${card.id}`)}
        unsure={lanes.reduce((sum, lane) => sum + (lane.brief?.verification?.threads ?? 0), 0)}
        failed={lanes.some(lane => lane.error)}
        listing={lanes.some(lane => lane.brief?.coverage?.extendingSince)}
        busy={lanes.some(lane => lane.updating)}
        stopped={stopped}
        onResume={retry}
        onReadNow={session.readNow}
        onOpen={(from, email) => {
          setListed({ source: email.source, box: from });
          setWhy(threadTarget(email.subject, {
            sourceId: email.source, from: email.sender, on: "", direction: "received", quote: "",
            ...(email.received_at && { at: email.received_at }),
          }));
        }}
      />
      {/* Below the cards, so a mailbox that fails late moves none of them. The banner says that Mail is not complete. */}
      {viewAll || session.briefError === "waking" ? <MailMailboxStatus session={session} /> : null}
      {persistence && trackTarget?.scope === scope ? (
        <MailTrackDialog open box={trackTarget.box} session={persistence}
          initialMessage={{ source: trackTarget.evidence.sourceId, subject: trackTarget.title, sender: trackTarget.evidence.from }}
          existing={savedTasks} onTracked={(state) => setSavedTasks(state.tasks)}
          onReply={reply(trackTarget.box)}
          onClose={() => setTrackTarget(null)} />
      ) : null}
      <AlertDialog
        open={Boolean(persistence && deleteTarget?.scope === scope)}
        onOpenChange={(open) => { if (!open && !deleteFlight.current) setDeleteTarget(null); }}
      >
        <TaskAlertDialogContent taskSize="confirm" onEscapeKeyDown={(event) => {
          if (deleteFlight.current) event.preventDefault();
        }}>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete email?</AlertDialogTitle>
            <AlertDialogDescription>
              Move “{deleteTarget?.title}” to Trash in {deleteTarget?.box.address ? fullOf(deleteTarget.box.address) : "this mailbox"}.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError ? <p role="alert">{deleteError}</p> : null}
          <AlertDialogFooter>
            <AlertDialogCancel size="action" disabled={deleteBusy}>Cancel</AlertDialogCancel>
            <Button type="button" size="flow" variant="destructive" onClick={() => void moveToTrash()}
              disabled={deleteBusy || !deleteTarget || trashBlocked.has(deleteTarget.evidence.sourceId)}>
              {deleteBusy ? "Moving to Trash…" : "Move to Trash"}
            </Button>
          </AlertDialogFooter>
        </TaskAlertDialogContent>
      </AlertDialog>
      <MailWhySheet
        target={why}
        vaultOwnerToken={null}
        expectedAccount={mailbox.accountId}
        thread={({ sourceId, from, at }) => (
          <MailThread box={originOf(sourceId)} source={sourceId} sender={from || undefined} receivedAt={at} marked={sourceId} onReply={reply(originOf(sourceId))} />
        )}
        onClose={() => setWhy(null)}
        onReconnect={onReconnect}
        onUnlock={onUnlock}
      />
      <MailComposer request={request} boxes={lanes.map((lane) => lane.box)} onClose={() => setRequest(null)} />
    </>
  );
}
