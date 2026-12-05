/**
 * The private mailbox's Overview shows Recent mail by itself, opens an email from its own
 * text, and asks for the summary beside it, so a model that is down never hides an email.
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PrivateMailOverview } from "@/components/gmail/private-mail-overview";
import type { PrivateMailAccount } from "@/lib/services/private-google-connections";

const service = vi.hoisted(() => ({
  recent: vi.fn(),
  search: vi.fn(),
  open: vi.fn(),
  summary: vi.fn(),
}));
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: service }));
const session = vi.hoisted(() => ({
  brief: undefined,
  briefUpdating: false,
  briefError: false,
  retryBrief: () => undefined,
  recentRows: undefined,
  recentScope: "scope",
  rememberRecent: () => undefined,
  mailItems: [] as unknown[],
  chooseScanWindow: () => undefined,
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: "owner" }) }));
const vault = vi.hoisted(() => ({ unlocked: true }));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ isVaultUnlocked: vault.unlocked, vaultKey: vault.unlocked ? "key" : null, vaultOwnerToken: vault.unlocked ? "token" : null }),
}));
const decide = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ success: true })));
vi.mock("@/lib/services/todo-list-pkm-service", () => ({ TodoListPkmService: { decideMailItem: decide } }));
vi.mock("@/lib/mail/private-mail-session", () => ({ usePrivateMailSession: () => session }));
const panel = vi.hoisted(() => ({ props: undefined as undefined | { onDraft: (request: { key: string; sourceId: string; draft: string | null }) => void; onWhy: (target: unknown) => void } }));
vi.mock("@/components/gmail/mail-brief-panel", () => ({
  MailBriefPanel: (props: NonNullable<typeof panel.props>) => {
    panel.props = props;
    return <div data-testid="brief-stub" />;
  },
}));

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

function mount(onDraft = vi.fn()) {
  return render(
    <PrivateMailOverview
      mailbox={mailbox}
      onDraft={onDraft}
      onOpenFollowups={vi.fn()}
      onOpenReceipt={vi.fn()}
      onReconnect={vi.fn()}
      onUnlock={vi.fn()}
    />,
  );
}

beforeEach(() => {
  decide.mockClear();
  vault.unlocked = true;
  Object.assign(session, { mailItems: [] });
  Object.values(service).forEach((fn) => fn.mockReset());
  service.recent.mockResolvedValue(rows);
  service.open.mockResolvedValue(opened);
  service.summary.mockResolvedValue({ ...opened, summary: "Sharukhan sent the shelving estimate." });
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

  it("shows the email and the summary beside it", async () => {
    mount();
    await screen.findByTestId("brief-stub");
    act(open);
    expect(await screen.findByTestId("brief-message-body")).toHaveTextContent("The shelving estimate is ready.");
    expect(await screen.findByTestId("brief-summary")).toHaveTextContent("Sharukhan sent the shelving estimate.");
  });

  it("still shows the email when the summary fails", async () => {
    service.summary.mockRejectedValue(new Error("model unavailable"));
    mount();
    await screen.findByTestId("brief-stub");
    act(open);
    expect(await screen.findByTestId("brief-message-body")).toHaveTextContent("The shelving estimate is ready.");
    await waitFor(() => expect(service.summary).toHaveBeenCalled(), { timeout: 4000 });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("opens the same email again without reading it again", async () => {
    mount();
    await screen.findByTestId("brief-stub");
    act(open);
    expect(await screen.findByTestId("brief-message-body")).toBeVisible();
    fireEvent.click(await screen.findByRole("button", { name: /close/i }));
    await waitFor(() => expect(screen.queryByTestId("brief-message-body")).toBeNull());
    act(open);
    expect(await screen.findByTestId("brief-message-body")).toBeVisible();
    expect(service.open).toHaveBeenCalledTimes(1);
    expect(service.summary).toHaveBeenCalledTimes(1);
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
    const onDraft = vi.fn();
    mount(onDraft);
    panel.props!.onDraft({ key: "att_1", sourceId: source("lead"), draft: null });
    expect(onDraft).toHaveBeenCalledWith({
      sourceId: source("lead"),
      title: "Confirm the quote",
      expectation: "Reply covering these open requests: Confirm the quote; Share the photos",
      obligations: [
        { title: "Confirm the quote", reason: "Maya asked.", status: "open" },
        { title: "Share the photos", reason: "Maya asked.", due: "Needed by 6 December", status: "open" },
        { title: "Send the signed NDA", reason: "Maya asked.", status: "resolved" },
      ],
      // What the brief already checked against the email, so recording the follow-up asks no model.
      known: { kind: "reply", title: "Confirm the quote", reason: "Maya asked.", quote: "Please confirm the quote by Friday." },
    });
    Object.assign(session, { brief: undefined });
  });

  it("carries the lead open request's date, and nothing for a card or update with no quoted evidence", () => {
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
    const onDraft = vi.fn();
    mount(onDraft);
    panel.props!.onDraft({ key: "att_2", sourceId: source("lead2"), draft: null });
    expect(onDraft.mock.calls[0]![0].known).toEqual({
      kind: "reply", title: "Share the photos", reason: "Maya asked.", quote: "Please confirm the quote by Friday.", due_date: "2026-12-06",
    });
    panel.props!.onDraft({ key: "att_3", sourceId: source("lead3"), draft: null });
    expect(onDraft.mock.calls[1]![0]).not.toHaveProperty("known");
    panel.props!.onDraft({ key: "upd_1", sourceId: source("upd"), draft: null });
    expect(onDraft.mock.calls[2]![0]).not.toHaveProperty("known");
    expect(onDraft.mock.calls[2]![0].expectation).toBe("Thank them: Cedar print order confirmed");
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
    cardActions: {
      snooze: (card: Card, when: Date) => Promise<void>;
      dismiss: (card: Card) => Promise<void>;
      remindDue: (card: Card, when: Date) => Promise<void>;
      openEmail: (card: Card) => void;
    };
    scanWindow: { onChoose: (days: number) => void; updating: boolean };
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
    await view().reminders.actions.add({ title: "Call the bank", day: "2099-03-04", time: "10:30" });
    expect(decide.mock.calls[2]![1]).toMatchObject({
      meta: { subject: "reminder", state: "set", stamp: "2099-03-04", source: null, manual: true },
      title: "Call the bank",
      date: "2099-03-04",
      time: "10:30",
      status: "pending",
    });
    expect(new Date((decide.mock.calls[2]![1] as { remindAt: string }).remindAt).getTime()).toBe(new Date(2099, 2, 4, 10, 30).getTime());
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
    rerender(<PrivateMailOverview mailbox={mailbox} onDraft={vi.fn()} onOpenFollowups={vi.fn()} onOpenReceipt={vi.fn()} onReconnect={vi.fn()} onUnlock={vi.fn()} />);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(decide).toHaveBeenCalledOnce();
    decide.mockResolvedValue({ success: true });
  });

  it("hands the owner's one-time window choice to the session", () => {
    const choose = vi.fn();
    Object.assign(session, { brief: briefOf({ window: { days: null, needed: true } }), chooseScanWindow: choose });
    mount();
    view().scanWindow.onChoose(30);
    expect(choose).toHaveBeenCalledWith(30);
    Object.assign(session, { chooseScanWindow: () => undefined });
  });
});
