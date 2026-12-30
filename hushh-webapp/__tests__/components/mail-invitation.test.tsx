import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { MailInvitation } from "@/components/gmail/mail-invitation";
import { useMailInvitations } from "@/components/gmail/use-mail-invitations";
import type { InboxItem } from "@/lib/mail/mail-inbox-list";
import { CacheService } from "@/lib/services/cache-service";

const seen = vi.hoisted(() => ({ read: vi.fn(), accounts: vi.fn(), send: vi.fn(), failed: vi.fn(), private: true }));
vi.mock("@/lib/calendar/calendar-invitation-reads", () => ({ readInvitations: seen.read }));
vi.mock("@/lib/services/private-google-connections", () => ({ privateGoogleAccounts: seen.accounts }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: seen.send } }));
vi.mock("@/lib/mail/private-mail-session", () => ({ usePrivateMailSession: () => ({ private: seen.private, owner: "owner-1" }) }));
vi.mock("@/components/gmail/mail-undo", async (original) => ({ ...await original<typeof import("@/components/gmail/mail-undo")>(), failedNotice: seen.failed }));

const hex = (text: string) => text.repeat(64).slice(0, 64);
const box = { account: "work", connection: "grant", address: "Neha@example.test" };
const email = (invitation: string | undefined, subject: string): InboxItem => ({
  box, source: `ms1.${subject.padEnd(20, "0")}`, thread_ref: subject, subject, sender: "Priya", preview: "Invitation", received_at: null,
  unread: true, starred: false, has_attachment: true, message_count: 1, ...(invitation ? { invitation } : {}),
});
const event = (ref: string, over: object = {}) => ({
  id: hex("1"), calendar_id: "", mail_ref: hex(ref), review_ref: hex(ref), review_revision: hex("2"), can_respond: true,
  response_status: "needsAction", conflicts: [], ...over,
});
const row = (ref: string) => ({ ref: hex(ref), revision: hex("2"), proof: hex("3") });
let clock = 0;
/** What the agent says about the calendar. Each read is signed anew. */
const calendar = (events: object[], over: object = {}) => {
  const card = `${Math.floor(Date.now() / 1000)}.${String(clock++).padStart(24, "a")}`;
  return {
    events, complete: true, start_at: "2026-12-28T00:00:00Z", end_at: "2027-02-26T00:00:00Z", account_email: "neha@example.test",
    review: { chat: "calendar-invitations", card, total: 1, rows: ["a", "b"].map(row) }, ...over,
  };
};
const answered = (status: string, over: object = {}) => async (_path: string, init: RequestInit) => {
  const { items } = JSON.parse(init.body as string) as { items: { ref: string; response: string; scope: string; attempt: number }[] };
  return new Response(JSON.stringify({ results: items.map(({ ref, response, scope, attempt }) => ({ ref, response, scope, attempt, status, undo_until: Date.now() / 1000 + 1800, ...over })) }));
};
const sent = () => seen.send.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string).items[0]);

function List({ items, compact }: { items: readonly InboxItem[]; compact?: boolean }) {
  const { of, act: onAct } = useMailInvitations(items);
  return <>{items.map((item) => <div key={item.source} data-testid={item.subject}>
    <MailInvitation invitation={of(item)} subject={item.subject} compact={compact} onAct={(wants) => void onAct(item, wants)} />
  </div>)}</>;
}
const button = (name: string) => screen.findByRole("button", { name });

beforeEach(() => {
  seen.private = true;
  CacheService.getInstance().clear();
  seen.accounts.mockResolvedValue([{ accountId: "c".repeat(32), isDefault: true, credentialId: "k", email: "neha@example.test", capabilities: { read: true, manage: true } }]);
  seen.read.mockImplementation(async () => calendar([event("a"), event("b", { recurring_event_id: hex("9"), series_available: true })]));
  seen.send.mockImplementation(answered("accepted"));
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("reads the calendar once for every invitation of a mailbox, and not at all without one", async () => {
  const { rerender } = render(<List items={[email(undefined, "Lunch")]} />);
  await act(async () => undefined);
  expect(seen.accounts).not.toHaveBeenCalled();
  rerender(<List items={[email(hex("a"), "Review"), email(hex("b"), "Standup"), email(hex("a"), "Again")]} />);
  await button("Accept Review");
  expect(screen.getByRole("button", { name: "Decline Standup" })).toBeEnabled();
  expect(seen.read).toHaveBeenCalledTimes(1);
});

it("accepts with one tap, sends once and ignores legacy Undo deadlines", async () => {
  let land = () => undefined as void;
  seen.send.mockImplementationOnce(async (path: string, init: RequestInit) => { await new Promise<void>((done) => { land = done; }); return answered("accepted")(path, init); });
  render(<List items={[email(hex("a"), "Review")]} />);
  const accept = await button("Accept Review");
  // Two taps before the row has changed are one answer.
  act(() => { accept.click(); accept.click(); });
  expect(screen.getByRole("status")).toHaveTextContent("You accepted");
  expect(screen.queryByRole("button", { name: /Undo/ })).toBeNull();
  await act(async () => land());
  expect(sent()).toEqual([expect.objectContaining({ ref: hex("a"), response: "accepted", scope: "instance", attempt: 0, acknowledge_conflicts: false })]);

  expect(screen.getByRole("group")).not.toHaveAttribute("aria-busy");
  expect(screen.queryByRole("button")).toBeNull();
  expect(seen.read).toHaveBeenCalledTimes(1);
});

it("only offers Accept and Decline on a signed Maybe and keeps a stale Maybe read-only", async () => {
  seen.read.mockImplementation(async () => calendar([
    event("a", { response_status: "tentative" }),
    event("b", { response_status: "tentative", review_revision: hex("7") }),
  ]));
  seen.send.mockImplementationOnce(answered("declined"));
  render(<List items={[email(hex("a"), "Review"), email(hex("b"), "Standup")]} />);
  expect(await button("Accept Review")).toBeEnabled();
  expect(screen.getAllByText("You said maybe")).toHaveLength(2);
  expect(screen.getAllByRole("button")).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "Decline Review" }));
  await waitFor(() => expect(screen.getByRole("group", { name: "Invitation: Review" })).not.toHaveAttribute("aria-busy"));
  expect(screen.getByText("You declined")).toBeVisible();
  expect(screen.queryByRole("button")).toBeNull();
  expect(sent()).toEqual([expect.objectContaining({ ref: hex("a"), response: "declined", attempt: 0 })]);
});

it("answers a series as a whole, and says what a meeting overlaps before it is accepted", async () => {
  seen.read.mockImplementation(async () => calendar([event("b", { recurring_event_id: hex("9"), series_available: true, conflicts: [{ title: "Sync" }], conflict_summary: "Overlaps Sync" })]));
  render(<List items={[email(hex("b"), "Standup")]} />);
  await button("Accept Standup");
  expect(screen.getByText("Overlaps Sync")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Accept Standup" }));
  await waitFor(() => expect(screen.getByRole("group")).not.toHaveAttribute("aria-busy"));
  expect(screen.queryByRole("button")).toBeNull();
  expect(sent()[0]).toMatchObject({ scope: "series", acknowledge_conflicts: true });
});

it("finds the signed Maybe series behind an unanswered exception and repeated weekly dates", async () => {
  const series = { mail_ref: hex("a"), recurring_event_id: hex("9") };
  const maybe = { ...series, response_status: "tentative", series_available: true,
    conflicts: [{ title: "Sync" }], conflict_summary: "Overlaps Sync" };
  seen.read.mockImplementation(async () => calendar([
    event("a", { ...series, series_available: false }),
    event("b", { ...maybe, id: hex("4") }),
    event("b", { ...maybe, id: hex("5") }),
  ]));
  render(<List compact items={[email(hex("a"), "Standup")]} />);
  const accept = await button("Accept Standup");
  expect(screen.getByText("Time conflict")).toHaveAttribute("title", "You said maybe · Overlaps Sync");
  fireEvent.click(accept);
  await waitFor(() => expect(screen.getByRole("group")).not.toHaveAttribute("aria-busy"));
  expect(sent()).toEqual([expect.objectContaining({
    ref: hex("b"), scope: "series", response: "accepted", acknowledge_conflicts: true,
  })]);
});

it("keeps distinct signed series matches read-only", async () => {
  const maybe = { mail_ref: hex("a"), response_status: "tentative", series_available: true };
  seen.read.mockImplementation(async () => calendar([
    event("a", { ...maybe, recurring_event_id: hex("8") }),
    event("b", { ...maybe, recurring_event_id: hex("9") }),
  ]));
  render(<List items={[email(hex("a"), "Standup")]} />);
  expect(await screen.findByText("You said maybe")).toBeVisible();
  expect(screen.queryByRole("button")).toBeNull();
  expect(seen.send).not.toHaveBeenCalled();
});

it("never turns an occurrence-only Maybe into a whole-series reply", async () => {
  seen.read.mockImplementation(async () => calendar([
    event("a", { recurring_event_id: hex("9"), series_available: false, response_status: "tentative" }),
  ]));
  render(<List items={[email(hex("a"), "Exception")]} />);
  expect(await screen.findByText("You said maybe")).toBeVisible();
  expect(screen.queryByRole("button")).toBeNull();
  expect(seen.send).not.toHaveBeenCalled();
});

it.each([["changed", /changed/], ["failed", /wasn’t saved/], ["unknown", /didn’t confirm/]])("puts the row back to what the calendar has when the answer is %s", async (status, said) => {
  seen.send.mockImplementation(answered(status));
  render(<List items={[email(hex("a"), "Review")]} />);
  fireEvent.click(await button("Decline Review"));
  await waitFor(() => expect(screen.getByRole("button", { name: "Decline Review" })).toBeEnabled());
  expect(seen.failed).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(said));
  expect(seen.read).toHaveBeenCalledTimes(2);
});

it("signs an old list again before it answers, and stops when the invitation is no longer what was shown", async () => {
  const old = `${Math.floor(Date.now() / 1000) - 26 * 60}.${"a".repeat(24)}`;
  seen.read.mockImplementationOnce(async () => calendar([event("a")], { review: { chat: "calendar-invitations", card: old, total: 1, rows: [row("a")] } }));
  render(<List items={[email(hex("a"), "Review")]} />);
  fireEvent.click(await button("Accept Review"));
  await waitFor(() => expect(screen.getByRole("group")).not.toHaveAttribute("aria-busy"));
  expect(screen.getByText("You accepted")).toBeVisible();
  expect(JSON.parse((seen.send.mock.calls[0]![1] as RequestInit).body as string).card).not.toBe(old);
  cleanup();

  seen.send.mockClear();
  CacheService.getInstance().clear();
  seen.read.mockImplementationOnce(async () => calendar([event("a")], { review: { chat: "calendar-invitations", card: old, total: 1, rows: [row("a")] } }));
  seen.read.mockImplementationOnce(async () => calendar([event("a", { review_revision: hex("7"), conflicts: [{}], conflict_summary: "Overlaps Sync" })], { review: { chat: "calendar-invitations", card: `${Math.floor(Date.now() / 1000)}.${"b".repeat(24)}`, total: 1, rows: [{ ...row("a"), revision: hex("7") }] } }));
  render(<List items={[email(hex("a"), "Review")]} />);
  fireEvent.click(await button("Accept Review"));
  expect(await screen.findByText("Overlaps Sync")).toBeVisible();
  expect(seen.send).not.toHaveBeenCalled();
});

it("shows an answer given elsewhere, and pauses Accept while a calendar could not be checked", async () => {
  seen.read.mockImplementation(async () => calendar([event("a", { response_status: "declined" }), event("b")], { complete: false }));
  render(<List items={[email(hex("a"), "Review"), email(hex("b"), "Standup")]} />);
  expect(await button("Accept Standup")).toBeDisabled();
  expect(screen.getByRole("button", { name: "Decline Standup" })).toBeEnabled();
  expect(screen.getByText("Some calendars couldn’t be checked")).toBeVisible();
  expect(screen.getByText("You declined")).toBeVisible();
  expect(screen.queryByRole("button", { name: /Undo/ })).toBeNull();
});

it.each([
  ["the calendar does not have it", () => seen.read.mockImplementation(async () => calendar([event("c")]))],
  ["the calendar cannot be read", () => seen.read.mockRejectedValue(new Error("down"))],
  ["only another mailbox has a calendar", () => {
    seen.accounts.mockResolvedValue([{ accountId: "d".repeat(32), isDefault: true, credentialId: "k", email: "someone@else.test", capabilities: { read: true, manage: true } }]);
    seen.read.mockImplementation(async () => calendar([event("a")], { account_email: "someone@else.test" }));
  }],
  ["its series could not be read", () => seen.read.mockImplementation(async () => calendar([event("a", { recurring_event_id: hex("9"), series_available: false })]))],
  ["the agent did not sign it", () => seen.read.mockImplementation(async () => calendar([event("a")], { review: null }))],
])("offers nothing when %s", async (_, given) => {
  given();
  render(<List items={[email(hex("a"), "Review")]} />);
  await waitFor(() => expect(screen.getByTestId("Review")).toBeEmptyDOMElement());
});

it("never asks for a shared owner", async () => {
  seen.private = false;
  render(<List items={[email(hex("a"), "Review")]} />);
  await act(async () => undefined);
  expect(screen.getByTestId("Review")).toBeEmptyDOMElement();
  expect(seen.accounts).not.toHaveBeenCalled();
});
