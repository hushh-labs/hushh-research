"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { dropFiles, type MailForward } from "@/lib/mail/mail-forward";
import { reopened } from "@/lib/mail/mail-held-sends";
import type { InboxItem } from "@/lib/mail/mail-inbox-list";
import type { MailPlace } from "@/lib/mail/mail-inbox-sections";
import { reminderInstant } from "@/lib/mail/mail-reminder-model";
import { receiptAnswerStore } from "@/lib/mail/mail-receipt-answers";
import { reminderItem } from "@/lib/mail/mail-receipt-added";
import { signedMoney } from "@/lib/mail/mail-receipt-month";
import type { RecurringPayment } from "@/lib/mail/mail-receipt-recurring";
import { receiptNoteStore } from "@/lib/mail/mail-receipt-notes";
import { snoozeMeta } from "@/lib/mail/mail-snooze-model";
import { usePrivateMailSession } from "@/lib/mail/private-mail-session";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";
import type { PrivateMailAccount } from "@/lib/services/private-google-connections";
import { TodoListPkmService } from "@/lib/services/todo-list-pkm-service";
import { useAuth } from "@/hooks/use-auth";
import { useVault } from "@/lib/vault/vault-context";
import { MailComposer, type MailComposerRequest } from "./mail-composer";
import { MailInbox } from "./mail-inbox";
import type { LeaveMailPlace } from "./use-mail-workspace-place";

export const boxOf = (mailbox: PrivateMailAccount): FollowupMailbox => ({
  account: mailbox.accountId, connection: mailbox.credentialId, address: mailbox.email ?? "",
});

/** The Inbox of the mailbox on screen, or of every one that is switched on. */
export function MailInboxPanel({ mailbox, section, onSection, onAllowChanges }: {
  mailbox: PrivateMailAccount;
  section: MailPlace;
  onSection: (place: MailPlace, leave?: LeaveMailPlace) => void;
  onAllowChanges: (box: FollowupMailbox) => void;
}) {
  const session = usePrivateMailSession();
  const [request, setRequest] = useState<MailComposerRequest | null>(null);
  const reply = useCallback((item: InboxItem, replyAll = false) => {
    const asked = { kind: "reply" as const, box: item.box, source: item.source, subject: item.subject, to: item.sender_address ?? null, ...(replyAll && { replyAll }) };
    setRequest(asked);
  }, []);
  const writing = useRef(false);
  useEffect(() => { writing.current = request !== null; }, [request]);
  const forward = useCallback((item: InboxItem, prefill: MailForward) => {
    // Its files took a while, and the owner opened another email since: that one stays, without these files.
    if (writing.current || reopened.any()) return dropFiles(prefill.attachments, MailFollowupsService);
    setRequest({ kind: "new", box: item.box, prefill });
  }, []);
  const draft = useCallback((item: InboxItem, remove: boolean, opener: () => HTMLElement | null) => {
    setRequest({ kind: "draft", box: item.box, source: item.source, subject: item.subject, remove, opener });
  }, []);
  const [draftsChanged, setDraftsChanged] = useState(0);
  const { userId } = useAuth();
  const { vaultKey, vaultOwnerToken } = useVault();
  const snooze = useMemo(() => (userId && vaultKey && vaultOwnerToken ? async (item: InboxItem, until: Date | null, isCurrent: () => boolean) => {
    const saved = await TodoListPkmService.decideMailItem({ userId, vaultKey, vaultOwnerToken }, {
      meta: snoozeMeta(item, until ? "snoozed" : "dismissed"),
      title: item.subject.trim() || "No subject",
      notes: item.sender || null,
      ...(until ? { remindAt: reminderInstant(until), status: "pending" as const } : { status: "deleted" as const }),
    }, isCurrent);
    if (!saved.success) throw new Error("That did not save. Try again.");
  } : undefined), [userId, vaultKey, vaultOwnerToken]);
  const remind = useMemo(() => (userId && vaultKey && vaultOwnerToken ? async (payment: RecurringPayment, box: FollowupMailbox, on: string, at: Date | null) => {
    const saved = await TodoListPkmService.decideMailItem({ userId, vaultKey, vaultOwnerToken }, {
      meta: { account: box.account, connection: box.connection, subject: "reminder", item: reminderItem(payment.key), state: at ? "set" : "dismissed", stamp: on, source: null, manual: true },
      title: `${payment.shop}, ${signedMoney(payment.last)}`, date: on, notes: "Recurring cost",
      ...(at ? { remindAt: reminderInstant(at), status: "pending" as const } : { status: "deleted" as const }),
    });
    if (!saved.success) throw new Error("That did not save. Try again.");
  } : undefined), [userId, vaultKey, vaultOwnerToken]);
  const answers = useMemo(() => (userId && vaultKey && vaultOwnerToken ? receiptAnswerStore({ userId, vaultKey, vaultOwnerToken }) : undefined), [userId, vaultKey, vaultOwnerToken]);
  const receiptNotes = useMemo(() => (userId && vaultKey && vaultOwnerToken ? receiptNoteStore({ userId, vaultKey, vaultOwnerToken }) : undefined), [userId, vaultKey, vaultOwnerToken]);
  const boxes = session?.viewAll ? session.lanes.map((lane) => boxOf(lane.mailbox)) : [boxOf(mailbox)];
  return (
    <>
      <MailInbox owner={session?.owner ?? null} boxes={boxes} connected={session?.readableLanes.map((lane) => boxOf(lane.mailbox))} section={section} onSection={onSection} tasks={session?.mailItems}
        onSnooze={snooze} answers={answers} receiptNotes={receiptNotes} onRemind={remind} onReply={reply} onForward={forward} onDraft={draft} draftsChanged={draftsChanged} onCompose={() => setRequest({ kind: "new", box: boxOf(mailbox) })} onAllowChanges={onAllowChanges} />
      <MailComposer request={request} boxes={boxes} onClose={() => setRequest(null)} onDrafts={() => setDraftsChanged((count) => count + 1)} />
    </>
  );
}
