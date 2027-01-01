import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  readInvitations: vi.fn(), readInvitationCheck: vi.fn(), readInvitationHolds: vi.fn(), readInvitationOpenings: vi.fn(), readInvitationDayView: vi.fn(),
  answerPrivately: vi.fn(), declineWithoutEmail: vi.fn(), prepare: vi.fn(), deliver: vi.fn(), readEmailMeetings: vi.fn(),
  submit: vi.fn(), answerMeeting: vi.fn(), toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/calendar/calendar-invitation-reads", async original => ({
  ...(await original<typeof import("@/lib/calendar/calendar-invitation-reads")>()),
  readInvitations: mock.readInvitations, readInvitationCheck: mock.readInvitationCheck, readInvitationHolds: mock.readInvitationHolds,
  readInvitationOpenings: mock.readInvitationOpenings, readInvitationDayView: mock.readInvitationDayView,
}));
vi.mock("@/lib/calendar/calendar-invitation-replies", async original => ({
  ...(await original<typeof import("@/lib/calendar/calendar-invitation-replies")>()),
  answerPrivately: mock.answerPrivately, declineWithoutEmail: mock.declineWithoutEmail,
}));
vi.mock("@/lib/services/private-google-connections", async original => ({
  ...await original<typeof import("@/lib/services/private-google-connections")>(),
  privateGoogleAccounts: async () => [{ accountId: "work", credentialId: "login", email: "me@example.test", status: "connected", capabilities: { manage: true } }],
}));
vi.mock("@/lib/calendar/calendar-proposal-mail", async original => {
  const mail = await original<typeof import("@/lib/calendar/calendar-proposal-mail")>();
  return { ...mail, reviewProposal: vi.fn(mail.reviewProposal) };
});
vi.mock("@/lib/services/email-delivery-service", async original => ({
  ...(await original<typeof import("@/lib/services/email-delivery-service")>()), EmailDeliveryService: { prepare: mock.prepare, send: mock.deliver },
}));
vi.mock("@/lib/calendar/calendar-invitation-email", async original => ({
  ...(await original<typeof import("@/lib/calendar/calendar-invitation-email")>()), readEmailMeetings: mock.readEmailMeetings,
}));
vi.mock("@/lib/calendar/invitation-review", async original => ({
  ...(await original<typeof import("@/lib/calendar/invitation-review")>()), submitInvitations: mock.submit,
}));
vi.mock("@/lib/calendar/calendar-meeting-reply", async original => ({
  ...(await original<typeof import("@/lib/calendar/calendar-meeting-reply")>()), answerMeeting: mock.answerMeeting,
}));
vi.mock("@hushh/morphy/ui/morphy", () => ({ morphyToast: mock.toast }));
import { reviewProposal } from "@/lib/calendar/calendar-proposal-mail";
import { CalendarInvitationsBoard } from "@/components/calendar/calendar-invitations-board";
import { CacheService } from "@/lib/services/cache-service";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";

const NOW = Date.parse("2030-10-14T09:00:00Z");
const REF = "b".repeat(64), REVISION = "d".repeat(64);
const single = (over: Partial<CalendarInvitation> = {}): CalendarInvitation => ({
  id: "a".repeat(64), calendar_id: "", title: "Standup", start: { dateTime: "2030-10-14T10:00:00Z" }, end: { dateTime: "2030-10-14T10:30:00Z" },
  response_status: "needsAction", can_respond: true, conflicts: [], organizer: { email: "maya@example.test", displayName: "Maya Desai" }, ...over,
});
const series = (over: Partial<CalendarInvitation> = {}) => single({
  recurring_event_id: "s1", series_available: true, following_available: true, review_ref: REF, review_revision: REVISION,
  recurrence_summary: "Weekdays", instance_count: 12, next_time: "Mon, Oct 14 · 10:00 AM - 10:30 AM UTC", conflict_summary: "No conflicts", ...over,
});
const signed = (seconds = NOW / 1000) => ({ card: `${seconds}.${"e".repeat(24)}`, chat: "calendar-invitations", total: 1, rows: [{ ref: REF, revision: REVISION, proof: "f".repeat(64) }] });

function load(event: CalendarInvitation, over: Record<string, unknown> = {}, offersEnabled = true) {
  mock.readInvitations.mockResolvedValue({ events: [event], custody: "private", account_email: "me@example.test", pending_count: 1, unreadable_calendars: [], complete: true, time_zone: "UTC", start_at: "2030-10-14T00:00:00Z", end_at: "2030-10-20T00:00:00Z", ...over });
  mock.readInvitationHolds.mockResolvedValue({ open: new Map(), offersEnabled });
  return render(<CalendarInvitationsBoard userId="owner" accountId="default" accountEmail="me@example.test" zone="UTC" now={NOW} getIdToken={async () => "token"} onConnect={vi.fn()} onSchedule={vi.fn()} />);
}
const open = async (name: string | RegExp) => { const button = await screen.findByRole("button", { name }); await waitFor(() => expect(button).toBeEnabled()); fireEvent.click(button); return screen.findByRole("dialog"); };
const send = async (dialog: HTMLElement) => { const button = within(dialog).getByRole("button", { name: "Send" }); await waitFor(() => expect(button).toBeEnabled()); fireEvent.click(button); };
const sent = () => mock.submit.mock.calls[0]!;

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  CacheService.getInstance().clear(); vi.clearAllMocks();
  mock.readInvitationCheck.mockResolvedValue({ state: "free", complete: true, clashes: [], calendars: [], unchecked: [], openings: [] });
  mock.readInvitationOpenings.mockImplementation(async ({ date }: { date: string }) => ({ date, complete: true, limited: false, accounts: [], openings: [] }));
  mock.prepare.mockResolvedValue({ actionId: "verified", senderLabel: "me@example.test" });
  mock.deliver.mockResolvedValue({ actionId: "verified", outcomeUnknown: false });
  mock.readEmailMeetings.mockResolvedValue([]);
  mock.answerPrivately.mockResolvedValue({ calendar: "accepted", email: "not_sent", calendar_error: null, email_error: null });
  mock.declineWithoutEmail.mockResolvedValue({ calendar: "declined", email: "not_sent", calendar_error: null, email_error: null });
  mock.submit.mockImplementation(async (_session, [item]) => [{ ref: REF, status: item.choice.response, response: item.choice.response, scope: item.choice.scope, attempt: 0,
    dates: item.choice.scope === "series" ? { scope: "series", settled: true } : { scope: "following", saved: 12, failed: 0, through: "2030-10-29T10:00:00Z" } }]);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("a repeating invitation on the Invitations tab", () => {
  it("is one row without repetition counts, defaults to this event, and declines every date when chosen", async () => {
    load(series(), { review: signed() });
    await screen.findByRole("heading", { name: "Standup" });
    expect(screen.queryByText(/upcoming/)).toBeNull();
    expect(screen.getAllByRole("heading", { name: "Standup" })).toHaveLength(1);
    const dialog = await open("Decline Standup");
    expect(within(dialog).getByRole("radio", { name: "This event" })).toBeChecked();
    expect(within(dialog).getByRole("radio", { name: "All events" })).not.toBeChecked();
    expect(within(dialog).getByLabelText<HTMLTextAreaElement>("Message").value).toContain("“Standup” on Mon 14 Oct");
    fireEvent.click(within(dialog).getByRole("radio", { name: "All events" }));
    expect(within(dialog).getByLabelText<HTMLTextAreaElement>("Message").value).toContain("Sorry, I can’t make all the “Standup” meetings.");
    await send(dialog);
    await waitFor(() => expect(mock.toast.success).toHaveBeenCalledWith("No saved for all events. Reply sent to Maya.", expect.anything()));
    expect(sent()[0]).toMatchObject({ owner: "owner", custody: "private", account: "default", zone: "UTC", start: "2030-10-14T00:00:00Z", end: "2030-10-20T00:00:00Z", review: { chat: "calendar-invitations" } });
    expect(sent()[1]).toMatchObject([{ choice: { response: "declined", scope: "series", note: "" }, attempt: 0 }]);
    expect(mock.deliver).toHaveBeenCalledTimes(1);
    expect(mock.declineWithoutEmail).not.toHaveBeenCalled();
  });

  it("answers only the next date by default without touching the whole series", async () => {
    load(series(), { review: signed() });
    const dialog = await open("Decline Standup");
    expect(within(dialog).getByRole("radio", { name: "This event" })).toBeChecked();
    expect(within(dialog).getByLabelText<HTMLTextAreaElement>("Message").value).toContain("“Standup” on Mon 14 Oct");
    fireEvent.click(within(dialog).getByRole("button", { name: "Reply without email" }));
    await waitFor(() => expect(mock.declineWithoutEmail).toHaveBeenCalledTimes(1));
    expect(mock.declineWithoutEmail.mock.calls[0]![1]).toBe("");
    expect(mock.submit).not.toHaveBeenCalled();
  });

  it("defaults to this event when accepting a series, and accepts every date only when chosen", async () => {
    load(series(), { review: signed() });
    const dialog = await open("Accept");
    expect(within(dialog).getByRole("radio", { name: "This event" })).toBeChecked();
    expect(mock.submit).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("radio", { name: "All events" }));
    await send(dialog);
    await waitFor(() => expect(mock.toast.success).toHaveBeenCalledWith("Yes saved for all events. Reply sent to Maya.", expect.anything()));
    expect(sent()[1]).toMatchObject([{ choice: { response: "accepted", scope: "series" } }]);
    expect(mock.answerPrivately).not.toHaveBeenCalled();
  });

  it("falls back to All events when the next date has already started", async () => {
    load(series({ start: { dateTime: "2030-10-14T08:45:00Z" }, end: { dateTime: "2030-10-14T09:15:00Z" } }), { review: signed() });
    const dialog = await open("Decline Standup");
    expect(within(dialog).getByRole("radio", { name: "This event" })).toBeDisabled();
    expect(within(dialog).getByRole("radio", { name: "This and following" })).toBeDisabled();
    expect(within(dialog).getByRole("radio", { name: "All events" })).toBeChecked();
  });

  it("answers this and the following dates, and says how far that went", async () => {
    load(series(), { review: signed() });
    const dialog = await open("Accept");
    fireEvent.click(within(dialog).getByRole("radio", { name: "This and following" }));
    expect(mock.submit).not.toHaveBeenCalled();
    await send(dialog);
    await waitFor(() => expect(mock.toast.success).toHaveBeenCalledWith("Yes saved for 12 dates, up to Oct 29, 2030. Reply sent to Maya.", expect.anything()));
    expect(sent()[1]).toMatchObject([{ choice: { response: "accepted", scope: "following" } }]);
  });

  it("does not offer the later dates on a server that cannot answer them", async () => {
    load(series({ following_available: undefined }), { review: signed() });
    const names = within(await open("Accept")).getAllByRole("radio").map(option => option.textContent);
    expect(names).toEqual(["This event", "All events"]);
  });

  it.each([
    ["Accept", "accepted", "Yes"], ["Decline Standup", "declined", "No"], ["Maybe Standup", "tentative", "Maybe"],
  ] as const)("%s gives the same three choices with a calendar unread, defaults to This event, and answers every date when chosen", async (button, answer, label) => {
    mock.answerMeeting.mockResolvedValue({ ok: true, text: `${label} saved for all events.` });
    load(series({ conflict_summary: "Some calendars unchecked" }), { review: signed(), complete: false });
    const dialog = await open(button);
    const choices = within(dialog).getAllByRole("radio");
    expect(choices.map(option => option.textContent)).toEqual(["This event", "This and following", "All events"]);
    for (const option of choices) expect(option).toBeEnabled();
    expect(choices[0]).toBeChecked();
    fireEvent.click(choices[2]!);
    expect(choices[2]).toBeChecked();
    expect(Boolean(within(dialog).queryByText("I couldn’t check every calendar."))).toBe(answer === "accepted");
    await send(dialog);
    await waitFor(() => expect(mock.toast.success).toHaveBeenCalledWith(`${label} saved for all events. Reply sent to Maya.`, expect.anything()));
    // A Yes goes through the Schedule's door, which the signed list refuses while a calendar is unread.
    if (answer === "accepted") expect(mock.answerMeeting).toHaveBeenCalledWith(expect.objectContaining({ date: "2030-10-14", accountEmail: "me@example.test" }), "accepted", "series");
    else expect(sent()[1]).toMatchObject([{ choice: { response: answer, scope: "series" } }]);
    expect(mock.answerMeeting.mock.calls.length + mock.submit.mock.calls.length).toBe(1);
    expect(mock.deliver).toHaveBeenCalledTimes(1);
  });

  it("offers every date from a later date of a Maybe series, and emails nobody when Calendar refuses", async () => {
    const maybe = { response_status: "tentative" as const };
    const later = series({ ...maybe, id: "c".repeat(64), title: "Standup later", review_ref: undefined, review_revision: undefined, series_available: false, following_available: false, conflict_summary: undefined,
      start: { dateTime: "2030-10-14T15:00:00Z" }, end: { dateTime: "2030-10-14T15:30:00Z" } });
    load(series(maybe), { review: signed(), events: [series(maybe), later] });
    fireEvent.click(await screen.findByRole("button", { name: "Standup later" }));
    fireEvent.click(await screen.findByRole("radio", { name: "No" }));
    const dialog = await screen.findByRole("dialog", { name: "Decline invitation" });
    expect(within(dialog).getByRole("radio", { name: "This event" })).toBeChecked();
    fireEvent.click(within(dialog).getByRole("radio", { name: "All events" }));
    mock.answerMeeting.mockRejectedValueOnce(new Error("You already answered some dates, so nothing was saved. Choose This and following."));
    await send(dialog);
    await waitFor(() => expect(mock.toast.error).toHaveBeenCalledWith(expect.stringContaining("Choose This and following"), expect.anything()));
    expect(mock.deliver).not.toHaveBeenCalled();
    mock.answerMeeting.mockResolvedValue({ ok: true, text: "No saved for 4 dates." });
    fireEvent.click(within(dialog).getByRole("radio", { name: "This and following" }));
    await send(dialog);
    await waitFor(() => expect(mock.deliver).toHaveBeenCalledTimes(1));
    expect(mock.answerMeeting).toHaveBeenLastCalledWith(expect.objectContaining({ event: expect.objectContaining({ id: "c".repeat(64) }) }), "declined", "following");
  });

  it("asks which dates only when the meeting repeats", async () => {
    load(single(), { review: signed() });
    expect(within(await open("Accept")).queryByRole("radio")).toBeNull();
  });

  it("does not accept a series on an older agent while some calendars are unread, but still takes the one date", async () => {
    load(series({ following_available: undefined }), { review: signed(), complete: false });
    const dialog = await open("Accept");
    expect(within(dialog).getByRole("radio", { name: "All events" })).toBeDisabled();
    await send(dialog);
    await waitFor(() => expect(mock.answerPrivately).toHaveBeenCalled());
    expect(mock.submit).not.toHaveBeenCalled();
  });

  it("claims nothing Calendar did not confirm, and sends nothing from an old list", async () => {
    mock.submit.mockResolvedValue([{ ref: REF, status: "unknown", response: "declined", scope: "series", attempt: 0 }]);
    const view = load(series(), { review: signed() });
    const firstDialog = await open("Decline Standup");
    fireEvent.click(within(firstDialog).getByRole("radio", { name: "All events" }));
    await send(firstDialog);
    await waitFor(() => expect(mock.toast.error).toHaveBeenCalledWith("Calendar didn’t confirm your reply. Check the invitation before trying again.", expect.anything()));
    expect(mock.toast.success).not.toHaveBeenCalled();
    expect(mock.deliver).not.toHaveBeenCalled();
    view.unmount(); CacheService.getInstance().clear(); mock.submit.mockClear();
    load(series(), { review: signed(NOW / 1000 - 26 * 60) });
    const secondDialog = await open("Decline Standup");
    fireEvent.click(within(secondDialog).getByRole("radio", { name: "All events" }));
    await send(secondDialog);
    await waitFor(() => expect(mock.toast.error).toHaveBeenLastCalledWith("This list was out of date, so nothing was sent. Reply again.", expect.anything()));
    expect(mock.submit).not.toHaveBeenCalled();
  });

  it.each([
    ["an older agent signed nothing", series(), undefined],
    ["the signed row is for another version of the series", series({ review_revision: "0".repeat(64) }), signed()],
    ["the review came from a chat card", series(), { ...signed(), chat: "one" }],
  ])("keeps answering one date when %s", async (_why, event, review) => {
    load(event, { review });
    const dialog = await open("Decline Standup");
    expect(within(dialog).queryByRole("radiogroup")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Reply without email" }));
    await waitFor(() => expect(mock.declineWithoutEmail).toHaveBeenCalledTimes(1));
    expect(mock.submit).not.toHaveBeenCalled();
  });
});

describe("an all-day invitation", () => {
  const allDay = (over: Partial<CalendarInvitation> = {}) => single({ title: "Offsite", start: { date: "2030-10-14" }, end: { date: "2030-10-15" }, ...over });
  const day = (date: string, busy: { start: number; end: number }[] = [], complete = true) => ({ date, original: null, you: { complete, accounts: [], busy }, people: [] });
  const showDay = () => open("Offer another day");

  it("offers one whole day, with no clock times to fill in", async () => {
    mock.readInvitationDayView.mockImplementation(async ({ date }: { date: string }) => day(date));
    load(allDay());
    const dialog = await showDay();
    expect(within(dialog).getByRole("heading", { name: "Offer another day" })).toBeInTheDocument();
    expect(within(dialog).queryByLabelText("Start time")).toBeNull();
    expect(within(dialog).getByLabelText("Day")).toHaveValue("2030-10-15");
    expect(await within(dialog).findByText("Your day is clear.")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Review draft" }));
    const draft = await screen.findByRole("dialog", { name: "Mail draft" });
    expect(reviewProposal).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
      start_at: "2030-10-15T00:00:00.000Z", end_at: "2030-10-16T00:00:00.000Z",
    }));
    expect(within(draft).getByLabelText<HTMLTextAreaElement>("Message").value).toContain("Tue 15 Oct (all day)");
  });

  it("will not offer a day that is taken or could not be read, or the day they already asked for", async () => {
    mock.readInvitationDayView.mockImplementation(async ({ date }: { date: string }) =>
      date === "2030-10-15" ? day(date, [{ start: Date.parse(`${date}T15:00:00Z`), end: Date.parse(`${date}T15:30:00Z`) }]) : day(date, [], date !== "2030-10-16"));
    load(allDay());
    const dialog = await showDay();
    const review = within(dialog).getByRole("button", { name: "Review draft" });
    expect(await within(dialog).findByText("You already have something that day. Choose a day that is clear.")).toBeInTheDocument();
    expect(review).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText("Day"), { target: { value: "2030-10-16" } });
    expect(await within(dialog).findByText(/can’t be confirmed as free/)).toBeInTheDocument();
    expect(review).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText("Day"), { target: { value: "2030-10-14" } });
    expect(await within(dialog).findByText("That is the day they asked for. Choose another day.")).toBeInTheDocument();
    expect(review).toBeDisabled();
    expect(reviewProposal).not.toHaveBeenCalled();
  });

  it("does not offer a single day in answer to several", async () => {
    load(allDay({ end: { date: "2030-10-17" } }));
    expect(await screen.findByRole("button", { name: "Decline Offsite" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Offer another/ })).toBeNull();
  });
});
