/** The private mailbox session behind the Inbox specs: one made-up mailbox, or two together with data-boxes="2". */
import { useSyncExternalStore } from "react";

import { mailboxNames } from "@/lib/mail/mailbox-names";
import { needsOwner } from "@/lib/mail/mail-followup-model";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { setItems, usePrivateMailSession as useOverviewSession } from "./mail-overview-next-session";

const options = document.documentElement.dataset;
const account = (id: string, email: string) => ({
  accountId: id, credentialId: `grant-${id}`, email, provider: "google", status: "connected", isDefault: id === "work",
  accessLevel: "manage", capabilities: { read: true, manage: true }, connectorId: "gmail", custody: "pod",
});
const accounts = [account("work", "neha@northwind.example"), ...(options.boxes === "2" ? [account("home", "neha.home@example.com")] : [])];
const names = mailboxNames(accounts.map(({ email }) => email), []);

function followup(index: number, title: string, participant: string, waiting: "owner" | "participant"): TodoItem {
  const createdAt = new Date(Date.now() - index * 26 * 3_600_000 - 3_600_000).toISOString();
  return {
    id: String(index).repeat(64), title, type: "automatic", sourceAgent: "gmail", status: "pending", revision: 1, date: null, time: null,
    sourceId: String(index).repeat(64), link: null, notes: null, createdAt, updatedAt: createdAt, completedAt: null, deletedAt: null,
    mailFollowup: {
      account: "work", connection: "grant-work", source_kind: "mail_thread", source: `ms1.followup-${String(index).padStart(16, "0")}`,
      thread: `ms1.followup-${String(index).padStart(16, "0")}`, key: String(index).repeat(64), title, participant, debtor: "person@example.com",
      waiting_on: waiting, quote: "I will send it this week.", fulfilment: "Waiting for the file.", promised_wording: null, document: null,
      reason: waiting === "owner" ? `${participant} is waiting for your answer.` : `${participant} promised this for the week.`,
    },
  } as TodoItem;
}
const followups = [
  followup(1, "Confirm the workshop date", "Maya Rao", "owner"),
  followup(2, "Send the revised floor plan", "Sam Iyer", "owner"),
  followup(3, "Get the signed lease", "Priya Nair", "participant"),
];
setItems(() => followups);

let chosen: readonly string[] = [];
const listeners = new Set<() => void>();
const choose = (slots: string | readonly string[]) => { chosen = slots === "all" ? [] : [slots].flat(); listeners.forEach((listener) => listener()); };
const tasksOf = (tasks: TodoItem[]) => Promise.resolve({ tasks });
const saved = tasksOf(followups);

export const MAX_MAIL_ACCOUNTS = 3;
export const useMailOnScreen = () => undefined;
export function usePrivateMailSession() {
  const overview = useOverviewSession();
  const picked = useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => chosen);
  const on = picked.length ? accounts.filter((row) => picked.includes(row.accountId)) : accounts;
  const viewAll = on.length > 1;
  const lanes = accounts.map((mailbox) => ({ mailbox, brief: overview.brief, updating: false, error: false }));
  return {
    ...overview, private: true, resolving: false, revalidating: false, inventoryFailed: false, custodyUpgradeRequired: false, custodyUpgradeEmail: null,
    accounts, mailboxNames: names, renameMailbox: async () => undefined, expired: [], reconnectMailbox: null, unavailable: [], include: () => undefined, selected: on[0]!, shown: on.map((row) => row.accountId),
    viewAll, lanes: viewAll ? lanes.filter((lane) => on.includes(lane.mailbox)) : [], readableLanes: lanes, owner: "synthetic-owner", decisionsReady: true, decisionsFailed: false,
    attentionCounts: Object.fromEntries(accounts.map(({ accountId, credentialId }) =>
      [accountId, needsOwner(overview.brief?.attention ?? [], overview.mailItems, { account: accountId, connection: credentialId }, new Date())])), savedTasks: saved, allMailTasks: saved, choose, refresh: () => undefined,
    rememberRecent: () => undefined, enterMail: () => () => undefined,
  };
}
