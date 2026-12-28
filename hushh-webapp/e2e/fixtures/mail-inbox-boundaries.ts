/**
 * Made-up mail behind the Inbox specs: 134 conversations in one mailbox, 40 in the other. Nothing is real.
 * data-inbox chooses what the mailbox does: slow, empty, failed, outdated, blocked (no permission to change
 * mail), unknown (a lost answer) or refuse. data-invitations="1" puts invitations among them. data-receipts is slow, failed, none or large. data-counts="large" gives very large numbers.
 */
import type { MailFilters } from "@/lib/mail/mail-filters";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import type { SavedDraft } from "../../lib/mail/mail-saved-drafts";
import type { ReceiptMonth } from "@/lib/mail/mail-receipt-month";
import type { MailInboxAction, MailInboxActionResult, MailInboxPage, MailInboxRow } from "@/lib/mail/mail-inbox-model";

export { readTodoListState, TODO_LIST_PKM_DOMAIN } from "./mail-overview-next-boundaries";
import { MailFollowupsService as overview, TodoListPkmService as tasks } from "./mail-overview-next-boundaries";

export class MailChangePermissionError extends Error {}
export class MailOutcomeUnknownError extends Error {}
export class MailInboxNotAvailableError extends Error {}
export class MailPageExpiredError extends Error {}
export class ReplyRefused extends Error {}
export class SendRefused extends Error {}
export class SendUnconfirmed extends Error {}

const options = document.documentElement.dataset;
const people = [
  ["Maya Rao", "maya.rao@example.com"], ["Sam Iyer", "sam@events.example"], ["Orbit Mobile", "billing@orbit.example"],
  ["Priya Nair", "priya.nair@example.com"], ["William Hart", "will@hart.example"], ["Northwind People Team", "people@northwind.example"],
  ["Cedar Kits", "orders@cedar.example"], ["Dr. Elena Fischer, International Research Partnerships", "elena.fischer@institute.example"],
  ["Ravi Menon", "ravi@studio.example"], ["Lake House Stays", "bookings@lakehouse.example"],
] as const;
const letters = [
  ["Workshop on Thursday", "Could you confirm the room and the start time? I will share the agenda once it is settled."],
  ["Revised floor plan", "The venue asked for a wider aisle, so tables 4 to 9 move back by a metre."],
  ["Your December bill is ready", "Your bill of ₹899 is due on 28 December. Autopay is on, so there is nothing to do."],
  ["Signed lease and next steps", "The signed copy is attached. The keys can be collected any time after Monday."],
  ["Re: Photos from the weekend", "These came out better than I expected. The one by the lake is going on the wall."],
  ["Holiday calendar for next year", "Offices close from 24 December. Please add your leave before Friday so cover can be planned."],
  ["Your parcel arrives tomorrow", "Order 4417 is on its way. It fits through a standard letterbox and needs no signature."],
  ["Proposal for a joint study on long distance commuting and sleep, with a draft budget and timeline for review", "We would like your comments before the committee meets in January."],
  ["Logo options", "Three directions, from quiet to loud. My favourite is the second, and it also works in one colour."],
  ["Booking confirmed", "Two nights from 14 February, breakfast included. Free to change until a week before."],
] as const;
/** The rows with an invitation, by their place in the list. The calendar does not have the last one. */
export const INVITED: Record<number, string> = Object.fromEntries([1, 3, 5, 6].map((index) => [index, String(index).repeat(64)]));
const minutes = [3, 41, 96, 180, 330, 700, 1190, 1500, 2400, 4000];

function mailbox(account: string, count: number, shift: number): MailInboxRow[] {
  return Array.from({ length: count }, (_, index) => {
    const [sender, address] = people[(index + shift) % people.length]!;
    const [subject, preview] = letters[(index * (index > 9 ? 3 : 1) + shift) % letters.length]!;
    const age = index < minutes.length ? minutes[index]! + shift * 17 : 4000 + (index - 9) * (index > 100 ? 14_000 : 700) + shift * 17;
    return {
      source: `ms1.${account}-${String(index).padStart(20, "0")}`, thread_ref: `${account}-${index}`, subject: index === 23 ? "" : subject, sender,
      sender_address: address, preview, received_at: new Date(Date.now() - age * 60_000).toISOString(),
      unread: [0, 1, 3, 7, 12, 13].includes(index), starred: [3, 8, 21].includes(index), has_attachment: [1, 3, 7, 8].includes(index % 10),
      message_count: [1, 3, 1, 2, 12, 1, 1, 4, 1, 1][index % 10]!,
      ...(options.invitations && INVITED[index] ? { invitation: INVITED[index], preview: "Invitation · Fri, 1 Jan, 4:00 to 4:30 PM" } : {}),
    };
  });
}
const inboxes: Record<string, MailInboxRow[]> = { work: mailbox("work", 134, 0), home: mailbox("home", 40, 4) };
/** Mail the owner wrote, told by who it is to. */
const written = (box: FollowupMailbox, count: number, kind: string) => inboxes[box.account]!.slice(0, count).map((row): MailInboxRow => ({
  ...row, source: row.source.replace("ms1.", `ms1.${kind}-`), thread_ref: `${kind}-${row.thread_ref}`, sender: "Neha", sender_address: box.address, to: row.sender, subject: kind === "draft" && row.thread_ref.endsWith("-1") ? "" : row.subject, unread: false, starred: false,
}));
const archived = new Set<string>();
/** Drafts deleted in the mail window. data-delay slows the list down, so a row can leave before or after the window closes. */
const deleted = new Set<string>();
export { DraftRefused, readOnlyReason, readSavedDraft, saveMailDraft, SaveUnconfirmed } from "../../lib/mail/mail-saved-drafts";
export async function openSavedDraft(box: FollowupMailbox, source: string): Promise<SavedDraft> {
  const row = written(box, 3, "draft").find((item) => item.source === source)!;
  return { source, draft: `draft-${row.thread_ref}`, to: "maya@events.example", cc: "", bcc: "", subject: row.subject, body: "Made-up words.", formatted: false, reply: false, answers: null, attachments: [], read_only: null };
}
export async function deleteMailDraft(_box: FollowupMailbox, { saved }: { saved: SavedDraft }) { deleted.add(saved.source); }
const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));
/** What the specs may check: every search and every change that was asked for. */
const asked: { pages: string[]; boxes: string[]; changes: [MailInboxAction, number][] } = { pages: [], boxes: [], changes: [] };
(window as unknown as { __mailInbox: typeof asked }).__mailInbox = asked;

function matches(row: MailInboxRow, account: string, query: string): boolean {
  // {a b} is Gmail's either, and (a b) keeps words together.
  const either = /^\{(?:\(([^)]*)\) )?([^}]*)\}\s*/.exec(query);
  if (either) {
    const parts = [either[1], ...either[2]!.split(" ")].filter(Boolean) as string[];
    return parts.some((part) => matches(row, account, part)) && matches(row, account, query.slice(either[0].length));
  }
  return (query.match(/"[^"]*"|\S+/g) ?? []).every((term) => {
    const word = term.replace(/"/g, "").toLowerCase();
    if (word.startsWith("to:")) return false;
    if (word.startsWith("from:")) return `${row.sender} ${row.sender_address}`.toLowerCase().includes(word.slice(5));
    // Gmail matches whole words, so the fixture does too.
    return `${row.sender} ${row.subject} ${row.preview} ${account}`.toLowerCase().split(/[^a-z0-9₹]+/).includes(word);
  });
}

/** The filters, as Gmail would apply them. */
function passes(row: MailInboxRow, { days, attachment, unread, to, from }: MailFilters = {}): boolean {
  const named = (person: { address: string }, text: string) => person.address !== "me" && text.toLowerCase().includes(person.address.toLowerCase());
  return (!days || Date.now() - Date.parse(row.received_at!) < days * 86_400_000) && (!attachment || row.has_attachment) && (!unread || row.unread)
    && (!to || named(to, row.to ?? "")) && (!from || named(from, `${row.sender} ${row.sender_address}`));
}

/** Made-up rows that add up to the total: [shop, amount, emails, why it is not counted]. */
function bought(box: FollowupMailbox, currency: string, rows: readonly (readonly [string, string | null, number?, ("amount" | "repeat" | "cancelled")?])[]): ReceiptMonth["rows"] {
  return rows.map(([shop, amount, emails = 1, why = null as never], index) => ({
    source: `${box.account}-receipt-source-${index}`, thread_ref: `${box.account}-receipt-${index}`, shop, sender: shop, subject: amount?.startsWith("-") ? `Your refund from ${shop}` : `Your receipt from ${shop}`,
    received_at: new Date(Date.now() - (index + 1) * 40 * 3_600_000).toISOString(), unread: false, starred: false, refund: Boolean(amount?.startsWith("-")), amount, currency: amount ? currency : null, emails, not_counted: why ?? null,
  }));
}
const MONTH = [["Fernbank Books", "42.50", 2], ["Oak Lane Home and Garden Supplies of Northfold", "189.99"], ["Metro Rides", "18.40"], ["Blue Fern Cafe", "24.60"], ["Notely", "9.99"], ["Harbor Inn", "140.00"],
  ["Green Basket", "61.12"], ["Red Leaf", "20.00"], ["Pine Street Cinema", "31.00"], ["Lake Pharmacy", "12.75"], ["Streambox", "15.99"], ["City Parking", "6.00"], ["Hill Bakery", "8.25"],
  ["Oak Lane Home and Garden Supplies of Northfold", "-167.99"], ["Lee Studio", null, 1, "amount"], ["Fernbank Books", "42.50", 1, "repeat"], ["Harbor Inn", "80.00", 1, "cancelled"]] as const;

/** What repeats over the past year: [shop, day of the month, amounts up to now]. */
const REPEATING = [["Streambox", 12, ["15.99", "15.99", "15.99", "19.99"]], ["Metro Power and Water of Northfold", 6, ["84.10", "91.25", "76.30", "79.05"]], ["Notely", 18, ["9.99", "9.99", "9.99"]], ["Cloudbase", 2, ["10.00", "10.00", "10.00"]], ["Hill Gym", 27, ["30.00", "30.00", "30.00"]]] as const;
function repeating(box: FollowupMailbox): ReceiptMonth["rows"] {
  const now = new Date();
  return REPEATING.flatMap(([shop, day, amounts]) => amounts.map((amount, index) => {
    // The newest one is this month's, unless its day is still to come.
    const at = new Date(now.getFullYear(), now.getMonth() - (amounts.length - 1 - index) - (day > now.getDate() ? 1 : 0), day, 9);
    return { ...bought(box, "USD", [[shop, amount]])[0]!, source: `${box.account}-repeating-${shop}-${index}`, thread_ref: `${box.account}-repeating-${shop}-${index}`, received_at: at.toISOString() };
  }));
}

/** The agent's sealed records, kept in the page. */
const records = new Map<string, { revision: number; value: unknown }>();
export const PrivateMailStateService = {
  read: async (_session: unknown, box: { accountId: string }, kind: string) => records.get(`${box.accountId} ${kind}`) ?? null,
  write: async (_session: unknown, box: { accountId: string }, kind: string, value: unknown, expected: number) => {
    records.set(`${box.accountId} ${kind}`, { revision: expected + 1, value });
    return expected + 1;
  },
};

/** A shop's receipt as shops write them: 600px wide, coloured, with a logo on the shop's own server. */
const RECEIPT_HTML = `<table width="600" align="center" cellpadding="0" cellspacing="0" bgcolor="#f3efe6">
  <tr><td align="center" bgcolor="#23483b" style="padding:24px"><img src="https://pictures.test/logo.png" width="180" height="48" alt="Oak Lane" style="color:#fff"></td></tr>
  <tr><td style="padding:32px"><h1 style="margin:0 0 16px">Your refund is on its way</h1><table width="100%"><tr><td>Oak side table</td><td align="right">$167.99</td></tr><tr><td><b>Refund</b></td><td align="right"><b>$167.99</b></td></tr></table>
  <p><a href="https://example.com/order" style="display:inline-block;background:#23483b;color:#fff;padding:12px 28px;border-radius:6px;text-decoration:none">See your order</a></p></td></tr></table>`;

export const MailInboxService = {
  async receiptsSince(box: FollowupMailbox, since: Date): Promise<ReceiptMonth> {
    if (options.receipts === "slow") await wait(600_000);
    if (options.inbox === "older") throw new MailInboxNotAvailableError();
    await wait(20);
    if (options.receipts === "failed") throw new Error("synthetic");
    if (options.receipts === "none") return { net: [], counted: 0, not_counted: 0, partial: false, rows: [] };
    if (options.receipts === "large") return { net: [["USD", "1284512.40"], ["INR", "948210.00"], ["EUR", "-120.50"]].map(([currency, amount]) => ({ currency: currency!, amount: amount! })), counted: 187, not_counted: 13, partial: true, rows: [...bought(box, "USD", [["Oak Lane", "1284512.40"]]), ...bought({ ...box, account: "inr" }, "INR", [["Fernbank Books", "948210.00"]]), ...bought({ ...box, account: "eur" }, "EUR", [["Red Leaf", "-120.50"]])] };
    if (Date.now() - since.getTime() > 100 * 86_400_000) {
      const rows = box.account === "home" ? [] : repeating(box);
      return { net: rows.length ? [{ currency: "USD", amount: rows.reduce((sum, row) => sum + Number(row.amount), 0).toFixed(2) }] : [], counted: rows.length, not_counted: 0, partial: false, rows };
    }
    return box.account === "home" ? { net: [{ currency: "$", amount: "20.00" }], counted: 1, not_counted: 0, partial: false, rows: bought(box, "$", [["Corner Shop", "20.00"]]) }
      : { net: [{ currency: "USD", amount: "412.60" }], counted: 14, not_counted: 3, partial: false, rows: bought(box, "USD", MONTH) };
  },
  async page(box: FollowupMailbox, input: { folder: string; query?: string; cursor?: string | null; filters?: MailFilters }): Promise<MailInboxPage> {
    asked.pages.push(input.query ?? "");
    asked.boxes.push(box.account);
    if (options.inbox === "slow") await wait(600_000);
    if (options.inbox === "failed" || (options.inbox === "partial" && box.account === "home")) throw new Error("synthetic");
    if (options.inbox === "outdated") throw new MailInboxNotAvailableError();
    await wait(Number(options.delay ?? 20));
    if (options.inbox === "older" && (["important", "promotions", "receipts"].includes(input.folder))) throw new MailInboxNotAvailableError();
    const drafts = input.query === "in:drafts";
    const all = drafts || input.folder === "sent" ? written(box, drafts ? 3 : 58, drafts ? "draft" : "sent") : inboxes[box.account]!.filter((row, index) =>
      input.folder === "important" ? index % 10 < 4 : ["promotions", "receipts"].includes(input.folder) ? [2, 6, 9].includes(index % 10) : true);
    const rows = options.inbox === "empty" ? [] : all.filter((row) => !deleted.has(row.source) &&
      (["all", "sent"].includes(input.folder) || !archived.has(row.source)) && (drafts || !input.query || matches(row, box.account, input.query)) && passes(row, input.filters));
    const plain = input.folder === "inbox" && !input.query;
    const from = Number(input.cursor ?? 0);
    return { items: rows.slice(from, from + 50), next_cursor: from + 50 < rows.length ? String(from + 50) : null, total: plain ? rows.length : null, unread: plain ? (options.counts === "large" ? 12_345 : rows.filter((row) => row.unread).length) : null };
  },
  async act(_box: FollowupMailbox, action: MailInboxAction, sources: readonly string[]): Promise<MailInboxActionResult> {
    asked.changes.push([action, sources.length]);
    await wait(150);
    if (options.inbox === "blocked") throw new MailChangePermissionError();
    if (options.inbox === "unknown") throw new MailOutcomeUnknownError();
    if (options.inbox === "refuse") return { action, done: [], failed: [...sources] };
    for (const source of sources) {
      if (action === "archive" || action === "trash") archived.add(source);
      if (action === "unarchive" || action === "untrash") archived.delete(source);
    }
    return { action, done: [...sources], failed: [] };
  },
};

export const TodoListPkmService = { ...tasks, load: async () => ({ tasks: [] }) };
export const MAIL_FOLLOWUP_TEMPLATE = "agent_email.send_followup.v1";
export const areScheduledTasksAvailable = () => true;
export { formatLocalScheduleDateTime, isScheduledTaskId, scheduledRunBlockMessage } from "../../lib/services/pod-scheduled-tasks";
export class PodScheduleError extends Error {}
export class PodScheduledTasksClient {
  async status() { return { available: true, mail_send_later: true, tasks: [], templates: [MAIL_FOLLOWUP_TEMPLATE] }; }
}
export const MailFollowupsService = {
  ...overview,
  /** Every picture is the shop's logo, painted here as the agent would hand it over. */
  images: async (urls: string[], arrived: (images: Record<string, string>) => void) => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 180, height: 48 });
    const brush = canvas.getContext("2d")!;
    brush.fillStyle = "#e2b04a";
    brush.fillRect(0, 0, 180, 48);
    arrived(Object.fromEntries(urls.map((url) => [url, canvas.toDataURL("image/png")])));
  },
  directions: async () => [],
  blankReply: async () => ({ to: "sam@events.example", subject: "Re: Revised floor plan", replyAllCc: [] }),
  draft: async () => ({ to: "sam@events.example", subject: "Re: Revised floor plan", body: "Hi Sam,\n\nThe wider aisle works for us. Please go ahead.\n\nThanks,\nNeha" }),
  scheduleReply: async () => ({ actionId: "schedule-1", state: "scheduled" }),
  account: async (account: string, connection: string) => ({ account, connection, address: `${account}@example.com` }),
  overviewBanner: async () => null,
  conversationAhead: () => undefined,
  conversation: async (_box: FollowupMailbox, source: string) => {
    await wait(Number(options.delay ?? 20));
    const row = Object.values(inboxes).flat().find((item) => item.source === source)!;
    return {
      truncated: false,
      items: Array.from({ length: Math.min(row?.message_count ?? 1, 3) }, (_, index) => ({
        source: index ? `${source}-${index}` : source, subject: row?.subject ?? "Follow-up", sender: index % 2 ? "You" : row?.sender ?? "Maya Rao",
        to: "neha@northwind.example", received_at: new Date(Date.parse(row?.received_at ?? new Date().toISOString()) - index * 7_200_000).toISOString(),
        body: `Hi Neha,\n\n${row?.preview ?? "I will send it this week."}\n\nThe details are at https://example.com/plan if you want to look before we speak.\n\nThanks,\n${(row?.sender ?? "Maya").split(" ")[0]}`,
        body_truncated: false, ...(row ? {} : { html: RECEIPT_HTML }), files: index === 0 && row?.has_attachment ? ["Floor plan v3.pdf"] : [],
      })).reverse(),
    };
  },
  document: async () => ({ content: btoa("fixture") }),
  forgetDrafts: () => undefined,
  folderCounts: async () => ({ inbox: null, drafts: options.counts === "large" ? 1_248 : 3 }),
};
