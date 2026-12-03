import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  readInvitations: vi.fn(), readInvitationCheck: vi.fn(), readInvitationHolds: vi.fn(),
  answerPrivately: vi.fn(), withdrawOffer: vi.fn(), declineWithoutEmail: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/calendar/calendar-invitation-reads", async original => ({
  ...(await original<typeof import("@/lib/calendar/calendar-invitation-reads")>()),
  readInvitations: mock.readInvitations, readInvitationCheck: mock.readInvitationCheck, readInvitationHolds: mock.readInvitationHolds,
}));
vi.mock("@/lib/calendar/calendar-invitation-replies", async original => ({
  ...(await original<typeof import("@/lib/calendar/calendar-invitation-replies")>()),
  answerPrivately: mock.answerPrivately, withdrawOffer: mock.withdrawOffer, declineWithoutEmail: mock.declineWithoutEmail,
}));
vi.mock("@/lib/morphy-ux/morphy", () => ({ morphyToast: mock.toast }));
import { CalendarInvitationsBoard } from "@/components/calendar/calendar-invitations-board";
import { CacheService } from "@/lib/services/cache-service";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import type { InvitationCheck } from "@/lib/calendar/calendar-invitation-model";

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
function board() {
  return render(<CalendarInvitationsBoard userId="owner" accountId="default" accountEmail="me@example.test" zone="UTC" now={NOW} getIdToken={async () => "token"} onConnect={vi.fn()} onSchedule={onSchedule} />);
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  CacheService.getInstance().clear(); vi.clearAllMocks();
  mock.answerPrivately.mockResolvedValue({ calendar: "accepted", email: "not_sent", calendar_error: null, email_error: null });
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
    expect(screen.getByText(/UTC\+00:00|UTC/)).toBeInTheDocument();
    expect(screen.getByText("Google Meet")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Join" })).toBeInTheDocument();
    expect(await screen.findByText("This time works for you")).toBeInTheDocument();
    expect(screen.getByText("You’re free for all 30 minutes on your connected calendar.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "From One" })).toBeInTheDocument();
    fireEvent.click(screen.getByText("Compare times"));
    expect(screen.getByText("1 calendar checked")).toBeInTheDocument();
    // The window and the invitation are asked for exactly as the pod requires; no calendar id exists to send.
    expect(mock.readInvitationCheck.mock.calls[0]![0]).toMatchObject({ custody: "private", event: { id: "a".repeat(64) }, timeZone: "UTC" });
  });

  it("never offers another time, because a private agent can neither email nor hold", async () => {
    load("private", [invite()], busy);
    board();
    expect(await screen.findByText("You’re booked for all 30 minutes")).toBeInTheDocument();
    expect(screen.getByText("Client call overlaps this request.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Offer|Find a time/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Decline Design review" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Accept 10:00 am" })).toBeInTheDocument();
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

  it("declines with the owner's one-line reason and no email", async () => {
    mock.answerPrivately.mockResolvedValue(done);
    load("private", [invite()]);
    board();
    fireEvent.click(await screen.findByRole("button", { name: "Decline Design review" }));
    const sheet = await screen.findByRole("dialog", { name: "Decline Design review" });
    expect(within(sheet).getByText(/No email is sent/)).toBeInTheDocument();
    fireEvent.change(within(sheet).getByLabelText(/Reason/), { target: { value: "I have another commitment." } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Decline" }));
    await waitFor(() => expect(mock.answerPrivately).toHaveBeenCalledTimes(1));
    expect(mock.answerPrivately.mock.calls[0]![1]).toEqual({ response: "declined", reason: "I have another commitment." });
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
