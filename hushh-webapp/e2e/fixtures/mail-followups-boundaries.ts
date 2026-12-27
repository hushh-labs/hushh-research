// Provider and encrypted persistence boundaries for the production workspace.
import type {
  FollowupMailbox,
  MailFollowup,
} from "@/lib/mail/mail-followup-model";
import { dispatchLocalPkmDomainChanged } from "@/lib/pkm/pkm-domain-change-events";
import type { TodoItem } from "@/lib/todos/todo-list-model";
const fixture = document.documentElement.dataset;
let accounts = ["a", "b", "c"].map((id) => ({
  accountId: id,
  credentialId: "slot-" + id,
  email: id + "@example.test",
  isDefault: id === "a",
  capabilities: { read: true },
}));
export const PRIVATE_MAIL_GRANTS_CHANGED = "one:private-mail-grants-changed";
export class PrivateMailCustodyUpgradeRequiredError extends Error {}
export const privateMailAccounts = async () => accounts;
export const disconnectPrivateMailAccount = async (
  account: string,
  connection: string,
) => {
  accounts = accounts.filter(
    (row) => row.accountId !== account || row.credentialId !== connection,
  );
  window.dispatchEvent(new Event(PRIVATE_MAIL_GRANTS_CHANGED));
  return { disconnected: true };
};
export const privateGoogleStatus = async (connectorId: string) => ({ connectorId, status: "absent" });
export const connectGoogleConnector = async () => ({ ok: false });
export const connectRefusalMessage = () => "Fixture";
function finding(account: string): MailFollowup {
  return {
    account,
    connection: "slot-" + account,
    source_kind: "mail_thread",
    source: "source-" + account,
    thread: "thread-" + account,
    key: account.repeat(64),
    title: "Get the signed document for " + account,
    participant: "Lab contact " + account,
    debtor: "lab-" + account + "@example.test",
    waiting_on: "participant",
    quote: "I will send the signed document.",
    fulfilment: "Waiting for the signed agreement.",
    document: "Signed agreement",
    promised_wording: null,
  };
}
function row(item: MailFollowup): TodoItem {
  return {
    id: item.key,
    title: item.title,
    type: "automatic",
    sourceAgent: "gmail",
    status: "pending",
    revision: 1,
    date: null,
    time: null,
    sourceId: item.key,
    link: null,
    notes: null,
    createdAt: "",
    updatedAt: "",
    completedAt: null,
    deletedAt: null,
    mailFollowup: item,
  };
}
let tasks = (fixture.journey === "accounts" ? ["a", "b", "c"] : []).map((id) =>
  row(finding(id)),
);
if (fixture.journey === "board") {
  const people = [
    "Lab contact",
    "Maya Rao",
    "Artwork team",
    "Design team",
    "Lake House",
    "Riya Patel",
    "Priya Shah",
  ];
  const titles = [
    "Send revised accessibility checklist for Willow prototype",
    "Get the final brand assets",
    "Review the project brief",
    "Confirm delivery",
    "Get the hotel receipt",
    "Get the vendor setup confirmation",
    "Pricing sheet sent to Priya",
  ];
  tasks = people.map((participant, index) => {
    const item = {
      ...finding("a"),
      key: index.toString().repeat(64),
      title: titles[index]!,
      participant,
      thread: "fixture-thread-" + index,
      waiting_on: index < 4 ? ("owner" as const) : ("participant" as const),
      document:
        [
          "Signed copy",
          "Brand assets",
          "Project brief",
          null,
          null,
          null,
          null,
        ][index] ?? null,
      reason: [
        "Sharukhan asked the owner to send the revised accessibility checklist for the Willow prototype before the Friday review so the team can sign it off.",
        "Maya promised the logo and banners.",
        "The team asked you to review their brief.",
        "The designer needs your delivery date.",
        "You asked the hotel for a receipt.",
        "Fieldwork is reviewing your documents.",
        "The approved pricing sheet was attached.",
      ][index],
    };
    return { ...row(item), createdAt: "2026-11-18T09:00:00Z", status: index === 6 ? "done" : "pending" };
  });
}
async function change(task: TodoItem, to: Partial<TodoItem>) {
  if (fixture.refuse) return { success: false };
  tasks = tasks.map((row) => (row.id === task.id ? { ...row, ...to, revision: (row.revision ?? 0) + 1 } : row));
  return { success: true };
}
export const TODO_LIST_PKM_DOMAIN = "one_todos";
export const readTodoListState = () => ({ tasks: [] });
export const TodoListPkmService = {
  load: async () => ({ tasks }),
  // The Tasks soft delete: the row stays as a tombstone and every reader leaves it out.
  remove: async ({ task }: { task: TodoItem }) => change(task, { status: "deleted" }),
  setStatus: async ({ task, status }: { task: TodoItem; status: TodoItem["status"] }) => change(task, { status }),
  moveMail: async (_session: unknown, task: TodoItem, manualColumn: "To Do" | "In Progress") =>
    change(task, { status: "pending", mailFollowup: { ...task.mailFollowup!, manualColumn } }),
  setPersonalReminder: async (_session: unknown, task: TodoItem, dueAt: string) =>
    change(task, { mailFollowup: { ...task.mailFollowup!, snoozedUntil: dueAt } }),
  restoreMail: async (_session: unknown, before: TodoItem) => change(before, before),
  trackMail: async (session: { userId: string }, item: MailFollowup) => {
    if (!tasks.some((r) => r.id === item.key))
      tasks = [...tasks, row({ ...item, watching: item.watching ?? true })];
    // Like the real write: other open surfaces, and the session watch, hear about the new Task.
    dispatchLocalPkmDomainChanged({ userId: session.userId, domain: TODO_LIST_PKM_DOMAIN, dataVersion: null, updatedAt: null, operation: "stored" });
    return { success: true };
  },
  updateMail: async (
    session: { userId: string },
    item: TodoItem,
    change: Partial<MailFollowup> & { sent?: { at: number } },
  ) => {
    tasks = tasks.map((t) =>
      t.id === item.id
        ? {
            ...t,
            status: change.received ? "done" : t.status,
            mailFollowup: {
              ...t.mailFollowup!,
              ...change,
              ...(change.draft ? { draftPlan: undefined } : {}),
              ...(change.received ? { watching: false, draftPlan: undefined, draft: undefined } : {}),
            },
          }
        : t,
    );
    dispatchLocalPkmDomainChanged({ userId: session.userId, domain: TODO_LIST_PKM_DOMAIN, dataVersion: null, updatedAt: null, operation: "stored" });
    return { success: true };
  },
};
function verify(box: FollowupMailbox, source: string) {
  if (
    box.connection !== "slot-" + box.account ||
    ![finding(box.account).source, "received-" + box.account].includes(source)
  )
    throw Error("Wrong mailbox");
}
let first = true;
export class ReplyRefused extends Error {}
export class SendRefused extends Error {}
export class SendUnconfirmed extends Error {}
export const MailFollowupsService = {
  account: async (account: string, connection: string) => {
    if (fixture.journey === "accounts" && account === "a" && first) {
      first = false;
      await new Promise((resolve) => window.setTimeout(resolve, 5000));
    }
    return { account, connection, address: account + "@example.test" };
  },
  recent: async (box: FollowupMailbox) => ({
    items: [
      {
        source: finding(box.account).source,
        subject: "Signed agreement",
        sender: "Lab contact",
      },
    ],
  }),
  search: async (box: FollowupMailbox) => ({
    items: [
      {
        source: finding(box.account).source,
        subject: "Signed agreement",
        sender: "Lab contact",
      },
    ],
  }),
  track: async (box: FollowupMailbox, source: string) => {
    verify(box, source);
    return finding(box.account);
  },
  open: async (box: FollowupMailbox, source: string) => {
    verify(box, source);
    return {
      subject: "Evidence for " + box.address,
      sender: "Lab contact",
      body: "The signed agreement.",
      body_truncated: false,
      files: [],
    };
  },
  conversationAhead: () => undefined,
  conversation: async (box: FollowupMailbox, source: string) => {
    verify(box, source);
    const email = (source: string, sender: string, day: number, body: string) => ({
      source, sender, subject: "Signed agreement", to: box.address, received_at: `2026-11-${day}T09:00:00Z`, body, body_truncated: false, files: [],
    });
    return { truncated: false, items: [
      email("first", "Neha", 16, "Could you send the signed agreement when it is ready?"),
      email(source, "Lab contact", 18, "I will send the signed document.\n\nThanks,\nLab contact"),
      email("last", "Neha", 19, "Thank you. We need it before the review.\n\n".repeat(Number(fixture.long || 1)) + "Neha"),
    ] };
  },
  check: async (box: FollowupMailbox, item: MailFollowup) => {
    verify(box, item.source);
    fixture.checks = String(Number(fixture.checks || 0) + 1);
    return fixture.reply === "signed"
      ? { source: "received-" + box.account, filename: "signed.pdf" }
      : { source: null, filename: null };
  },
  document: async (box: FollowupMailbox, source: string) => {
    verify(box, source);
    return { content: btoa("fixture document") };
  },
  draft: async (
    box: FollowupMailbox,
    source: string,
    _expectation: string,
    _signal: AbortSignal,
    extra: { onNotes?: (notes: unknown) => void } = {},
  ) => {
    verify(box, source);
    if (fixture.smart === "1")
      extra.onNotes?.({
        missing: [],
        replyAllCc: ["colleague@example.test"],
        suggestions: [
          { label: "Confirm", body: "Hi,\n\nYes, that works for me.\n\nThanks,\nNeha" },
          { label: "Ask for another day", body: "Hi,\n\nCould we move it to Friday?\n\nThanks,\nNeha" },
        ],
      });
    return {
      to: finding(box.account).debtor,
      subject: "Re: Agreement",
      body: fixture.smart === "1" ? "Hi,\n\nThanks for the note. I will confirm shortly.\n\nThanks,\nNeha" : "Draft for " + box.address,
    };
  },
  forgetDrafts: () => undefined,
  sendReply: async (box: FollowupMailbox, input: { source: string }) => {
    verify(box, input.source);
    await new Promise((resolve) => window.setTimeout(resolve, Number(fixture.sendMs || 0)));
    fixture.sends = String(Number(fixture.sends || 0) + 1);
    return { proposalId: "proposal-" + box.account, source: null };
  },
  settleSend: async (box: FollowupMailbox, input: { source: string }) => {
    verify(box, input.source);
    return { state: "not_sent" as const };
  },
};
export const PRIVATE_GOOGLE_CONNECTOR_CHANGED = 'one:private-google-connector-changed';
export const invalidatePrivateGoogleConnectionCache = () => undefined;
