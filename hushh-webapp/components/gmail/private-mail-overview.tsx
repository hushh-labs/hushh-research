"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useAuth } from "@/hooks/use-auth";
import { MailOverviewError, type OpenedOverviewMessage } from "@/lib/mail/mail-overview-client";
import type { AttentionItem, BriefEvidence, MailBrief } from "@/lib/mail/mail-brief-client";
import {
  cardStamp,
  dismissalsByPerson,
  localInstant,
  rankAttention,
  CARD_DUE_ITEM,
  reconcileMailItems,
  reminderInstant,
  reminderRows,
  visibleAttention,
  type MailReminder,
  type ReminderRow,
} from "@/lib/mail/mail-reminder-model";
import type { BriefPart } from "@/lib/mail/use-mail-brief";
import { usePrivateMailSession } from "@/lib/mail/private-mail-session";
import { MailFollowupsService, type DraftObligation, type KnownPromise } from "@/lib/services/mail-followups-service";
import type { PrivateMailAccount } from "@/lib/services/private-google-connections";
import { TodoListPkmService } from "@/lib/services/todo-list-pkm-service";
import { useVault } from "@/lib/vault/vault-context";
import type { DraftRequest } from "./mail-brief";
import { MailBriefPanel } from "./mail-brief-panel";
import { MailWhySheet, type WhyTarget } from "./mail-brief-why";
import type { CardActions } from "./mail-card-menu";
import type { ReminderActions } from "./mail-reminders";

/** What a draft needs: the message it is written on, and what the owner is asking for. */
export type PrivateDraftRequest = {
  sourceId: string;
  title: string;
  expectation: string;
  /** What One already worked out about this conversation, so the reply is written from it. */
  obligations: DraftObligation[];
  /** The card's own verified finding, so recording the follow-up never needs a model. */
  known?: KnownPromise;
};

type Mailbox = { account: string; connection: string; address: string };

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
  const brief = useMemo(() => (session ? briefPart(session) : null), [session]);
  const retry = session?.retryBrief;
  const { userId } = useAuth();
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
  const data = session?.brief;
  const cards = useMemo(() => {
    if (!data) return undefined;
    const items = decided ?? [];
    const place = { account: box.account, connection: box.connection };
    return rankAttention(visibleAttention(data.attention, items, place, now), dismissalsByPerson(data.attention, items, place));
  }, [data, decided, box.account, box.connection, now]);
  const rows = useMemo(
    () => (data ? reminderRows(data.reminders, decided ?? [], { account: box.account, connection: box.connection }, now) : []),
    [data, decided, box.account, box.connection, now],
  );

  // Every decision is one Task; saving it is the whole effect. None of them touches an email.
  const decide = useCallback(
    async (input: Decision) => {
      if (!persistence) throw new Error("Unlock your vault to save this.");
      const result = await TodoListPkmService.decideMailItem(persistence, input);
      if (!result.success) throw new Error("That did not save. Try again.");
    },
    [persistence],
  );
  const metaOf = useCallback(
    (subject: MailReminder["subject"], item: string, state: MailReminder["state"], stamp: string | null, source: string | null, manual?: boolean): MailReminder => ({
      account: box.account,
      connection: box.connection,
      subject,
      item: item.slice(0, 64),
      state,
      stamp,
      source,
      ...(manual ? { manual: true } : {}),
    }),
    [box.account, box.connection],
  );
  const reminderActions = useMemo<ReminderActions>(
    () => ({
      set: (row, when) =>
        decide({
          meta: metaOf("reminder", row.key, "set", row.date, row.source, row.manual),
          title: row.title,
          date: row.date,
          notes: row.reason,
          remindAt: reminderInstant(when),
          status: "pending",
        }),
      dismiss: (row) =>
        decide({
          meta: metaOf("reminder", row.key, "dismissed", row.date, row.source, row.manual),
          title: row.title,
          date: row.date,
          notes: row.reason,
          status: "deleted",
        }),
      add: ({ title, day, time }) => {
        const when = localInstant(day, time);
        if (!when || when.getTime() <= Date.now()) return Promise.reject(new Error("Choose a time that has not passed."));
        return decide({
          meta: metaOf("reminder", `own_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`, "set", day, null, true),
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
  const cardActions = useMemo<CardActions>(
    () => ({
      snooze: (card, when) =>
        decide({
          meta: metaOf("attention", card.id, "snoozed", cardStamp(card), card.action.sourceId),
          title: card.title,
          remindAt: reminderInstant(when),
          status: "pending",
        }),
      dismiss: (card) =>
        decide({
          meta: metaOf("attention", card.id, "dismissed", cardStamp(card), card.action.sourceId),
          title: card.title,
          status: "deleted",
        }),
      remindDue: (card, when) =>
        decide({
          meta: metaOf("reminder", `${CARD_DUE_ITEM}${card.id}`, "set", card.due?.date ?? null, card.action.sourceId, true),
          title: card.title,
          date: card.due?.date ?? null,
          notes: card.reason,
          remindAt: reminderInstant(when),
          status: "pending",
        }),
      openEmail: (card: AttentionItem) => {
        const source = card.evidence.find((row) => row.sourceId === card.action.sourceId);
        setWhy(source ? { title: card.title, evidence: [source], openFirst: true } : { title: card.title, evidence: card.evidence });
      },
    }),
    [decide, metaOf],
  );

  // A decision stays true to the mail: a snooze whose conversation moved on is lifted, and a reminder
  // whose date the mail moved moves with it. Only against a finished, current brief, one write at a
  // time, each tried once per screen, so a failing save can never loop.
  const reconciled = useRef(new Set<string>());
  const settled = session?.brief && !session.briefUpdating && !session.briefError && !session.brief.scanInProgress && !session.brief.incomplete?.length && !session.brief.window?.needed ? session.brief : null;
  useEffect(() => {
    if (!settled || !persistence || !decided?.length) return;
    const keyOf = (change: ReturnType<typeof reconcileMailItems>[number]) =>
      `${change.task.id}:${change.kind}:${change.kind === "revise" ? change.suggestion.eventDate : change.kind === "move" ? change.card.due?.date : change.task.mailReminder?.stamp}`;
    const changes = reconcileMailItems(settled, decided, { account: box.account, connection: box.connection }, new Date()).filter(
      (change) => !reconciled.current.has(keyOf(change)),
    );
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
  }, [settled, decided, persistence, decide, box.account, box.connection]);

  // An email opens from its own text, which never needs the model; the summary is asked for
  // beside it. Both are remembered while the Overview is open, so a second look is instant.
  const remembered = useRef(new Map<string, { message?: OpenedOverviewMessage; summary?: string }>());
  const remember = useCallback((sourceId: string, part: { message?: OpenedOverviewMessage; summary?: string }) => {
    const known = remembered.current;
    known.set(sourceId, { ...known.get(sourceId), ...part });
    if (known.size > 40) known.delete(known.keys().next().value as string);
  }, []);
  const readMessage = useCallback(
    async (sourceId: string, signal: AbortSignal): Promise<OpenedOverviewMessage> => {
      const known = remembered.current.get(sourceId)?.message;
      if (known) return known;
      try {
        const opened = await withRetry(() => MailFollowupsService.open(box, sourceId, signal), signal);
        const message: OpenedOverviewMessage = { sourceId, subject: opened.subject || null, sender: opened.sender || null, receivedAt: null, unread: false, body: opened.body, bodyTruncated: opened.body_truncated };
        remember(sourceId, { message });
        return message;
      } catch (error) {
        if (aborted(error) || signal.aborted) throw new MailOverviewError("aborted");
        throw new MailOverviewError("retryable", { cause: error });
      }
    },
    [box, remember],
  );
  const readSummary = useCallback(
    async (sourceId: string, signal: AbortSignal): Promise<string> => {
      const known = remembered.current.get(sourceId)?.summary;
      if (known) return known;
      const { summary } = await withRetry(() => MailFollowupsService.summary(box, sourceId, signal), signal, 1);
      remember(sourceId, { summary });
      return summary;
    },
    [box, remember],
  );

  const draftInfo = useMemo(() => {
    const map = new Map<string, { title: string; expectation: string; obligations: DraftObligation[]; known?: KnownPromise }>();
    for (const item of session?.brief?.attention ?? []) {
      const open = item.obligations.filter((obligation) => obligation.status === "open");
      const lead = open.length ? open : item.obligations;
      // One reply can cover every request still open in the conversation, so it is asked for as one.
      const asked = lead.map((obligation) => obligation.title).join("; ");
      map.set(item.id, {
        title: item.title,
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
    for (const item of session?.brief?.updates ?? []) map.set(item.id, { title: item.title, expectation: `Thank them: ${item.title}`, obligations: [] });
    return map;
  }, [session?.brief]);

  if (!session || !brief) return null;
  const ownerInitial = (box.address || "").trim().charAt(0).toUpperCase() || "Y";
  return (
    <>
      <MailBriefPanel
        inlineSuggestions
        brief={brief}
        attention={cards}
        now={now}
        cardActions={cardActions}
        reminders={{ rows, actions: reminderActions, canWrite: persistence !== null }}
        scanWindow={{ onChoose: session.chooseScanWindow, updating: session.briefUpdating }}
        ownerInitial={ownerInitial}
        draftBusy={null}
        draftFailure={null}
        onWhy={setWhy}
        onDraft={(request: DraftRequest) => {
          const info = draftInfo.get(request.key);
          onDraft({
            sourceId: request.sourceId,
            title: info?.title ?? "Follow up",
            expectation: info?.expectation ?? "Reply to this message.",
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
