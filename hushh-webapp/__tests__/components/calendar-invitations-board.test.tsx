import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  readInvitations: vi.fn(), readInvitationCheck: vi.fn(), readInvitationHolds: vi.fn(), readInvitationOpenings: vi.fn(), readInvitationDayView: vi.fn(),
  answerPrivately: vi.fn(), withdrawOffer: vi.fn(), declineWithoutEmail: vi.fn(), draftEmail: vi.fn(), sendEmailReply: vi.fn(),
  accounts: vi.fn(), prepare: vi.fn(), deliver: vi.fn(), status: vi.fn(),
  readEmailMeetings: vi.fn(), dismissEmailMeeting: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/services/private-google-connections", async original => ({
  ...(await original<typeof import("@/lib/services/private-google-connections")>()), privateGoogleAccounts: mock.accounts,
}));
vi.mock("@/lib/services/gmail-receipts-service", () => ({ GmailReceiptsService: { getStatus: mock.status } }));
vi.mock("@/lib/services/email-delivery-service", async original => ({
  ...(await original<typeof import("@/lib/services/email-delivery-service")>()),
  EmailDeliveryService: { prepare: mock.prepare, send: mock.deliver },
}));
vi.mock("@/lib/calendar/calendar-invitation-reads", async original => ({
  ...(await original<typeof import("@/lib/calendar/calendar-invitation-reads")>()),
  readInvitations: mock.readInvitations, readInvitationCheck: mock.readInvitationCheck, readInvitationHolds: mock.readInvitationHolds,
  readInvitationOpenings: mock.readInvitationOpenings, readInvitationDayView: mock.readInvitationDayView,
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
vi.mock("@hushh/morphy/ui/morphy", () => ({ morphyToast: mock.toast }));
import { CalendarInvitationsBoard, type InvitationSummary } from "@/components/calendar/calendar-invitations-board";
import { personTone } from "@/lib/calendar/calendar-person-tone";
import type { CalendarHusshPeople } from "@/lib/calendar/calendar-hussh-people";
import { notifyCalendarChanged } from "@/lib/calendar/calendar-refresh";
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
function board(withEmail = false, zone = "UTC", extra: { onReconnectAccount?: (accountId: string) => void; knownPeople?: CalendarHusshPeople; onSummary?: (summary: InvitationSummary) => void } = {}) {
  return render(<CalendarInvitationsBoard userId="owner" accountId="default" accountEmail="me@example.test" zone={zone} now={NOW} getIdToken={async () => "token"} onConnect={vi.fn()} onSchedule={onSchedule} {...extra} {...(withEmail ? { onReviewFollowupMeeting: onReview } : {})} />);
}

/** One local day for proposing a time: the owner free, Maya busy 3:00 to 3:30 pm, and Guest One's calendar not shared. */
const dayView = (date: string, over: Record<string, unknown> = {}) => ({
  date, original: null,
  you: { complete: true, accounts: [], busy: [] as { start: number; end: number }[] },
  people: [
    { key: "p0", label: "Maya Desai", organizer: true, state: "known", reason: null, busy: [{ start: Date.parse(`${date}T15:00:00Z`), end: Date.parse(`${date}T15:30:00Z`) }] },
    { key: "p1", label: "Guest One", organizer: false, state: "unknown", reason: "not_shared", busy: [] },
  ],
  ...over,
});
const owner = (busy: [string, string][], over: Record<string, unknown> = {}) => ({ complete: true, accounts: [], busy: busy.map(([from, to]) => ({ start: Date.parse(from), end: Date.parse(to) })), ...over });

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  CacheService.getInstance().clear(); vi.clearAllMocks();
  mock.answerPrivately.mockResolvedValue({ calendar: "accepted", email: "not_sent", calendar_error: null, email_error: null });
  mock.readEmailMeetings.mockResolvedValue([]);
  mock.accounts.mockResolvedValue([{ email: "me@example.test", accountId: "selected", credentialId: "login",
    isDefault: false, status: "connected", capabilities: { manage: true } }]);
  mock.status.mockResolvedValue({ connected: true, google_email: "me@example.test", send_permission_granted: true });
  mock.prepare.mockResolvedValue({ actionId: "verified", senderLabel: "me@example.test" });
  mock.deliver.mockResolvedValue({ actionId: "verified", outcomeUnknown: false });
  // Whatever day is asked for, a full read finds one 11:00 opening on it.
  mock.readInvitationOpenings.mockImplementation(async ({ date }: { date: string }) => ({ date, complete: true, limited: false, accounts: [], openings: [{ start_at: `${date}T11:00:00Z`, end_at: `${date}T11:30:00Z` }] }));
  mock.readInvitationDayView.mockImplementation(async ({ date }: { date: string }) => dayView(date));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("Invitations for a private agent's own login", () => {
  it("shows the artifact's card: organizer, request, place, One's advice, and the calendars it checked", async () => {
    load("private", [invite()]);
    board();
    expect(await screen.findByRole("heading", { name: "Needs your reply" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Design review" })).toBeInTheDocument();
    // The time is plain text on its own line; who asked is the face beside it, named for a screen reader.
    expect(screen.getByText("10:00–10:30 AM").closest("button")).toBeNull();
    expect(screen.getByRole("img", { name: "Maya Desai" })).toBeInTheDocument();
    expect(screen.queryByText(/with Maya/)).not.toBeInTheDocument();
    expect(screen.getByText("Requested time")).toBeInTheDocument();
    // Times read cleanly in the owner's zone, with no weekday and no zone suffix anywhere on the card.
    expect(screen.queryByText(/UTC|IST|GMT|Mon ·/)).not.toBeInTheDocument();
    await waitForCheck();
    expect(screen.queryByText(/me@example\.test|maya@example\.test/)).not.toBeInTheDocument();
    for (const gone of [/This time works for you/, /free for all 30 minutes/, /Compare times/, /Google Meet/]) expect(screen.queryByText(gone)).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "From One" })).not.toBeInTheDocument();
    // Decline on the left, Accept on the right (Screenshot 9 order).
    const [accept, decline] = [screen.getByRole("button", { name: "Accept" }), screen.getByRole("button", { name: "Decline Design review" })];
    expect(decline.compareDocumentPosition(accept) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(accept.compareDocumentPosition(decline) & Node.DOCUMENT_POSITION_FOLLOWING).toBeFalsy();
    expect(within(screen.getByRole("group", { name: "Invitation response" })).getAllByRole("button").map(button => button.textContent)).toEqual(["Decline", "Maybe", "Accept"]);
    // The window and the invitation are asked for exactly as the pod requires; no calendar id exists to send.
    expect(mock.readInvitationCheck.mock.calls[0]![0]).toMatchObject({ custody: "private", event: { id: "a".repeat(64) }, timeZone: "UTC" });
  });

  it("flags a partial calendar read so the banner cannot claim there are no pending invitations", async () => {
    load("private", []);
    mock.readInvitations.mockResolvedValueOnce({
      events: [], custody: "private", account_email: "me@example.test", pending_count: 0,
      unreadable_calendars: [{ id: "work", name: "Work" }], complete: false, time_zone: "UTC",
      start_at: at("00:00"), end_at: at("00:00", "20"),
    });
    const onSummary = vi.fn();
    board(false, "UTC", { onSummary });
    await waitFor(() => expect(onSummary).toHaveBeenLastCalledWith(expect.objectContaining({ ready: true, failed: true, needs: 0 })));
  });

  it("shows an organizer's coloured initials when they have no HUSSH photo", async () => {
    load("private", [
      invite({ id: "a".repeat(64), title: "Design review" }),
      invite({ id: "c".repeat(64), title: "Roadmap sync", organizer: { email: "jordan@example.test", displayName: "Jordan Lee" } }),
    ]);
    board();
    await screen.findByRole("heading", { name: "Design review" });
    const face = (title: string) => screen.getByRole("heading", { name: title }).closest("header")!.querySelector('[data-slot="avatar"]')!;
    expect(face("Design review").getAttribute("aria-label")).toBe("Maya Desai");
    expect(face("Design review")).toHaveAttribute("data-tone", String(personTone("Maya Desai")));
    expect(face("Design review").textContent).toBe("MD");
    expect(face("Design review").querySelector("svg")).toBeNull();
    expect(face("Roadmap sync").textContent).toBe("JL");
    expect(face("Roadmap sync")).toHaveAttribute("data-tone", String(personTone("Jordan Lee")));
    expect(screen.queryByText(/with (Maya|Jordan)/)).not.toBeInTheDocument();
  });

  it("shows an organizer's verified profile photo when the read returned one, and initials for everyone else", async () => {
    class LoadedImage {
      onload: (() => void) | null = null; onerror: (() => void) | null = null; referrerPolicy = "";
      private listeners: Array<() => void> = [];
      addEventListener(type: string, listener: () => void) { if (type === "load") this.listeners.push(listener); }
      removeEventListener() {}
      set src(_value: string) { queueMicrotask(() => { this.onload?.(); this.listeners.forEach(listener => listener()); }); }
    }
    vi.stubGlobal("Image", LoadedImage);
    const photo = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAen63NgAAAAASUVORK5CYII=";
    load("private", [
      invite({ id: "a".repeat(64), title: "Design review" }),
      invite({ id: "b".repeat(64), title: "Roadmap sync", organizer: { email: "jordan@example.test", displayName: "Jordan Lee" } }),
    ]);
    mock.readInvitations.mockResolvedValue({
      events: [
        invite({ id: "a".repeat(64), title: "Design review" }),
        invite({ id: "b".repeat(64), title: "Roadmap sync", organizer: { email: "jordan@example.test", displayName: "Jordan Lee" } }),
      ],
      custody: "private", account_email: "me@example.test", pending_count: 2, unreadable_calendars: [], complete: true, time_zone: "UTC",
      start_at: at("00:00"), end_at: at("00:00", "20"),
      people: { "maya@example.test": { userId: "maya-user", displayName: "Maya Desai", photoUrl: photo } },
    });
    board();
    await screen.findByRole("heading", { name: "Design review" });
    const avatarOf = (title: string) => screen.getByRole("heading", { name: title }).closest("header")!.querySelector('[data-slot="avatar"]')!;
    await waitFor(() => expect(avatarOf("Design review").querySelector("img")?.getAttribute("src")).toBe(photo));
    expect(avatarOf("Design review").querySelector("[data-person-avatar]")).toBeNull();
    expect(avatarOf("Roadmap sync").querySelector("img")).toBeNull();
    expect(avatarOf("Roadmap sync").textContent).toBe("JL");
    fireEvent.error(avatarOf("Design review").querySelector("img")!);
    expect(avatarOf("Design review").querySelector("img")).toBeNull();
    expect(avatarOf("Design review")).toHaveAttribute("aria-label", "Maya Desai");
    expect(avatarOf("Design review")).toHaveAttribute("data-tone", String(personTone("Maya Desai")));
    expect(avatarOf("Design review").textContent).toBe("MD");
    vi.unstubAllGlobals();
  });

  it("takes faces from the owner's Connections for a private agent only, matched on this device", async () => {
    class LoadedImage {
      onload: (() => void) | null = null; onerror: (() => void) | null = null; referrerPolicy = "";
      private listeners: Array<() => void> = [];
      addEventListener(type: string, listener: () => void) { if (type === "load") this.listeners.push(listener); }
      removeEventListener() {}
      set src(_value: string) { queueMicrotask(() => { this.onload?.(); this.listeners.forEach(listener => listener()); }); }
    }
    vi.stubGlobal("Image", LoadedImage);
    const photo = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAen63NgAAAAASUVORK5CYII=";
    const knownPeople = new Map([["maya@example.test", { userId: "maya-user", displayName: "Maya Desai", photoUrl: photo }]]);
    const avatar = () => screen.getByRole("heading", { name: "Design review" }).closest("header")!.querySelector('[data-slot="avatar"]')!;

    load("private", [invite()]);
    const first = board(false, "UTC", { knownPeople });
    await screen.findByRole("heading", { name: "Design review" });
    await waitFor(() => expect(avatar().querySelector("img")?.getAttribute("src")).toBe(photo));
    first.unmount();

    // A shared account's guests come only from the hub's current verified match, never a remembered address.
    CacheService.getInstance().clear();
    load("shared", [invite()]);
    board(false, "UTC", { knownPeople });
    await screen.findByRole("heading", { name: "Design review" });
    expect(avatar().querySelector("img")).toBeNull();
    expect(avatar().textContent).toBe("MD");
    vi.unstubAllGlobals();
  });

  it("offers the soonest opening even when Calendar holds are switched off", async () => {
    load("private", [invite()], busy, new Map(), true);
    const first = board();
    // A clash shows the amber Overlaps line and the clickable Offer time button (Screenshot 9).
    const overlap = await screen.findByRole("button", { name: /Overlaps Client call/ });
    expect(overlap.closest("header")).toBeNull();
    expect(overlap.closest("article")).toHaveAttribute("data-needs-reply", "true");
    expect(await screen.findByRole("button", { name: "Offer 11:00–11:30 AM" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Decline Design review" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Accept" })).toBeInTheDocument();
    first.unmount();
    CacheService.getInstance().clear();
    load("private", [invite()], busy, new Map(), false);
    board();
    expect(await screen.findByRole("button", { name: /Overlaps Client call/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Offer 11:00–11:30 AM" })).toBeInTheDocument();
  });

  it("accepts a free time at once, and a busy time only after the owner confirms the clash", async () => {
    load("private", [invite()], free);
    const first = board();
    await waitForCheck();
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(mock.answerPrivately).toHaveBeenCalledTimes(1));
    expect(mock.answerPrivately.mock.calls[0]![1]).toEqual({ response: "accepted", acceptConflicts: false });
    first.unmount();

    mock.answerPrivately.mockClear();
    load("private", [invite()], busy);
    board();
    fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
    const sheet = await screen.findByRole("dialog", { name: "Accept this invitation?" });
    expect(within(sheet).getByText("Client call")).toBeInTheDocument();
    expect(mock.answerPrivately).not.toHaveBeenCalled();
    fireEvent.click(within(sheet).getByRole("button", { name: "Accept anyway" }));
    await waitFor(() => expect(mock.answerPrivately).toHaveBeenCalledTimes(1));
    expect(mock.answerPrivately.mock.calls[0]![1]).toEqual({ response: "accepted", acceptConflicts: true });
  });

  it("keeps an uncertain acceptance explicit without disclosing other calendars or polling", async () => {
    const partial: InvitationCheck = { ...free, state: "unknown", complete: false, uncheckedNames: ["work@example.test"] };
    load("private", [invite()], partial);
    board();
    await waitForCheck();
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    const sheet = await screen.findByRole("dialog", { name: "Accept this invitation?" });
    expect(within(sheet).getByText(/couldn’t confirm you’re free/)).toBeVisible();
    expect(within(sheet).queryByText(/work@example|Check again/)).toBeNull();
    const cancel = within(sheet).getByRole("button", { name: "Cancel" });
    const accept = within(sheet).getByRole("button", { name: "Accept anyway" });
    expect(cancel.compareDocumentPosition(accept) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(cancel);
    expect(mock.answerPrivately).not.toHaveBeenCalled();
  });

  it("drops an open conflict confirmation when the invitation moves", async () => {
    load("private", [invite()], busy);
    board();
    await waitForCheck();
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    expect(await screen.findByRole("button", { name: "Accept anyway" })).toBeVisible();
    load("private", [invite({ start: { dateTime: at("12:00") }, end: { dateTime: at("12:30") } })]);
    act(() => { notifyCalendarChanged("owner"); });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mock.answerPrivately).not.toHaveBeenCalled();
  });

  it("rechecks an aborted read when returning to the same invitation", async () => {
    load("private", [invite()]);
    mock.readInvitationCheck.mockReturnValueOnce(new Promise(() => {}));
    const previous = board();
    await waitFor(() => expect(mock.readInvitationCheck).toHaveBeenCalledTimes(1));
    previous.unmount();
    board();
    await waitForCheck();
    expect(mock.readInvitationCheck).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Accept" })).toBeEnabled();
  });

  it("shows an all-day event as all day, never as a meeting at that time", async () => {
    load("private", [invite()], { ...busy, clashes: [{ title: "Annual leave", start: { date: "2026-11-25" }, end: { date: "2026-11-26" }, accountEmail: null }] });
    board();
    await waitForCheck();
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    const sheet = await screen.findByRole("dialog", { name: "Accept this invitation?" });
    expect(within(sheet).getByText("Annual leave")).toBeInTheDocument();
    expect(within(sheet).getByText("All day")).toBeInTheDocument();
    expect(within(sheet).queryByText(/at that time/)).not.toBeInTheDocument();
    expect(within(sheet).queryByRole("button", { name: "Check again" })).not.toBeInTheDocument();
  });

  it("keeps Accept off until the whole-interval check has answered", async () => {
    let answer: (value: InvitationCheck) => void = () => {};
    load("private", [invite()]);
    mock.readInvitationCheck.mockReturnValue(new Promise<InvitationCheck>(resolve => { answer = resolve; }));
    board();
    expect(await screen.findByRole("button", { name: "Accept" })).toBeDisabled();
    // The check runs without a "Checking" line that would appear and vanish inside the card.
    expect(screen.queryByText("Checking your calendars…")).not.toBeInTheDocument();
    answer(free);
    await waitFor(() => expect(screen.getByRole("button", { name: "Accept" })).toBeEnabled());
    expect(mock.answerPrivately).not.toHaveBeenCalled();
  });

  it("never calls an unreadable time free, and lets the owner try the check again", async () => {
    load("private", [invite()], "fail");
    board();
    expect(await screen.findByText("This time couldn’t be checked")).toBeInTheDocument();
    const card = screen.getByRole("article", { name: "Design review" });
    expect(card).not.toHaveAttribute("data-status", "free");
    mock.readInvitationCheck.mockResolvedValue(free);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(card).toHaveAttribute("data-status", "free"));
    expect(screen.queryByText("This time couldn’t be checked")).not.toBeInTheDocument();
  });

  it("opens Invitation Detail with Going? Yes/No/Maybe and automatically transitions No into Decline invitation (Screenshots 6 & 7)", async () => {
    mock.declineWithoutEmail.mockResolvedValue(done);
    mock.draftEmail.mockRejectedValue(new EmailDeliveryError("Connect Gmail to continue.", 409, "GMAIL_NOT_CONNECTED"));
    load("private", [invite({ location: "Indiranagar, Bengaluru", conference_url: null })]);
    board();
    fireEvent.click(await screen.findByRole("button", { name: "Design review" }));
    const detail = await screen.findByRole("dialog");
    expect(within(detail).getByText("Going?")).toBeInTheDocument();
    expect(within(detail).getByRole("radio", { name: "Yes" })).toBeInTheDocument();
    expect(within(detail).getByRole("radio", { name: "No" })).toBeInTheDocument();
    expect(within(detail).getByRole("radio", { name: "Maybe" })).toBeInTheDocument();
    // Guests are folded until asked for.
    const guests = within(detail).getByRole("button", { name: "1 guest" });
    expect(guests).toHaveAttribute("aria-expanded", "false");
    expect(within(detail).queryByText("Organizer")).not.toBeInTheDocument();
    fireEvent.click(guests);
    expect(within(detail).getByText("Organizer")).toBeInTheDocument();
    expect(within(detail).queryByText(/agenda on the invite|Leave by/)).not.toBeInTheDocument();
    fireEvent.click(within(detail).getByRole("radio", { name: "No" }));
    const declineDialog = await screen.findByRole("dialog");
    expect(within(declineDialog).getByRole("heading", { name: "Decline invitation" })).toBeInTheDocument();
    fireEvent.click(within(declineDialog).getByRole("button", { name: "Another commitment" }));
    fireEvent.click(within(declineDialog).getByRole("button", { name: "Draft email" }));
    const connectorPopup = await screen.findByRole("dialog", { name: "Connect Gmail" });
    expect(within(connectorPopup).getByRole("link", { name: "Connect Gmail" })).toHaveAttribute("href", expect.stringContaining("connector%3Agmail"));
    fireEvent.click(within(connectorPopup).getByRole("button", { name: "Decline on Calendar only" }));
    await waitFor(() => expect(mock.declineWithoutEmail).toHaveBeenCalledTimes(1));
    expect(mock.declineWithoutEmail.mock.calls[0]![0]).toMatchObject({ custody: "private" });
    expect(mock.declineWithoutEmail.mock.calls[0]![1]).toBe("Another commitment");
    await waitFor(() => expect(mock.toast.success).toHaveBeenCalledWith("Invitation declined.", expect.anything()));
  });

  it("opens the invitation window from the card, with the organizer's request in its prep brief", async () => {
    load("private", [invite()]);
    board();
    const card = await screen.findByRole("article", { name: "Design review" });
    // The card's only way into the invitation is its title, which is stretched over the whole card.
    expect(within(card).queryByRole("button", { name: /Original invitation|10:00/ })).not.toBeInTheDocument();
    fireEvent.click(within(card).getByRole("button", { name: "Design review" }));
    const detail = await screen.findByRole("dialog", { name: "Design review" });
    fireEvent.click(within(detail).getByRole("button", { name: "Prep brief" }));
    expect(within(detail).getByText("Agenda: Maya Desai invited you to review the latest designs.")).toBeInTheDocument();
  });

  it.each(["accepted", "declined"] as const)("keeps %s details readable without any second reply", async response_status => {
    load("private", [invite({ response_status })]);
    board();
    await screen.findByRole("heading", { name: "Responded" });
    expect(screen.queryByRole("button", { name: /Undo|^Change$/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Design review" }));
    const detail = await screen.findByRole("dialog", { name: "Design review" });
    for (const choice of within(detail).getAllByRole("radio")) expect(choice).toBeDisabled();
    expect(within(detail).queryByRole("button", { name: /Decline invitation|Edit invitation time|Offer another/ })).toBeNull();
    expect(mock.readInvitationCheck).not.toHaveBeenCalled();
    expect(mock.answerPrivately).not.toHaveBeenCalled();
    expect(onSchedule).not.toHaveBeenCalled();
  });

  it("offers a final Yes or No after Maybe and rechecks for conflicts", async () => {
    load("private", [invite({ response_status: "tentative" })]);
    board();
    fireEvent.click(await screen.findByRole("button", { name: "Change" }));
    expect(await screen.findByRole("radio", { name: "Maybe" })).toBeDisabled();
    expect(screen.getByRole("radio", { name: "No" })).toBeEnabled();
    // Choosing Yes sends nothing: Not now takes it back, and only Send answers.
    fireEvent.click(screen.getByRole("radio", { name: "Yes" }));
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(screen.getByRole("radio", { name: "Maybe" })).toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: "Yes" }));
    expect(mock.answerPrivately).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mock.answerPrivately).toHaveBeenCalledTimes(1));
    expect(mock.readInvitationCheck).toHaveBeenCalledTimes(1);
    expect(mock.answerPrivately.mock.calls[0]![1]).toEqual({ response: "accepted", acceptConflicts: false });
  });
});

describe("Invitations for a shared owner", () => {
  it("recommends the soonest opening that fits and offers it", async () => {
    load("shared", [invite({ calendar_id: "primary", id: "evt" })], busy);
    board();
    expect(await screen.findByRole("button", { name: "Offer 11:00–11:30 AM" })).toBeInTheDocument();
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

  it("declines without asking for a reason, and offers quick reasons that can be taken back", async () => {
    load("shared", [invite({ calendar_id: "primary", id: "evt" })]);
    board();
    fireEvent.click(await screen.findByRole("button", { name: "Decline Design review" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Decline invitation" })).toBeInTheDocument();
    const input = within(dialog).getByLabelText("One-line reason for Maya Desai (optional)") as HTMLInputElement;
    expect(input.value).toBe("");
    expect(within(dialog).getByRole("button", { name: "Decline" })).toBeEnabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Travelling" }));
    expect(input.value).toBe("Travelling");
    fireEvent.click(within(dialog).getByRole("button", { name: "Travelling" }));
    expect(input.value).toBe("");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close decline invitation" }));
    expect(screen.queryByRole("heading", { name: "Decline invitation" })).toBeNull();
    expect(mock.declineWithoutEmail).not.toHaveBeenCalled();
    expect(mock.draftEmail).not.toHaveBeenCalled();
  });
});

const plan = (over: object = {}) => ({
  draft: { recipient: "maya@example.test", subject: "Unable to attend: Design review", body: "Hi Maya,\n\nI have another commitment.", senderLabel: null },
  reason: "I have another commitment.", opening: null, review: null, ...over,
});
const noConsentAsk = () => expect(screen.queryByText(/connect gmail|reconnect mail|allow mail|grant mail|enable mail|sign in to google/i)).not.toBeInTheDocument();

describe("One's suggested time on a clashing invitation", () => {
  it("opens Offer another time on the suggested time, and never calls an unread calendar free", async () => {
    load("shared", [invite({ calendar_id: "primary", id: "evt" })], busy);
    board();
    expect(await screen.findByText("Overlaps Client call")).toBeInTheDocument();
    const offerBtn = await screen.findByRole("button", { name: "Offer 11:00–11:30 AM" });
    // Guest One's calendar is not shared -> shown as Unknown, NEVER Free!
    expect(await screen.findByText("Guest's availability unknown")).toBeInTheDocument();
    fireEvent.click(offerBtn);
    const dialog = await screen.findByRole("dialog", { name: "Offer another time" });
    expect(within(dialog).getByLabelText("Start time")).toHaveValue("11:00");
    const list = await within(dialog).findByRole("list", { name: "Who is free" });
    const states = Object.fromEntries(within(list).getAllByRole("listitem").map(row => [row.children[1]!.textContent, row.lastElementChild!.textContent]));
    expect(states).toEqual({ You: "Free", "Maya Desai": "Free", "Guest One": "Not shared" });
    expect(mock.readInvitationDayView).toHaveBeenCalledWith(expect.objectContaining({ date: "2030-10-14" }));
  });

  it("says who is busy at the chosen time, and follows the time the owner picks", async () => {
    mock.readInvitationDayView.mockImplementation(async ({ date }: { date: string }) => dayView(date, { people: [
      { key: "p0", label: "Maya Desai", organizer: true, state: "known", reason: null, busy: [{ start: Date.parse(at("11:15")), end: Date.parse(at("11:45")) }] },
    ] }));
    load("shared", [invite({ calendar_id: "primary", id: "evt" })], busy);
    board();
    expect(await screen.findByText("Maya is busy")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Offer 11:00–11:30 AM" }));
    const dialog = await screen.findByRole("dialog", { name: "Offer another time" });
    const list = await within(dialog).findByRole("list", { name: "Who is free" });
    expect(within(list).getByText("Busy")).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText("Start time"), { target: { value: "12:00" } });
    expect(within(dialog).getByLabelText("End time")).toHaveValue("12:30");
    expect(within(list).queryByText("Busy")).not.toBeInTheDocument();
  });

  it("reviews draft from Offer another time dialog without sending yet", async () => {
    load("shared", [invite({ calendar_id: "primary", id: "evt" })], busy);
    board();
    fireEvent.click(await screen.findByRole("button", { name: "Offer 11:00–11:30 AM" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Review draft" })).toBeEnabled());
    fireEvent.click(within(dialog).getByRole("button", { name: "Review draft" }));
    await screen.findByRole("dialog", { name: "Mail draft" });
    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toContain("11:00–11:30 AM UTC");
    expect(mock.sendEmailReply).not.toHaveBeenCalled();
  });
});

describe("Email, offered times and holds, for either hosting", () => {
  it("keeps a reason and an edited draft through unrelated refreshes but closes them if the time changes", async () => {
    mock.draftEmail.mockResolvedValue(plan());
    load("private", [invite()]);
    board();
    fireEvent.click(await screen.findByRole("button", { name: "Decline Design review" }));
    const reason = "I have another commitment.";
    fireEvent.change(screen.getByLabelText("One-line reason for Maya Desai (optional)"), { target: { value: reason } });
    const refresh = async (event: CalendarInvitation, reads: number) => {
      load("private", [event]);
      act(() => { notifyCalendarChanged("owner"); });
      await waitFor(() => expect(mock.readInvitationCheck).toHaveBeenCalledTimes(reads));
    };
    await refresh(invite(), 2);
    expect(screen.getByLabelText("One-line reason for Maya Desai (optional)")).toHaveValue(reason);
    fireEvent.click(screen.getByRole("button", { name: "Draft email" }));
    const message = "Can we meet next week?";
    fireEvent.change(await screen.findByLabelText("Message"), { target: { value: message } });
    await refresh(invite(), 3);
    expect(screen.getByLabelText("Message")).toHaveValue(message);
    await refresh(invite({ end: { dateTime: at("11:00") } }), 4);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mock.sendEmailReply).not.toHaveBeenCalled();
    expect(mock.declineWithoutEmail).not.toHaveBeenCalled();
  });

  it("turns one line into an editable email and sends exactly what the owner left", async () => {
    mock.draftEmail.mockResolvedValue(plan());
    mock.sendEmailReply.mockResolvedValue({ calendar: "declined", email: "sent", calendar_error: null, email_error: null });
    load("private", [invite()]);
    board();
    fireEvent.click(await screen.findByRole("button", { name: "Decline Design review" }));
    const declineDialog = await screen.findByRole("dialog");
    fireEvent.change(within(declineDialog).getByLabelText("One-line reason for Maya Desai (optional)"), { target: { value: "I have another commitment." } });
    fireEvent.click(within(declineDialog).getByRole("button", { name: "Draft email" }));
    const review = await screen.findByRole("dialog", { name: "Mail draft" });
    expect(mock.draftEmail.mock.calls[0]![0]).toMatchObject({ custody: "private" });
    expect(mock.draftEmail.mock.calls[0]![1]).toMatchObject({ reason: "I have another commitment." });
    expect(within(review).getByText("maya@example.test")).toBeInTheDocument();
    expect(within(review).getByText("Unable to attend: Design review")).toBeInTheDocument();
    expect(mock.sendEmailReply).not.toHaveBeenCalled();
    fireEvent.change(within(review).getByLabelText("Message"), { target: { value: "Hi Maya, I cannot make it, sorry." } });
    fireEvent.click(within(review).getByRole("button", { name: "Approve and send" }));
    await waitFor(() => expect(mock.sendEmailReply).toHaveBeenCalledTimes(1));
    expect(mock.sendEmailReply.mock.calls[0]![2]).toBe("Hi Maya, I cannot make it, sorry.");
    expect(mock.sendEmailReply.mock.calls[0]![1].draft.recipient).toBe("maya@example.test");
    await waitFor(() => expect(mock.toast.success).toHaveBeenCalledWith("Invitation declined. Reply sent to Maya.", expect.anything()));
  });

  it("shows Connect Gmail popup with Calendar-only fallback when Mail is disconnected", async () => {
    mock.draftEmail.mockRejectedValue(new EmailDeliveryError("Connect Gmail to continue. Your draft is still here.", 409, "GMAIL_NOT_CONNECTED"));
    load("private", [invite()]);
    board();
    fireEvent.click(await screen.findByRole("button", { name: "Decline Design review" }));
    const declineDialog = await screen.findByRole("dialog");
    fireEvent.click(within(declineDialog).getByRole("button", { name: "Another commitment" }));
    fireEvent.click(within(declineDialog).getByRole("button", { name: "Draft email" }));
    const popup = await screen.findByRole("dialog", { name: "Connect Gmail" });
    expect(within(popup).getByRole("link", { name: "Connect Gmail" })).toHaveAttribute("href", expect.stringContaining("connector%3Agmail"));
    expect(mock.sendEmailReply).not.toHaveBeenCalled();
    expect(within(popup).getByRole("button", { name: "Decline on Calendar only" })).toBeEnabled();
  });

  async function openOffer() {
    load("private", [invite()], busy);
    board();
    fireEvent.click(await screen.findByRole("button", { name: "Offer 11:00–11:30 AM" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Review draft" })).toBeEnabled());
    fireEvent.click(within(dialog).getByRole("button", { name: "Review draft" }));
    return within(await screen.findByRole("dialog", { name: "Mail draft" }));
  }

  it("sends edited text once on a double tap and never declines or holds", async () => {
    const review = await openOffer();
    expect(review.getByText("me@example.test")).toBeVisible();
    expect(review.getByLabelText("Message")).toHaveValue("Hi Maya,\n\nCould we meet on Mon 14 Oct, 11:00–11:30 AM UTC instead?");
    expect(mock.prepare).not.toHaveBeenCalled();
    fireEvent.change(review.getByLabelText("Message"), { target: { value: "How about 11?" } });
    const send = review.getByRole("button", { name: "Send proposal" });
    const form = review.getByRole("textbox").closest("form")!;
    // Both activations arrive before React commits the disabled state.
    act(() => {
      send.click();
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await waitFor(() => expect(mock.toast.success).toHaveBeenCalledWith("Proposal sent to Maya.", expect.anything()));
    expect(mock.prepare).toHaveBeenCalledTimes(1);
    expect(mock.deliver).toHaveBeenCalledTimes(1);
    expect(mock.deliver.mock.calls[0]![0].draft).toMatchObject({ to: "maya@example.test", body: "How about 11?", senderMailbox: { account: "selected" } });
    expect(mock.sendEmailReply).not.toHaveBeenCalled();
    expect(mock.answerPrivately).not.toHaveBeenCalled();
    noConsentAsk();
  });

  it("stops before sending if the board disappears during preparation", async () => {
    let resolve!: (result: { actionId: string; senderLabel: string }) => void;
    mock.prepare.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const review = await openOffer();
    fireEvent.click(review.getByRole("button", { name: "Send proposal" }));
    await waitFor(() => expect(mock.prepare).toHaveBeenCalledTimes(1));
    cleanup();
    await act(async () => resolve({ actionId: "verified", senderLabel: "me@example.test" }));
    expect(mock.deliver).not.toHaveBeenCalled();
  });

  it("offers a direct Mail connection and a copy without inventing a From address", async () => {
    mock.accounts.mockResolvedValue([]);
    const written = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: written } });
    const review = await openOffer();
    expect(review.getByRole("alert")).toHaveTextContent("Connect Mail to send from me@example.test.");
    expect(review.getByRole("link", { name: "Connect Mail" })).toHaveAttribute("href", expect.stringContaining("connector%3Agmail"));
    expect(review.queryByText("From")).toBeNull();
    expect(review.queryByRole("button", { name: "Send proposal" })).toBeNull();
    fireEvent.submit(review.getByRole("textbox").closest("form")!);
    expect(mock.prepare).not.toHaveBeenCalled();
    fireEvent.click(review.getByRole("button", { name: "Copy message" }));
    await waitFor(() => expect(written).toHaveBeenCalledTimes(1));
    expect(written.mock.calls[0]![0]).toContain("11:00–11:30 AM UTC");
  });

  it("shows a manual copy and a reconnect link for missing send permission", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    mock.accounts.mockResolvedValue([{ email: "me@example.test", status: "connected", credentialId: "login", capabilities: { manage: false } }]);
    const review = await openOffer();
    expect(review.getByRole("link", { name: "Reconnect Mail" })).toHaveAttribute("href", expect.stringContaining("connector%3Agmail"));
    fireEvent.click(review.getByRole("button", { name: "Copy message" }));
    expect((await review.findByLabelText("Message to copy") as HTMLTextAreaElement).value).toContain("Could we meet on Mon 14 Oct, 11:00–11:30 AM UTC instead?");
  });

  it("preserves edits on an inline error and retries the lookup without sending", async () => {
    mock.prepare.mockRejectedValueOnce(new EmailDeliveryError("busy", 429));
    const review = await openOffer();
    fireEvent.change(review.getByLabelText("Message"), { target: { value: "How about 11?" } });
    fireEvent.click(review.getByRole("button", { name: "Send proposal" }));
    expect(await review.findByRole("alert")).toHaveTextContent("Mail is busy.");
    expect(mock.toast.error).not.toHaveBeenCalled();
    fireEvent.click(review.getByRole("button", { name: "Try again" }));
    await review.findByRole("button", { name: "Send proposal" });
    expect(review.getByLabelText("Message")).toHaveValue("How about 11?");
    expect(mock.deliver).not.toHaveBeenCalled();
  });

  it("goes back from the draft to the time it was written for, without sending", async () => {
    load("private", [invite()], busy, new Map(), true);
    board();
    fireEvent.click(await screen.findByRole("button", { name: "Offer 11:00–11:30 AM" }));
    const offerDialog = await screen.findByRole("dialog", { name: "Offer another time" });
    fireEvent.change(within(offerDialog).getByLabelText("Start time"), { target: { value: "11:30" } });
    await waitFor(() => expect(within(offerDialog).getByRole("button", { name: "Review draft" })).toBeEnabled());
    fireEvent.click(within(offerDialog).getByRole("button", { name: "Review draft" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Mail draft" })).getByRole("button", { name: "Change time" }));
    const again = await screen.findByRole("dialog", { name: "Offer another time" });
    expect(within(again).getByLabelText("Start time")).toHaveValue("11:30");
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
    await screen.findByRole("button", { name: "Offer 11:00–11:30 AM" });
    noConsentAsk();
    expect(screen.queryByRole("button", { name: /connect|allow|grant|enable|reconnect/i })).not.toBeInTheDocument();
  });
});

const suggested = (over: object = {}) => ({
  key: "k1", subject: "Design sync", sender: "Maya Desai <maya@example.test>", startAt: at("16:00", "16"), timeZone: "UTC", durationMinutes: 30,
  request: { id: "00000000-0000-4000-8000-000000000001", revision: 3, title: "Design sync", source_excerpt: "Could we meet Wednesday at 4pm?" }, ...over,
});

/** Move the board to a local day through the Choose date dialog, the way the date button does: step months until the day is on the grid. */
const openDay = async (date: string) => {
  fireEvent.click(await screen.findByRole("button", { name: /^\d{1,2} \w+ \d{4}$/ }));
  const dialog = await screen.findByRole("dialog", { name: "Choose date" });
  for (let step = 0; step < 24 && !dialog.querySelector(`[data-date="${date}"]`); step += 1) fireEvent.click(within(dialog).getByRole("button", { name: /^Next month/ }));
  fireEvent.click(dialog.querySelector(`[data-date="${date}"]`)!);
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose date" })).not.toBeInTheDocument());
};
/** The whole-interval check has answered: Accept is the one control that waits for it. */
const waitForCheck = () => waitFor(() => expect(screen.getByRole("button", { name: "Accept" })).toBeEnabled());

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
  it("opens on today and only shows the chosen day's pending invitations", async () => {
    load("shared", [dayInvite("today", "14"), dayInvite("next", "15"), dayInvite("later", "17")], free, new Map(), true);
    board();
    expect(await screen.findByRole("heading", { name: "Meeting today" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Meeting next" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Meeting later" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "14 October 2030" })).toHaveAttribute("aria-haspopup", "dialog");
    for (const gone of ["Next day", "Previous day", "Back to today", "Go to today"]) expect(screen.queryByRole("button", { name: gone })).not.toBeInTheDocument();
    await openDay("2030-10-15");
    expect(await screen.findByRole("heading", { name: "Meeting next" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Meeting today" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "15 October 2030" })).toBeInTheDocument();
    await openDay("2030-10-17");
    expect(await screen.findByRole("heading", { name: "Meeting later" })).toBeInTheDocument();
    // Today, inside the dialog, brings the board back to today.
    fireEvent.click(screen.getByRole("button", { name: "17 October 2030" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Choose date" })).getByRole("button", { name: "Today" }));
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

  it("goes by the meeting's own time in the owner's zone and labels its local date cleanly", async () => {
    // 23:30 UTC on the 14th is already the 15th, 05:00 AM, in Kolkata.
    load("shared", [dayInvite("late", "14", { start: { dateTime: at("23:30", "14") }, end: { dateTime: at("23:59", "14") } })], free, new Map(), true);
    board(false, "Asia/Kolkata");
    expect(await screen.findByText("No invitations today.")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Meeting late" })).toBeNull();
    await openDay("2030-10-15");
    expect(await screen.findByRole("heading", { name: "Meeting late" })).toBeInTheDocument();
    expect(screen.queryByText(/UTC|IST|GMT/)).not.toBeInTheDocument();
  });

  it("shows only the selected instance of a recurring invitation", async () => {
    load("shared", [dayInvite("weekly-1014", "14", { recurring_event_id: "series" }), dayInvite("weekly-1021", "21", { recurring_event_id: "series" })], free, new Map(), true);
    board();
    expect(await screen.findByRole("heading", { name: "Meeting weekly-1014" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Meeting weekly-1021" })).not.toBeInTheDocument();
    await openDay("2030-10-21");
    expect(await screen.findByRole("heading", { name: "Meeting weekly-1021" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Meeting weekly-1014" })).not.toBeInTheDocument();
  });

  it("keeps Change on the next Maybe date from one cached multi-week series read", async () => {
    const series = { recurring_event_id: "weekly", response_status: "tentative" } as const;
    const ref = "a".repeat(64), revision = "b".repeat(64);
    mock.readInvitations.mockResolvedValueOnce({
      custody: "shared", account_email: "me@example.test", pending_count: 0, unreadable_calendars: [],
      complete: true, time_zone: "UTC", start_at: at("00:00"), end_at: at("00:00", "28"),
      events: [
        dayInvite("weekly-1014", "14", { ...series, series_available: true, review_ref: ref, review_revision: revision }),
        dayInvite("weekly-1021", "21", series),
      ],
      review: { card: `${NOW / 1000}.${"a".repeat(24)}`, chat: "calendar-invitations", total: 1, rows: [{ ref, revision, proof: "c".repeat(64) }] },
    });
    mock.readInvitationHolds.mockResolvedValueOnce({ open: new Map(), offersEnabled: true });
    board();
    expect(await screen.findByRole("heading", { name: "Meeting weekly-1014" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Change" })).toBeEnabled();
    await openDay("2030-10-21");
    expect(screen.queryByRole("heading", { name: "Meeting weekly-1014" })).toBeNull();
    expect(await screen.findByRole("heading", { name: "Meeting weekly-1021" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    const detail = within(await screen.findByRole("dialog"));
    expect(detail.getByRole("radio", { name: "Yes" })).toBeEnabled();
    expect(detail.getByRole("radio", { name: "No" })).toBeEnabled();
    expect(detail.getByRole("radio", { name: "Maybe" })).toBeDisabled();
    expect(mock.readInvitations).toHaveBeenCalledTimes(1);
  });

  it("keeps withdrawal on the invitation date", async () => {
    const hold = { holdId: "h".repeat(32), startAt: at("15:00", "18"), endAt: at("15:30", "18"), expiresAt: at("23:00", "17") };
    load("shared", [dayInvite("offered", "16", { response_status: "declined" })], free, new Map([["primary:offered", hold]]), true);
    board();
    expect(await screen.findByText("No invitations today.")).toBeInTheDocument();
    await openDay("2030-10-16");
    expect(await screen.findByRole("heading", { name: "Waiting for Maya" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Withdraw offer" })).toBeInTheDocument();
  });

  it("keeps the chosen day while answering and refreshing", async () => {
    load("private", [dayInvite("next", "15", { calendar_id: "" })], free, new Map(), true);
    board();
    await openDay("2030-10-15");
    await waitForCheck();
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(mock.answerPrivately).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "15 October 2030" })).toBeInTheDocument();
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
  const free14 = () => load("shared", [dayInvite("free", "14")], free, new Map(), true);
  const openPropose = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Offer another time" }));
    return screen.findByRole("dialog", { name: "Offer another time" });
  };
  const ready = async (dialog: HTMLElement) => waitFor(() => expect(within(dialog).getByRole("button", { name: "Review draft" })).toBeEnabled());

  it("shows the invitation in one line, with a column for you and for each person who could be read", async () => {
    free14(); board();
    const dialog = await openPropose();
    // The frame is the wide variant of the shared sheet, not another modal.
    expect(dialog.className).toMatch(/sheetWide/);
    expect(within(dialog).getByText("Meeting free")).toBeInTheDocument();
    // The event, its time and who it is from are one muted line: no "Current event time" or "RSVP" blocks.
    expect(within(dialog).getByText("Mon 14 Oct · 10:00–10:30 am · From Maya Desai")).toBeInTheDocument();
    expect(within(dialog).queryByText("Current event time")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("RSVP")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("Needs your reply")).not.toBeInTheDocument();
    const timeline = within(dialog).getByTestId("proposal-timeline");
    expect(await within(timeline).findByRole("group", { name: "You: free all day" })).toBeInTheDocument();
    expect(within(timeline).getByRole("group", { name: "Maya Desai: busy 3:00–3:30 pm" })).toBeInTheDocument();
    expect(within(dialog).getByText("Organizer")).toBeInTheDocument();
    // A person whose calendar is not shared is never drawn as an empty column and never as free: one pill stands for them.
    expect(within(timeline).queryByRole("group", { name: /Guest One/ })).not.toBeInTheDocument();
    expect(within(within(dialog).getByRole("list", { name: "Who is free" })).getByText("Not shared")).toBeInTheDocument();
    // No zone label anywhere: the day is in the owner's own zone.
    expect(dialog.textContent).not.toMatch(/UTC|IST|GMT/);
    expect(within(dialog).queryByText(/Dentist|Interview/)).toBeNull();
  });

  it("names each person's meetings on the day, and says Busy where the name is not shared", async () => {
    const at15 = (date: string) => Date.parse(`${date}T15:00:00Z`);
    mock.readInvitationDayView.mockImplementation(async ({ date }: { date: string }) => dayView(date, { people: [
      { key: "p0", label: "Maya Desai", organizer: true, state: "known", reason: null, busy: [{ start: at15(date), end: at15(date) + 2 * 3_600_000 }], events: [{ title: "Investor call", start: at15(date), end: at15(date) + 3_600_000 }] },
    ] }));
    free14(); board();
    const timeline = within(await openPropose()).getByTestId("proposal-timeline");
    const maya = await within(timeline).findByRole("group", { name: /^Maya Desai: / });
    expect(within(maya).getByText("Investor call")).toBeInTheDocument();
    expect(within(maya).getByText("Busy")).toBeInTheDocument();
  });

  it("keeps a teammate's busy time out of shared suggestions and lists meetings by person", async () => {
    mock.readInvitationOpenings.mockImplementation(async ({ date }: { date: string }) => ({
      date, complete: true, limited: false, accounts: [],
      openings: ["11:00", "15:00", "16:00"].map(time => {
        const start = Date.parse(`${date}T${time}:00Z`);
        return { start_at: new Date(start).toISOString(), end_at: new Date(start + (time === "16:00" ? 900_000 : 1_800_000)).toISOString() };
      }),
    }));
    free14(); board();
    const dialog = within(await openPropose());
    expect(await dialog.findByRole("button", { name: /^11:00–11:30 am/ })).toBeEnabled();
    expect(dialog.queryByRole("button", { name: /^3:00–3:30 pm/ })).toBeNull();
    expect(dialog.queryByRole("button", { name: /^4:00–4:15 pm/ })).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "All meetings" }));
    const agenda = within(dialog.getByRole("region", { name: "Meetings by person" }));
    expect(agenda.getByText("Busy")).toBeInTheDocument();
    expect(agenda.queryByText("Guest One")).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Day view" }));
    expect(dialog.getByLabelText("Start time")).toHaveValue("11:00");
  });

  it("puts the suggested times right under the header and before the date and times, so one tap is the whole choice", async () => {
    free14(); board();
    const dialog = await openPropose();
    const chip = await within(dialog).findByRole("button", { name: /^11:00–11:30 am/ });
    const header = within(dialog).getByText("Meeting free"), start = within(dialog).getByLabelText("Start time"), send = within(dialog).getByRole("button", { name: "Review draft" });
    const before = (a: Node, b: Node) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(before(header, chip)).toBe(true);
    expect(before(chip, start)).toBe(true);
    expect(before(start, send)).toBe(true);
    // Everything the owner needs is one panel: a single date, a start and an end, and no second pair of fields or long paragraphs.
    expect(within(dialog).queryByLabelText("End date")).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/One declines this invite|You review the email first/)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/Holds this time/)).toBeNull();
  });

  it("names every guest whose calendar is not shared, and draws no empty column for them", async () => {
    const guests = ["Guest One", "Guest Two", "Guest Three", "Guest Four", "Guest Five"].map((label, index) => ({ key: `p${index}`, label, organizer: index === 0, state: "unknown", reason: "not_shared", busy: [] }));
    mock.readInvitationDayView.mockImplementation(async ({ date }: { date: string }) => dayView(date, { people: guests }));
    free14(); board();
    const dialog = await openPropose();
    const timeline = within(dialog).getByTestId("proposal-timeline");
    await within(timeline).findByRole("group", { name: "You: free all day" });
    // "You" is the only column drawn: five hidden guests are not five wide striped columns.
    expect(within(timeline).getAllByRole("group")).toHaveLength(1);
    const list = within(dialog).getByRole("list", { name: "Who is free" });
    for (const name of ["Guest One", "Guest Two", "Guest Three", "Guest Four", "Guest Five"]) expect(within(list).getByText(name)).toBeInTheDocument();
    expect(within(list).getAllByText("Not shared")).toHaveLength(5);
    // Not shared is never free: the line says so and the owner can still choose and send.
    expect(within(dialog).getByText("Free for you · 5 calendars not shared")).toBeInTheDocument();
    await ready(dialog);
    // Without a workspace to suggest, nothing asks the owner to sign in anywhere.
    expect(within(dialog).queryByText(/Sign in with your/)).not.toBeInTheDocument();
  });

  it("says which work account to sign in with when the hidden calendars are one organisation's", async () => {
    const guests = ["Jhumma", "Ankit", "Divya"].map((label, index) => ({ key: `p${index}`, label, organizer: index === 0, state: "unknown", reason: "not_shared", busy: [] }));
    mock.readInvitationDayView.mockImplementation(async ({ date }: { date: string }) => dayView(date, { people: guests, workspaceDomain: "hushh.ai" }));
    free14(); board();
    const dialog = await openPropose();
    expect(await within(dialog).findByText("Sign in with your @hushh.ai account to see teammate busy times.")).toBeInTheDocument();
    // A hint, not a gate: nothing about it blocks sending, and without a way to add an account it offers none.
    await ready(dialog);
    expect(within(dialog).queryByRole("button", { name: "Add account" })).not.toBeInTheDocument();
  });

  it("draws every teammate who could be read, and says the time is free for all of them", async () => {
    const team = ["Maya Desai", "Ankit", "Divya", "Roop", "Smirthika"].map((label, index) => ({
      key: `p${index}`, label, organizer: index === 0, state: "known", reason: null,
      busy: index === 1 ? [{ start: Date.parse("2030-10-14T15:00:00Z"), end: Date.parse("2030-10-14T16:00:00Z") }] : [],
    }));
    mock.readInvitationDayView.mockImplementation(async ({ date }: { date: string }) => dayView(date, { people: team }));
    free14(); board();
    const dialog = await openPropose();
    await ready(dialog);
    const timeline = within(dialog).getByTestId("proposal-timeline");
    expect(within(timeline).getAllByRole("group")).toHaveLength(6);
    expect(within(timeline).getByRole("group", { name: "Ankit: busy 3:00–4:00 pm" })).toBeInTheDocument();
    expect(within(dialog).getByText("Free for you and 5 teammates")).toBeInTheDocument();
    expect(within(dialog).queryByText("Not shared")).not.toBeInTheDocument();
  });

  it("keeps the invitation's length when the start moves, and lets the end be set on its own", async () => {
    free14(); board();
    const dialog = await openPropose();
    await ready(dialog);
    // A 30 minute invitation: a new start carries its end with it.
    fireEvent.change(within(dialog).getByLabelText("Start time"), { target: { value: "13:00" } });
    expect(within(dialog).getByLabelText("End time")).toHaveValue("13:30");
    // A different length chosen on purpose is then the length a new start keeps.
    fireEvent.change(within(dialog).getByLabelText("End time"), { target: { value: "14:00" } });
    fireEvent.change(within(dialog).getByLabelText("Start time"), { target: { value: "15:00" } });
    expect(within(dialog).getByLabelText("End time")).toHaveValue("16:00");
    // Near midnight the end stops at the end of the day instead of spilling into the next one.
    fireEvent.change(within(dialog).getByLabelText("Start time"), { target: { value: "23:45" } });
    expect(within(dialog).getByLabelText("End time")).toHaveValue("00:00");
    expect(within(dialog).queryByText("A proposal starts and ends on the same day.")).not.toBeInTheDocument();
  });

  it("moves the proposal to the clicked time on the day, for the invitation's length", async () => {
    // jsdom has no pointer events: give the day one that carries the position and the button.
    class Pointer extends MouseEvent { pointerType: string; constructor(type: string, init: MouseEventInit & { pointerType?: string } = {}) { super(type, init); this.pointerType = init.pointerType ?? "mouse"; } }
    vi.stubGlobal("PointerEvent", Pointer);
    free14(); board();
    const dialog = await openPropose();
    await ready(dialog);
    const day = within(dialog).getByRole("application", { name: /Day timeline/ });
    // 88px an hour and a top of 0 in jsdom: y = 13 * 88 is 13:00, a click on the hour.
    fireEvent.pointerDown(day, { clientY: 13 * 88, button: 0, pointerType: "mouse" });
    fireEvent.pointerUp(day, { clientY: 13 * 88, button: 0, pointerType: "mouse" });
    expect(within(dialog).getByLabelText("Start time")).toHaveValue("13:00");
    expect(within(dialog).getByLabelText("End time")).toHaveValue("13:30");
    expect(within(dialog).getByRole("button", { name: "Review draft" })).toBeEnabled();
    vi.unstubAllGlobals();
  });

  it("glides the day to the chosen time when it lands out of sight, and says nothing to a time already in view", async () => {
    const scrollTo = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, writable: true, value: scrollTo });
    mock.readInvitationOpenings.mockImplementation(async ({ date }: { date: string }) => ({ date, complete: true, limited: false, accounts: [],
      openings: [`${date}T11:00:00Z`, `${date}T20:30:00Z`].map(start => ({ start_at: start, end_at: new Date(Date.parse(start) + 1_800_000).toISOString() })) }));
    free14(); board();
    const dialog = await openPropose();
    await ready(dialog);
    scrollTo.mockClear();
    fireEvent.click(await within(dialog).findByRole("button", { name: /^8:30–9:00 pm/ }));
    await waitFor(() => expect(scrollTo).toHaveBeenCalled());
    const move = scrollTo.mock.calls.at(-1)![0] as ScrollToOptions;
    expect(move.behavior).toBe("smooth");
    // Centred on 8:30 pm (20.75 hours at 88px), not left at the edge.
    expect(move.top).toBeGreaterThan(20 * 88 - 5 * 88);
    delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
  });

  it("never says the day is free or full before it has been read", async () => {
    let finish: (value: unknown) => void = () => undefined;
    mock.readInvitationDayView.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    free14(); board();
    const dialog = await openPropose();
    expect(within(dialog).getByText("Checking availability")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Review draft" })).toBeDisabled();
    expect(within(dialog).queryByText(/Free on your calendars|Nothing is free|busy at this time/)).not.toBeInTheDocument();
    finish(dayView("2030-10-14"));
    expect(await within(dialog).findByRole("group", { name: "You: free all day" })).toBeInTheDocument();
  });

  it("drafts for the time typed, and reads the day again before review", async () => {
    free14(); board();
    const dialog = await openPropose();
    await ready(dialog);
    fireEvent.change(within(dialog).getByLabelText("Start time"), { target: { value: "13:00" } });
    fireEvent.change(within(dialog).getByLabelText("End time"), { target: { value: "13:45" } });
    await ready(dialog);
    // Maya Desai is read and free then; Guest One's calendar is not shared. One line says both.
    expect(within(dialog).getByText("Free for you and 1 teammate · 1 calendar not shared")).toBeInTheDocument();
    const reads = mock.readInvitationDayView.mock.calls.length;
    fireEvent.click(within(dialog).getByRole("button", { name: "Review draft" }));
    await screen.findByRole("dialog", { name: "Mail draft" });
    expect(mock.readInvitationDayView.mock.calls.length).toBe(reads + 1);
    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toContain("1:00–1:45 PM UTC");
  });

  it("says under each suggested time whether it suits everyone who could be read", async () => {
    free14(); board();
    const dialog = await openPropose();
    await ready(dialog);
    // Guest One's calendar is not shared, so the time is not called free for everyone.
    expect(within(dialog).getByRole("button", { name: /^11:00–11:30 am/ })).toHaveTextContent("1 not shared");
  });

  it("stops at the last look when the time was taken since, and sends nothing", async () => {
    free14(); board();
    const dialog = await openPropose();
    await ready(dialog);
    // The day is free when opened and busy at 11:00 when it is read again just before sending.
    mock.readInvitationDayView.mockImplementationOnce(async ({ date }: { date: string }) => dayView(date, { you: owner([["2030-10-14T10:45:00Z", "2030-10-14T11:15:00Z"]]) }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Review draft" }));
    expect(await within(dialog).findByText("That time is no longer free on every calendar. Choose another time. Nothing was sent.")).toBeInTheDocument();
    expect(mock.draftEmail).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Mail draft" })).not.toBeInTheDocument();
  });

  it("says when the proposal overlaps the owner's own busy time, and will not send it", async () => {
    mock.readInvitationDayView.mockImplementation(async ({ date }: { date: string }) => dayView(date, { you: owner([[`${date}T11:00:00Z`, `${date}T11:30:00Z`]]) }));
    free14(); board();
    const dialog = await openPropose();
    expect(await within(dialog).findByText("Overlaps with your calendar")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Review draft" })).toBeDisabled();
  });

  it("warns about a busy person but lets it be sent, and still says whose calendar it cannot see", async () => {
    free14(); board();
    const dialog = await openPropose();
    await ready(dialog);
    fireEvent.change(within(dialog).getByLabelText("Start time"), { target: { value: "15:00" } });
    expect(within(dialog).getByLabelText("End time")).toHaveValue("15:30");
    expect(await within(dialog).findByText("Overlaps with Maya Desai’s calendar")).toBeInTheDocument();
    expect(within(within(dialog).getByRole("list", { name: "Who is free" })).getByText("Not shared")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Review draft" })).toBeEnabled();
  });

  it("names an account that needs signing in again, offers to fix it, and never calls the day free or empty", async () => {
    const account = { accountId: "second", email: "second@example.test", status: "unavailable", reason: "calendar_reauthorization_required", uncheckedCalendars: [] };
    mock.readInvitationDayView.mockImplementation(async ({ date }: { date: string }) => dayView(date, { you: owner([], { complete: false, accounts: [account] }) }));
    mock.readInvitationOpenings.mockImplementation(async ({ date }: { date: string }) => ({ date, complete: false, limited: false, openings: [], accounts: [account] }));
    const reconnect = vi.fn();
    free14(); board(false, "UTC", { onReconnectAccount: reconnect });
    const dialog = await openPropose();
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("second@example.test needs you to sign in again.");
    fireEvent.click(within(alert).getByRole("button", { name: "Reconnect" }));
    expect(reconnect).toHaveBeenCalledWith("second");
    expect(within(dialog).queryByText(/Nothing is free|No openings|Free on your calendars/)).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Review draft" })).toBeDisabled();
    // The owner's column is drawn as not fully read, never as free.
    expect(within(dialog).getByText("Not fully read")).toBeInTheDocument();
  });

  it("explains an account with no calendar chosen for availability, without a sign-in it would not fix", async () => {
    const account = { accountId: "second", email: "second@example.test", status: "unavailable", reason: "calendar_selection_empty", uncheckedCalendars: [] };
    mock.readInvitationDayView.mockImplementation(async ({ date }: { date: string }) => dayView(date, { you: owner([], { complete: false, accounts: [account] }) }));
    free14(); board();
    const dialog = await openPropose();
    expect(await within(dialog).findByText("second@example.test has no calendar chosen for availability. Choose one in Calendar settings.")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Reconnect" })).not.toBeInTheDocument();
  });

  it("names the calendar Google would not show", async () => {
    const account = { accountId: "second", email: "second@example.test", status: "incomplete", reason: "calendar_unreadable", uncheckedCalendars: ["Holidays"] };
    mock.readInvitationDayView.mockImplementation(async ({ date }: { date: string }) => dayView(date, { you: owner([], { complete: false, accounts: [account] }) }));
    free14(); board();
    const dialog = await openPropose();
    expect(await within(dialog).findByText("Google won’t show Holidays on second@example.test.")).toBeInTheDocument();
  });

  it("says a day that failed to read failed, never that nothing is free, and reads it again on request", async () => {
    mock.readInvitationDayView.mockRejectedValueOnce(new Error("down"));
    free14(); board();
    const dialog = await openPropose();
    expect(await within(dialog).findByText(/This day couldn’t be checked, so no time can be confirmed as free\./)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Review draft" })).toBeDisabled();
    expect(within(dialog).queryByText(/Nothing is free|Free on your calendars/)).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
    expect(await within(dialog).findByRole("group", { name: "You: free all day" })).toBeInTheDocument();
  });

  it("reads both the day and the suggestions again whenever the date changes", async () => {
    free14(); board();
    const dialog = await openPropose();
    await ready(dialog);
    fireEvent.change(within(dialog).getByLabelText("Start date"), { target: { value: "2030-10-16" } });
    await waitFor(() => expect(mock.readInvitationDayView.mock.calls.at(-1)![0]).toMatchObject({ date: "2030-10-16", custody: "shared", event: { id: "free" } }));
    expect(mock.readInvitationOpenings.mock.calls.at(-1)![0]).toMatchObject({ date: "2030-10-16" });
    expect(await within(dialog).findByText("Wednesday 16 Oct")).toBeInTheDocument();
    // The days around it are one step away, and never a day already gone or beyond what can be offered.
    expect(within(dialog).getByRole("button", { name: "Previous day" })).toBeEnabled();
    fireEvent.change(within(dialog).getByLabelText("Start date"), { target: { value: "2030-10-14" } });
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Previous day" })).toBeDisabled());
    expect(within(dialog).getByLabelText("Start date")).toHaveAttribute("min", "2030-10-14");
    expect(within(dialog).getByLabelText("Start date")).toHaveAttribute("max", "2030-12-13");
  });

  it("moves the proposal with the arrow keys on the day, the same as typing it", async () => {
    free14(); board();
    const dialog = await openPropose();
    await ready(dialog);
    const day = within(dialog).getByRole("application", { name: /Day timeline/ });
    fireEvent.keyDown(day, { key: "ArrowDown" });
    expect(within(dialog).getByLabelText("Start time")).toHaveValue("11:15");
    expect(within(dialog).getByLabelText("End time")).toHaveValue("11:45");
    fireEvent.keyDown(day, { key: "ArrowUp", shiftKey: true });
    expect(within(dialog).getByLabelText("Start time")).toHaveValue("10:15");
    expect(within(dialog).getByLabelText("End time")).toHaveValue("10:45");
  });

  it("picks the proposed time by choosing a suggestion", async () => {
    mock.readInvitationOpenings.mockImplementation(async ({ date }: { date: string }) => ({ date, complete: true, limited: false, accounts: [],
      openings: [`${date}T11:00:00Z`, `${date}T12:30:00Z`].map(start => ({ start_at: start, end_at: new Date(Date.parse(start) + 1_800_000).toISOString() })) }));
    free14(); board();
    const dialog = await openPropose();
    const chip = await within(dialog).findByRole("button", { name: /^12:30–1:00 pm/ });
    fireEvent.click(chip);
    expect(chip).toHaveAttribute("aria-pressed", "true");
    expect(within(dialog).getByLabelText("Start time")).toHaveValue("12:30");
    expect(within(dialog).getByLabelText("End time")).toHaveValue("13:00");
  });

  it("will not send a proposal that is not a real time, and says why", async () => {
    free14(); board();
    const dialog = await openPropose();
    await ready(dialog);
    const send = within(dialog).getByRole("button", { name: "Review draft" });
    fireEvent.change(within(dialog).getByLabelText("End time"), { target: { value: "10:30" } });
    expect(await within(dialog).findByText("The end has to be after the start.")).toBeInTheDocument();
    expect(send).toBeDisabled();
    // Not yet started: today at 9:00 is already past.
    fireEvent.change(within(dialog).getByLabelText("Start time"), { target: { value: "08:00" } });
    fireEvent.change(within(dialog).getByLabelText("End time"), { target: { value: "08:30" } });
    expect(await within(dialog).findByText("Choose a time that hasn’t started yet.")).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText("Start time"), { target: { value: "12:00" } });
    fireEvent.change(within(dialog).getByLabelText("End time"), { target: { value: "12:02" } });
    expect(await within(dialog).findByText("Make it at least 5 minutes.")).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText("End time"), { target: { value: "12:30" } });
    await waitFor(() => expect(send).toBeEnabled());
    // A time that is cleared is a missing time, never a guess.
    fireEvent.change(within(dialog).getByLabelText("End time"), { target: { value: "" } });
    expect(await within(dialog).findByText("Choose a start and an end.")).toBeInTheDocument();
    expect(send).toBeDisabled();
  });

  it("can end at midnight, which is still that day", async () => {
    free14(); board();
    const dialog = await openPropose();
    await ready(dialog);
    fireEvent.change(within(dialog).getByLabelText("Start time"), { target: { value: "23:30" } });
    // The end follows the start to midnight, which is still that day; typing it is the same.
    expect(within(dialog).getByLabelText("End time")).toHaveValue("00:00");
    fireEvent.change(within(dialog).getByLabelText("End time"), { target: { value: "00:00" } });
    await ready(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Review draft" }));
    await screen.findByRole("dialog", { name: "Mail draft" });
    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toContain("11:30 PM–12:00 AM UTC");
  });

  it("reads the day the same way for a private agent, which the hub never sees", async () => {
    load("private", [invite()], free, new Map(), true);
    board();
    fireEvent.click(await screen.findByRole("button", { name: "Offer another time" }));
    const dialog = await screen.findByRole("dialog", { name: "Offer another time" });
    await ready(dialog);
    expect(mock.readInvitationDayView.mock.calls[0]![0]).toMatchObject({ custody: "private", date: "2030-10-14", event: { id: "a".repeat(64) } });
    expect(mock.readInvitationOpenings.mock.calls[0]![0]).toMatchObject({ custody: "private" });
  });

  it("asks for no Mail access and offers nothing but the owner's own accounts to sign in again", async () => {
    free14(); board();
    const dialog = await openPropose();
    await ready(dialog);
    noConsentAsk();
    expect(within(dialog).queryByRole("button", { name: /connect|allow|grant|enable|reconnect/i })).not.toBeInTheDocument();
  });

  it("pages more than 20 pending and responded invitations through LongListEnd while reporting full summary counts", async () => {
    const pending = Array.from({ length: 25 }, (_, index) =>
      invite({
        id: `need-${String(index + 1).padStart(2, "0")}`,
        calendar_id: "primary",
        title: `Pending Sync ${index + 1}`,
        start: { dateTime: at(`10:${String(index).padStart(2, "0")}`) },
        end: { dateTime: at(`10:${String(index + 1).padStart(2, "0")}`) },
      }),
    );
    const doneEvents = Array.from({ length: 23 }, (_, index) =>
      invite({
        id: `done-${String(index + 1).padStart(2, "0")}`,
        calendar_id: "primary",
        title: `Responded Sync ${index + 1}`,
        response_status: "accepted",
        start: { dateTime: at(`12:${String(index).padStart(2, "0")}`) },
        end: { dateTime: at(`12:${String(index + 1).padStart(2, "0")}`) },
      }),
    );
    load("shared", [...pending, ...doneEvents], free, new Map(), true);
    const onSummary = vi.fn();
    board(false, "UTC", { onSummary });

    const needsSection = await screen.findByRole("region", { name: "Needs your reply" });
    const respondedSection = screen.getByRole("region", { name: "Responded" });

    expect(within(needsSection).getAllByRole("article")).toHaveLength(20);
    expect(within(respondedSection).getAllByRole("article")).toHaveLength(20);
    expect(onSummary).toHaveBeenLastCalledWith(expect.objectContaining({ needs: 25, total: 48 }));

    fireEvent.click(within(needsSection).getByRole("button", { name: "Show more" }));
    expect(within(needsSection).getAllByRole("article")).toHaveLength(25);
    expect(within(needsSection).queryByTestId("long-list-end")).toBeNull();

    fireEvent.click(within(respondedSection).getByRole("button", { name: "Show more" }));
    expect(within(respondedSection).getAllByRole("article")).toHaveLength(23);
    expect(within(respondedSection).queryByTestId("long-list-end")).toBeNull();
  });
});

