import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  readInvitations: vi.fn(), readInvitationCheck: vi.fn(), readInvitationHolds: vi.fn(), readInvitationOpenings: vi.fn(),
  answerPrivately: vi.fn(), withdrawOffer: vi.fn(), declineWithoutEmail: vi.fn(), draftEmail: vi.fn(), sendEmailReply: vi.fn(),
  readEmailMeetings: vi.fn(), dismissEmailMeeting: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/calendar/calendar-invitation-reads", async original => ({
  ...(await original<typeof import("@/lib/calendar/calendar-invitation-reads")>()),
  readInvitations: mock.readInvitations, readInvitationCheck: mock.readInvitationCheck, readInvitationHolds: mock.readInvitationHolds,
  readInvitationOpenings: mock.readInvitationOpenings,
}));
vi.mock("@/lib/calendar/calendar-invitation-replies", async original => ({
  ...(await original<typeof import("@/lib/calendar/calendar-invitation-replies")>()),
  answerPrivately: mock.answerPrivately, withdrawOffer: mock.withdrawOffer, declineWithoutEmail: mock.declineWithoutEmail,
  draftEmail: mock.draftEmail, sendEmailReply: mock.sendEmailReply,
}));
vi.mock("@/lib/calendar/calendar-invitation-email", async original => ({
  ...(await original<typeof import("@/lib/calendar/calendar-invitation-email")>()),
  readEmailMeetings: mock.readEmailMeetings, dismissEmailMeeting: mock.dismissEmailMeeting,
}));
vi.mock("@/lib/morphy-ux/morphy", () => ({ morphyToast: mock.toast }));
import { CalendarInvitationsBoard } from "@/components/calendar/calendar-invitations-board";
import { CacheService } from "@/lib/services/cache-service";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import type { InvitationCheck } from "@/lib/calendar/calendar-invitation-model";
import { EmailDeliveryError } from "@/lib/services/email-delivery-service";

const NOW = Date.parse("2030-10-14T09:00:00Z");
const at = (time: string, day = "14") => `2030-10-${day}T${time}:00Z`;
const invite = (over: Partial<CalendarInvitation> = {}): CalendarInvitation => ({
  id: "a".repeat(64), calendar_id: "", title: "Design review", start: { dateTime: at("10:00") }, end: { dateTime: at("10:30") },
  response_status: "needsAction", can_respond: true, conflicts: [], conference_name: "Google Meet", conference_url: "https://meet.google.com/abc-defg-hij",
  organizer: { email: "maya@example.test", displayName: "Maya Desai" }, description: "Maya Desai invited you to review the latest designs.", ...over,
});
const free: InvitationCheck = { state: "free", complete: true, clashes: [], calendars: [{ name: "Work", email: "me@example.test" }], unchecked: [], openings: [] };
const busy: InvitationCheck = {
  state: "busy", complete: true, calendars: [{ name: "Work", email: "me@example.test" }, { name: "Personal", email: "me@example.test" }], unchecked: [],
  clashes: [{ title: "Client call", start: { dateTime: at("10:00") }, end: { dateTime: at("10:30") } }],
  openings: [{ start_at: at("11:00"), end_at: at("11:30") }],
};
const done = { calendar: "declined", email: "not_sent", calendar_error: null, email_error: null };
const onSchedule = vi.fn();

function load(custody: "private" | "shared", events: CalendarInvitation[], check: InvitationCheck | "fail" = free, holds = new Map(), offersEnabled = custody === "shared") {
  mock.readInvitations.mockResolvedValue({ events, custody, account_email: "me@example.test", pending_count: events.length, unreadable_calendars: [], complete: true, time_zone: "UTC", start_at: at("00:00"), end_at: at("00:00", "20") });
  if (check === "fail") mock.readInvitationCheck.mockRejectedValue(new Error("down")); else mock.readInvitationCheck.mockResolvedValue(check);
  mock.readInvitationHolds.mockResolvedValue({ open: holds, offersEnabled });
}
const onReview = vi.fn();
function board(withEmail = false, zone = "UTC") {
  return render(<CalendarInvitationsBoard userId="owner" accountId="default" accountEmail="me@example.test" zone={zone} now={NOW} getIdToken={async () => "token"} onConnect={vi.fn()} onSchedule={onSchedule} {...(withEmail ? { onReviewFollowupMeeting: onReview } : {})} />);
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  CacheService.getInstance().clear(); vi.clearAllMocks();
  mock.answerPrivately.mockResolvedValue({ calendar: "accepted", email: "not_sent", calendar_error: null, email_error: null });
  mock.readEmailMeetings.mockResolvedValue([]);
  // Whatever day is asked for, a full read finds one 11:00 opening on it.
  mock.readInvitationOpenings.mockImplementation(async ({ date }: { date: string }) => ({ date, complete: true, limited: false, openings: [{ start_at: `${date}T11:00:00Z`, end_at: `${date}T11:30:00Z` }] }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("Invitations for a private agent's own login", () => {
  it("shows the artifact's card: organizer, request, place, One's advice, and the calendars it checked", async () => {
    load("private", [invite()]);
    board();
    expect(await screen.findByRole("heading", { name: "Needs your reply" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Design review" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Original invitation from Maya Desai" })).toHaveTextContent("From Maya Desai");
    expect(screen.getByText("Requested time")).toBeInTheDocument();
    // Times read naturally in the owner's zone, with no zone suffix anywhere on the card.
    expect(screen.getByText("Mon · 10:00–10:30 am")).toBeInTheDocument();
    expect(screen.queryByText(/UTC|IST|GMT/)).not.toBeInTheDocument();
    expect(screen.getByText("Google Meet")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Join" })).toBeInTheDocument();
    expect(await screen.findByText("This time works for you")).toBeInTheDocument();
    expect(screen.getByText("You’re free for all 30 minutes.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "From One" })).toBeInTheDocument();
    fireEvent.click(screen.getByText("Compare times"));
    // Compare times shows the request and what overlaps it, never the calendars that were read.
    expect(screen.queryByText(/calendars? checked/)).not.toBeInTheDocument();
    expect(screen.queryByText("me@example.test")).not.toBeInTheDocument();
    expect(document.querySelector('[data-tone="request"]')).toBeNull();
    // The window and the invitation are asked for exactly as the pod requires; no calendar id exists to send.
    expect(mock.readInvitationCheck.mock.calls[0]![0]).toMatchObject({ custody: "private", event: { id: "a".repeat(64) }, timeZone: "UTC" });
  });

  it("offers the soonest opening to a private agent too, and not at all while holds are switched off", async () => {
    load("private", [invite()], busy, new Map(), true);
    const first = board();
    expect(await screen.findByText("You’re booked for all 30 minutes")).toBeInTheDocument();
    expect(screen.getByText("Client call overlaps this request.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Offer 11:00 am" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Decline Design review" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Accept 10:00 am" })).toBeInTheDocument();
    first.unmount();
    CacheService.getInstance().clear();
    load("private", [invite()], busy, new Map(), false);
    board();
    expect(await screen.findByText("You’re booked for all 30 minutes")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Offer|Find a time/ })).not.toBeInTheDocument();
  });

  it("accepts a free time at once, and a busy time only after the owner confirms the clash", async () => {
    load("private", [invite()], free);
    const first = board();
    await screen.findByText("This time works for you");
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(mock.answerPrivately).toHaveBeenCalledTimes(1));
    expect(mock.answerPrivately.mock.calls[0]![1]).toEqual({ response: "accepted", acceptConflicts: false });
    first.unmount();

    mock.answerPrivately.mockClear();
    load("private", [invite()], busy);
    board();
    fireEvent.click(await screen.findByRole("button", { name: "Accept 10:00 am" }));
    const sheet = await screen.findByRole("dialog", { name: "Accept this invitation?" });
    expect(within(sheet).getByText("Client call")).toBeInTheDocument();
    expect(mock.answerPrivately).not.toHaveBeenCalled();
    fireEvent.click(within(sheet).getByRole("button", { name: "Accept anyway" }));
    await waitFor(() => expect(mock.answerPrivately).toHaveBeenCalledTimes(1));
    expect(mock.answerPrivately.mock.calls[0]![1]).toEqual({ response: "accepted", acceptConflicts: true });
  });

  it("keeps Accept off until the whole-interval check has answered", async () => {
    let answer: (value: InvitationCheck) => void = () => {};
    load("private", [invite()]);
    mock.readInvitationCheck.mockReturnValue(new Promise<InvitationCheck>(resolve => { answer = resolve; }));
    board();
    expect(await screen.findByRole("button", { name: "Accept" })).toBeDisabled();
    expect(screen.getByText(/Checking every connected calendar/)).toBeInTheDocument();
    answer(free);
    await waitFor(() => expect(screen.getByRole("button", { name: "Accept" })).toBeEnabled());
    expect(mock.answerPrivately).not.toHaveBeenCalled();
  });

  it("never calls an unreadable time free, and lets the owner try the check again", async () => {
    load("private", [invite()], "fail");
    board();
    expect(await screen.findByText("This time couldn’t be checked")).toBeInTheDocument();
    expect(screen.queryByText("This time works for you")).not.toBeInTheDocument();
    mock.readInvitationCheck.mockResolvedValue(free);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("This time works for you")).toBeInTheDocument();
  });

  it("declines on Calendar alone with the owner's one line when they skip the email", async () => {
    mock.declineWithoutEmail.mockResolvedValue(done);
    load("private", [invite()]);
    board();
    fireEvent.click(await screen.findByRole("button", { name: "Decline Design review" }));
    const sheet = await screen.findByRole("dialog", { name: "Decline Design review" });
    fireEvent.change(within(sheet).getByLabelText(/Reason/), { target: { value: "I have another commitment." } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Decline without email" }));
    await waitFor(() => expect(mock.declineWithoutEmail).toHaveBeenCalledTimes(1));
    expect(mock.declineWithoutEmail.mock.calls[0]![0]).toMatchObject({ custody: "private" });
    expect(mock.declineWithoutEmail.mock.calls[0]![1]).toBe("I have another commitment.");
    expect(mock.draftEmail).not.toHaveBeenCalled();
    await waitFor(() => expect(mock.toast.success).toHaveBeenCalledWith("Invitation declined.", expect.anything()));
  });

  it("shows the organizer's original request in its own sheet", async () => {
    load("private", [invite()]);
    board();
    fireEvent.click(await screen.findByRole("button", { name: "Original invitation from Maya Desai" }));
    const sheet = await screen.findByRole("dialog", { name: "Original invitation" });
    expect(within(sheet).getByText("Maya Desai invited you to review the latest designs.")).toBeInTheDocument();
    expect(within(sheet).getByText("Organizer")).toBeInTheDocument();
  });

  it("lists an answered invitation under Responded and opens the Schedule on its day", async () => {
    load("private", [invite({ response_status: "accepted" })]);
    board();
    expect(await screen.findByRole("heading", { name: "Responded" })).toBeInTheDocument();
    expect(screen.getByText("Accepted")).toBeInTheDocument();
    expect(mock.readInvitationCheck).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "View in Schedule" }));
    expect(onSchedule).toHaveBeenCalledWith("2030-10-14");
  });
});

describe("Invitations for a shared owner", () => {
  it("recommends the soonest opening that fits and offers it", async () => {
    load("shared", [invite({ calendar_id: "primary", id: "evt" })], busy);
    board();
    expect(await screen.findByRole("button", { name: "Offer 11:00 am" })).toBeInTheDocument();
    expect(screen.getByText("Needs your reply")).toBeInTheDocument();
  });

  it("keeps an offered time in Waiting, with a way to withdraw it", async () => {
    const hold = { holdId: "h".repeat(32), startAt: at("15:00"), endAt: at("15:30"), expiresAt: at("23:00") };
    load("shared", [invite({ calendar_id: "primary", id: "evt", response_status: "declined" })], free, new Map([["primary:evt", hold]]));
    mock.withdrawOffer.mockResolvedValue({ ...hold, hold_id: hold.holdId, state: "released" });
    board();
    expect(await screen.findByRole("heading", { name: "Waiting for Maya" })).toBeInTheDocument();
    expect(screen.getByText(/is on hold/)).toBeInTheDocument();
    expect(screen.getByText("Kept free on your calendar until Maya replies.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Withdraw offer" }));
    const sheet = await screen.findByRole("dialog", { name: "Withdraw offer?" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Withdraw offer" }));
    await waitFor(() => expect(mock.withdrawOffer).toHaveBeenCalledTimes(1));
    expect(mock.withdrawOffer.mock.calls[0]![1]).toBe("h".repeat(32));
  });

  it("drafts the decline email from one line before anything is sent", async () => {
    load("shared", [invite({ calendar_id: "primary", id: "evt" })]);
    board();
    fireEvent.click(await screen.findByRole("button", { name: "Decline Design review" }));
    const sheet = await screen.findByRole("dialog", { name: "Decline Design review" });
    expect(within(sheet).getByRole("button", { name: "Draft reply" })).toBeDisabled();
    expect(within(sheet).getByRole("button", { name: "Decline without email" })).toBeInTheDocument();
    expect(mock.declineWithoutEmail).not.toHaveBeenCalled();
  });
});

const plan = (over: object = {}) => ({
  draft: { recipient: "maya@example.test", subject: "Unable to attend: Design review", body: "Hi Maya,\n\nI have another commitment.", senderLabel: null },
  reason: "I have another commitment.", opening: null, review: null, ...over,
});
const offerPlan = () => plan({
  opening: { start_at: at("11:00"), end_at: at("11:30") }, reason: "I can’t make the requested time for Design review, but I can offer another.",
  draft: { recipient: "maya@example.test", subject: "Another time for Design review", body: "Hi Maya,\n\nCould we meet later?\n\nProposed time: 14 Oct 2030, 11:00 – 14 Oct 2030, 11:30 (UTC), 30 minutes.", senderLabel: null },
});
const noConsentAsk = () => expect(screen.queryByText(/connect gmail|reconnect mail|allow mail|grant mail|enable mail|sign in to google/i)).not.toBeInTheDocument();

describe("Email, offered times and holds, for either hosting", () => {
  it("turns one line into an editable email and sends exactly what the owner left", async () => {
    mock.draftEmail.mockResolvedValue(plan());
    mock.sendEmailReply.mockResolvedValue({ calendar: "declined", email: "sent", calendar_error: null, email_error: null });
    load("private", [invite()]);
    board();
    fireEvent.click(await screen.findByRole("button", { name: "Decline Design review" }));
    const reason = await screen.findByRole("dialog", { name: "Decline Design review" });
    expect(within(reason).getByRole("button", { name: "Draft reply" })).toBeDisabled();
    fireEvent.change(within(reason).getByLabelText(/Reason/), { target: { value: "I have another commitment." } });
    fireEvent.click(within(reason).getByRole("button", { name: "Draft reply" }));
    const review = await screen.findByRole("dialog", { name: "Review your reply" });
    expect(mock.draftEmail.mock.calls[0]![0]).toMatchObject({ custody: "private" });
    expect(mock.draftEmail.mock.calls[0]![1]).toMatchObject({ reason: "I have another commitment." });
    expect(within(review).getByText("maya@example.test")).toBeInTheDocument();
    expect(within(review).getByText("Unable to attend: Design review")).toBeInTheDocument();
    expect(mock.sendEmailReply).not.toHaveBeenCalled();
    fireEvent.change(within(review).getByLabelText("Message"), { target: { value: "Hi Maya, I cannot make it, sorry." } });
    fireEvent.click(within(review).getByRole("button", { name: "Decline & send" }));
    await waitFor(() => expect(mock.sendEmailReply).toHaveBeenCalledTimes(1));
    expect(mock.sendEmailReply.mock.calls[0]![2]).toBe("Hi Maya, I cannot make it, sorry.");
    expect(mock.sendEmailReply.mock.calls[0]![1].draft.recipient).toBe("maya@example.test");
    await waitFor(() => expect(mock.toast.success).toHaveBeenCalledWith("Invitation declined. Reply sent to Maya.", expect.anything()));
  });

  it("says plainly when Mail cannot send, changes nothing, and never asks for access", async () => {
    mock.draftEmail.mockRejectedValue(new EmailDeliveryError("Connect Gmail to continue. Your draft is still here.", 409, "GMAIL_NOT_CONNECTED"));
    load("private", [invite()]);
    board();
    fireEvent.click(await screen.findByRole("button", { name: "Decline Design review" }));
    const sheet = await screen.findByRole("dialog", { name: "Decline Design review" });
    fireEvent.change(within(sheet).getByLabelText(/Reason/), { target: { value: "Another commitment." } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Draft reply" }));
    expect(await within(sheet).findByRole("alert")).toHaveTextContent("Mail can’t send this email right now, so nothing was changed.");
    noConsentAsk();
    expect(screen.queryByRole("button", { name: /connect|allow|grant|enable|sign in/i })).not.toBeInTheDocument();
    expect(mock.sendEmailReply).not.toHaveBeenCalled();
    // Answering without an email stays available.
    expect(within(sheet).getByRole("button", { name: "Decline without email" })).toBeEnabled();
  });

  it("reviews an offered time as an email, holds it when sent, and says so", async () => {
    mock.draftEmail.mockResolvedValue(offerPlan());
    mock.sendEmailReply.mockResolvedValue({ calendar: "declined", email: "sent", calendar_error: null, email_error: null,
      hold: { hold_id: "h".repeat(32), state: "active", reason: null, calendar_id: "primary", start_at: at("11:00"), end_at: at("11:30"), expires_at: at("23:00", "15") } });
    load("private", [invite()], busy, new Map(), true);
    board();
    fireEvent.click(await screen.findByRole("button", { name: "Offer 11:00 am" }));
    const suggest = await screen.findByRole("dialog", { name: "Suggest a time" });
    const reviewButton = within(suggest).getByRole("button", { name: "Review suggestion" });
    await waitFor(() => expect(reviewButton).toBeEnabled());
    fireEvent.click(reviewButton);
    const review = await screen.findByRole("dialog", { name: "Review your reply" });
    expect(mock.draftEmail.mock.calls[0]![1].opening).toEqual({ start_at: at("11:00"), end_at: at("11:30") });
    expect((within(review).getByLabelText("Message") as HTMLTextAreaElement).value).toContain("Proposed time: 14 Oct 2030");
    expect(within(review).getByText(/hold the time for you/)).toBeInTheDocument();
    fireEvent.click(within(review).getByRole("button", { name: "Send suggestion" }));
    await waitFor(() => expect(mock.sendEmailReply).toHaveBeenCalledTimes(1));
    expect(mock.sendEmailReply.mock.calls[0]![1].opening).toEqual({ start_at: at("11:00"), end_at: at("11:30") });
    await waitFor(() => expect(mock.toast.success).toHaveBeenCalledWith("Suggestion sent to Maya. The time is held for you.", expect.anything()));
    noConsentAsk();
  });

  it("goes back from the review to change the time or the reason, without sending", async () => {
    mock.draftEmail.mockResolvedValue(offerPlan());
    load("private", [invite()], busy, new Map(), true);
    board();
    fireEvent.click(await screen.findByRole("button", { name: "Offer 11:00 am" }));
    const suggest = await screen.findByRole("dialog", { name: "Suggest a time" });
    await waitFor(() => expect(within(suggest).getByRole("button", { name: "Review suggestion" })).toBeEnabled());
    fireEvent.click(within(suggest).getByRole("button", { name: "Review suggestion" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Review your reply" })).getByRole("button", { name: "Change time" }));
    expect(await screen.findByRole("dialog", { name: "Suggest a time" })).toBeInTheDocument();
    expect(mock.sendEmailReply).not.toHaveBeenCalled();
  });

  it("lists a held offer under Waiting for either hosting, and withdraws it", async () => {
    const hold = { holdId: "h".repeat(32), startAt: at("15:00"), endAt: at("15:30"), expiresAt: at("23:00") };
    mock.withdrawOffer.mockResolvedValue({ hold_id: hold.holdId, state: "released" });
    load("private", [invite({ response_status: "declined" })], free, new Map([[`:${"a".repeat(64)}`, hold]]), true);
    board();
    expect(await screen.findByRole("heading", { name: "Waiting for Maya" })).toBeInTheDocument();
    expect(screen.getByText("Kept free on your calendar until Maya replies.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Withdraw offer" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Withdraw offer?" })).getByRole("button", { name: "Withdraw offer" }));
    await waitFor(() => expect(mock.withdrawOffer).toHaveBeenCalledTimes(1));
    expect(mock.withdrawOffer.mock.calls[0]![0]).toMatchObject({ custody: "private" });
    expect(mock.withdrawOffer.mock.calls[0]![1]).toBe("h".repeat(32));
    await waitFor(() => expect(mock.toast.success).toHaveBeenCalledWith("Offer withdrawn. Maya’s original invitation still needs a reply.", expect.anything()));
  });

  it("never shows a Mail consent control anywhere on the tab", async () => {
    load("shared", [invite({ calendar_id: "primary", id: "evt" }), invite({ calendar_id: "primary", id: "two", response_status: "accepted" })], busy, new Map(), true);
    board();
    await screen.findByRole("button", { name: "Offer 11:00 am" });
    noConsentAsk();
    expect(screen.queryByRole("button", { name: /connect|allow|grant|enable|reconnect/i })).not.toBeInTheDocument();
  });
});

const suggested = (over: object = {}) => ({
  key: "k1", subject: "Design sync", sender: "Maya Desai <maya@example.test>", startAt: at("16:00", "16"), timeZone: "UTC", durationMinutes: 30,
  request: { id: "00000000-0000-4000-8000-000000000001", revision: 3, title: "Design sync", source_excerpt: "Could we meet Wednesday at 4pm?" }, ...over,
});

/** Move the board to a local day, the way the date control does. */
const openDay = async (date: string) => fireEvent.change(await screen.findByLabelText("Invitation date"), { target: { value: date } });

describe("Found in email", () => {
  it("shows a meeting an email suggested in its own row, apart from the invitations, with the original words", async () => {
    mock.readEmailMeetings.mockResolvedValue([suggested()]);
    load("shared", [invite({ calendar_id: "primary", id: "evt", start: { dateTime: at("10:00", "16") }, end: { dateTime: at("10:30", "16") } })], free, new Map(), true);
    board(true);
    await openDay("2030-10-16");
    const row = await screen.findByRole("region", { name: "Found in email" });
    expect(within(row).getByText("Design sync")).toBeInTheDocument();
    expect(within(row).getByText("From Maya Desai")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Needs your reply" })).not.toContainElement(row);
    fireEvent.click(within(row).getByRole("button", { name: /Design sync/ }));
    const sheet = await screen.findByRole("dialog", { name: "Meeting from email" });
    expect(within(sheet).getByText("Original email")).toBeInTheDocument();
    expect(within(sheet).getByText("Could we meet Wednesday at 4pm?")).toBeInTheDocument();
    expect(onReview).not.toHaveBeenCalled();
  });

  it("adds nothing itself: Add to Schedule opens the reviewed booking for exactly that time and length", async () => {
    mock.readEmailMeetings.mockResolvedValue([suggested()]);
    load("shared", [], free, new Map(), true);
    board(true);
    await openDay("2030-10-16");
    fireEvent.click(await screen.findByRole("button", { name: /Design sync/ }));
    const sheet = await screen.findByRole("dialog", { name: "Meeting from email" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Add to Schedule" }));
    await waitFor(() => expect(onReview).toHaveBeenCalledTimes(1));
    const [request, startAt, endAt, zone] = onReview.mock.calls[0]!;
    expect(request.id).toBe("00000000-0000-4000-8000-000000000001");
    expect([startAt, endAt, zone]).toEqual(["2030-10-16T16:00:00.000Z", "2030-10-16T16:30:00.000Z", "UTC"]);
    expect(mock.dismissEmailMeeting).not.toHaveBeenCalled();
  });

  it("asks for the length when the email did not say, and does not guess it", async () => {
    mock.readEmailMeetings.mockResolvedValue([suggested({ durationMinutes: null })]);
    load("shared", [], free, new Map(), true);
    board(true);
    await openDay("2030-10-16");
    fireEvent.click(await screen.findByRole("button", { name: /Design sync/ }));
    const sheet = await screen.findByRole("dialog", { name: "Meeting from email" });
    expect(within(sheet).getByRole("button", { name: "Add to Schedule" })).toBeDisabled();
    fireEvent.change(within(sheet).getByLabelText("Length"), { target: { value: "45" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Add to Schedule" }));
    await waitFor(() => expect(onReview).toHaveBeenCalledTimes(1));
    expect(onReview.mock.calls[0]![2]).toBe("2030-10-16T16:45:00.000Z");
  });

  it("dismisses a suggestion for good and takes it off the page", async () => {
    mock.readEmailMeetings.mockResolvedValue([suggested()]);
    mock.dismissEmailMeeting.mockResolvedValue(undefined);
    load("shared", [], free, new Map(), true);
    board(true);
    await openDay("2030-10-16");
    fireEvent.click(await screen.findByRole("button", { name: /Design sync/ }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Meeting from email" })).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(mock.dismissEmailMeeting).toHaveBeenCalledTimes(1));
    expect(mock.dismissEmailMeeting.mock.calls[0]![0].meeting.key).toBe("k1");
    await waitFor(() => expect(screen.queryByRole("region", { name: "Found in email" })).not.toBeInTheDocument());
    expect(mock.toast.success).toHaveBeenCalledWith("Dismissed. It won’t come back.", expect.anything());
  });

  it("is absent for a private agent and wherever the booking review is not available", async () => {
    mock.readEmailMeetings.mockResolvedValue([suggested()]);
    load("private", [invite()], free, new Map(), true);
    const first = board(true);
    await screen.findByRole("heading", { name: "Needs your reply" });
    expect(mock.readEmailMeetings).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "Found in email" })).not.toBeInTheDocument();
    first.unmount();
    CacheService.getInstance().clear();
    load("shared", [invite({ calendar_id: "primary", id: "evt" })], free, new Map(), true);
    board(false);
    await screen.findByRole("heading", { name: "Needs your reply" });
    expect(mock.readEmailMeetings).not.toHaveBeenCalled();
  });

  it("says plainly when email could not be checked, instead of showing no meetings, and asks for nothing", async () => {
    mock.readEmailMeetings.mockRejectedValue(new Error("down"));
    load("shared", [invite({ calendar_id: "primary", id: "evt" })], free, new Map(), true);
    board(true);
    expect(await screen.findByText("Meetings suggested by email couldn’t be checked right now.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Found in email" })).not.toBeInTheDocument();
    noConsentAsk();
    expect(screen.queryByRole("button", { name: /connect|allow|grant|enable|reconnect/i })).not.toBeInTheDocument();
  });
});

const dayInvite = (id: string, day: string, over: Partial<CalendarInvitation> = {}) =>
  invite({ calendar_id: "primary", id, title: `Meeting ${id}`, start: { dateTime: at("10:00", day) }, end: { dateTime: at("10:30", day) }, ...over });

describe("Day navigation", () => {
  it("opens on today and shows only the invitations that occur on the selected day", async () => {
    load("shared", [dayInvite("today", "14"), dayInvite("next", "15"), dayInvite("later", "17")], free, new Map(), true);
    board();
    expect(await screen.findByRole("heading", { name: "Meeting today" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Meeting next" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Today" })).toHaveAttribute("aria-current", "date");
    fireEvent.click(screen.getByRole("button", { name: "Next day" }));
    expect(await screen.findByRole("heading", { name: "Meeting next" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Meeting today" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Previous day" }));
    expect(await screen.findByRole("heading", { name: "Meeting today" })).toBeInTheDocument();
    await openDay("2030-10-17");
    expect(await screen.findByRole("heading", { name: "Meeting later" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back to today" }));
    expect(await screen.findByRole("heading", { name: "Meeting today" })).toBeInTheDocument();
    // Moving between days inside the loaded window reads nothing more.
    expect(mock.readInvitations).toHaveBeenCalledTimes(1);
  });

  it("says plainly that a day has nothing, instead of showing another day's meetings", async () => {
    load("shared", [dayInvite("today", "14")], free, new Map(), true);
    board();
    await screen.findByRole("heading", { name: "Meeting today" });
    await openDay("2030-10-15");
    expect(await screen.findByText("No invitations on this day.")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Needs your reply" })).not.toBeInTheDocument();
  });

  it("goes by the meeting's own time in the owner's zone, not the day it was sent", async () => {
    // 23:30 UTC on the 14th is already the 15th, 05:00, in Kolkata.
    load("shared", [dayInvite("late", "14", { start: { dateTime: at("23:30", "14") }, end: { dateTime: at("23:59", "14") } })], free, new Map(), true);
    board(false, "Asia/Kolkata");
    expect(await screen.findByText("No invitations today.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next day" }));
    expect(await screen.findByRole("heading", { name: "Meeting late" })).toBeInTheDocument();
    expect(screen.queryByText(/UTC|IST|GMT/)).not.toBeInTheDocument();
  });

  it("shows a recurring invitation's instance on the day it occurs", async () => {
    load("shared", [dayInvite("weekly-1014", "14", { recurring_event_id: "series" }), dayInvite("weekly-1021", "21", { recurring_event_id: "series" })], free, new Map(), true);
    board();
    expect(await screen.findByRole("heading", { name: "Meeting weekly-1014" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Meeting weekly-1021" })).not.toBeInTheDocument();
    await openDay("2030-10-21");
    expect(await screen.findByRole("heading", { name: "Meeting weekly-1021" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Meeting weekly-1014" })).not.toBeInTheDocument();
  });

  it("keeps an open offer, and its withdrawal, reachable from every day", async () => {
    const hold = { holdId: "h".repeat(32), startAt: at("15:00", "18"), endAt: at("15:30", "18"), expiresAt: at("23:00", "17") };
    load("shared", [dayInvite("offered", "16", { response_status: "declined" })], free, new Map([["primary:offered", hold]]), true);
    board();
    expect(await screen.findByRole("heading", { name: "Waiting for Maya" })).toBeInTheDocument();
    await openDay("2030-10-20");
    expect(await screen.findByRole("button", { name: "Withdraw offer" })).toBeInTheDocument();
  });

  it("keeps the chosen day while answering and refreshing", async () => {
    load("private", [dayInvite("next", "15", { calendar_id: "" })], free, new Map(), true);
    board();
    await openDay("2030-10-15");
    await screen.findByText("This time works for you");
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(mock.answerPrivately).toHaveBeenCalledTimes(1));
    expect(screen.getByLabelText("Invitation date")).toHaveValue("2030-10-15");
    expect(screen.getByRole("heading", { name: "Meeting next" })).toBeInTheDocument();
  });

  it("reads a window of its own for a day beyond the usual 60, never wider than the server allows", async () => {
    load("shared", [], free, new Map(), true);
    board();
    await screen.findByText("No invitations today.");
    await openDay("2031-02-01");
    await waitFor(() => expect(mock.readInvitations).toHaveBeenCalledTimes(2));
    const { startAt, endAt } = mock.readInvitations.mock.calls[1]![0];
    expect(startAt).toBe("2031-02-01T00:00:00.000Z");
    expect(Date.parse(endAt) - Date.parse(startAt)).toBeLessThanOrEqual(93 * 86_400_000);
  });
});

describe("Offer another time", () => {
  const openOffer = async (label = "Offer another time") => {
    fireEvent.click(await screen.findByRole("button", { name: label }));
    return screen.findByRole("dialog", { name: "Suggest a time" });
  };

  it("lists real openings even though the original request is free", async () => {
    load("shared", [dayInvite("free", "14")], free, new Map(), true);
    board();
    const dialog = await openOffer();
    await waitFor(() => expect(within(dialog).getByLabelText("Time")).toBeEnabled());
    expect(within(dialog).getByRole("option", { name: "11:00–11:30 am" })).toBeInTheDocument();
    expect(within(dialog).getByText("Free on your calendars. Maya Desai confirms after you send.")).toBeInTheDocument();
    expect(within(dialog).queryByText(/No openings|Nothing fits/)).not.toBeInTheDocument();
    expect(mock.readInvitationOpenings.mock.calls[0]![0]).toMatchObject({ custody: "shared", date: "2030-10-14", timeZone: "UTC", event: { id: "free" } });
    // The original request is never one of the offered times: the server held it back.
    expect(dialog.textContent).not.toMatch(/UTC|IST|GMT/);
    expect(within(dialog).getByLabelText("Date")).toHaveValue("2030-10-14");
  });

  it("never says there are no openings before availability has been read", async () => {
    let finish: (value: unknown) => void = () => undefined;
    mock.readInvitationOpenings.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    load("shared", [dayInvite("free", "14")], free, new Map(), true);
    board();
    const dialog = await openOffer();
    expect(within(dialog).getByText("Checking availability…")).toBeInTheDocument();
    expect(within(dialog).queryByText(/Nothing fits|No openings|No time/)).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Review suggestion" })).toBeDisabled();
    finish({ date: "2030-10-14", complete: true, limited: false, openings: [{ start_at: at("13:00"), end_at: at("13:30") }] });
    expect(await within(dialog).findByRole("option", { name: "1:00–1:30 pm" })).toBeInTheDocument();
  });

  it("reads the day again, on every calendar, whenever the date changes", async () => {
    load("shared", [dayInvite("free", "14")], free, new Map(), true);
    board();
    const dialog = await openOffer();
    await within(dialog).findByRole("option", { name: "11:00–11:30 am" });
    mock.readInvitationOpenings.mockImplementationOnce(async ({ date }: { date: string }) => ({ date, complete: true, limited: false, openings: [{ start_at: `${date}T15:00:00Z`, end_at: `${date}T15:30:00Z` }] }));
    fireEvent.change(within(dialog).getByLabelText("Date"), { target: { value: "2030-10-16" } });
    expect(await within(dialog).findByRole("option", { name: "3:00–3:30 pm" })).toBeInTheDocument();
    expect(mock.readInvitationOpenings.mock.calls.at(-1)![0]).toMatchObject({ date: "2030-10-16" });
    expect(within(dialog).queryByRole("option", { name: "11:00–11:30 am" })).not.toBeInTheDocument();
  });

  it("says a day is genuinely full, and leaves the date open to change", async () => {
    mock.readInvitationOpenings.mockImplementationOnce(async ({ date }: { date: string }) => ({ date, complete: true, limited: false, openings: [] }));
    load("shared", [dayInvite("free", "14")], free, new Map(), true);
    board();
    const dialog = await openOffer();
    expect(await within(dialog).findByText("Nothing fits the full 30 minutes on this day. Choose another date.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Review suggestion" })).toBeDisabled();
    expect(within(dialog).getByLabelText("Date")).toBeEnabled();
    expect(within(dialog).queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });

  it("keeps an unread day apart from a full one, and can read it again", async () => {
    mock.readInvitationOpenings.mockImplementationOnce(async ({ date }: { date: string }) => ({ date, complete: false, limited: false, openings: [] }));
    load("shared", [dayInvite("free", "14")], free, new Map(), true);
    board();
    const dialog = await openOffer();
    expect(await within(dialog).findByText(/Some calendars couldn’t be checked for this day, so no times are suggested\./)).toBeInTheDocument();
    expect(within(dialog).queryByText(/Nothing fits/)).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
    expect(await within(dialog).findByRole("option", { name: "11:00–11:30 am" })).toBeInTheDocument();
    expect(mock.readInvitationOpenings).toHaveBeenCalledTimes(2);
  });

  it("says a read that failed failed, instead of calling the day empty", async () => {
    mock.readInvitationOpenings.mockRejectedValueOnce(new Error("down"));
    load("shared", [dayInvite("free", "14")], free, new Map(), true);
    board();
    const dialog = await openOffer();
    expect(await within(dialog).findByText(/Availability couldn’t be checked for this day\./)).toBeInTheDocument();
    expect(within(dialog).queryByText(/Nothing fits|No openings/)).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("starts on the invitation's own day, and never on a day that has already passed", async () => {
    load("shared", [dayInvite("tomorrow", "15")], free, new Map(), true);
    board();
    await openDay("2030-10-15");
    const dialog = await openOffer();
    expect(within(dialog).getByLabelText("Date")).toHaveValue("2030-10-15");
    expect(within(dialog).getByLabelText("Date")).toHaveAttribute("min", "2030-10-14");
  });
});
