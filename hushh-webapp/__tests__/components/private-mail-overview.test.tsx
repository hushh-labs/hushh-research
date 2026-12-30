/**
 * The private mailbox's Overview fills its sections from its own brief and opens an email in its
 * conversation, which needs no model.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { drawFollowups } from "../utils/followups-page";
import { PrivateMailOverview } from "@/components/gmail/private-mail-overview";
import type { AttentionItem } from "@/lib/mail/mail-brief-client";
import type { CardActions } from "@/components/gmail/mail-card-menu";
import type { PrivateMailAccount } from "@/lib/services/private-google-connections";

const service = vi.hoisted(() => ({
  recent: vi.fn(),
  search: vi.fn(),
  open: vi.fn(),
  conversation: vi.fn(),
  draftAhead: vi.fn(),
  blankReply: vi.fn(),
  conversationRows: vi.fn(),
}));
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: service }));
const session = vi.hoisted(() => ({
  brief: undefined,
  briefUpdating: false,
  briefError: false,
  retryBrief: vi.fn(),
  retryMailbox: vi.fn(),
  recentRows: undefined,
  recentScope: "scope",
  rememberRecent: () => undefined,
  mailItems: [] as unknown[],
  attentionCounts: {},
  choose: vi.fn(),
  viewAll: false,
  lanes: [] as unknown[],
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: "owner" }) }));
const vault = vi.hoisted(() => ({ unlocked: true }));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ isVaultUnlocked: vault.unlocked, vaultKey: vault.unlocked ? "key" : null, vaultOwnerToken: vault.unlocked ? "token" : null }),
}));
const decide = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ success: true })));
const decideMany = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ success: true })));
vi.mock("@/lib/services/todo-list-pkm-service", () => ({ TodoListPkmService: { decideMailItem: decide, decideMailItems: decideMany, load: async () => ({ tasks: [] }) } }));
vi.mock("@/lib/mail/private-mail-session", () => ({ usePrivateMailSession: () => session }));
const trash = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/email-delivery-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/services/email-delivery-service")>();
  return { ...actual, EmailDeliveryService: { trashOverviewMessage: trash } };
});
const panel = vi.hoisted(() => ({ props: undefined as undefined | { cardActions: CardActions; onDraft: (request: { key: string; sourceId: string; draft: string | null }) => void; onWhy: (target: unknown) => void; onOpenIntent?: (sourceId: string) => void; onDraftIntent?: (request: { key: string; sourceId: string; draft: string | null }) => void } }));
vi.mock("@/components/gmail/mail-brief-panel", () => ({
  MailBriefPanel: (props: NonNullable<typeof panel.props>) => {
    panel.props = props;
    return <div data-testid="brief-stub" />;
  },
}));

const record = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ tasks: [] })));
vi.mock("@/lib/mail/mail-card-record", async (original) => ({ ...await original<object>(), recordSentOnCard: record }));
const composer = vi.hoisted(() => vi.fn());
vi.mock("@/components/gmail/mail-composer", () => ({ MailComposer: (props: unknown) => { composer(props); return null; } }));
/** What the mail window was last asked to open. */
const opening = () => composer.mock.lastCall![0].request;

const source = (name: string) => `ms1.${name.padEnd(24, "x")}`;
const rows = {
  items: [
    { source: source("one"), subject: "Estimate for shelving", sender: "Sharukhan" },
    { source: source("two"), subject: "Phone link changed on One", sender: "One" },
  ],
};
const opened = {
  subject: "Estimate for shelving",
  sender: "Sharukhan",
  body: "The shelving estimate is ready.",
  body_truncated: false,
  files: [],
};
const mailbox = { accountId: "acct", credentialId: "cred", email: "me@example.com" } as unknown as PrivateMailAccount;

function mount() {
  return render(
    <PrivateMailOverview
      mailbox={mailbox}
      onOpenReceipt={vi.fn()}
      onReconnect={vi.fn()}
      onUnlock={vi.fn()}
    />,
  );
}

beforeEach(() => {
  decide.mockClear();
  decideMany.mockClear();
  session.retryBrief.mockClear();
  trash.mockReset();
  vault.unlocked = true;
  Object.assign(session, { mailItems: [] });
  Object.values(service).forEach((fn) => fn.mockReset());
  service.recent.mockResolvedValue(rows);
  service.conversation.mockImplementation(async (_box: unknown, id: string) => ({ items: [{ ...opened, source: id, to: "me@example.com", received_at: null }], truncated: false }));
});
afterEach(cleanup);

describe("the Overview", () => {
  it("shows only the brief: no Recent mail list, no Search field, no Updated line, and no mail is listed", async () => {
    mount();
    expect(await screen.findByTestId("brief-stub")).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Recent mail" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Search mail" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Search" })).toBeNull();
    expect(screen.queryByText(/Updated/)).toBeNull();
    // Nothing reads the mailbox just to fill a list.
    expect(service.recent).not.toHaveBeenCalled();
    expect(service.search).not.toHaveBeenCalled();
  });
});

describe("opening the email behind a card", () => {
  const open = () => panel.props!.onWhy({ title: "Estimate for shelving", evidence: [{ sourceId: source("one"), from: "Sharukhan", on: "", direction: "received", quote: "" }], openFirst: true });

  it("opens its conversation in the app, with the email it came from marked", async () => {
    mount();
    await screen.findByTestId("brief-stub");
    act(open);
    const dialog = await screen.findByRole("dialog", { name: "Conversation" });
    expect(await within(dialog).findByText("The shelving estimate is ready.")).toBeVisible();
    expect(within(dialog).getByText("The email this came from")).toBeVisible();
    expect(service.conversation).toHaveBeenCalledWith(expect.objectContaining({ account: "acct", connection: "cred" }), source("one"), expect.any(AbortSignal), expect.any(Function));
  });

  it("says so when the conversation cannot be read, and tries again", async () => {
    service.conversation.mockRejectedValueOnce(new Error("offline"));
    mount();
    await screen.findByTestId("brief-stub");
    act(open);
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t load this conversation.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("The shelving estimate is ready.")).toBeVisible();
  });
});

describe("reaching for a card", () => {
  it("starts the draft early for the mailbox the card belongs to, with the same ask a click makes", async () => {
    mount();
    await screen.findByTestId("brief-stub");
    act(() => panel.props?.onDraftIntent?.({ key: "k1", sourceId: source("one"), draft: "Reply to this message." }));
    expect(service.draftAhead).toHaveBeenCalledTimes(1);
    expect(service.draftAhead.mock.calls[0]?.[1]).toBe(source("one"));
  });
});

describe("asking for a reply on a card", () => {
  const evidence = { sourceId: source("ev"), from: "Maya", on: "2026-11-19", direction: "received", quote: "Please confirm the quote by Friday." };
  const obligation = (title: string, status: "open" | "resolved", due: string | null) => ({
    id: `obl_${title}`, kind: "reply", title, reason: "Maya asked.", status, term: null, evidence: [evidence], resolution: null,
    due: due ? { date: "2026-12-06", role: "needed_by", label: due } : null,
  });

  it("asks for one reply that covers every request still open, and hands on what One worked out", () => {
    Object.assign(session, {
      brief: {
        attention: [{
          id: "att_1", kind: "reply", title: "Confirm the quote", reason: "r", context: null, person: "Maya", due: null, term: null,
          action: { kind: "draft_reply", sourceId: source("lead"), draft: null }, evidence: [evidence],
          obligations: [
            obligation("Confirm the quote", "open", null),
            obligation("Share the photos", "open", "Needed by 6 December"),
            obligation("Send the signed NDA", "resolved", null),
          ],
        }],
        updates: [],
        reminders: [],
      },
    });
    mount();
    act(() => panel.props!.onDraft({ key: "att_1", sourceId: source("lead"), draft: null }));
    expect(opening()).toMatchObject({ kind: "reply", box: { account: "acct", connection: "cred" }, source: source("lead"), card: { canWait: true } });
    expect(opening().ask).toEqual({
      expectation: "Reply covering these open requests: Confirm the quote; Share the photos",
      obligations: [
        { title: "Confirm the quote", reason: "Maya asked.", status: "open" },
        { title: "Share the photos", reason: "Maya asked.", due: "Needed by 6 December", status: "open" },
        { title: "Send the signed NDA", reason: "Maya asked.", status: "resolved" },
      ],
    });
    Object.assign(session, { brief: undefined });
  });

  it("records from the finding the brief already checked, and has nothing to record without quoted evidence", async () => {
    Object.assign(session, {
      brief: {
        attention: [{
          id: "att_2", kind: "reply", title: "Share the photos", reason: "r", context: null, person: "Maya", due: null, term: null,
          action: { kind: "draft_reply", sourceId: source("lead2"), draft: null }, evidence: [evidence],
          obligations: [obligation("Send the signed NDA", "resolved", null), obligation("Share the photos", "open", "Needed by 6 December")],
        }, {
          id: "att_3", kind: "reply", title: "No quote", reason: "r", context: null, person: "Maya", due: null, term: null,
          action: { kind: "draft_reply", sourceId: source("lead3"), draft: null }, evidence: [],
          obligations: [{ ...obligation("No quote", "open", null), evidence: [] }],
        }],
        updates: [{ id: "upd_1", title: "Cedar print order confirmed" }],
        reminders: [],
      },
    });
    mount();
    act(() => panel.props!.onDraft({ key: "att_2", sourceId: source("lead2"), draft: null }));
    const sent = { source: null, at: "2026-12-06T08:00:00.000Z", keepOpen: false };
    expect(await opening().card.sent({ to: "maya@example.test", subject: "Re: Photos", body: "Here." }, sent)).toBe(true);
    expect(record).toHaveBeenCalledWith({ userId: "owner", vaultKey: "key", vaultOwnerToken: "token" }, expect.objectContaining({ account: "acct" }), {
      source: source("lead2"), expectation: "Reply to this message: Share the photos",
      known: { kind: "reply", title: "Share the photos", reason: "Maya asked.", quote: "Please confirm the quote by Friday.", due_date: "2026-12-06" },
    }, expect.anything(), sent);
    act(() => panel.props!.onDraft({ key: "att_3", sourceId: source("lead3"), draft: null }));
    expect(opening()).not.toHaveProperty("card");
    act(() => panel.props!.onDraft({ key: "upd_1", sourceId: source("upd"), draft: null }));
    expect(opening()).not.toHaveProperty("card");
    expect(opening().ask.expectation).toBe("Thank them: Cedar print order confirmed");
    Object.assign(session, { brief: undefined });
  });
});

describe("the owner's decisions about the Overview", () => {
  type Card = { id: string; action: { sourceId: string }; title: string; due?: { date: string } | null; reason: string };
  type Panel = {
    attention: Card[];
    reminders: {
      rows: { key: string; title: string; remindAt: Date | null }[];
      canWrite: boolean;
      actions: {
        set: (row: unknown, when: Date) => Promise<void>;
        dismiss: (row: unknown) => Promise<void>;
        add: (input: { title: string; day: string; time: string }) => Promise<void>;
        openEmail: (row: unknown) => void;
      };
    };
    updates: { id: string; title: string; repeatCount?: number }[];
    updateActions?: { remove: (update: { id: string; title: string; evidence: { sourceId: string }[] }) => Promise<void> };
    cardActions: {
      snooze: (card: Card, when: Date) => Promise<void>;
      dismiss: (card: Card) => Promise<void>;
      restore: (card: Card) => Promise<void>;
      remindDue: (card: Card, when: Date) => Promise<void>;
      openEmail: (card: Card) => void;
    };
  };
  const view = () => panel.props as unknown as Panel;
  const evidence = { sourceId: source("ev"), from: "Maya", on: "2026-12-01", direction: "received", quote: "Please confirm the quote by Friday." };
  const attentionOf = (id: string, over: Record<string, unknown> = {}) => ({
    id, kind: "reply", title: `Card ${id}`, reason: "Maya asked.", context: null, person: "Maya", due: null, term: null,
    action: { kind: "draft_reply", sourceId: source(id), draft: null }, evidence: [evidence], obligations: [], ...over,
  });
  const briefOf = (over: Record<string, unknown> = {}) => ({
    account: "acct", generatedAt: "2026-12-05T09:00:00.000Z", coverage: { messages: 5, windowDays: 7, mayBePartial: false },
    attention: [attentionOf("a"), attentionOf("b")], updates: [], reminders: [], ...over,
  });
  const decision = (subject: string, item: string, state: string, stamp: string | null, over: Record<string, unknown> = {}) => ({
    id: `mail_item:acct:cred:${subject}:${item}`, title: `Task ${item}`, type: "automatic", date: null, time: null, status: "pending",
    sourceAgent: "gmail", sourceId: null, link: null, notes: null, createdAt: "", updatedAt: "", completedAt: null, deletedAt: null,
    mailReminder: { account: "acct", connection: "cred", subject, item, state, stamp, source: null }, ...over,
  });
  afterEach(() => Object.assign(session, { brief: undefined, mailItems: [] }));

  it("hides a snoozed card until its time and a dismissed one for good, and shows both again when there is a new message", () => {
    const later = new Date(Date.now() + 3_600_000).toISOString();
    Object.assign(session, {
      brief: briefOf({ attention: [attentionOf("a"), attentionOf("b"), attentionOf("c")] }),
      mailItems: [
        decision("attention", "a", "snoozed", source("a"), { personalReminder: { id: "r", dueAt: later, state: "pending" } }),
        decision("attention", "b", "dismissed", source("b"), { status: "deleted" }),
      ],
    });
    mount();
    expect(view().attention.map((card) => card.id)).toEqual(["c"]);
    // A new message in the conversation: the stamp no longer matches, so both are shown again.
    Object.assign(session, { brief: briefOf({ attention: [attentionOf("a", { action: { kind: "draft_reply", sourceId: source("a2"), draft: null } }), attentionOf("b", { action: { kind: "draft_reply", sourceId: source("b2"), draft: null } })] }) });
    cleanup();
    mount();
    expect(view().attention.map((card) => card.id)).toEqual(["a", "b"]);
  });

  it("snoozes a card as one Task tied to the message it answers, reminding at the chosen time", async () => {
    Object.assign(session, { brief: briefOf() });
    mount();
    const when = new Date(Date.now() + 86_400_000);
    await view().cardActions.snooze(view().attention[0]!, when);
    expect(decide).toHaveBeenCalledOnce();
    const [persistence, input] = decide.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(persistence).toEqual({ userId: "owner", vaultKey: "key", vaultOwnerToken: "token" });
    expect(input).toMatchObject({
      meta: { account: "acct", connection: "cred", subject: "attention", item: "a", state: "snoozed", stamp: source("a"), source: source("a") },
      title: "Card a",
      remindAt: when.toISOString(),
      status: "pending",
    });
  });

  it("dismisses a card without completing it, keeping only a private marker", async () => {
    Object.assign(session, { brief: briefOf() });
    mount();
    await view().cardActions.dismiss(view().attention[1]!);
    expect(decide.mock.calls[0]![1]).toMatchObject({
      meta: { subject: "attention", item: "b", state: "dismissed", stamp: source("b") },
      status: "deleted",
    });
    expect(decide.mock.calls[0]![1]).not.toHaveProperty("remindAt");
    // Undo saves a marker that hides nothing.
    await view().cardActions.restore(view().attention[1]!);
    const back = decide.mock.calls[1]![1] as { meta: { state: string; stamp: string }; status: string };
    expect(back).toMatchObject({ meta: { subject: "attention", item: "b", state: "set", stamp: source("b") }, status: "deleted" });
    cleanup();
    Object.assign(session, { mailItems: [decision("attention", "b", back.meta.state, back.meta.stamp, { status: back.status })] });
    mount();
    expect(view().attention.map((card) => card.id)).toEqual(["a", "b"]);
  });

  it("takes a card off the list once its conversation is a Follow-up, in any column, and not before", () => {
    const followup = (name: string, over: Record<string, unknown> = {}) => ({
      id: `followup:${name}`, title: "Reply", type: "automatic", date: null, time: null, status: "pending", sourceAgent: "gmail", sourceId: source(name),
      link: null, notes: null, createdAt: "", updatedAt: "", completedAt: null, deletedAt: null,
      mailFollowup: { account: "acct", connection: "cred", source: source(name) }, ...over,
    });
    Object.assign(session, { brief: briefOf({ attention: [attentionOf("a"), attentionOf("b"), attentionOf("c")] }), mailItems: [] });
    mount();
    expect(view().attention.map((card) => card.id)).toEqual(["a", "b", "c"]);
    cleanup();
    Object.assign(session, { mailItems: [followup("a"), followup("b", { status: "done" }), followup("c", { status: "deleted" })] });
    mount();
    expect(view().attention.map((card) => card.id)).toEqual(["c"]);
  });

  it("shows a notice that came several times as one Recent update", () => {
    const news = (id: string, title: string, line: string) => ({
      id, kind: "confirmation", title, line, person: "Google", on: "2026-12-05", action: { kind: "none", sourceId: null, draft: null },
      evidence: [{ ...evidence, from: "Google", sourceId: source(id) }],
    });
    Object.assign(session, {
      brief: briefOf({
        updates: [
          news("g1", "Google Account access granted to Hushh", "Google reports that Hushh was allowed access to some of your Google Account data."),
          news("g2", "Google Account access granted", "Google reports that Muse and Hushh were allowed access to some of your Google Account data."),
        ],
      }),
    });
    mount();
    expect(view().updates).toHaveLength(1);
    expect(view().updates[0]).toMatchObject({ id: "g1", repeatCount: 2 });
  });

  it("dismisses Recent updates as private markers in one save, brings them back, and offers it only while the vault is open", async () => {
    const update = {
      id: "u1", kind: "received", title: "Invoice received", line: "Lakeview Print sent invoice LP-5301.", person: "Lakeview Print", on: "2026-12-05",
      action: { kind: "none", sourceId: null, draft: null }, evidence: [{ ...evidence, sourceId: source("inv") }],
    };
    Object.assign(session, { brief: briefOf({ updates: [update] }) });
    mount();
    await view().updateActions!.remove(view().updates as never);
    const meta = { subject: "update", item: "u1", stamp: source("inv") };
    expect(decideMany.mock.calls[0]![1]).toEqual([expect.objectContaining({ meta: expect.objectContaining({ ...meta, state: "dismissed" }), status: "deleted" })]);
    expect((decideMany.mock.calls[0]![1] as object[])[0]).not.toHaveProperty("remindAt");
    await view().updateActions!.restore(view().updates as never);
    const back = decideMany.mock.calls[1]![1] as { meta: object; status: string }[];
    expect(back[0]).toMatchObject({ meta: { ...meta, state: "set" }, status: "deleted" });
    // The marker left behind hides nothing, and is not an open Task either.
    cleanup();
    Object.assign(session, { mailItems: [{ id: "t", title: "Invoice received", sourceAgent: "gmail", status: back[0]!.status, mailReminder: back[0]!.meta }] });
    mount();
    expect(view().updates).toHaveLength(1);
    cleanup();
    vault.unlocked = false;
    mount();
    expect(view().updateActions).toBeUndefined();
  });

  it("turns a card's due date into an ordinary reminder with a link to its email", async () => {
    Object.assign(session, { brief: briefOf({ attention: [attentionOf("a", { due: { date: "2026-12-20", role: "due", label: "Due 20 December" } })] }) });
    mount();
    const when = new Date(Date.now() + 86_400_000);
    await view().cardActions.remindDue(view().attention[0]!, when);
    expect(decide.mock.calls[0]![1]).toMatchObject({
      meta: { subject: "reminder", item: "due_a", state: "set", stamp: "2026-12-20", source: source("a"), manual: true },
      date: "2026-12-20",
      remindAt: when.toISOString(),
      status: "pending",
    });
  });

  it("sets, dismisses and writes reminders as Tasks", async () => {
    Object.assign(session, {
      brief: briefOf({
        reminders: [{
          id: "rem_a", kind: "expiry", title: "Passport expires", reason: "It expires.", person: "Office", eventDate: "2099-01-20",
          dateText: "20 January 2099", remindOn: "2099-01-10", evidence: [{ ...evidence, sourceId: source("rem") }],
        }],
      }),
    });
    mount();
    const [row] = view().reminders.rows;
    const when = new Date(Date.now() + 86_400_000);
    await view().reminders.actions.set(row, when);
    expect(decide.mock.calls[0]![1]).toMatchObject({
      meta: { subject: "reminder", item: "rem_a", state: "set", stamp: "2099-01-20", source: source("rem") },
      date: "2099-01-20",
      remindAt: when.toISOString(),
      status: "pending",
    });
    await view().reminders.actions.dismiss(row);
    expect(decide.mock.calls[1]![1]).toMatchObject({ meta: { item: "rem_a", state: "dismissed" }, status: "deleted" });
    // Undo: the time it had comes back; a plain suggestion only loses its marker.
    await view().reminders.actions.restore({ ...row, remindAt: when });
    expect(decide.mock.lastCall![1]).toMatchObject({ meta: { item: "rem_a", state: "set" }, remindAt: when.toISOString(), status: "pending" });
    await view().reminders.actions.restore(row);
    expect(decide.mock.lastCall![1]).toMatchObject({ meta: { item: "rem_a", state: "set" }, status: "deleted" });
    expect(decide.mock.lastCall![1]).not.toHaveProperty("remindAt");
    await view().reminders.actions.add({ title: "Call the bank", day: "2099-03-04", time: "10:30" });
    expect(decide.mock.calls[4]![1]).toMatchObject({
      meta: { subject: "reminder", state: "set", stamp: "2099-03-04", source: null, manual: true },
      title: "Call the bank",
      date: "2099-03-04",
      time: "10:30",
      status: "pending",
    });
    expect(new Date((decide.mock.calls[4]![1] as { remindAt: string }).remindAt).getTime()).toBe(new Date(2099, 2, 4, 10, 30).getTime());
  });

  it("refuses a reminder time that has passed, and writes nothing", async () => {
    Object.assign(session, { brief: briefOf() });
    mount();
    await expect(view().reminders.actions.add({ title: "Too late", day: "2020-01-01", time: "09:00" })).rejects.toThrow("Choose a time that has not passed.");
    expect(decide).not.toHaveBeenCalled();
  });

  it("writes nothing while the vault is locked, and says so", async () => {
    vault.unlocked = false;
    Object.assign(session, { brief: briefOf() });
    mount();
    expect(view().reminders.canWrite).toBe(false);
    await expect(view().cardActions.dismiss(view().attention[0]!)).rejects.toThrow("Unlock your vault to save this.");
    expect(decide).not.toHaveBeenCalled();
  });

  it("says when a save did not go through", async () => {
    decide.mockResolvedValueOnce({ success: false });
    Object.assign(session, { brief: briefOf() });
    mount();
    await expect(view().cardActions.dismiss(view().attention[0]!)).rejects.toThrow("That did not save. Try again.");
  });

  it("lifts a snooze once its conversation has moved on, on a finished brief", async () => {
    const later = new Date(Date.now() + 3_600_000).toISOString();
    Object.assign(session, {
      brief: briefOf({ attention: [attentionOf("a", { action: { kind: "draft_reply", sourceId: source("a2"), draft: null } })] }),
      mailItems: [decision("attention", "a", "snoozed", source("a"), { personalReminder: { id: "r", dueAt: later, state: "pending" } })],
    });
    mount();
    await waitFor(() => expect(decide).toHaveBeenCalledOnce());
    expect(decide.mock.calls[0]![1]).toMatchObject({ meta: { item: "a", state: "snoozed" }, status: "deleted" });
  });

  it("never reconciles against a brief that is still being read, or only partly", () => {
    const later = new Date(Date.now() + 3_600_000).toISOString();
    const items = [decision("attention", "a", "snoozed", source("a"), { personalReminder: { id: "r", dueAt: later, state: "pending" } })];
    for (const state of [{ briefUpdating: true }, { briefError: true }]) {
      Object.assign(session, { brief: briefOf({ attention: [] }), mailItems: items, briefUpdating: false, briefError: false, ...state });
      mount();
      cleanup();
    }
    Object.assign(session, { brief: briefOf({ attention: [], scanInProgress: true }), mailItems: items, briefUpdating: false, briefError: false });
    mount();
    cleanup();
    Object.assign(session, { brief: briefOf({ attention: [], incomplete: ["attention"] }), mailItems: items });
    mount();
    expect(decide).not.toHaveBeenCalled();
    Object.assign(session, { briefUpdating: false, briefError: false });
  });

  it("does not try a failing reconcile over and over", async () => {
    decide.mockRejectedValue(new Error("offline"));
    const later = new Date(Date.now() + 3_600_000).toISOString();
    Object.assign(session, {
      brief: briefOf({ attention: [] }),
      mailItems: [decision("attention", "a", "snoozed", source("a"), { personalReminder: { id: "r", dueAt: later, state: "pending" } })],
    });
    const { rerender } = mount();
    await waitFor(() => expect(decide).toHaveBeenCalledOnce());
    rerender(<PrivateMailOverview mailbox={mailbox} onOpenReceipt={vi.fn()} onReconnect={vi.fn()} onUnlock={vi.fn()} />);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(decide).toHaveBeenCalledOnce();
    decide.mockResolvedValue({ success: true });
  });

  it("goes straight to the board for a mailbox that was just connected: no question comes first", async () => {
    Object.assign(session, { brief: briefOf({ attention: [], scanInProgress: true }) });
    mount();
    await screen.findByTestId("brief-stub");
    expect(screen.queryByTestId("scan-window")).toBeNull();
    expect(view()).not.toHaveProperty("scanWindow");
  });
});

describe("All Mail", () => {
  const second = { accountId: "acct2", credentialId: "cred2", email: "work@example.com" } as unknown as PrivateMailAccount;
  const quote = (id: string) => ({ sourceId: source(id), from: "Maya", on: "2026-12-01", direction: "received", quote: "Please send it." });
  const card = (id: string, level: "urgent" | "routine", person = "Maya") => ({
    id, kind: "reply", title: `Card ${id}`, reason: "r", context: null, person, due: null, term: null, priority: { level, why: "w" },
    action: { kind: "draft_reply", sourceId: source(id), draft: null }, evidence: [quote(id)], obligations: [],
  });
  const lane = (who: PrivateMailAccount, brief: unknown, extra: Record<string, unknown> = {}) => ({ mailbox: { status: "connected", capabilities: { read: true }, ...who }, brief, updating: false, error: false, ...extra });
  const brief = (attention: unknown[], extra: Record<string, unknown> = {}) => ({
    account: "x", generatedAt: "2026-12-06T08:00:00.000Z", coverage: { messages: 3, windowDays: 7, mayBePartial: false },
    attention, updates: [], reminders: [], ...extra,
  });
  afterEach(() => Object.assign(session, { viewAll: false, lanes: [], brief: undefined }));

  it("shows every mailbox's cards in one order, each marked with its mailbox", async () => {
    Object.assign(session, {
      viewAll: true,
      lanes: [
        lane(mailbox, brief([card("a_routine", "routine"), card("a_urgent", "urgent")])),
        lane(second, brief([card("b_urgent", "urgent")])),
      ],
    });
    mount();
    await screen.findByTestId("brief-stub");
    const props = panel.props as unknown as { attention: { id: string; origin: { account: string; address: string } }[]; brief: { data: { coverage: { messages: number }; account: string } } };
    expect(props.attention.map((item) => item.id)).toEqual(["a_urgent", "b_urgent", "a_routine"]);
    expect(props.attention.map((item) => item.origin.account)).toEqual(["acct", "acct2", "acct"]);
    expect(props.brief.data.coverage.messages).toBe(6);
    expect(props.brief.data.account).toBe("all");
  });

  it("never counts the cards of a mailbox switched on later as found by an earlier check", async () => {
    const third = { accountId: "acct3", credentialId: "cred3", email: "home@example.com" } as unknown as PrivateMailAccount;
    const waiting = (count: number) => ({ pending: { count, nextAt: null, failed: false } });
    const at = (count: number, updating: boolean, more: unknown[] = []) => Object.assign(session, {
      viewAll: true, readNow: vi.fn(), lanes: [lane(mailbox, brief([], waiting(count)), { updating }), lane(second, brief([])), ...more],
    });
    const show = () => <PrivateMailOverview mailbox={mailbox} onOpenReceipt={vi.fn()} onReconnect={vi.fn()} onUnlock={vi.fn()} />;
    at(2, false);
    const { rerender } = render(show());
    fireEvent.click(await screen.findByRole("button", { name: "Check 2 emails now" }));
    at(2, true);
    rerender(show());
    at(0, false);
    rerender(show());
    expect(screen.getByText("One checked 2 emails. Nothing new needs you.")).toBeVisible();
    at(0, false, [lane(third, brief([card("c_card", "urgent")]))]);
    rerender(show());
    expect(screen.queryByText(/One checked 2 emails/)).toBeNull();
  });

  it("lists exactly the emails a check read, and opens one from its own mailbox", async () => {
    const waiting = (...names: string[]) => ({ pending: { count: names.length, nextAt: null, failed: false, conversations: names.map(name => ({ source: source(name), emails: 1 })) } });
    const at = (updating: boolean, mine: string[], theirs: string[]) => Object.assign(session, {
      viewAll: true, readNow: vi.fn(), lanes: [lane(mailbox, brief([], waiting(...mine)), { updating }), lane(second, brief([], waiting(...theirs)))],
    });
    service.conversationRows.mockImplementation(async (_box: unknown, asked: string[]) => ({
      items: asked.map(conversation => ({ source: source(`email-${conversation.slice(4, 5)}`), conversation, subject: `About ${conversation.slice(4, 5)}`, sender: "Priya", received_at: null })),
    }));
    const show = () => <PrivateMailOverview mailbox={mailbox} onReconnect={vi.fn()} onUnlock={vi.fn()} />;
    at(false, ["a", "b"], ["c"]);
    const { rerender } = render(show());
    // Before the check: the ones that wait.
    fireEvent.click(await screen.findByRole("button", { name: "See emails not checked" }));
    expect(await screen.findByText("About a")).toBeVisible();
    expect(service.conversationRows).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: /^Close/ }));
    fireEvent.click(screen.getByRole("button", { name: "Check 3 emails now" }));
    at(true, ["a", "b"], ["c"]);
    rerender(show());
    at(false, ["b"], []);
    rerender(show());
    // After it: what was read, and not the one that still waits.
    fireEvent.click(screen.getByRole("button", { name: "See checked emails" }));
    const list = await screen.findByRole("dialog", { name: "Emails One checked" });
    fireEvent.click(await within(list).findByRole("button", { name: /About c/ }));
    expect(within(list).queryByText("About b")).toBeNull();
    await screen.findByRole("dialog", { name: "Conversation" });
    expect(service.conversation.mock.calls[0]!.slice(0, 2)).toEqual([expect.objectContaining({ account: "acct2" }), source("email-c")]);
  });

  it("says that going through older mail stopped, and carries on from there", async () => {
    Object.assign(session, { viewAll: true, lanes: [
      lane(mailbox, brief([], { coverage: { messages: 3, windowDays: 90, mayBePartial: true, extendingSince: 1_790_000_000 } }), { error: true }),
      lane(second, brief([])),
    ] });
    mount();
    expect(await screen.findByText("One stopped going through older mail. What it has done is saved.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(session.retryBrief).toHaveBeenCalledOnce();
  });

  it("takes a decision in the mailbox the card belongs to, never the one that is open", async () => {
    Object.assign(session, {
      viewAll: true,
      lanes: [lane(mailbox, brief([])), lane(second, brief([card("b_card", "urgent")]))],
    });
    mount();
    await screen.findByTestId("brief-stub");
    const props = panel.props as unknown as { cardActions: { dismiss: (item: unknown) => Promise<void> }; attention: unknown[] };
    await act(async () => { await props.cardActions.dismiss(props.attention[0]); });
    expect(decide).toHaveBeenCalledTimes(1);
    const input = decide.mock.calls[0]![1] as { meta: { account: string; connection: string } };
    expect(input.meta).toMatchObject({ account: "acct2", connection: "cred2" });
  });

  it("hides what the owner dismissed in one mailbox from that mailbox only", async () => {
    const same = card("same", "urgent");
    Object.assign(session, {
      viewAll: true,
      lanes: [lane(mailbox, brief([same])), lane(second, brief([same]))],
      mailItems: [{
        id: "mail_item:acct:cred:attention:same", title: "Task same", type: "automatic", date: null, time: null, status: "deleted",
        sourceAgent: "gmail", sourceId: null, link: null, notes: null, createdAt: "", updatedAt: "", completedAt: null, deletedAt: null,
        mailReminder: { account: "acct", connection: "cred", subject: "attention", item: "same", state: "dismissed", stamp: source("same"), source: null },
      }],
    });
    mount();
    await screen.findByTestId("brief-stub");
    const props = panel.props as unknown as { attention: { origin: { account: string } }[] };
    expect(props.attention.map((item) => item.origin.account)).toEqual(["acct2"]);
  });

  it("opens an email from the mailbox that holds it", async () => {
    Object.assign(session, {
      viewAll: true,
      lanes: [lane(mailbox, brief([card("a_card", "routine")])), lane(second, brief([card("b_card", "urgent")]))],
    });
    mount();
    await screen.findByTestId("brief-stub");
    act(() => panel.props!.onWhy({ title: "Card b_card", evidence: [quote("b_card")], openFirst: true }));
    await screen.findByRole("dialog", { name: "Conversation" });
    expect(service.conversation).toHaveBeenCalledTimes(1);
    expect(service.conversation.mock.calls[0]![0]).toMatchObject({ account: "acct2", connection: "cred2" });
    // Reply answers that email from that mailbox, and nothing is written for the owner.
    fireEvent.click(await screen.findByRole("button", { name: /^Reply to/ }));
    expect(opening()).toEqual({ kind: "reply", box: expect.objectContaining({ account: "acct2", connection: "cred2" }), source: source("b_card"), subject: "", to: null });
  });

  it("names the mailbox a draft belongs to", async () => {
    Object.assign(session, {
      viewAll: true,
      lanes: [lane(mailbox, brief([card("a_card", "routine")])), lane(second, brief([card("b_card", "urgent")]))],
    });
    mount();
    await screen.findByTestId("brief-stub");
    act(() => panel.props!.onDraft({ key: "b_card", sourceId: source("b_card"), draft: null }));
    expect(opening()).toMatchObject({ box: { account: "acct2", connection: "cred2" }, source: source("b_card") });
  });

  it("lists no mailboxes at the top of All Mail when every mailbox was read", async () => {
    Object.assign(session, {
      viewAll: true,
      lanes: [lane(mailbox, brief([card("a_card", "routine")])), lane(second, brief([card("b_card", "urgent")]))],
    });
    mount();
    await screen.findByTestId("brief-stub");
    expect(screen.queryByTestId("mailbox-status")).toBeNull();
    expect(screen.queryByText("Nothing waiting")).toBeNull();
  });

  it("keeps the healthy brief and retries only the other mailbox when its saved copy cannot refresh", async () => {
    Object.assign(session, {
      viewAll: true,
      lanes: [
        lane(mailbox, brief([card("a_card", "routine")])),
        lane(second, brief([]), { error: "no_credit" }),
      ],
    });
    mount();
    await screen.findByTestId("brief-stub");
    const row = screen.getByTestId("mailbox-status");
    expect(row).toHaveTextContent(/no credit/i);
    expect(row).toHaveTextContent(second.email!);
    fireEvent.click(within(row).getByRole("button", { name: "Try again" }));
    expect(session.retryMailbox).toHaveBeenCalledWith(second.accountId);
    expect((panel.props as unknown as { attention: unknown[] }).attention).toHaveLength(1);
  });

  it("shows a mailbox that failed without hiding the others, and a mailbox just connected shows its board", async () => {
    Object.assign(session, {
      viewAll: true,
      lanes: [
        lane(mailbox, brief([card("a_card", "routine")])),
        lane(second, undefined, { error: true }),
      ],
    });
    mount();
    await screen.findByTestId("brief-stub");
    // Only the mailbox that failed is named; the healthy one is never listed.
    expect(screen.getAllByTestId("mailbox-status-row")).toHaveLength(1);
    expect(screen.getByText("Could not check")).toBeVisible();
    const props = panel.props as unknown as { brief: { status: string; data: { attention: unknown[] } } };
    expect(props.brief.status).toBe("ready");
    expect(props.brief.data.attention).toHaveLength(1);

    Object.assign(session, {
      lanes: [
        lane(mailbox, brief([card("a_card", "routine")])),
        lane(second, brief([], { scanInProgress: true }), { updating: true }),
      ],
    });
    cleanup();
    mount();
    await screen.findByTestId("brief-stub");
    // The mailbox that is still being read for the first time asks nothing and lists nothing.
    expect(screen.queryByTestId("scan-window")).toBeNull();
    expect(screen.queryByTestId("mailbox-status")).toBeNull();
  });
});

describe("Overview Delete email", () => {
  const card = {
    title: "Estimate for shelving",
    action: { sourceId: source("one") },
    evidence: [{ sourceId: source("one"), from: "Sharukhan", on: "", direction: "received", quote: "" }],
  } as AttentionItem;

  it("allows cancel without touching Gmail and refreshes after confirmed success", async () => {
    mount();
    const openDelete = () => act(() => panel.props!.cardActions.deleteEmail?.(card));
    openDelete();
    const confirm = screen.getByRole("alertdialog", { name: "Delete email?" });
    expect(confirm).toHaveTextContent("me@example.com");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(trash).not.toHaveBeenCalled();
    expect(session.retryBrief).not.toHaveBeenCalled();
    openDelete();
    trash.mockResolvedValue(undefined);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Move to Trash" })); });
    expect(trash).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      userId: "owner", account: "acct", connection: "cred", source: source("one"),
    }));
    expect(session.retryBrief).toHaveBeenCalledOnce();
    expect(decide).not.toHaveBeenCalled();
  });
});

it("keeps a typed reply to a tracked conversation when Tasks fails and recovers", async () => {
  const real = await vi.importActual<typeof import("@/components/gmail/mail-composer")>("@/components/gmail/mail-composer");
  const editor = vi.spyOn(await import("@/components/gmail/mail-composer"), "MailComposer").mockImplementation(real.MailComposer);
  const brief = vi.spyOn(await import("@/components/gmail/mail-brief-panel"), "MailBriefPanel")
    .mockImplementation(({ followups }) => followups ? drawFollowups(followups) : null);
  const item = {
    account: mailbox.accountId, connection: mailbox.credentialId, key: "a".repeat(64),
    source_kind: "mail_thread", source: source("one"), thread: source("thread"),
    title: "Approve estimate", participant: "Vendor", debtor: "vendor@example.test", waiting_on: "owner",
    fulfilment: "Approval", quote: "Please approve.", document: null, promised_wording: null,
  };
  const saved = { tasks: [{ id: item.key, title: item.title, status: "pending", revision: 1, sourceAgent: "gmail", mailFollowup: item }] };
  service.blankReply.mockResolvedValue({ to: item.debtor, subject: "Re: Estimate", replyAllCc: [] });
  const tree = () => <PrivateMailOverview mailbox={mailbox} view="followups" onReconnect={vi.fn()} onUnlock={vi.fn()} />;
  const original = { ...session };
  try {
    Object.assign(session, { viewAll: false, brief: undefined, savedTasks: Promise.resolve(saved), decisionsReady: true });
    const view = render(tree());
    fireEvent.keyDown(await screen.findByRole("button", { name: /^Actions for/ }), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: "View conversation" }));
    fireEvent.click(await screen.findByRole("button", { name: "Reply to " + opened.sender }));
    const field = await screen.findByLabelText("Message");
    fireEvent.change(field, { target: { value: "I can confirm on Friday." } });
    expect(field).toHaveValue("I can confirm on Friday.");

    const failed = Promise.reject(new Error("Tasks offline"));
    void failed.catch(() => {});
    Object.assign(session, { savedTasks: failed, decisionsReady: false, decisionsFailed: true });
    await act(async () => view.rerender(tree()));
    expect(screen.getByLabelText("Message")).toHaveValue("I can confirm on Friday.");

    Object.assign(session, { savedTasks: Promise.resolve(saved), decisionsReady: true, decisionsFailed: false });
    await act(async () => view.rerender(tree()));
    expect(screen.getByLabelText("Message")).toHaveValue("I can confirm on Friday.");
  } finally {
    Object.assign(session, { savedTasks: undefined, decisionsReady: undefined, decisionsFailed: false }, original);
    brief.mockRestore();
    editor.mockRestore();
  }
});
