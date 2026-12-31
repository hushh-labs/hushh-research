import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  privateOwner: false,
  reviewRsvp: vi.fn(), confirmRsvp: vi.fn(), executeProposal: vi.fn(), reviewBoardBooking: vi.fn(),
  prepare: vi.fn(), send: vi.fn(), sendStatus: vi.fn(), podRequest: vi.fn(), mailAccounts: vi.fn(), mailbox: vi.fn(),
  unlocked: true, userId: "owner" as string | null,
}));

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: mocks.userId }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ isVaultUnlocked: mocks.unlocked }) }));

vi.mock("@/lib/one/connector-custody", () => ({ ownerUsesPrivateConnectorCustody: async () => mocks.privateOwner }));
vi.mock("@/lib/calendar/calendar-board-booking", () => ({ reviewBoardBooking: mocks.reviewBoardBooking }));
vi.mock("@/lib/services/google-calendar-service", () => ({
  GoogleCalendarService: { reviewRsvp: mocks.reviewRsvp, confirmRsvp: mocks.confirmRsvp, executeProposal: mocks.executeProposal },
}));
vi.mock("@/lib/services/email-delivery-service", () => ({
  EmailDeliveryError: class EmailDeliveryError extends Error {
    constructor(message: string, readonly status: number, readonly code: string | null = null) { super(message); }
  },
  EmailDeliveryService: { prepare: mocks.prepare, send: mocks.send, sendStatus: mocks.sendStatus },
}));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: mocks.podRequest } }));
vi.mock("@/lib/services/private-google-connections", () => ({ privateMailAccounts: mocks.mailAccounts }));
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: { account: mocks.mailbox } }));

import { EmailDeliveryError } from "@/lib/services/email-delivery-service";
import { CalendarMeetingReply } from "@/components/calendar/calendar-meeting-reply";
import { CalendarOverlapCard, overlapClusters } from "@/components/calendar/calendar-overlap-cards";
import { CalendarReminderHost } from "@/components/calendar/calendar-reminder-host";
import { isChangeConfirmed, recordConfirmedChange } from "@/lib/calendar/calendar-confirmed-changes";
import { dedupeOccurrences } from "@/lib/calendar/calendar-schedule-model";
import { noteState, removeMeeting, type MeetingTarget } from "@/lib/calendar/calendar-meeting-reply";
import { attendPlan, isAttendingAll, setAttendingAll } from "@/lib/calendar/calendar-attend-both";
import { meetingCopies, removalsFor } from "@/lib/calendar/calendar-removal";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { dismissReminder, dueReminder, forgetKeptReminderChoices, forgetMeeting, forgetReminders, rememberMeetings, reminderChoice, setReminderChoice } from "@/lib/calendar/calendar-reminders";
import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";

const event = (id: string, title: string, start: string, end: string, over: Partial<CalendarEventSummary> = {}): CalendarEventSummary => ({
  id, title, account_id: "work", account_email: "me@example.com", calendar_id: "primary",
  start: { dateTime: start }, end: { dateTime: end }, ...over,
} as CalendarEventSummary);

const target = (meeting: CalendarEventSummary): MeetingTarget => ({
  userId: "owner", accountId: "work", accountEmail: "me@example.com", event: meeting, date: "2026-12-28", zone: "UTC",
  getIdToken: async () => "id-token", getVaultOwnerToken: () => "vault-token",
});

let invite = event("invite", "Design review", "2026-12-28T10:00:00Z", "2026-12-28T11:00:00Z");
let run = 0;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.privateOwner = false;
  // Each test answers a different meeting: a sent note is remembered for the life of the tab.
  invite = event(`invite-${run += 1}`, "Design review", "2026-12-28T10:00:00Z", "2026-12-28T11:00:00Z");
  mocks.reviewRsvp.mockImplementation(async () => ({ review_id: "r", review_token: "t" }));
  mocks.confirmRsvp.mockImplementation(async () => ({ calendar: mocks.reviewRsvp.mock.calls.at(-1)![0].responseStatus }));
  mocks.prepare.mockResolvedValue({ actionId: "action", senderToken: "sender" });
  mocks.send.mockResolvedValue({ outcomeUnknown: false });
  mocks.unlocked = true;
  mocks.userId = "owner";
});
afterEach(cleanup);

const reply = (props: Partial<Parameters<typeof CalendarMeetingReply>[0]> = {}) =>
  <CalendarMeetingReply target={target(invite)} organizerEmail="boss@example.com" current={null} disabled={false} onAnswered={vi.fn()} {...props} />;

describe("Yes, No or Maybe", () => {
  const send = () => fireEvent.click(screen.getByRole("button", { name: "Send" }));
  const pick = (name: string) => fireEvent.click(screen.getByRole("radio", { name }));

  it("changes nothing until Send, then saves the answer once and sends the note once", async () => {
    const onAnswered = vi.fn();
    render(reply({ onAnswered }));
    pick("No");
    pick("Yes");
    expect(screen.getByRole("radio", { name: "Yes" })).toHaveAttribute("aria-checked", "true");
    for (const option of screen.getAllByRole("radio")) expect(option).toBeEnabled();
    expect(screen.getByText("To: boss@example.com")).toBeInTheDocument();
    expect(mocks.reviewRsvp).not.toHaveBeenCalled();
    expect(onAnswered).not.toHaveBeenCalled();

    const button = screen.getByRole("button", { name: "Send" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(await screen.findByText("Sent")).toBeInTheDocument();
    expect(onAnswered).toHaveBeenCalledExactlyOnceWith("accepted");
    expect(mocks.reviewRsvp).toHaveBeenCalledWith(expect.objectContaining({ responseStatus: "accepted", allowChange: false, accountId: "work" }));
    expect(mocks.confirmRsvp).toHaveBeenCalledOnce();
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.confirmRsvp.mock.invocationCallOrder[0]!).toBeLessThan(mocks.send.mock.invocationCallOrder[0]!);
    expect(mocks.prepare).toHaveBeenCalledWith(expect.objectContaining({
      idempotencyKey: expect.stringMatching(/^calendar-reply-[0-9a-f]{48}$/),
      draft: expect.objectContaining({ to: "boss@example.com", subject: "Accepted: Design review", body: "Yes, I'll be there. See you then." }),
    }));
    for (const option of screen.getAllByRole("radio")) expect(option).toBeDisabled();
  });

  it.each([[null, null], ["tentative", "Maybe"]] as const)("puts the saved answer (%s) back on Not now and tells nobody", async (current, label) => {
    const onAnswered = vi.fn();
    render(reply({ current, onAnswered }));
    pick("Yes");
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(screen.queryByRole("textbox", { name: "Note to the organiser" })).toBeNull();
    const checked = screen.queryAllByRole("radio", { checked: true }).map(option => option.textContent);
    expect(checked).toEqual(label ? [label] : []);
    expect(screen.getByRole("radio", { name: "No" })).toBeEnabled();
    await act(async () => {});
    expect(mocks.reviewRsvp).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(onAnswered).not.toHaveBeenCalled();
  });

  it.each([["Yes", "accepted"], ["No", "declined"]] as const)("allows Maybe then %s, and is final after that, even reopened", async (label, final) => {
    const onAnswered = vi.fn();
    const view = render(reply({ onAnswered }));
    pick("Maybe");
    send();
    await screen.findByText("Sent");
    expect(screen.getByRole("radio", { name: "Maybe" })).toBeDisabled();
    pick(label);
    send();
    await waitFor(() => expect(onAnswered).toHaveBeenLastCalledWith(final));
    await screen.findByText("Sent");
    for (const option of screen.getAllByRole("radio")) expect(option).toBeDisabled();
    view.unmount();
    render(reply({ current: final }));
    for (const option of screen.getAllByRole("radio")) expect(option).toBeDisabled();
    expect(mocks.confirmRsvp).toHaveBeenCalledTimes(2);
    expect(mocks.executeProposal).not.toHaveBeenCalled();
  });

  describe("on a repeating meeting", () => {
    const weekly = () => ({ target: target({ ...invite, recurring_event_id: "weekly", series_reply: true }) });

    it.each([
      ["shared", "This and following", "following", { scope: "following", saved: 12, failed: 0, through: "2027-03-15" }, "Yes saved for 12 dates, up to Mar 15, 2027."],
      ["shared", "All events", "series", { scope: "series", settled: true }, "Yes saved for all events."],
      ["private", "This and following", "following", { scope: "following", saved: 10, failed: 2, through: "2027-03-01" }, "Yes saved for 10 dates. 2 dates couldn't be saved."],
      ["private", "All events", "series", { scope: "series", settled: true }, "Yes saved for all events."],
    ] as const)("sends the %s owner's choice of %s only on Send and says what was saved", async (owner, label, scope, series, words) => {
      mocks.privateOwner = owner === "private";
      mocks.confirmRsvp.mockResolvedValue({ calendar: "accepted", series });
      mocks.podRequest.mockResolvedValue(new Response(JSON.stringify({ calendar: "accepted", series })));
      render(reply({ ...weekly(), organizerEmail: null }));
      expect(screen.queryByRole("radio", { name: "All events" })).toBeNull();
      pick("Yes");
      expect(screen.getByRole("radio", { name: "This event" })).toBeChecked();
      pick(label);
      expect(mocks.reviewRsvp).not.toHaveBeenCalled();
      expect(mocks.podRequest).not.toHaveBeenCalled();
      send();
      expect(await screen.findByText(words)).toBeInTheDocument();
      if (owner === "private") expect(JSON.parse(mocks.podRequest.mock.calls[0]![1].body)).toMatchObject({ scope, response_status: "accepted" });
      else expect(mocks.reviewRsvp).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ scope }));
      expect(screen.queryByRole("radio", { name: "All events" })).toBeNull();
      expect(screen.getByRole("radio", { name: "No" })).toBeDisabled();
    });

    it("needs only Yes and Send for one date, and Not now changes nothing", async () => {
      mocks.privateOwner = true;
      mocks.podRequest.mockResolvedValue(new Response(JSON.stringify({ calendar: "accepted" })));
      render(reply({ ...weekly(), organizerEmail: null }));
      pick("Yes");
      pick("All events");
      fireEvent.click(screen.getByRole("button", { name: "Not now" }));
      expect(mocks.podRequest).not.toHaveBeenCalled();
      pick("Yes");
      expect(screen.getByRole("radio", { name: "This event" })).toBeChecked();
      send();
      await waitFor(() => expect(mocks.podRequest).toHaveBeenCalledOnce());
      // An agent that has not been updated refuses a field it does not know, so one date never sends it.
      expect(JSON.parse(mocks.podRequest.mock.calls[0]![1].body)).not.toHaveProperty("scope");
    });

    it("drops an All events pick when one date turns out to be answered, and sends no write and no note", async () => {
      const view = render(reply(weekly()));
      pick("Yes");
      pick("All events");
      view.rerender(reply({ ...weekly(), current: "accepted" }));
      expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
      expect(screen.getByRole("alert")).toHaveTextContent("Calendar already has your reply: Yes. Nothing was sent.");
      await act(async () => {});
      expect(mocks.reviewRsvp).not.toHaveBeenCalled();
      expect(mocks.prepare).not.toHaveBeenCalled();
    });

    it("saves nothing and sends no note when the chosen date could not be confirmed after All events", async () => {
      const said = "All events was saved, but this date couldn't be confirmed. Check your calendar.";
      mocks.confirmRsvp.mockResolvedValue({ calendar: "unknown", calendar_error: said, series: { scope: "series", settled: false } });
      const answered = vi.fn();
      render(reply({ ...weekly(), onAnswered: answered }));
      pick("Yes");
      pick("All events");
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(said);
      expect(answered).not.toHaveBeenCalled();
      expect(mocks.prepare).not.toHaveBeenCalled();
    });

    it("does not ask on a server that answers one date only", () => {
      render(reply({ target: target({ ...invite, recurring_event_id: "weekly" }) }));
      pick("Yes");
      expect(screen.queryByRole("radio", { name: "This event" })).toBeNull();
    });
  });

  it.each(["accepted", "declined"] as const)("drops a pick when the guest list says %s, and sends nothing", async final => {
    const view = render(reply());
    pick("Yes");
    view.rerender(reply({ current: final }));
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(`Calendar already has your reply: ${final === "accepted" ? "Yes" : "No"}. Nothing was sent.`);
    expect(screen.getByRole("radio", { checked: true })).toHaveTextContent(final === "accepted" ? "Yes" : "No");
    await act(async () => {});
    expect(mocks.reviewRsvp).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();
  });

  it("stops before the write when the answer arrives while Send is starting", async () => {
    let signIn!: (token: string) => void;
    const waiting = { ...target(invite), getIdToken: () => new Promise<string>(resolve => { signIn = resolve; }) };
    const view = render(reply({ target: waiting, organizerEmail: null }));
    pick("Yes");
    send();
    await waitFor(() => expect(signIn).toBeTypeOf("function"));
    view.rerender(reply({ target: waiting, organizerEmail: null, current: "declined" }));
    await act(async () => { signIn("id-token"); });
    expect(await screen.findByRole("alert")).toHaveTextContent("Calendar already has your reply: No.");
    expect(mocks.reviewRsvp).not.toHaveBeenCalled();
    expect(mocks.confirmRsvp).not.toHaveBeenCalled();
  });

  it.each([true, false])("sends no Yes when a No arrives while the connection is still opening (private agent: %s)", async privateOwner => {
    mocks.privateOwner = privateOwner;
    // The transport asks its guard in the same step that sends, after a wait of its own.
    let open!: () => void;
    const dispatched = vi.fn();
    const transport = async (stillReady?: () => boolean) => {
      await new Promise<void>(resolve => { open = resolve; });
      if (stillReady?.() === false) throw new DOMException("The effect session changed.", "AbortError");
      dispatched();
      return { ok: true, json: async () => ({ calendar: "accepted" }), calendar: "accepted" };
    };
    mocks.podRequest.mockImplementation((...args: unknown[]) => transport(args[5] as () => boolean));
    mocks.confirmRsvp.mockImplementation(({ isEffectCurrent }: { isEffectCurrent: () => boolean }) => transport(isEffectCurrent));
    const onAnswered = vi.fn();
    const view = render(reply({ organizerEmail: null, onAnswered }));
    pick("Yes");
    send();
    await waitFor(() => expect(open).toBeTypeOf("function"));
    view.rerender(reply({ organizerEmail: null, onAnswered, current: "declined" }));
    await act(async () => { open(); });
    expect(await screen.findByRole("alert")).toHaveTextContent("Calendar already has your reply: No.");
    expect(dispatched).not.toHaveBeenCalled();
    expect(onAnswered).not.toHaveBeenCalled();
    mocks.podRequest.mockReset();
  });

  it("sends the answer alone when the note is empty or the owner is the organiser", async () => {
    const onAnswered = vi.fn();
    const view = render(reply({ onAnswered }));
    pick("No");
    fireEvent.change(screen.getByRole("textbox", { name: "Note to the organiser" }), { target: { value: " " } });
    send();
    await waitFor(() => expect(onAnswered).toHaveBeenCalledWith("declined"));
    view.unmount();
    render(reply({ organizerEmail: "ME@example.com", onAnswered }));
    pick("Maybe");
    expect(screen.queryByRole("textbox", { name: "Note to the organiser" })).toBeNull();
    send();
    await waitFor(() => expect(onAnswered).toHaveBeenCalledWith("tentative"));
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("sends no note when Calendar refuses the answer, and lets the owner try again", async () => {
    mocks.confirmRsvp.mockRejectedValueOnce(new Error("Calendar refused that."));
    const onAnswered = vi.fn();
    render(reply({ current: "tentative", onAnswered }));
    pick("No");
    send();
    expect(await screen.findByRole("alert")).toHaveTextContent("Calendar refused that.");
    expect(mocks.send).not.toHaveBeenCalled();
    expect(onAnswered).not.toHaveBeenCalled();
    send();
    expect(await screen.findByText("Sent")).toBeInTheDocument();
    expect(onAnswered).toHaveBeenCalledExactlyOnceWith("declined");
  });

  it("answers through the private agent and sends from the mailbox of the invited account", async () => {
    mocks.privateOwner = true;
    mocks.podRequest.mockResolvedValue({ ok: true, json: async () => ({ calendar: "tentative" }) });
    mocks.mailAccounts.mockResolvedValue([
      { status: "connected", capabilities: { manage: true }, email: "other@example.com", accountId: "a", credentialId: "c1" },
      { status: "connected", capabilities: { manage: true }, email: "me@example.com", accountId: "b", credentialId: "c2" },
    ]);
    mocks.mailbox.mockResolvedValue({ account: "b", connection: "c2", address: "me@example.com" });
    render(reply());
    fireEvent.click(screen.getByRole("radio", { name: "Maybe" }));
    expect(mocks.podRequest).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocks.podRequest).toHaveBeenCalledWith("actions/calendar/meeting-response", expect.anything(), false, undefined, undefined, expect.any(Function)));
    expect(JSON.parse(mocks.podRequest.mock.calls[0]![1].body)).toEqual({ account_id: "work", time_zone: "UTC", event_ref: invite.id, date: "2026-12-28", response_status: "tentative" });
    expect(await screen.findByText("Sent")).toBeInTheDocument();
    expect(mocks.mailbox).toHaveBeenCalledWith("b", "c2", expect.anything());
    expect(mocks.prepare).toHaveBeenCalledWith(expect.objectContaining({ draft: expect.objectContaining({ proposalId: expect.stringMatching(/^gmod_/) }) }));
  });

  it("sends nothing when the connected Gmail is not the address that was invited", async () => {
    mocks.prepare.mockResolvedValue({ actionId: "action", senderToken: "sender", senderLabel: "other@example.com" });
    render(reply());
    fireEvent.click(screen.getByRole("radio", { name: "Yes" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Gmail here is other@example.com.");
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("never calls an unconfirmed send Sent, and locks the answers while one is on its way", async () => {
    let finish!: (value: unknown) => void;
    mocks.send.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    render(reply());
    fireEvent.click(screen.getByRole("radio", { name: "Yes" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(screen.getByRole("radio", { name: "No" })).toBeDisabled();
    await act(async () => { finish({ outcomeUnknown: true }); });
    expect(screen.getByRole("status")).toHaveTextContent("Not confirmed. Check Sent Mail.");
    expect(screen.queryByText("Sent")).toBeNull();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
  });

  it.each([
    ["an unknown outcome", () => new EmailDeliveryError("Check Sent Mail.", 502, "EMAIL_ACTION_OUTCOME_UNKNOWN")],
    ["a dropped connection", () => new TypeError("Failed to fetch")],
  ])("offers no second Send after %s, even when the meeting is reopened", async (_name, failure) => {
    mocks.send.mockRejectedValue(failure());
    mocks.sendStatus.mockResolvedValue({ actionId: "action", state: "outcome_unknown" });
    const view = render(reply());
    fireEvent.click(screen.getByRole("radio", { name: "Yes" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Not confirmed. Check Sent Mail.")).toBeInTheDocument();
    view.unmount();

    render(reply());
    fireEvent.click(screen.getByRole("radio", { name: "Yes" }));
    expect(await screen.findByText("Not confirmed. Check Sent Mail.")).toBeInTheDocument();
    // Send still saves the answer here, and never puts a second copy of the note on its way.
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Send" })).toBeNull());
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.sendStatus).toHaveBeenLastCalledWith(expect.objectContaining({ actionId: "action" }));
  });

  it("offers Send again once the server says the mail never went out", async () => {
    mocks.send.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    mocks.sendStatus.mockResolvedValue({ actionId: "action", state: "failed" });
    render(reply());
    fireEvent.click(screen.getByRole("radio", { name: "Yes" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocks.sendStatus).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText("Sending")).toBeNull());
    await expect(noteState("owner", invite.id!, "accepted")).resolves.toBeNull();
  });

  it("keeps the answer and offers to connect Gmail when there is no mailbox for that account", async () => {
    mocks.privateOwner = true;
    mocks.podRequest.mockResolvedValue({ ok: true, json: async () => ({ calendar: "accepted" }) });
    mocks.mailAccounts.mockResolvedValue([]);
    const onConnectMail = vi.fn(async () => {});
    render(reply({ onConnectMail }));
    fireEvent.click(screen.getByRole("radio", { name: "Yes" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
    expect(onConnectMail).toHaveBeenCalledOnce();
    expect(screen.getByRole("status")).toHaveTextContent("Yes is saved. Connect Gmail to send your note.");
    // Trying again sends only the note.
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocks.mailAccounts).toHaveBeenCalledTimes(2));
    expect(mocks.podRequest).toHaveBeenCalledOnce();
    expect(screen.getByRole("radio", { name: "Yes" })).toHaveAttribute("aria-checked", "true");
    expect(mocks.send).not.toHaveBeenCalled();
  });
});

describe("overlaps", () => {
  const first = event("a", "Planning", "2026-12-28T10:00:00Z", "2026-12-28T11:00:00Z");
  const second = event("b", "Client call", "2026-12-28T10:30:00Z", "2026-12-28T11:30:00Z");
  const third = event("c", "Stand-up", "2026-12-28T14:00:00Z", "2026-12-28T14:30:00Z");
  const fourth = event("d", "Hiring", "2026-12-28T14:15:00Z", "2026-12-28T15:00:00Z");

  const goes = (item: CalendarEventSummary, action = "decline") => ({ event: item, accountEmail: "me@example.com", action });

  it("makes one group per clash", () => {
    expect(overlapClusters([first, second, third, fourth]).map(group => group.map(item => item.id))).toEqual([["a", "b"], ["c", "d"]]);
  });

  it("asks before declining someone else's meeting, naming it, and Go back declines nothing", async () => {
    const onKeep = vi.fn(async () => {});
    render(<CalendarOverlapCard userId="owner" now={0} events={[first, second]} zone="UTC" disabled={false} onKeep={onKeep} />);
    fireEvent.click(screen.getByRole("button", { name: "Keep only this: Planning" }));
    expect(screen.getByRole("alertdialog", { name: "Keep only Planning?" })).toHaveTextContent("Client call will be declined on me@example.com.");
    expect(onKeep).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Go back" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onKeep).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Keep only this: Planning" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Keep only this" })); });
    expect(onKeep).toHaveBeenCalledExactlyOnceWith(first, [goes(second)], expect.any(Function));
  });

  it("asks before cancelling the owner's own meeting, and Go back changes nothing", async () => {
    const hosted = { ...second, can_manage: true };
    const onKeep = vi.fn(async () => {});
    render(<CalendarOverlapCard userId="owner" now={0} events={[first, hosted]} zone="UTC" disabled={false} onKeep={onKeep} />);
    fireEvent.click(screen.getByRole("button", { name: "Keep only this: Planning" }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Client call will be cancelled on me@example.com. Google will email any guests.");
    fireEvent.click(screen.getByRole("button", { name: "Go back" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onKeep).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Keep only this: Planning" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Keep only this" })); });
    expect(onKeep).toHaveBeenCalledExactlyOnceWith(first, [goes(hosted, "cancel")], expect.any(Function));
  });

  it("asks before declining a guest meeting in favour of the owner's own", async () => {
    const hosted = { ...first, can_manage: true };
    const onKeep = vi.fn(async () => {});
    render(<CalendarOverlapCard userId="owner" now={0} events={[hosted, second]} zone="UTC" disabled={false} onKeep={onKeep} />);
    fireEvent.click(screen.getByRole("button", { name: "Keep only this: Planning" }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Client call will be declined on me@example.com.");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Keep only this" })); });
    expect(onKeep).toHaveBeenCalledExactlyOnceWith(hosted, [goes(second)], expect.any(Function));
  });

  it("names every meeting it will change, and survives a re-read while asking", async () => {
    const trio = () => [{ ...first }, { ...second, can_manage: true },
      event("e", "Hiring", "2026-12-28T10:45:00Z", "2026-12-28T11:15:00Z")] as const;
    const onKeep = vi.fn(async () => {});
    const view = render(<CalendarOverlapCard userId="owner" now={0} events={[...trio()]} zone="UTC" disabled={false} onKeep={onKeep} />);
    fireEvent.click(screen.getByRole("button", { name: "Keep only this: Planning" }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Client call will be cancelled on me@example.com.");
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Hiring will be declined on me@example.com.");

    const [kept, mine, theirs] = trio();
    view.rerender(<CalendarOverlapCard userId="owner" now={0} events={[kept, mine, theirs]} zone="UTC" disabled={false} onKeep={onKeep} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Keep only this" })); });
    expect(onKeep).toHaveBeenCalledExactlyOnceWith(kept, [goes(mine, "cancel"), goes(theirs)], expect.any(Function));
  });

  it("names every account, and shows a changed list again before anything is declined", async () => {
    const shared = { ical_uid: "client", can_decline: true };
    const mine = { ...second, ...shared }, copy = { ...second, ...shared, account_id: "home", account_email: "home@example.com" };
    const onKeep = vi.fn(async () => {});
    const card = (copies: CalendarEventSummary[]) => <CalendarOverlapCard userId="owner" now={0} events={[first, mine]} zone="UTC" disabled={false}
      onKeep={onKeep} removalsOf={item => removalsFor(item, meetingCopies(copies))} />;
    const view = render(card([first, mine]));
    fireEvent.click(screen.getByRole("button", { name: "Keep only this: Planning" }));
    // A copy on another account appears while the question is open: the old yes must not cover it.
    view.rerender(card([first, mine, copy]));
    fireEvent.click(screen.getByRole("button", { name: "Keep only this" }));
    expect(onKeep).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("Your calendar changed. Check this again.");
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Client call will be declined on me@example.com and home@example.com.");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Keep only this" })); });
    expect(onKeep).toHaveBeenCalledExactlyOnceWith(first, [goes(mine), { event: copy, accountEmail: "home@example.com", action: "decline" }], expect.any(Function));
  });

  it("remembers and undoes a clash of any size whole", () => {
    // 60 meetings at once are 1,770 overlapping pairs.
    const crowd = Array.from({ length: 60 }, (_, index) => event(`crowd-${index}`, `Meeting ${index}`, "2026-12-28T10:00:00Z", "2026-12-28T11:00:00Z"));
    setAttendingAll("owner", [first, second], true, 0);
    setAttendingAll("owner", crowd, true, 0);
    expect(isAttendingAll("owner", crowd)).toBe(true);
    expect(isAttendingAll("owner", crowd.slice(5, 40))).toBe(true);
    expect(isAttendingAll("owner", [...crowd, first])).toBe(false);
    // Another owner in between makes the choice come back from the device, not from memory.
    expect(isAttendingAll("someone-else", crowd)).toBe(false);
    expect(isAttendingAll("owner", crowd)).toBe(true);
    setAttendingAll("owner", crowd, false, 0);
    expect(isAttendingAll("owner", crowd)).toBe(false);
    expect(isAttendingAll("owner", [first, second])).toBe(true);
    setAttendingAll("owner", [first, second], false, 0);
  });

  it("leaves a meeting alone when it only shares the card, not the time", async () => {
    const early = event("a", "Planning", "2026-12-28T09:00:00Z", "2026-12-28T10:00:00Z");
    const middle = event("b", "Client call", "2026-12-28T09:45:00Z", "2026-12-28T10:15:00Z");
    const late = event("c", "Hiring", "2026-12-28T10:00:00Z", "2026-12-28T11:00:00Z");
    const onKeep = vi.fn(async () => {});
    render(<CalendarOverlapCard userId="owner" now={0} events={[early, middle, late]} zone="UTC" disabled={false} onKeep={onKeep} removalsOf={item => item.id === "c" ? [] : removalsFor(item, meetingCopies([]))} />);
    fireEvent.click(screen.getByRole("button", { name: "Keep only this: Planning" }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Client call will be declined on me@example.com.");
    expect(screen.getByRole("alertdialog")).not.toHaveTextContent("Hiring");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Keep only this" })); });
    expect(onKeep).toHaveBeenCalledExactlyOnceWith(early, [goes(middle)], expect.any(Function));
  });

  it("offers Keep only this when the other meeting can be removed, and says why one is missing", () => {
    render(<CalendarOverlapCard userId="owner" now={0} events={[first, second]} zone="UTC" disabled={false} onKeep={vi.fn()} removalsOf={item => item.id === "a" ? removalsFor(item, meetingCopies([])) : []} />);
    const card = screen.getByRole("heading", { name: /2 meetings overlap/ }).closest("[data-calendar-clash]") as HTMLElement;
    expect(within(card).queryByRole("button", { name: "Keep only this: Planning" })).toBeNull();
    expect(within(card).getByRole("button", { name: "Keep only this: Client call" })).toBeInTheDocument();
    expect(card).toHaveTextContent("Client call can't be declined here.");
  });

  it("plans both meetings without touching Google, and remembers it for this owner only", () => {
    const onKeep = vi.fn(async () => {});
    const late = event("b", "Client call", "2026-12-28T10:45:00Z", "2026-12-28T11:30:00Z");
    const card = (userId: string, events = [first, late]) => <CalendarOverlapCard userId={userId} events={events} zone="UTC" now={0} disabled={false} onKeep={onKeep} />;
    const { unmount } = render(card("owner"));
    expect(screen.getByText("Leave Planning at 10:45 am, 15 min early, then join Client call.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Attend both" }));
    expect(screen.getByRole("status")).toHaveTextContent("Attending both");
    expect(screen.getByRole("button", { name: "Undo" })).toHaveFocus();
    expect(onKeep).not.toHaveBeenCalled();
    // Kept on this device as marks only, never a name or an address.
    expect(window.localStorage.getItem("one:calendar-attend-both:owner")).not.toMatch(/Planning|Client|example\.com/);
    unmount();

    // A moved meeting asks again, another owner never sees the choice, and the same clash stays settled.
    const moved = render(card("owner", [first, event("b", "Client call", "2026-12-28T10:30:00Z", "2026-12-28T11:30:00Z")]));
    expect(screen.getByRole("button", { name: "Attend both" })).toBeInTheDocument();
    moved.rerender(card("someone-else"));
    expect(screen.getByRole("button", { name: "Attend both" })).toBeInTheDocument();
    moved.rerender(card("owner"));
    expect(screen.getByRole("status")).toHaveTextContent("Attending both");
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.getByRole("button", { name: "Attend both" })).toHaveFocus();
    expect(window.localStorage.getItem("one:calendar-attend-both:owner")).toBeNull();
  });

  it("takes back only its own meetings when a larger choice is undone, also after a reload", async () => {
    const at = (id: string, from: string, to: string) => event(id, id, `2026-12-28T${from}:00Z`, `2026-12-28T${to}:00Z`);
    const early = [at("a", "09:00", "10:00"), at("b", "09:30", "10:30")];
    const late = [at("d", "11:30", "12:30"), at("e", "12:00", "13:00")];
    const bridge = at("c", "10:15", "11:45");
    setAttendingAll("owner", [...early, bridge, ...late], true, 0);
    setAttendingAll("owner", early, false, 0);
    expect(isAttendingAll("owner", early)).toBe(false);
    vi.resetModules();
    const reloaded = await import("@/lib/calendar/calendar-attend-both");
    expect(reloaded.isAttendingAll("owner", late)).toBe(true);
    expect(reloaded.isAttendingAll("owner", early)).toBe(false);
    setAttendingAll("owner", late, false, 0);
    expect(window.localStorage.getItem("one:calendar-attend-both:owner")).toBeNull();
  });

  it.each([
    ["a short one inside a long one", "10:15", "10:30", "Step out of Planning at 10:15 am for Client call, then go back at 10:30 am."],
    ["the same start", "10:00", "11:30", "Go to Planning first, then join Client call at 11:00 am, 1 hr late."],
    ["the same times", "10:00", "11:00", null],
  ])("plans %s", (_name, from, to, line) => {
    expect(attendPlan([first, event("b", "Client call", `2026-12-28T${from}:00Z`, `2026-12-28T${to}:00Z`)], "UTC", 0)).toBe(line);
  });

  it("cancels the owner's own meeting and declines someone else's", async () => {
    mocks.reviewBoardBooking.mockResolvedValue({ proposal_id: "p" });
    mocks.executeProposal.mockResolvedValue({ action: "cancel" });
    await expect(removeMeeting(target({ ...first, can_manage: true }), "Kept another meeting")).resolves.toBe("cancelled");
    expect(mocks.reviewBoardBooking).toHaveBeenCalledWith(expect.objectContaining({ change: expect.objectContaining({ kind: "cancel", id: "a" }) }));
    expect(mocks.reviewRsvp).not.toHaveBeenCalled();
    await expect(removeMeeting(target(second), "Kept another meeting")).resolves.toBe("declined");
    expect(mocks.reviewRsvp).toHaveBeenCalledWith(expect.objectContaining({ responseStatus: "declined", eventId: "b" }));
    expect(mocks.executeProposal).toHaveBeenCalledTimes(1);
  });
});

describe("a write after something changed", () => {
  afterEach(() => publishValidatedAuthSessionOwner(null));

  it.each([true, false])("never reaches Google once someone else is signed in (private agent: %s)", async privateOwner => {
    mocks.privateOwner = privateOwner;
    publishValidatedAuthSessionOwner("owner");
    const pending = removeMeeting(target(invite), "Removed from Calendar");
    publishValidatedAuthSessionOwner("someone-else");
    await expect(pending).rejects.toThrow("Your signed-in account changed.");
    expect(mocks.podRequest).not.toHaveBeenCalled();
    expect(mocks.reviewRsvp).not.toHaveBeenCalled();
    expect(mocks.confirmRsvp).not.toHaveBeenCalled();
  });
});

describe("one meeting on two accounts", () => {
  it("never takes one date of a repeating meeting for another moved onto its time", () => {
    const at = (id: string, account: string, original: string | null, over = {}) => event(id, "Weekly", "2026-12-28T10:00:00Z", "2026-12-28T11:00:00Z", {
      account_id: account, ical_uid: "weekly", recurring_event_id: `series-${account}`, ...(original ? { original_start_time: { dateTime: original } } : {}), ...over });
    const due = at("due", "work", "2026-12-28T10:00:00Z"), moved = at("moved", "home", "2026-12-21T10:00:00Z");
    expect(dedupeOccurrences([due, moved])).toEqual([due, moved]);
    expect(removalsFor(due, meetingCopies([due, moved])).map(item => item.event.id)).toEqual(["due"]);
    // The same date, written with another offset, is one meeting on two accounts.
    const copy = at("copy", "home", "2026-12-28T15:30:00+05:30");
    expect(removalsFor(due, meetingCopies([due, moved, copy])).map(item => item.event.id)).toEqual(["due", "copy"]);
    // A repeating copy that does not say which date it is proves nothing, so it is left alone.
    const unknown = at("unknown", "home", null);
    expect(removalsFor(unknown, meetingCopies([due, unknown])).map(item => item.event.id)).toEqual(["unknown"]);
  });

  it("never lets a declined or cancelled copy hide an accepted meeting", () => {
    const yes = { ...invite, ical_uid: "same", self_response: "accepted" };
    for (const copy of [{ self_response: "declined" }, { status: "cancelled", can_manage: true }]) {
      const other = { ...invite, ical_uid: "same", account_id: "other", ...copy };
      expect(dedupeOccurrences([other, yes])).toEqual([yes]);
      expect(dedupeOccurrences([yes, other])).toEqual([yes]);
      expect(dedupeOccurrences([other])).toEqual([other]);
    }
  });

  it("shows a private agent's two copies once, keeping the one the owner organises", () => {
    const shared = { occurrence_ref: "f".repeat(64) };
    const invited = event("a", "Planning", "2026-12-28T10:00:00Z", "2026-12-28T11:00:00Z", { ...shared, account_id: "home" });
    const hosted = event("b", "Planning", "2026-12-28T10:00:00Z", "2026-12-28T11:00:00Z", { ...shared, can_manage: true });
    expect(dedupeOccurrences([invited, hosted])).toEqual([hosted]);
    expect(overlapClusters(dedupeOccurrences([invited, hosted]))).toEqual([]);
  });
});

describe("locking the vault", () => {
  it("takes the reminder off the screen and forgets the meetings and sent notes", async () => {
    render(reply());
    fireEvent.click(screen.getByRole("radio", { name: "Yes" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("Sent");
    await expect(noteState("owner", invite.id!, "accepted")).resolves.toBe("sent");

    const meeting = { key: "work:a", title: "Planning", startAt: Date.now() + 5 * 60_000, joinUrl: null, accountEmail: "me@example.com" };
    rememberMeetings("owner", [meeting]);
    const host = render(<CalendarReminderHost />);
    expect(await screen.findByRole("region", { name: "Meeting reminder" })).toHaveTextContent("Planning");

    mocks.unlocked = false;
    host.rerender(<CalendarReminderHost />);
    await waitFor(() => expect(screen.queryByRole("region", { name: "Meeting reminder" })).toBeNull());
    expect(dueReminder("owner", Date.now())).toBeNull();
    await expect(noteState("owner", invite.id!, "accepted")).resolves.toBeNull();
  });
});

describe("meeting reminders", () => {
  const start = Date.parse("2026-12-28T10:00:00Z");
  const meeting = { key: "work:a", title: "Planning", startAt: start, joinUrl: null, accountEmail: "me@example.com" };
  afterEach(() => forgetReminders());

  it("stops ringing for a meeting that was cancelled or moved, and keeps it through a partial read", () => {
    const held = { ...meeting, key: ["work", "primary", "a"].join("\u001f") };
    const day = { start: Date.parse("2026-12-28T00:00:00Z"), end: Date.parse("2026-12-29T00:00:00Z"), listed: new Set<string>() };
    const due = () => dueReminder("owner", start - 5 * 60_000);

    rememberMeetings("owner", [held]);
    rememberMeetings("owner", []); // A partial read lists nothing and proves nothing.
    expect(due()).toEqual(held);
    rememberMeetings("owner", [], [], day); // A complete day without it: cancelled elsewhere.
    expect(due()).toBeNull();

    rememberMeetings("owner", [held]);
    forgetMeeting("owner", "work", "a"); // Cancelled or moved here.
    expect(due()).toBeNull();

    const moved = { ...held, startAt: start + 3 * 60 * 60_000 };
    rememberMeetings("owner", [moved], [], { ...day, listed: new Set([moved.key]) });
    expect(due()).toBeNull();
    expect(dueReminder("owner", moved.startAt - 5 * 60_000)).toEqual(moved);
  });

  it("comes due ten minutes before by default, once, and only for its owner", () => {
    rememberMeetings("owner", [meeting]);
    expect(dueReminder("owner", start - 11 * 60_000)).toBeNull();
    expect(dueReminder("owner", start - 10 * 60_000)).toEqual(meeting);
    expect(dueReminder("someone-else", start - 5 * 60_000)).toBeNull();
    dismissReminder(meeting);
    expect(dueReminder("owner", start - 5 * 60_000)).toBeNull();
  });

  it("keeps the chosen time through a refresh, for its owner only, with no meeting name or address in storage", () => {
    const planned = { ...meeting, key: ["work", "me@example.com", "a"].join("\u001f"), startAt: Date.now() + 3 * 60 * 60_000 };
    setReminderChoice("owner", planned, "30");
    forgetReminders(); // What a refresh or a locked vault leaves behind.
    expect(reminderChoice(planned.key, "someone-else")).toBe("default-10");
    expect(reminderChoice(planned.key, "owner")).toBe("30");
    rememberMeetings("owner", [planned]);
    expect(dueReminder("owner", planned.startAt - 29 * 60_000)).toEqual(planned);
    const stored = window.localStorage.getItem("one:calendar-reminders:owner")!;
    expect(stored).not.toMatch(/Planning|example\.com|work/);
    setReminderChoice("owner", planned, "default-10");
    expect(window.localStorage.getItem("one:calendar-reminders:owner")).toBeNull();
    // A broken store falls back to the default instead of failing.
    forgetReminders();
    window.localStorage.setItem("one:calendar-reminders:owner", "{not json");
    expect(reminderChoice(planned.key, "owner")).toBe("default-10");
    forgetKeptReminderChoices("owner");
  });

  it("follows the chosen lead time, and says nothing when turned off or the meeting is gone", () => {
    setReminderChoice("owner", meeting, "30");
    expect(dueReminder("owner", start - 29 * 60_000)).toEqual(meeting);
    setReminderChoice("owner", meeting, "none");
    expect(dueReminder("owner", start - 1 * 60_000)).toBeNull();
    setReminderChoice("owner", meeting, "5");
    rememberMeetings("owner", [], [meeting.key]);
    expect(dueReminder("owner", start - 1 * 60_000)).toBeNull();
  });
});

it.each([["the vault locks", true], ["a private agent's owner signs out with the vault locked", false]] as const)(
  "forgets which meetings were just changed when %s, even if Calendar is closed", (_when, unlocked) => {
    mocks.unlocked = unlocked;
    const view = render(<CalendarReminderHost />);
    recordConfirmedChange("session", invite, "decline");
    view.rerender(<CalendarReminderHost />);
    expect(isChangeConfirmed("session", invite)).toBe(true);
    if (unlocked) mocks.unlocked = false; else mocks.userId = null;
    view.rerender(<CalendarReminderHost />);
    expect(isChangeConfirmed("session", invite)).toBe(false);
  });
