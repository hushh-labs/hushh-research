"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useAuth } from "@/hooks/use-auth";
import { MailOverviewError, type OpenedOverviewMessage } from "@/lib/mail/mail-overview-client";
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
import { usePrivateMailSession } from "@/lib/mail/private-mail-session";
import { MailFollowupsService, type DraftObligation, type KnownPromise } from "@/lib/services/mail-followups-service";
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
import { MailTrackDialog } from "./mail-track-dialog";
import type { DraftRequest } from "./mail-brief";
import { MailBriefPanel } from "./mail-brief-panel";
import { MailWhySheet, type WhyTarget } from "./mail-brief-why";
import { MailMailboxStatus } from "./mail-mailbox-status";
import type { CardActions } from "./mail-card-menu";
import type { ReminderActions } from "./mail-reminders";

/** What a draft needs: the message it is written on, and what the owner is asking for. */
export type PrivateDraftRequest = {
  writing?: import("@/lib/services/mail-followups-service").DraftWriting;
  /** The mailbox the message belongs to. In All Mail the screen moves to it before the draft opens. */
  account?: string;
  sourceId: string;
  title: string;
  expectation: string;
  /** What One already worked out about this conversation, so the reply is written from it. */
  obligations: DraftObligation[];
  /** The card's own verified finding, so recording the follow-up never needs a model. */
  known?: KnownPromise;
};

type Mailbox = MailOrigin;
type CardMessage = { box: Mailbox; evidence: BriefEvidence; title: string; scope: string };
/** One mailbox as this screen shows it: its brief, and whether that is being refreshed or could not be read. */
type Lane = { mailbox: PrivateMailAccount; box: Mailbox; brief?: MailBrief; updating: boolean; error: boolean };

const boxOf = (mailbox: PrivateMailAccount): Mailbox => ({ account: mailbox.accountId, connection: mailbox.credentialId, address: mailbox.email ?? "" });
const placeOf = (box: Mailbox) => ({ account: box.account, connection: box.connection });
const sameBox = (a: Mailbox, b: Mailbox) => a.account === b.account && a.connection === b.connection;

const aborted = (error: unknown) => error instanceof DOMException && error.name === "AbortError";
/** Pauses between tries when the private agent drops a read; the owner sees none of them. */
const READ_RETRY_MS = [700, 1_600] as const;

/** Tries a read again a couple of times before it counts as failed. */
async function withRetry<T>(run: () => Promise<T>, signal: AbortSignal, tries: number = READ_RETRY_MS.length): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      const pause = READ_RETRY_MS[attempt];
      if (aborted(error) || signal.aborted || attempt >= tries || pause === undefined) throw error;
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, pause);
        signal.addEventListener("abort", () => { window.clearTimeout(timer); resolve(); }, { once: true });
      });
      signal.throwIfAborted();
    }
  }
}

function briefPart(session: NonNullable<ReturnType<typeof usePrivateMailSession>>): BriefPart<MailBrief> {
  const data = session.brief ?? null;
  return {
    status: data ? "ready" : session.briefError ? "error" : "loading",
    data,
    error: session.briefError ? new MailOverviewError("retryable") : null,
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
 * The private mailbox's Overview: Needs your attention, Reminders and Recent updates, filled from this one
 * mailbox on the owner's private runtime, and nothing else. Reading, searching and opening mail
 * stay available to what needs them (a card's evidence, Track a conversation); they are no longer
 * a list on this screen. A section that cannot be filled says why; none is shown as empty when it
 * merely failed.
 */
export function PrivateMailOverview({
  mailbox,
  onDraft,
  onOpenFollowups,
  onOpenReceipt,
  onReconnect,
  onUnlock,
}: {
  mailbox: PrivateMailAccount;
  onDraft: (request: PrivateDraftRequest) => void;
  onOpenFollowups: () => void;
  onOpenReceipt: (findingId: string) => void;
  onReconnect: () => void;
  onUnlock: () => void;
}) {
  const session = usePrivateMailSession();
  const box = useMemo<Mailbox>(
    () => ({ account: mailbox.accountId, connection: mailbox.credentialId, address: mailbox.email ?? "" }),
    [mailbox.accountId, mailbox.credentialId, mailbox.email],
  );
  const [why, setWhy] = useState<WhyTarget | null>(null);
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
    return (sourceId: string): Mailbox => map.get(sourceId) ?? box;
  }, [lanes, box]);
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
    async (input: Decision) => {
      if (!persistence) throw new Error("Unlock your vault to save this.");
      const result = await TodoListPkmService.decideMailItem(persistence, input);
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
        if (evidence) setWhy({ title: row.title, reason: row.reason ?? undefined, evidence: [evidence], openFirst: true });
      },
    }),
    [decide, metaOf],
  );
  // Removing a Recent update only hides it. It never touches the email, and it returns if the same notice comes again.
  const updateActions = useMemo(
    () => ({
      remove: (update: UpdateItem) =>
        decide({
          meta: metaOf(update.origin, "update", update.id, "dismissed", updateStamp(update), update.evidence[0]?.sourceId ?? null),
          title: update.title,
          status: "deleted",
        }),
    }),
    [decide, metaOf],
  );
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
        setWhy(source ? { title: card.title, evidence: [source], openFirst: true } : { title: card.title, evidence: card.evidence });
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

  // An email opens from its own text, which never needs the model; the summary is asked for
  // beside it. Both are remembered while the Overview is open, so a second look is instant.
  const remembered = useRef(new Map<string, { message?: OpenedOverviewMessage; summary?: string }>());
  // Remembered by mailbox and message, so a message id is never read as another mailbox's.
  const memoryKey = (from: Mailbox, sourceId: string) => `${from.account}/${from.connection}/${sourceId}`;
  const remember = useCallback((key: string, part: { message?: OpenedOverviewMessage; summary?: string }) => {
    const known = remembered.current;
    known.set(key, { ...known.get(key), ...part });
    if (known.size > 40) known.delete(known.keys().next().value as string);
  }, []);
  const readMessage = useCallback(
    async (sourceId: string, signal: AbortSignal): Promise<OpenedOverviewMessage> => {
      const from = originOf(sourceId);
      const key = memoryKey(from, sourceId);
      const known = remembered.current.get(key)?.message;
      if (known) return known;
      try {
        const opened = await withRetry(() => MailFollowupsService.open(from, sourceId, signal), signal);
        const message: OpenedOverviewMessage = { sourceId, subject: opened.subject || null, sender: opened.sender || null, receivedAt: null, unread: false, body: opened.body, bodyTruncated: opened.body_truncated, ...(opened.file_details?.length ? { files: opened.file_details } : {}) };
        remember(key, { message });
        return message;
      } catch (error) {
        if (aborted(error) || signal.aborted) throw new MailOverviewError("aborted");
        throw new MailOverviewError("retryable", { cause: error });
      }
    },
    [originOf, remember],
  );
  // Reaching for a card's email (hover, focus, the start of a tap) reads it ahead, at most two at once, so
  // the click finds it. A failure is silent: the click reads it again as it always did.
  const readingAhead = useRef(new Set<string>());
  const openAhead = useCallback(
    (sourceId: string) => {
      const from = originOf(sourceId);
      const key = memoryKey(from, sourceId);
      const ahead = readingAhead.current;
      if (remembered.current.get(key)?.message || ahead.has(key) || ahead.size >= 2) return;
      ahead.add(key);
      void readMessage(sourceId, new AbortController().signal)
        .catch(() => undefined)
        .finally(() => ahead.delete(key));
    },
    [originOf, readMessage],
  );
  const readSummary = useCallback(
    async (sourceId: string, signal: AbortSignal): Promise<string> => {
      const from = originOf(sourceId);
      const key = memoryKey(from, sourceId);
      const known = remembered.current.get(key)?.summary;
      if (known) return known;
      const { summary } = await withRetry(() => MailFollowupsService.summary(from, sourceId, signal), signal, 1);
      remember(key, { summary });
      return summary;
    },
    [originOf, remember],
  );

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
  return (
    <>
      {viewAll ? (
        <MailMailboxStatus
          lanes={lanes.map((lane) => ({
            id: lane.mailbox.accountId,
            address: lane.box.address,
            waiting: cards ? cards.filter((card) => card.origin && sameBox(card.origin, lane.box)).length : null,
            updating: lane.updating,
            failed: lane.error && !lane.brief,
          }))}
          onOpen={session.choose}
          onRetry={() => retry?.()}
        />
      ) : null}
      <MailBriefPanel
        inlineSuggestions
        banner={{
          name: user?.displayName,
          snapshot: session.overviewBanner,
          extendHistory: session.extendHistory,
          mailboxCount: viewAll ? lanes.length : 1,
          checkingMailbox: lanes.some(lane => !lane.brief && lane.updating),
          mailboxFailed: lanes.some(lane => lane.error),
        }}
        verifiedMailbox={box}
        mailboxes={lanes.map(({ box, brief }) => ({
          ...box,
          windowDays: brief?.coverage?.windowDays,
          historySince: brief?.coverage?.historySince,
          lastSyncedAt: brief?.lastSyncedAt,
        }))}
        brief={brief}
        attention={cards}
        updates={updates}
        updateActions={persistence ? updateActions : undefined}
        now={now}
        cardActions={cardActions}
        reminders={{ rows, actions: reminderActions, canWrite: persistence !== null }}
        mailboxAddress={box.address}
        draftBusy={null}
        draftFailure={null}
        onWhy={setWhy}
        // The owner reaching for Draft (hover, focus or the start of a tap) starts the draft already, with
        // the same ask the click will make, so the click finds it written. Nothing is sent or saved.
        onOpenIntent={openAhead}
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
          onDraft({
            account: from.account,
            sourceId: request.sourceId,
            title: info?.title ?? "Follow up",
            ...(request.tone ? { writing: {
              tone: request.tone,
              purpose: info?.purpose ?? "reply",
              ...(instruction ? { note: instruction } : {}),
            } } : {}),
            expectation,
            obligations: info?.obligations ?? [],
            ...(info?.known ? { known: info.known } : {}),
          });
        }}
        onOpenReceipt={onOpenReceipt}
        onOpenFollowups={onOpenFollowups}
        onRetry={() => {
          retry?.();
        }}
        onReconnect={onReconnect}
        onUnlock={onUnlock}
      />
      {persistence && trackTarget?.scope === scope ? (
        <MailTrackDialog open box={trackTarget.box} session={persistence}
          initialMessage={{ source: trackTarget.evidence.sourceId, subject: trackTarget.title, sender: trackTarget.evidence.from }}
          existing={savedTasks} onTracked={(state) => setSavedTasks(state.tasks)}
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
              Move “{deleteTarget?.title}” to Trash in {deleteTarget?.box.address || "this mailbox"}.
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
        readMessage={readMessage}
        readSummary={readSummary}
        onClose={() => setWhy(null)}
        onReconnect={onReconnect}
        onUnlock={onUnlock}
      />
    </>
  );
}
