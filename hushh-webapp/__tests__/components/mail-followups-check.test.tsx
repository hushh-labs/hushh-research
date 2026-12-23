/**
 * When the promised file arrives but this agent cannot read it, the follow-up stays open and is
 * recorded for the owner to review. Only the owner's confirmation completes it. A file that was
 * read and confirmed completes it with no review to do.
 */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MailFollowupDocument } from "@/components/gmail/mail-followup-document";
import { MailFollowupsBoard } from "@/components/gmail/mail-followups-board";
import { drawFollowups } from "../utils/followups-page";
import { checkMailFollowup, confirmArrivedMailFollowup } from "@/components/gmail/mail-followups-session-watch";
import type { MailFollowup } from "@/lib/mail/mail-followup-model";

const todos = vi.hoisted(() => ({ load: vi.fn(), updateMail: vi.fn(), applyMailReply: vi.fn() }));
vi.mock("@/lib/services/todo-list-pkm-service", () => ({ TODO_LIST_PKM_DOMAIN: "one_todos", TodoListPkmService: todos }));
vi.mock("@/lib/services/private-google-connections", () => ({
  PRIVATE_MAIL_GRANTS_CHANGED: "grants",
  privateMailAccounts: async () => [{ accountId: "acct-a", credentialId: "conn-a", capabilities: { read: true } }],
}));
vi.mock("@/lib/services/api-service", () => ({ ApiService: {} }));
vi.mock("@/lib/capacitor/native-feedback", () => ({ nativeFeedbackToast: {} }));
vi.mock("@/lib/utils/browser-navigation", () => ({ requestInternalAppNavigation: vi.fn() }));

const sid = (name: string) => `ms1.${name.padEnd(24, "x")}`;
const session = { userId: "owner", vaultKey: "key", vaultOwnerToken: "token" };
const box = { account: "acct-a", connection: "conn-a", address: "neha@hushh.ai" };
const item: MailFollowup = {
  account: box.account, connection: box.connection, source_kind: "mail_thread", key: "b".repeat(64),
  thread: sid("lease"), source: sid("lease"), title: "Get the signed lease copy", participant: "Sharukhan",
  debtor: "sharukhan@example.test", waiting_on: "participant", fulfilment: "Signed lease copy",
  quote: "I will email the signed lease copy.", document: "signed lease copy", promised_wording: null, watching: true,
};
const task = { id: "t1", title: item.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: item } as never;
const scheduler = {} as never;

beforeEach(() => {
  todos.load.mockReset().mockResolvedValue({ tasks: [task] });
  todos.updateMail.mockReset().mockResolvedValue({ success: true });
});
afterEach(cleanup);

describe("a promised file arrives", () => {
  const arrived = { source: sid("reply"), filename: "Signed-Lease-Copy.pdf" };

  it("stays open and is recorded for review when it could not be read", async () => {
    const client = { check: vi.fn(async () => ({ source: null, filename: null, arrived })) };
    const done = await checkMailFollowup(session, task, box, scheduler, new AbortController().signal, client as never);
    expect(done).toBe(false);
    expect(todos.updateMail).toHaveBeenCalledOnce();
    expect(todos.updateMail).toHaveBeenCalledWith(session, task, { arrived }, expect.anything(), expect.anything());
    expect(todos.updateMail.mock.calls[0]?.[2]).not.toHaveProperty("received");
  });

  it("is not read again while it waits for the owner", async () => {
    const waiting = { ...(task as object), mailFollowup: { ...item, arrived } } as never;
    const client = { check: vi.fn() };
    expect(await checkMailFollowup(session, waiting, box, scheduler, new AbortController().signal, client as never)).toBe(false);
    expect(client.check).not.toHaveBeenCalled();
    expect(todos.updateMail).not.toHaveBeenCalled();
  });

  it("is noted only on a follow-up that is being watched", async () => {
    const idle = { ...(task as object), mailFollowup: { ...item, watching: false } } as never;
    const client = { check: vi.fn(async () => ({ source: null, filename: null, arrived })) };
    expect(await checkMailFollowup(session, idle, box, scheduler, new AbortController().signal, client as never)).toBe(false);
    expect(todos.updateMail).not.toHaveBeenCalled();
  });

  it("completes only when the owner confirms it is the right one, after cancelling its scheduled email", async () => {
    const waiting = { ...(task as object), mailFollowup: { ...item, scheduleId: `schedule_${"a".repeat(32)}`, arrived } } as never;
    todos.load.mockResolvedValue({ tasks: [waiting] });
    const control = vi.fn(async () => ({ state: "cancelled" }));
    const timer = {
      status: vi.fn(async () => ({ tasks: [{ id: `schedule_${"a".repeat(32)}`, capability: "agent_email.send_followup.v1", state: "active" }] })),
      control,
    };
    await confirmArrivedMailFollowup(session, waiting, box, timer as never, new AbortController().signal);
    expect(control).toHaveBeenCalledOnce();
    expect(todos.updateMail).toHaveBeenCalledWith(session, waiting, { confirmArrived: true }, expect.anything(), expect.anything());
  });

  it("cannot be confirmed when no file is waiting", async () => {
    await expect(confirmArrivedMailFollowup(session, task, box, scheduler, new AbortController().signal)).rejects.toThrow();
    expect(todos.updateMail).not.toHaveBeenCalled();
  });

  it("is recorded without a review mark when it was read and confirmed", async () => {
    const client = { check: vi.fn(async () => ({ source: sid("reply"), filename: "Signed-Lease-Copy.pdf" })) };
    await checkMailFollowup(session, task, box, scheduler, new AbortController().signal, client as never);
    expect(todos.updateMail).toHaveBeenCalledWith(
      session, task, { received: { source: sid("reply"), filename: "Signed-Lease-Copy.pdf" } }, expect.anything(), expect.anything(),
    );
  });
});

const rest = { onDraft: vi.fn(), onMarkDone: vi.fn(), onMove: vi.fn(), onSnooze: vi.fn(), onDismiss: vi.fn() };
const openDone = () => fireEvent.click(screen.getByRole("button", { name: /^Done/ }));

describe("a later email in another conversation settles or moves the request", () => {
  const later = sid("later");

  it("closes a watched follow-up the sender withdrew, remembering the email that did", async () => {
    const client = { check: vi.fn(async () => ({ source: later, filename: null, outcome: "cancelled" })) };
    expect(await checkMailFollowup(session, task, box, scheduler, new AbortController().signal, client as never)).toBe(true);
    expect(todos.updateMail).toHaveBeenCalledWith(
      session, task, { received: { source: later, filename: null, outcome: "cancelled" } }, expect.anything(), expect.anything(),
    );
  });

  it("takes the new day on the same task and does not close it", async () => {
    const client = { check: vi.fn(async () => ({ source: null, filename: null, due: { due: "2026-12-20", source: later } })) };
    expect(await checkMailFollowup(session, task, box, scheduler, new AbortController().signal, client as never)).toBe(false);
    expect(todos.updateMail).toHaveBeenCalledWith(
      session, task, { due: { due: "2026-12-20", source: later } }, expect.anything(), expect.anything(),
    );
  });

  it("moves only a follow-up that is being watched", async () => {
    const idle = { ...(task as object), mailFollowup: { ...item, watching: false } } as never;
    const client = { check: vi.fn(async () => ({ source: null, filename: null, due: { due: "2026-12-20", source: later } })) };
    expect(await checkMailFollowup(session, idle, box, scheduler, new AbortController().signal, client as never)).toBe(false);
    expect(todos.updateMail).not.toHaveBeenCalled();
  });

  it("is told on the board as the later email's doing, in Done", () => {
    const withdrawn = {
      ...(task as object), status: "done", completedAt: new Date().toISOString(),
      mailFollowup: { ...item, watching: false, received: { source: later, filename: null, outcome: "cancelled" } },
    } as never;
    render(<MailFollowupsBoard tasks={[withdrawn]} mailboxes={[box]} draw={drawFollowups} onTrack={vi.fn()} onEvidence={vi.fn()} onAction={vi.fn()} {...rest} />);
    openDone();
    const done = screen.getByRole("region", { name: "Done" });
    expect(within(done).getByText("A later email withdrew the request.")).toBeVisible();
  });
});

describe("how the owner sees it", () => {
  const done = (review: boolean) => ({
    ...(task as object), status: "done", completedAt: new Date().toISOString(),
    mailFollowup: { ...item, watching: false, received: { source: sid("reply"), filename: "Signed-Lease-Copy.pdf", ...(review ? { review: true } : {}) } },
  }) as never;

  it("keeps a file it could not read in Needs you, for the owner to check", () => {
    const waiting = { ...(task as object), mailFollowup: { ...item, arrived: { source: sid("reply"), filename: "Signed-Lease-Copy.pdf" } } } as never;
    render(<MailFollowupsBoard tasks={[waiting]} mailboxes={[box]} draw={drawFollowups} onTrack={vi.fn()} onEvidence={vi.fn()} onAction={vi.fn()} {...rest} />);
    const toDo = screen.getByRole("region", { name: "Needs you" });
    expect(within(toDo).getByText("A file arrived. Check it is the right one.")).toBeVisible();
    expect(within(toDo).getByRole("button", { name: "Review docs" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "Done" })).toBeNull();
  });

  it("says the owner confirmed a file that is in Done, and never that it still needs checking", () => {
    render(<MailFollowupsBoard tasks={[done(true)]} mailboxes={[box]} draw={drawFollowups} onTrack={vi.fn()} onEvidence={vi.fn()} onAction={vi.fn()} {...rest} />);
    openDone();
    expect(within(screen.getByRole("region", { name: "Done" })).getByText("You confirmed the file is the right one.")).toBeVisible();
  });

  it("says the requested document arrived when it was confirmed", () => {
    render(<MailFollowupsBoard tasks={[done(false)]} mailboxes={[box]} draw={drawFollowups} onTrack={vi.fn()} onEvidence={vi.fn()} onAction={vi.fn()} {...rest} />);
    openDone();
    expect(screen.getByText("The requested document arrived.")).toBeVisible();
  });

  it("explains it in the document dialog, whether it waits or was confirmed", () => {
    const row = { ...item, arrived: { source: sid("reply"), filename: "Signed-Lease-Copy.pdf" } } as MailFollowup;
    render(<MailFollowupDocument title={item.title} item={row} address={box.address} busy={false} opened={false}
      onOpen={vi.fn()} onReviewed={vi.fn()} onDraft={vi.fn()} onEmail={vi.fn()} />);
    expect(screen.getByText(/One could not read it, so check it is the right one/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Open Signed-Lease-Copy.pdf" })).toBeVisible();
  });
});

it("checks the current mailbox and writes a completed reply and its new asks together", async () => {
  const source = sid("reply");
  const ask = { ...item, source, key: "d".repeat(64), waiting_on: "owner" as const };
  const client = { check: vi.fn(async () => ({ source, filename: null, asks: [ask] })) };
  todos.applyMailReply.mockResolvedValue({ success: true });
  expect(await checkMailFollowup(session, task, box, scheduler, new AbortController().signal, client as never)).toBe(true);
  expect(todos.applyMailReply).toHaveBeenCalledWith(session, task, expect.objectContaining({
    received: expect.objectContaining({ source }), asks: [ask],
  }), expect.any(Function), expect.any(Function));
  expect(todos.updateMail).not.toHaveBeenCalled();
});
