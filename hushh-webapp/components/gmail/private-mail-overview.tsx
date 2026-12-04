"use client";

import { useCallback, useMemo, useRef, useState } from "react";

import { MailOverviewError, type OpenedOverviewMessage } from "@/lib/mail/mail-overview-client";
import type { MailBrief } from "@/lib/mail/mail-brief-client";
import type { BriefPart } from "@/lib/mail/use-mail-brief";
import { usePrivateMailSession } from "@/lib/mail/private-mail-session";
import { MailFollowupsService, type DraftObligation, type KnownPromise } from "@/lib/services/mail-followups-service";
import type { PrivateMailAccount } from "@/lib/services/private-google-connections";
import type { DraftRequest } from "./mail-brief";
import { MailBriefPanel } from "./mail-brief-panel";
import { MailWhySheet, type WhyTarget } from "./mail-brief-why";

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

/**
 * The private mailbox's Overview: Needs your attention and Recent updates, filled from this one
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
