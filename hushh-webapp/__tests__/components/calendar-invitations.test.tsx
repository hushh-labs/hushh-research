import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ apiFetch: vi.fn(), pod:vi.fn(), token: "synthetic-owner" as string | null }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { apiFetch: mock.apiFetch,ownerPodRequest:mock.pod } }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultOwnerToken: mock.token }) }));
vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
import { CalendarInvitationActions } from "@/components/calendar/calendar-invitation-actions";
import { invitationDescription } from "@/components/calendar/calendar-invitation-detail";
import { CalendarInvitations } from "@/components/calendar/calendar-invitations";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { CacheService } from "@/lib/services/cache-service";
import { calendarRefreshKey, notifyCalendarChanged } from "@/lib/calendar/calendar-refresh";
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";

const pending: CalendarInvitation = { id: "client-instance", calendar_id: "work@example.test", title: "Client Sync", start: { dateTime: "2030-10-14T10:00:00Z" }, end: { dateTime: "2030-10-14T10:45:00Z" }, response_status: "needsAction", can_respond: true, conflicts: [], organizer: { displayName: "Priya Mehta", email: "priya@example.test" }, description: "<p>Review the roadmap</p>", attendees: [{ email: "owner@example.test", self: true, response_status: "needsAction" }, { email: "priya@example.test", display_name: "Priya", response_status: "accepted" }], conference_url: "https://meet.google.com/abc-defg-hij", conference_name: "Google Meet" };
let invitations: CalendarInvitation[];
let visiblePeople: Record<string, { userId: string; photoUrl: string }>;
let outcome = { calendar: "accepted", email: "not_sent", calendar_error: null, email_error: null };
const onConnect = vi.fn(), onMailConnect = vi.fn(), onResult = vi.fn();
const heldTime = { hold_id: "a".repeat(32), state: "active" as const, reason: null, calendar_id: "primary", start_at: "2030-10-15T10:00:00Z", end_at: "2030-10-15T11:00:00Z", expires_at: "2030-10-15T09:00:00Z" };
function view(extra: object = {}) { return <CalendarInvitations userId="owner" accountEmail="owner@example.test" zone="UTC" getIdToken={async () => "synthetic-firebase"} onConnect={onConnect} onMailConnect={onMailConnect} onResult={onResult} {...extra} />; }
function response(body: object, status = 200) { return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }); }
const mutations = () => mock.apiFetch.mock.calls.filter(([path]) => String(path).includes("/attendance/") && String(path).endsWith("/confirm"));
const preparations = () => mock.apiFetch.mock.calls.filter(([path]) => String(path).includes("/attendance/") && String(path).endsWith("/review"));

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2030-10-14T09:00:00Z"));
  CacheService.getInstance().clear();
  vi.clearAllMocks(); mock.token = "synthetic-owner";
  invitations = [structuredClone(pending), { ...structuredClone(pending), id: "declined", title: "Declined Review", response_status: "declined" }];
  visiblePeople = {};
  outcome = { calendar: "accepted", email: "not_sent", calendar_error: null, email_error: null };
  mock.apiFetch.mockImplementation(async (path: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (path.replace(/\?.*$/, "").endsWith("/invitations")) return response({ events: invitations, people: visiblePeople, pending_count: invitations.filter(e => e.response_status === "needsAction").length, unreadable_calendars: [], start_at: "2030-10-14T00:00:00Z", end_at: "2031-01-12T00:00:00Z", time_zone: "UTC", complete: true });
    if (path.includes("/attendance/") && path.endsWith("/review")) return response({ review_id: "review-id", review_token: "memory-only-review", title: pending.title, start: pending.start, end: pending.end, response_status: body.response_status, conflicts: body.response_status === "accepted" ? [{ title: "Existing meeting", start: pending.start, end: pending.end }] : [], recipient: body.offer_times || body.send_message ? "priya@example.test" : null, subject: body.offer_times ? "Another time for Client Sync" : body.send_message ? "Unable to attend: Client Sync" : null, message: body.offer_times ? `${body.message}\n\nhttps://one.example.test/calendar/reschedule#encrypted-capability` : body.send_message ? body.message : null, openings: body.offer_times ? [{ start_at: "2030-10-15T10:00:00Z", end_at: "2030-10-15T10:45:00Z" }] : [], expires_at: "2030-10-14T09:00:00Z" });
    if (path.includes("/attendance/") && path.endsWith("/confirm")) {
      invitations[0] = { ...invitations[0]!, response_status: outcome.calendar as "accepted" | "declined" };
      return response(outcome);
    }
    if (path.endsWith("/holds/release")) return response({ hold: { ...heldTime, hold_id: body.hold_id, state: "released", reason: "withdrawn" } });
    throw new Error(`Unexpected request ${path}`);
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("shared page/chat Invitations with real typed transport", () => {
  it("loads owner-bound upcoming invitations and filters pending/responded/all", async () => {
    render(view());
    expect(await screen.findByRole("button", { name: "Open invitation: Client Sync" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Pending (1)" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("button", { name: "Open invitation: Declined Review" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Responded" }));
    expect(screen.getByRole("button", { name: "Open invitation: Declined Review" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open invitation: Client Sync" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "All", exact: true }));
    expect(screen.getByRole("button", { name: "Open invitation: Client Sync" })).toBeInTheDocument();
    expect(mock.apiFetch.mock.calls[0]?.[1].headers.Authorization).toBe("Bearer synthetic-firebase");
    expect(mutations()).toHaveLength(0); expect(onConnect).not.toHaveBeenCalled();
  });

  it.each(["accepted", "declined"] as const)("keeps a %s workspace invitation read-only", async status => {
    invitations = [{ ...pending, response_status: status }];
    render(view({ workspaceLayout: true }));
    await screen.findByText("No pending invitations on this date.");
    expect(screen.queryByRole("heading", { name: "Needs your response" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Responded" }));
    fireEvent.click(screen.getByRole("button", { name: "Open invitation: Client Sync" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Client Sync");
    expect(screen.queryByLabelText("Invitation actions")).not.toBeInTheDocument();
    expect(preparations()).toHaveLength(0);
  });

  it.each(["Chris Onboarding X Agent One", "Chris  Onboarding X\u00a0Agent One", "ChrisOnboardingXAgentOne"])("preserves the provider title exactly in the list and detail: %s", async title => {
    invitations[0]!.title = title;
    render(view({ workspaceLayout: true }));
    const card = await screen.findByRole("button", { name: (_name, element) => element.getAttribute("aria-label") === `Open invitation: ${title}` });
    expect([...card.parentElement!.querySelectorAll("strong")].some(element => element.textContent === title)).toBe(true);
    fireEvent.click(card);
    expect(screen.getByRole("dialog").querySelector("h2:not(.sr-only)")?.textContent).toBe(title);
  });

  it("lists guests in readable response order without duplicating the organizer", async () => {
    invitations[0]!.attendees = [
      { email: "owner@example.test", self: true, response_status: "needsAction" },
      { email: "long-name-for-a-guest@example.test", response_status: "needsAction" },
      { email: "priya@example.test", display_name: "Organizer", response_status: "accepted" },
      { email: "manish@example.test", display_name: "Manish", response_status: "accepted" },
    ];
    render(view({ workspaceLayout: true }));
    fireEvent.click(await screen.findByRole("button", { name: "Open invitation: Client Sync" }));
    const guests = within(screen.getByRole("list", { name: "Guests" })).getAllByRole("listitem");
    expect(guests).toHaveLength(4);
    expect(guests[0]).toHaveTextContent("Priya Mehta");
    expect(guests[0]).toHaveTextContent("Organiser · Accepted");
    expect(guests[0].querySelector("[data-accepted-indicator]")).toBeInTheDocument();
    expect(guests[0].querySelector("[data-guest-avatar] > [data-accepted-indicator]")).toBeInTheDocument();
    expect(guests[1]).toHaveTextContent("Manish");
    expect(guests[1].querySelector("[data-accepted-indicator]")).toBeInTheDocument();
    expect(guests[1].querySelector("[data-guest-avatar] > [data-accepted-indicator]")).toBeInTheDocument();
    expect(guests[2]).toHaveTextContent("Awaiting reply");
    expect(guests[2].querySelector("[data-accepted-indicator]")).not.toBeInTheDocument();
    expect(screen.getByText("2 yes, 2 awaiting")).toBeInTheDocument();
  });

  it("marks declined guests with a red cross on the avatar, as accepted guests get a tick", async () => {
    invitations[0]!.attendees = [
      { email: "priya@example.test", display_name: "Organizer", response_status: "accepted" },
      { email: "manish@example.test", display_name: "Manish", response_status: "declined" },
      { email: "waiting@example.test", response_status: "needsAction" },
    ];
    render(view({ workspaceLayout: true }));
    fireEvent.click(await screen.findByRole("button", { name: "Open invitation: Client Sync" }));
    const guests = within(screen.getByRole("list", { name: "Guests" })).getAllByRole("listitem");
    const declined = guests.filter(guest => guest.querySelector("[data-guest-avatar] > [data-declined-indicator]"));
    expect(declined.map(guest => guest.textContent)).toEqual([expect.stringContaining("Declined")]);
    expect(declined[0].querySelector("[data-accepted-indicator]")).not.toBeInTheDocument();
  });

  it("uses the same HUSSH photo for organizer, verified self and guests without a Google photo read", async () => {
    const photo = "data:image/png;base64,aGVsbG8=";
    visiblePeople = { "priya@example.test": { userId: "priya", photoUrl: photo } };
    const calendarPeople = new Map([
      ["owner@example.test", { userId: "owner", displayName: null, photoUrl: photo }],
      ["priya@example.test", { userId: "priya", displayName: "Priya Mehta", photoUrl: photo }],
    ]);
    render(view({ workspaceLayout: true, calendarPeople }));
    const card = await screen.findByRole("button", { name: "Open invitation: Client Sync" });
    expect(card.parentElement?.querySelector("[data-photo-source=hussh]")).toHaveAttribute("data-photo-url", photo);
    fireEvent.click(card);
    const guests = within(screen.getByRole("list", { name: "Guests" })).getAllByRole("listitem");
    expect(guests.filter(guest => guest.querySelector("[data-photo-source=hussh]"))).toHaveLength(2);
    expect(guests.find(guest => guest.textContent?.includes("You"))?.querySelector("[data-photo-url]"))?.toHaveAttribute("data-photo-url", photo);
    expect(mock.apiFetch.mock.calls.every(([path]) => !String(path).includes("guest-photo-token"))).toBe(true);
    expect(screen.queryByRole("button", { name: "Show Google contact photos" })).toBeNull();
  });

  it("shows a Connect-visible nonconnection's verified photo in both chat and workspace invitations", async () => {
    const photo = "data:image/png;base64,aGVsbG8=";
    visiblePeople = { "manish@example.test": { userId: "manish", photoUrl: photo } };
    invitations[0]!.attendees?.push({ email: "manish@example.test", display_name: "Manish", response_status: "declined" });
    const chat = render(view());
    fireEvent.click(await screen.findByRole("button", { name: "Open invitation: Client Sync" }));
    expect(screen.getByText("Manish").closest("li")?.querySelector("[data-photo-source=hussh]")).toHaveAttribute("data-photo-url", photo);
    chat.unmount();

    render(view({ workspaceLayout: true }));
    fireEvent.click(await screen.findByRole("button", { name: "Open invitation: Client Sync" }));
    const guest = within(screen.getByRole("list", { name: "Guests" })).getByRole("listitem", { name: /manish/i });
    expect(guest.querySelector("[data-photo-source=hussh]")).toHaveAttribute("data-photo-url", photo);
  });

  it("does not render a stale Connection photo when the fresh invitation lookup omits that email", async () => {
    const photo = "data:image/png;base64,aGVsbG8=";
    const calendarPeople = new Map([
      ["owner@example.test", { userId: "owner", displayName: null, photoUrl: photo }],
      ["priya@example.test", { userId: "priya", displayName: "Priya Mehta", photoUrl: photo }],
    ]);
    render(view({ workspaceLayout: true, calendarPeople }));
    const card = await screen.findByRole("button", { name: "Open invitation: Client Sync" });
    expect(card.querySelector("[data-photo-source=hussh]")).toBeNull();
    fireEvent.click(card);
    const guests = within(screen.getByRole("list", { name: "Guests" })).getAllByRole("listitem");
    expect(guests.find(guest => guest.textContent?.includes("Priya"))?.querySelector("[data-photo-source=hussh]")).toBeNull();
    expect(guests.find(guest => guest.textContent?.includes("You"))?.querySelector("[data-photo-source=hussh]")).toHaveAttribute("data-photo-url", photo);
  });

  it("does not invent an organizer response when the organizer is absent from attendees", async () => {
    invitations[0]!.attendees = [
      { email: "owner@example.test", self: true, response_status: "needsAction" },
      { email: "manish@example.test", display_name: "Manish", response_status: "accepted" },
    ];
    render(view({ workspaceLayout: true }));
    fireEvent.click(await screen.findByRole("button", { name: "Open invitation: Client Sync" }));
    const guests = within(screen.getByRole("list", { name: "Guests" })).getAllByRole("listitem");
    expect(guests).toHaveLength(3);
    expect(guests[0]).toHaveTextContent("Priya Mehta");
    expect(guests[0]).toHaveTextContent("Organiser · Response unavailable");
    expect(guests[0].querySelector("[data-accepted-indicator]")).not.toBeInTheDocument();
    expect(screen.getByText("1 yes, 1 awaiting, 1 unknown")).toBeInTheDocument();
  });

  it("keeps a named organizer visible when Google omits the organizer email", async () => {
    invitations[0]!.organizer = { displayName: "Priya Mehta" };
    invitations[0]!.attendees = [{ email: "owner@example.test", self: true, response_status: "needsAction" }];
    render(view({ workspaceLayout: true }));
    fireEvent.click(await screen.findByRole("button", { name: "Open invitation: Client Sync" }));
    const guests = within(screen.getByRole("list", { name: "Guests" })).getAllByRole("listitem");
    expect(guests).toHaveLength(2);
    expect(guests[0]).toHaveTextContent("Priya Mehta");
    expect(guests[0]).toHaveTextContent("Organiser · Response unavailable");
  });

  it("keeps the existing chat presentation for invitations", async () => {
    render(view());
    fireEvent.click(await screen.findByRole("button", { name: "Open invitation: Client Sync" }));
    expect(screen.getByText("Organiser")).toBeInTheDocument();
    expect(screen.getByText("Attendees (2)")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Guests" })).not.toBeInTheDocument();
  });

  it("reviews exact selected calendar, warns of overlap, and confirms once without a second OAuth", async () => {
    render(view());
    fireEvent.click(await screen.findByRole("button", { name: "Open invitation: Client Sync" }));
    expect(screen.queryByRole("link", { name: "Join meeting" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Accept", exact: true }));
    expect(await screen.findByText("This time is already booked")).toBeInTheDocument();
    expect(mutations()).toHaveLength(0);
    const body = JSON.parse(preparations()[0]?.[1].body);
    expect(body).toMatchObject({ event_id: pending.id, calendar_id: pending.calendar_id, response_status: "accepted", offer_times: false, duration_minutes: 45, send_message: false });
    expect(preparations()[0]?.[0]).toBe("/api/one/calendar/attendance/review");
    const button = screen.getByRole("button", { name: "Accept anyway" });
    fireEvent.click(button); fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mutations()).toHaveLength(1); expect(onResult).toHaveBeenCalledOnce(); expect(onConnect).not.toHaveBeenCalled();
    expect(JSON.parse(mutations()[0]?.[1].body)).toEqual({ review_id: "review-id", review_token: "memory-only-review" });
    expect(mutations()[0]?.[0]).toBe("/api/one/calendar/attendance/confirm");
  });

  it("names the other account's conflict, the calendars checked and the next free opening", async () => {
    const base = mock.apiFetch.getMockImplementation()!;
    const checked = (account_id: string, account_email: string, invited: boolean) => ({ account_id, account_email, invited, status: "checked", calendars: [{ id: "primary", name: "Personal" }], unchecked_calendars: [] });
    mock.apiFetch.mockImplementation(async (path: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (!path.endsWith("/review") || body.response_status !== "accepted") return base(path, init);
      return response({ review_id: "review-id", review_token: "memory-only-review", title: pending.title, start: pending.start, end: pending.end, response_status: "accepted", recipient: null, subject: null, message: null, rescheduling_link: null, sender_label: null, expires_at: "2030-10-14T09:00:00Z",
        conflicts: [{ title: "Board meeting", start: pending.start, end: pending.end, account_id: "second", account_email: "second@example.test" }], unchecked_calendars: ["third:work"],
        availability: { state: "busy", complete: false, checked_at: "2030-10-14T08:00:00Z", accounts: [checked("default", "owner@example.test", true), { ...checked("third", "third@example.test", false), status: "incomplete", unchecked_calendars: [{ id: "work", name: "Work" }] }, checked("second", "second@example.test", false)], suggested_openings: [{ start_at: "2030-10-14T12:00:00Z", end_at: "2030-10-14T12:45:00Z" }] } });
    });
    render(view());
    fireEvent.click(await screen.findByRole("button", { name: "Open invitation: Client Sync" }));
    fireEvent.click(screen.getByRole("button", { name: "Accept", exact: true }));
    expect(await screen.findByText(/Board meeting · .* · second@example\.test/)).toBeInTheDocument();
    expect(screen.getByText(/Next time free on all your accounts/)).toBeInTheDocument();
    expect(screen.getByText("Calendars checked")).toBeInTheDocument();
    expect(screen.getByText(/Not fully checked: Work/)).toBeInTheDocument();
    expect(screen.queryByText(/No conflicts on/)).not.toBeInTheDocument();
    expect(mutations()).toHaveLength(0);
  });

  it("lets a locked workspace owner accept without a vault capability or Mail authority", async () => {
    mock.token = null;
    render(view({ workspaceLayout: true }));
    fireEvent.click(await screen.findByRole("button", { name: "Open invitation: Client Sync" }));
    expect(screen.queryByText(/Unlock your vault to respond/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Accept", exact: true }));
    fireEvent.click(await screen.findByRole("button", { name: "Accept anyway" }));
    await waitFor(() => expect(mutations()).toHaveLength(1));
    expect(preparations()[0]?.[0]).toBe("/api/one/calendar/attendance/rsvp/review");
    expect(mutations()[0]?.[0]).toBe("/api/one/calendar/attendance/rsvp/confirm");
    for (const [, request] of [...preparations(), ...mutations()]) {
      expect(request.headers.Authorization).toBe("Bearer synthetic-firebase");
      expect(request.headers).not.toHaveProperty("X-Hushh-Consent");
    }
  });

  it("sends a composed decline with a reason from the locked workspace", async () => {
    mock.token = null;
    outcome.calendar = "declined"; outcome.email = "sent";
    render(view({ workspaceLayout: true }));
    fireEvent.click(await screen.findByRole("button", { name: "Open invitation: Client Sync" }));
    fireEvent.click(screen.getByRole("button", { name: "Decline", exact: true }));
    fireEvent.change(screen.getByLabelText("Reason for declining"), { target: { value: "busy testing" } });
    fireEvent.click(screen.getByRole("button", { name: "Decline", exact: true }));
    await waitFor(() => expect(mutations()).toHaveLength(1));
    expect(preparations()[0]?.[0]).toBe("/api/one/calendar/attendance/workspace/review");
    expect(JSON.parse(preparations()[0]?.[1].body)).toMatchObject({ response_status: "declined", decline_reason: "busy testing", compose_message: true, send_message: true });
    expect(mutations()[0]?.[1].headers).not.toHaveProperty("X-Hushh-Consent");
    expect(screen.queryByText("Decline invitation?")).toBeNull();
  });

  it.each(["GMAIL_NOT_CONNECTED", "GMAIL_SEND_PERMISSION_REQUIRED", "GMAIL_REAUTH_REQUIRED", "GMAIL_SEND_DISABLED", "GMAIL_SENDER_UNAVAILABLE"])("offers Gmail recovery without losing the proposal for %s", async reasonCode => {
    const original = mock.apiFetch.getMockImplementation()!;
    mock.apiFetch.mockImplementation(async (path: string, init: RequestInit) => {
      if (path.includes("/attendance/") && path.endsWith("/review")) return response({ detail: { message: "Enable Gmail sending", reason_code: reasonCode } }, 409);
      return original(path, init);
    });
    render(view({ workspaceLayout: true, initialFilter: "all", initialEventId: pending.id, initialCalendarId: pending.calendar_id, initialDecision: "offer_times" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Message to organiser" }), { target: { value: "Could we meet tomorrow?" } });
    fireEvent.click(screen.getByRole("button", { name: "Check time & send email" }));
    fireEvent.click(await screen.findByRole("button", { name: "Connect Gmail" }));
    expect(onMailConnect).toHaveBeenCalledOnce();
    expect(screen.getByRole("textbox", { name: "Message to organiser" })).toHaveValue("Could we meet tomorrow?");
    expect(mutations()).toHaveLength(0);
  });

  it("offers a reviewed alternative from the workspace without vault unlock", async () => {
    mock.token = null;
    outcome = { calendar: "declined", email: "sent", calendar_error: null, email_error: null };
    render(view({ workspaceLayout: true, initialFilter: "all", initialEventId: pending.id, initialCalendarId: pending.calendar_id, initialDecision: "offer_times" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Message to organiser" }), { target: { value: "Could we meet tomorrow?" } });
    fireEvent.click(screen.getByRole("button", { name: "Check time & send email" }));
    await waitFor(() => expect(mutations()).toHaveLength(1));
    expect(preparations()[0]?.[0]).toBe("/api/one/calendar/attendance/workspace/review");
    expect(mutations()[0]?.[0]).toBe("/api/one/calendar/attendance/workspace/confirm");
    for (const [, request] of [...preparations(), ...mutations()]) {
      expect(request.headers).not.toHaveProperty("X-Hushh-Consent");
    }
  });

  it("declines and emails once without preview then moves to Responded", async () => {
    outcome.calendar = "declined"; outcome.email = "sent";
    render(view()); fireEvent.click(await screen.findByRole("button", { name: "Open invitation: Client Sync" }));
    fireEvent.click(screen.getByRole("button", { name: "Decline", exact: true }));
    expect(mutations()).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Decline", exact: true })).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "Reason for declining" }), { target: { value: "Family commitment." } });
    fireEvent.click(screen.getByRole("button", { name: "Decline", exact: true }));
    await waitFor(() => expect(mutations()).toHaveLength(1));
    expect(JSON.parse(preparations()[0][1].body).message).toContain("Family commitment.");
    expect(screen.queryByText("Decline invitation?")).toBeNull();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("tab", { name: "Pending (0)" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("tab", { name: "Responded" }));
    expect(screen.getByRole("button", { name: "Open invitation: Client Sync" })).toBeInTheDocument();
  });

  it("does not send an email composed for an invitation that changed before review", async () => {
    const original = mock.apiFetch.getMockImplementation()!;
    mock.apiFetch.mockImplementation(async (path: string, init: RequestInit) => {
      const result = await original(path, init);
      return path.endsWith("/attendance/review")
        ? response({ ...await result.json(), start: { dateTime: "2030-10-14T11:00:00Z" } })
        : result;
    });
    render(view());
    fireEvent.click(await screen.findByRole("button", { name: "Open invitation: Client Sync" }));
    fireEvent.click(screen.getByRole("button", { name: "Decline", exact: true }));
    fireEvent.change(screen.getByLabelText("Reason for declining"), { target: { value: "I am unavailable." } });
    fireEvent.click(screen.getByRole("button", { name: "Decline", exact: true }));
    expect(await screen.findByText(/This invitation changed while the email was prepared/)).toBeInTheDocument();
    expect(mutations()).toHaveLength(0);
  });

  it("offers editable real-time alternatives and preserves separate Mail failure outcome", async () => {
    outcome = { calendar: "declined", email: "failed", calendar_error: null, email_error: null };
    render(view({ initialFilter: "all", initialEventId: pending.id, initialCalendarId: pending.calendar_id, initialDecision: "offer_times" }));
    await screen.findByRole("textbox", { name: "Message to organiser" });
    fireEvent.change(screen.getByRole("textbox", { name: "Message to organiser" }), { target: { value: "Can we meet tomorrow?" } });
    expect(screen.queryByLabelText("Alternative duration in minutes")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Alternative start time"), { target: { value: "10:00" } });
    fireEvent.change(screen.getByLabelText("Alternative end time"), { target: { value: "11:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Check time & send email" }));
    expect(await screen.findByText(/Your attendance was declined.*email was not sent/)).toBeInTheDocument();
    expect(preparations()).toHaveLength(1); expect(mutations()).toHaveLength(1);
    expect(JSON.parse(preparations()[0][1].body)).toMatchObject({ duration_minutes: 60, exact_time: true, send_message: true });
  });

  const offerActions = () => render(<CalendarInvitationActions event={pending as never} userId="owner" token="synthetic-owner" zone="UTC" getIdToken={async () => "synthetic-firebase"} accountId="default" initialDecision="offer_times" onConnect={onConnect} />);

  it("holds the offered time by default, says what was held and lets the owner release it", async () => {
    outcome = { calendar: "declined", email: "sent", calendar_error: null, email_error: null, hold: heldTime };
    offerActions();
    await screen.findByRole("textbox", { name: "Message to organiser" });
    expect(screen.getByRole("checkbox", { name: "Hold this time on my calendar while they decide" })).toBeChecked();
    fireEvent.change(screen.getByRole("textbox", { name: "Message to organiser" }), { target: { value: "Can we meet tomorrow?" } });
    fireEvent.click(screen.getByRole("button", { name: "Check time & send email" }));
    expect(await screen.findByText(/held privately on your calendar until.*Nobody was notified/)).toBeInTheDocument();
    expect(JSON.parse(preparations()[0][1].body)).toMatchObject({ exact_time: true, hold: true });
    fireEvent.click(screen.getByRole("button", { name: "Release hold" }));
    expect(await screen.findByText(/The hold on that time has been removed/)).toBeInTheDocument();
    const release = mock.apiFetch.mock.calls.find(([path]) => String(path).endsWith("/holds/release"))!;
    expect(JSON.parse(String(release[1].body))).toEqual({ hold_id: heldTime.hold_id });
    expect(screen.queryByRole("button", { name: "Release hold" })).not.toBeInTheDocument();
  });

  it("asks for no hold when the owner turns it off, and reports a hold that could not be placed", async () => {
    outcome = { calendar: "failed", email: "not_sent", calendar_error: "The time could not be held, so nothing was declined or sent.", email_error: null, hold: { ...heldTime, state: "failed", reason: "calendar_permission_required" } };
    offerActions();
    await screen.findByRole("textbox", { name: "Message to organiser" });
    fireEvent.change(screen.getByRole("textbox", { name: "Message to organiser" }), { target: { value: "Can we meet tomorrow?" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Hold this time on my calendar while they decide" }));
    fireEvent.click(screen.getByRole("button", { name: "Check time & send email" }));
    expect(await screen.findAllByText(/nothing was declined or sent/)).not.toHaveLength(0);
    expect(JSON.parse(preparations()[0][1].body)).not.toHaveProperty("hold");
    expect(screen.queryByRole("button", { name: "Release hold" })).not.toBeInTheDocument();
    expect(screen.getAllByText(/The time could not be held/)).not.toHaveLength(0);
  });

  it("uses page-to-chat context without performing an attendance write", async () => {
    const onOfferTimes = vi.fn();
    render(view({ onOfferTimes, accountId: "account-c" })); fireEvent.click(await screen.findByRole("button", { name: "Open invitation: Client Sync" }));
    fireEvent.click(screen.getByRole("button", { name: "Decline & offer another time" }));
    expect(onOfferTimes).toHaveBeenCalledWith({ ownerId: "owner", accountId: "account-c", accountEmail: "owner@example.test", calendarId: pending.calendar_id, eventId: pending.id });
    expect(preparations()).toHaveLength(0); expect(mutations()).toHaveLength(0);
    act(() => { expect(unwindBackLayer("/")).toBe(true); });
    expect(screen.queryByRole("article")).not.toBeInTheDocument();
  });

  it("does not show old details or a pending review after account/epoch changes", async () => {
    const rendered = render(view()); fireEvent.click(await screen.findByRole("button", { name: "Open invitation: Client Sync" }));
    fireEvent.click(screen.getByRole("button", { name: "Accept", exact: true })); await screen.findByText("Accept invitation?");
    act(() => { advanceVaultSessionEpoch(); mock.token = null; });
    rendered.rerender(view({ accountEmail: "replacement@example.test" }));
    expect(screen.queryByText("Accept invitation?")).not.toBeInTheDocument();
    expect(mutations()).toHaveLength(0);
  });
});

it("replaces the selected chat review when a later request chooses another invitation or terms", async () => {
  invitations.push({ ...structuredClone(pending), id: "another", title: "Another invitation" });
  const mounted = render(view({ initialFilter: "all", initialCalendarId: pending.calendar_id, initialEventId: pending.id }));
  await screen.findByRole("article", { name: "Invitation details: Client Sync" });
  mounted.rerender(view({ initialFilter: "all", initialCalendarId: pending.calendar_id, initialEventId: "another", initialDecision: "offer_times", initialTerms: { date: "2030-10-18", startTime: "15:00", endTime: "18:00", message: "Friday afternoon, please." } }));
  await screen.findByRole("article", { name: "Invitation details: Another invitation" });
  expect(screen.getByLabelText("Alternative date")).toHaveValue("2030-10-18");
  expect(screen.getByLabelText("Alternative start time")).toHaveValue("15:00");
  expect(screen.getByRole("textbox", { name: "Message to organiser" })).toHaveValue("Friday afternoon, please.");
  expect(mutations()).toHaveLength(0);
});


it("reuses a warm invitation snapshot immediately on tab remount", async () => {
  const getIdToken = vi.fn(async () => "synthetic-firebase");
  const first = render(view({ workspaceLayout: true, getIdToken }));
  await screen.findByRole("button", { name: "Open invitation: Client Sync" });
  first.unmount();
  render(view({ workspaceLayout: true, getIdToken }));
  expect(screen.getByRole("button", { name: "Open invitation: Client Sync" })).toBeInTheDocument();
  expect(screen.queryByRole("status", { name: "Invitations loading" })).not.toBeInTheDocument();
  expect(getIdToken).toHaveBeenCalledTimes(1);
  expect(mock.apiFetch).toHaveBeenCalledTimes(1);
});

it("invalidates snapshots for changes made while the tab is unmounted", async () => {
  const first = render(view({ workspaceLayout: true }));
  await screen.findByRole("button", { name: "Open invitation: Client Sync" });
  first.unmount();
  invitations[0]!.response_status = "accepted";
  act(() => notifyCalendarChanged("owner"));
  render(view({ workspaceLayout: true, initialFilter: "responded" }));
  await screen.findByRole("button", { name: "Open invitation: Client Sync" });
  expect(mock.apiFetch).toHaveBeenCalledTimes(2);
});

it("filters each selected local date, including an empty date, without a placeholder", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2030-10-14T09:00:00Z"));
  invitations.push({ ...structuredClone(pending), id: "tomorrow", title: "Tomorrow Sync", start: { dateTime: "2030-10-15T10:00:00Z" }, end: { dateTime: "2030-10-15T10:45:00Z" } });
  render(view({ workspaceLayout: true }));
  await screen.findByRole("button", { name: "Open invitation: Client Sync" });
  expect(screen.queryByText("Select an invitation to see its details.")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Open invitation: Tomorrow Sync" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Next day" }));
  await screen.findByRole("button", { name: "Open invitation: Tomorrow Sync" });
  expect(screen.queryByRole("button", { name: "Open invitation: Client Sync" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Next day" }));
  await screen.findByText("No pending invitations on this date.");
  expect(screen.getByRole("button", { name: "Previous day" })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Previous day" }));
  expect(screen.getByRole("button", { name: "Open invitation: Tomorrow Sync" })).toBeInTheDocument();
  vi.restoreAllMocks();
});

it("isolates cached invitations by owner, account and session", async () => {
  const first = render(view({ workspaceLayout: true }));
  await screen.findByRole("button", { name: "Open invitation: Client Sync" });
  first.unmount();
  mock.apiFetch.mockImplementation(() => new Promise(() => {}));
  const other = render(view({ workspaceLayout: true, userId: "another-owner", accountEmail: "another@example.test" }));
  expect(screen.queryByRole("button", { name: "Open invitation: Client Sync" })).not.toBeInTheDocument();
  other.unmount();
  act(() => advanceVaultSessionEpoch());
  render(view({ workspaceLayout: true }));
  expect(screen.queryByRole("button", { name: "Open invitation: Client Sync" })).not.toBeInTheDocument();
});

it("retains expired rows while refreshing and uses the selected time zone", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2030-10-14T09:00:00Z"));
  invitations = [{ ...structuredClone(pending), start: { dateTime: "2030-10-13T23:30:00Z" } }];
  const first = render(view({ workspaceLayout: true, zone: "Asia/Kolkata" }));
  await screen.findByRole("button", { name: "Open invitation: Client Sync" });
  first.unmount();
  now.mockReturnValue(Date.parse("2030-10-14T09:02:00Z"));
  mock.apiFetch.mockImplementation(() => new Promise(() => {}));
  render(view({ workspaceLayout: true, zone: "Asia/Kolkata" }));
  expect(screen.getByRole("button", { name: "Open invitation: Client Sync" })).toBeInTheDocument();
  expect(screen.queryByRole("status", { name: "Invitations loading" })).not.toBeInTheDocument();
  await waitFor(() => expect(mock.apiFetch).toHaveBeenCalledTimes(2));
  vi.restoreAllMocks();
});


it("includes multi-day invitations on overlapping dates and excludes their end date", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2030-10-14T09:00:00Z"));
  invitations = [{ ...structuredClone(pending), start: { date: "2030-10-13" }, end: { date: "2030-10-15" } }];
  render(view({ workspaceLayout: true }));
  await screen.findByRole("button", { name: "Open invitation: Client Sync" });
  fireEvent.click(screen.getByRole("button", { name: "Next day" }));
  await screen.findByText("No pending invitations on this date.");
  vi.restoreAllMocks();
});


it("keeps explicit chat invitation requests live instead of using tab snapshots", async () => {
  const first = render(view());
  await screen.findByRole("button", { name: "Open invitation: Client Sync" });
  first.unmount();
  render(view());
  await screen.findByRole("button", { name: "Open invitation: Client Sync" });
  expect(mock.apiFetch).toHaveBeenCalledTimes(2);
});


it("hands an authorized settlement to chat once and survives page unmount", async () => {
  let settle!: (value: Response) => void;
  const original = mock.apiFetch.getMockImplementation()!;
  mock.apiFetch.mockImplementation((path: string, init: RequestInit) => path.endsWith("/attendance/confirm") ? new Promise<Response>(resolve => { settle = resolve; }) : original(path, init));
  const onSend = vi.fn();
  const mounted = render(view({ onSend }));
  fireEvent.click(await screen.findByRole("button", { name: "Open invitation: Client Sync" }));
  fireEvent.click(screen.getByRole("button", { name: "Decline", exact: true }));
  fireEvent.change(screen.getByLabelText("Reason for declining"), { target: { value: "Unavailable." } });
  const submit = screen.getByRole("button", { name: "Decline", exact: true });
  fireEvent.click(submit); fireEvent.click(submit);
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  const handoff = onSend.mock.calls[0][0];
  expect(handoff.review_token).toBeUndefined();
  mounted.unmount();
  settle(response({ calendar: "declined", email: "sent", calendar_error: null, email_error: null }));
  await expect(handoff.outcome).resolves.toMatchObject({ result: { email: "sent" } });
  expect(mutations()).toHaveLength(1);
});

it("requires conflict acknowledgement before sending a proposed busy time", async () => {
  const original = mock.apiFetch.getMockImplementation()!;
  mock.apiFetch.mockImplementation(async (path: string, init: RequestInit) => {
    const result = await original(path, init);
    if (!path.endsWith("/attendance/review")) return result;
    const body = await result.json();
    return response({ ...body, conflicts: [{ title: "Already booked", start: pending.start, end: pending.end }] });
  });
  render(view({ initialFilter: "all", initialEventId: pending.id, initialCalendarId: pending.calendar_id, initialDecision: "offer_times", initialTerms: { message: "Please move this." } }));
  fireEvent.click(await screen.findByRole("button", { name: "Check time & send email" }));
  await screen.findByText("This time is already booked");
  expect(mutations()).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Change time" }));
  expect(screen.getByLabelText("Message to organiser")).toHaveValue("Please move this.");
  fireEvent.click(screen.getByRole("button", { name: "Check time & send email" }));
  fireEvent.click(await screen.findByRole("button", { name: "Continue & send email" }));
  await waitFor(() => expect(mutations()).toHaveLength(1));
});

it("preserves the reason and prepares a fresh action after expiry", async () => {
  const original = mock.apiFetch.getMockImplementation()!;
  mock.apiFetch.mockImplementation(async (path: string, init: RequestInit) => path.endsWith("/attendance/confirm") ? response({ detail: { message: "Review expired. Check Calendar before retrying.", reason_code: "calendar_review_expired" } }, 410) : original(path, init));
  render(view());
  fireEvent.click(await screen.findByRole("button", { name: "Open invitation: Client Sync" }));
  fireEvent.click(screen.getByRole("button", { name: "Decline", exact: true }));
  fireEvent.change(screen.getByLabelText("Reason for declining"), { target: { value: "Unavailable." } });
  fireEvent.click(screen.getByRole("button", { name: "Decline", exact: true }));
  await screen.findByText("Review expired. Check Calendar before retrying.");
  expect(screen.getByLabelText("Reason for declining")).toHaveValue("Unavailable.");
  fireEvent.click(screen.getByRole("button", { name: "Decline", exact: true }));
  await waitFor(() => expect(preparations()).toHaveLength(2));
});


it("rejects a decline email if the organizer changed since the form opened", async () => {
  const original = mock.apiFetch.getMockImplementation()!;
  mock.apiFetch.mockImplementation(async (path: string, init: RequestInit) => {
    const result = await original(path, init);
    return path.endsWith("/attendance/review") ? response({ ...await result.json(), recipient: "changed@example.test" }) : result;
  });
  render(view());
  fireEvent.click(await screen.findByRole("button", { name: "Open invitation: Client Sync" }));
  fireEvent.click(screen.getByRole("button", { name: "Decline", exact: true }));
  fireEvent.change(screen.getByLabelText("Reason for declining"), { target: { value: "Unavailable." } });
  fireEvent.click(screen.getByRole("button", { name: "Decline", exact: true }));
  await screen.findByText(/This invitation changed while the email was prepared/);
  expect(mutations()).toHaveLength(0);
});

it("preserves non-address at signs and mailto link text in invitation agendas", () => {
  const maps = "https://maps.google.com/@37.78,-122.4,16z";
  const body = 'Dinner@8 with <a href="mailto:sam@example.test">Sam</a><br>' + maps + "\nAgenda: guest+tag@example.test";
  expect(invitationDescription(body)).toBe("Dinner@8 with Sam\n" + maps + "\nAgenda:");
});

it("keeps provider note boundaries while removing inline guest addresses", () => {
  const text = invitationDescription("Agenda\nPlanning<br>Contact <b>guest@example.test</b>\nNext steps");
  expect(text.split("\n").map(line => line.trim())).toEqual(["Agenda", "Planning", "Contact", "Next steps"]);
});

it("keeps pending meeting links private and displays the review facts", async () => {
  invitations = [{ ...pending, organizer: { email: "manish.singh@example.test" }, attendees: undefined,
    attendee_count: 11, conflict_summary: "Overlaps Growth Sync", next_time: "Mon, Jan 4 · 11:30 PM - 1:00 AM IST" }];
  render(view());
  fireEvent.click(await screen.findByRole("button", { name: "Open invitation: Client Sync" }));
  const dialog = screen.getByRole("dialog");
  expect.soft(dialog).not.toHaveTextContent("Attendees (0)");
  expect.soft(dialog).toHaveTextContent("Attendees (11)");
  expect.soft(dialog).not.toHaveTextContent("@");
  expect.soft(dialog).toHaveTextContent("Manish Singh");
  expect.soft(dialog).toHaveTextContent("Overlaps Growth Sync");
  expect.soft(dialog).toHaveTextContent("11:30 PM - 1:00 AM IST");
  expect.soft(within(dialog).queryByText("Join meeting")).toBeNull();
});

it("applies only reviewed choices on tap and retries the failed row alone", async () => {
  const { CalendarSeriesReview } = await import("@/components/calendar/calendar-series-review");
  const { readReview } = await import("@/lib/calendar/invitation-review");
  const events = ["Huddle","BugBash","Tech","Standup"].map((title,i)=>({...pending, title,
    id:String(i).repeat(64), recurring_event_id:"master"+i,review_ref:String(i).repeat(64),review_revision:"a".repeat(64),series_available:true,
    conflict_summary:"Overlaps Growth",conflicts:[pending],next_time:"Mon, Jan 4 · 11:30 PM - 1:00 AM IST"}));
  const advisoryOnly={card:"1893456000."+"c".repeat(24),chat:"chat",total:4,rows:events.map((event,i)=>({ref:event.review_ref,revision:event.review_revision,proof:"b".repeat(64),decision:i%2?"accepted" as const:"declined" as const,scope:"series" as const,reason:"Review the schedule."}))};
  expect(readReview(advisoryOnly,"wrong")).toBeUndefined();
  // Without explicit `asked`, signed advice stays advisory and never pre-populates `decision`.
  const parsedAdvisory = readReview(advisoryOnly, "chat")!;
  expect(parsedAdvisory.rows.every((row) => row.decision === undefined && row.suggested_decision !== undefined)).toBe(true);

  const review=readReview({...advisoryOnly, asked: events.map((event) => event.review_ref)}, "chat")!;
  const session={owner:"owner",account:"default",start:"2030-01-01",end:"2030-02-01",zone:"UTC",review,current:()=>true};
  const requests: {scope:string;ref:string;attempt:number;response:string}[][]=[];
  mock.pod.mockImplementation(async (_path:string,init:RequestInit)=>{
    const items=JSON.parse(String(init.body)).items;
    requests.push(items);
    return Response.json({results:items.map((item:typeof requests[number][number],i:number)=>({...item,status:i===2?"failed":item.response}))});
  });
  // A synchronous second activation can arrive before React commits disabled.
  let replayed=false;
  const replay=(busy:boolean)=>{
    if(!busy||replayed)return;
    replayed=true;
    screen.getByRole("button",{name:"Apply 4 replies"}).click();
  };
  render(<CalendarSeriesReview session={session} events={events} complete getIdToken={async()=>"test"} onBusyChange={replay}/>);
  expect(screen.getAllByText("Overlaps Growth")).toHaveLength(4);
  expect(screen.getByText("Nothing RSVPed yet.")).toBeVisible();
  expect(screen.getByText(/Google will tell the organiser and may email other guests/)).toBeVisible();
  fireEvent.click(screen.getByRole("button",{name:"Open invitation: Standup"}));
  const dialog=within(screen.getByRole("dialog"));
  expect(dialog.getByText("Overlaps Growth")).toBeVisible();
  expect(dialog.getByText(/organiser receives your reply and any note/)).toBeVisible();
  expect(dialog.queryByText("Join meeting")).toBeNull();
  fireEvent.click(dialog.getByRole("button",{name:"This event"}));
  fireEvent.keyDown(document,{key:"Escape"});
  expect(requests).toHaveLength(0);
  const apply=screen.getByRole("button",{name:"Apply 4 replies"});
  fireEvent.click(apply);fireEvent.click(apply);
  expect(await screen.findByText("3 replies confirmed")).toBeVisible();
  expect(screen.queryByText("Nothing RSVPed yet.")).toBeNull();
  expect(requests).toHaveLength(1);
  expect(requests[0]!.map(i=>i.scope)).toEqual(["series","series","series","instance"]);
  fireEvent.click(screen.getByRole("button",{name:/Retry decline/}));
  expect(await screen.findByText("4 replies confirmed")).toBeVisible();
  expect(requests[1]).toHaveLength(1);
  expect(requests[1]![0]).toMatchObject({ref:events[2]!.review_ref,attempt:1});
  fireEvent.click(screen.getByRole("button",{name:"Open invitation: Standup"}));
  expect(await screen.findByRole("link",{name:"Join meeting"})).toBeVisible();
});

it("P0 #3: never pre-selects conflicting advice, never selects on note edit, and submits only the confirmed subset", async () => {
  const { CalendarSeriesReview } = await import("@/components/calendar/calendar-series-review");
  const { readReview } = await import("@/lib/calendar/invitation-review");
  const events = ["Standup", "Budget Review", "Optional Sync"].map((title, i) => ({
    ...pending,
    title,
    id: String(i + 1).repeat(64),
    recurring_event_id: `series-${i + 1}`,
    review_ref: String(i + 1).repeat(64),
    review_revision: "a".repeat(64),
    series_available: true,
    conflict_summary: i === 0 ? "Overlaps Core" : "No conflicts",
    conflicts: i === 0 ? [pending] : [],
  }));
  const advisoryReview = readReview({
    card: "1893456000." + "c".repeat(24),
    chat: "chat",
    total: 3,
    rows: [
      { ref: events[0]!.review_ref, revision: "a".repeat(64), proof: "b".repeat(64), suggested_decision: "declined", suggested_scope: "series", reason: "Clashes." },
      { ref: events[1]!.review_ref, revision: "a".repeat(64), proof: "b".repeat(64), suggested_decision: "declined", suggested_scope: "series", reason: "Optional." },
      { ref: events[2]!.review_ref, revision: "a".repeat(64), proof: "b".repeat(64), suggested_decision: "accepted", suggested_scope: "series", reason: "Open." },
    ],
  }, "chat")!;
  const sentBatches: Array<Array<{ ref: string; response: string; scope: string; note: string }>> = [];
  mock.pod.mockImplementation(async (_path: string, init: RequestInit) => {
    const { items } = JSON.parse(String(init.body));
    sentBatches.push(items);
    return Response.json({ results: items.map((item: { response: string }) => ({ ...item, status: item.response })) });
  });
  const session = { owner: "owner", account: "default", start: "2030-01-01", end: "2030-02-01", zone: "UTC", review: advisoryReview, current: () => true };
  render(<CalendarSeriesReview session={session} events={events} complete getIdToken={async () => "test"} onBusyChange={() => undefined} />);

  // Conflicting advice must NOT render an automatic "Apply 3 replies" batch button.
  expect(screen.queryByRole("button", { name: /Apply \d+ repl/i })).toBeNull();

  // Opening the second invitation and editing ONLY the note selects NOTHING and never defaults to series.
  fireEvent.click(screen.getByRole("button", { name: "Open invitation: Budget Review" }));
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByRole("button", { name: "This event" })).toHaveAttribute("aria-pressed", "true");
  expect(dialog.getByRole("button", { name: "All events" })).toHaveAttribute("aria-pressed", "false");
  fireEvent.change(dialog.getByLabelText("Note to organiser (optional)"), { target: { value: "Joining remotely" } });
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("button", { name: /Apply \d+ repl/i })).toBeNull();
  expect(sentBatches).toHaveLength(0);

  // Explicitly tapping Accept on the second invitation submits strictly that 1 ref with instance scope.
  const secondCard = screen.getByRole("article", { name: "Budget Review" });
  fireEvent.click(within(secondCard).getByRole("button", { name: "Accept" }));
  expect(await screen.findByText("1 reply confirmed")).toBeVisible();
  expect(sentBatches).toHaveLength(1);
  expect(sentBatches[0]).toEqual([
    expect.objectContaining({
      ref: events[1]!.review_ref,
      response: "accepted",
      scope: "instance",
      note: "Joining remotely",
    }),
  ]);
});

it("says how far This and following reaches before a reply, and how far it went after", async () => {
  const { CalendarSeriesReview } = await import("@/components/calendar/calendar-series-review");
  const { readReview } = await import("@/lib/calendar/invitation-review");
  const event = { ...pending, title: "Standup", id: "1".repeat(64), recurring_event_id: "daily", review_ref: "1".repeat(64), review_revision: "a".repeat(64),
    series_available: true, following_available: true, conflict_summary: "No conflicts", conflicts: [] };
  const review = readReview({ card: "1893456000." + "c".repeat(24), chat: "chat", total: 1, asked: [event.review_ref], rows: [{ ref: event.review_ref, revision: event.review_revision, proof: "b".repeat(64),
    decision: "accepted", scope: "series", reason: "" }] }, "chat")!;
  mock.pod.mockImplementation(async (_path: string, init: RequestInit) => Response.json({ results: JSON.parse(String(init.body)).items.map((item: { response: string }) => ({
    ...item, status: item.response, dates: { scope: "following", saved: 60, failed: 0, through: "2030-12-12" } })) }));
  render(<CalendarSeriesReview session={{ owner: "owner", account: "default", start: "2030-01-01", end: "2030-02-01", zone: "UTC", review, current: () => true }}
    events={[event]} complete getIdToken={async () => "test"} onBusyChange={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "Open invitation: Standup" }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.click(dialog.getByRole("button", { name: "This and following" }));
  expect(dialog.getByText("Up to 60 dates in the next year.")).toBeVisible();
  expect(dialog.getByRole("group", { name: "Reply to" })).toHaveAccessibleDescription("Up to 60 dates in the next year.");
  fireEvent.click(dialog.getByRole("button", { name: "Accept" }));
  expect(await screen.findByText(/Yes saved for 60 dates, up to Dec 12, 2030\./)).toBeVisible();
});

it("explains a refused All events in the chat card and offers the open dates next, in the same card", async () => {
  const { CalendarSeriesReview } = await import("@/components/calendar/calendar-series-review");
  const { readReview } = await import("@/lib/calendar/invitation-review");
  const event = { ...pending, title: "Standup", id: "1".repeat(64), recurring_event_id: "daily", review_ref: "1".repeat(64), review_revision: "a".repeat(64),
    series_available: true, following_available: true, conflict_summary: "No conflicts", conflicts: [] };
  const review = readReview({ card: "1893456000." + "c".repeat(24), chat: "chat", total: 1, asked: [event.review_ref], rows: [{ ref: event.review_ref, revision: event.review_revision, proof: "b".repeat(64),
    decision: "accepted", scope: "series", reason: "" }] }, "chat")!;
  const sent: { scope: string; attempt: number }[] = [];
  mock.pod.mockImplementation(async (_path: string, init: RequestInit) => {
    const [item] = JSON.parse(String(init.body)).items;
    sent.push(item);
    return Response.json({ results: [item.scope === "series" ? { ...item, status: "failed", dates: { scope: "series", refused: "answered" } } : { ...item, status: "accepted", dates: { scope: "following", saved: 4, failed: 0, through: "2030-02-12" } }] });
  });
  render(<CalendarSeriesReview session={{ owner: "owner", account: "default", start: "2030-01-01", end: "2030-02-01", zone: "UTC", review, current: () => true }}
    events={[event]} complete getIdToken={async () => "test"} onBusyChange={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "Accept" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("You already answered some dates, so nothing was saved. Choose This and following.");
  expect(screen.queryByRole("button", { name: /Retry/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Accept" }));
  expect(await screen.findByText(/Yes saved for 4 dates, up to Feb 12, 2030\./)).toBeVisible();
  expect(sent.map(item => [item.scope, item.attempt])).toEqual([["series", 0], ["following", 1]]);
});

it("shows only the replies asked for, already chosen, and applies them with one tap", async () => {
  const { CalendarSeriesReview } = await import("@/components/calendar/calendar-series-review");
  const { readReview } = await import("@/lib/calendar/invitation-review");
  const events = ["Standup","Review","Huddle"].map((title,i)=>({...pending, title, id:String(i).repeat(64),
    review_ref:String(i).repeat(64),review_revision:"a".repeat(64),series_available:false,conflict_summary:"No conflicts",conflicts:[]}));
  const rows=events.map(event=>({ref:event.review_ref,revision:event.review_revision,proof:"b".repeat(64)}));
  const sent={card:"1893456000."+"c".repeat(24),chat:"chat",total:3,asked:[events[0]!.review_ref,events[2]!.review_ref],rows:[
    {...rows[0]!,decision:"accepted" as const,reason:""},rows[1]!,{...rows[2]!,decision:"declined" as const,reason:"",note:"I am away."}]};
  const review=readReview(sent,"chat")!;
  expect(review.asked).toHaveLength(2);
  expect(readReview({...sent,asked:["f".repeat(64)]},"chat")).toBeUndefined();
  expect(readReview({...sent,rows:sent.rows.map(row=>({...row,note:5}))},"chat")).toBeUndefined();
  const requests: {ref:string;response:string;note:string}[][]=[];
  mock.pod.mockImplementation(async (_path:string,init:RequestInit)=>{
    const items=JSON.parse(String(init.body)).items; requests.push(items);
    return Response.json({results:items.map((item:typeof requests[number][number])=>({...item,status:item.response}))});
  });
  const session={owner:"owner",account:"default",start:"2030-01-01",end:"2030-02-01",zone:"UTC",review,current:()=>true};
  render(<CalendarSeriesReview session={session} events={events} complete getIdToken={async()=>"test"} onBusyChange={()=>undefined}/>);
  expect(screen.getAllByRole("article").map(card=>card.getAttribute("aria-label"))).toEqual(["Standup","Huddle"]);
  expect(screen.queryByText(/Refresh this review/)).toBeNull();
  expect(screen.getByText("Note included")).toBeVisible();
  expect(requests).toHaveLength(0);
  const apply=screen.getByRole("button",{name:"Apply 2 replies"});
  fireEvent.click(apply);fireEvent.click(apply);
  expect(await screen.findByText("2 replies confirmed")).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0]!.map(({ref,response,note})=>[ref[0],response,note])).toEqual([["0","accepted",""],["2","declined","I am away."]]);
});

it("keeps legacy replies and Undo receipts read-only even before the old deadline", async () => {
  const { CalendarSeriesReview } = await import("@/components/calendar/calendar-series-review");
  const events = ["Standup", "Huddle", "Planning"].map((title, i) => ({
    ...pending, title, review_ref: String(i).repeat(64), review_revision: "a".repeat(64),
  }));
  const rows = events.map(event => ({ ref: event.review_ref, revision: event.review_revision, proof: "b".repeat(64) }));
  const review = { card: Math.floor(Date.now() / 1000) + "." + "c".repeat(24), chat: "chat", total: 3, rows };
  const session = { owner: "owner", account: "default", start: "2030-10-01", end: "2030-11-01", zone: "UTC", review, current: () => true };
  const old = { scope: "instance" as const, attempt: 1, undo_until: Math.floor(Date.now() / 1000) + 600 };
  const receipts = [
    { ...old, ref: rows[0]!.ref, response: "accepted" as const, status: "accepted" as const },
    { ...old, ref: rows[1]!.ref, response: "needsAction" as const, status: "needsAction" as const, undoes: "declined" as const },
    { ...old, ref: rows[2]!.ref, response: "needsAction" as const, status: "failed" as const, undoes: "declined" as const },
  ];
  render(<CalendarSeriesReview session={session} events={events} complete receipts={receipts}
    getIdToken={async () => "test"} onBusyChange={() => undefined} />);
  expect(screen.getByText("2 replies confirmed")).toBeVisible();
  expect(screen.getByText(/waiting for your reply again/)).toBeVisible();
  expect(screen.getByText(/didn’t take the Undo/)).toBeVisible();
  expect(screen.queryByRole("button", { name: /^(Undo|Accept|Decline|Retry|Apply)/ })).toBeNull();
  expect(mock.pod).not.toHaveBeenCalled();
});

it("only allows a final answer to Maybe on a new signed review of the changed invitation", async () => {
  const { CalendarSeriesReview } = await import("@/components/calendar/calendar-series-review");
  const { canAnswerSeries } = await import("@/lib/calendar/invitation-series");
  const ref = "1".repeat(64), revision = "a".repeat(64);
  const event = { ...pending, review_ref: ref, review_revision: revision, series_available: true, recurring_event_id: "master" };
  const maybe = { ...event, response_status: "tentative" as const, review_revision: "d".repeat(64) };
  const stamp = Math.floor(Date.now() / 1000) + ".";
  const review = { card: stamp + "c".repeat(24), chat: "chat", total: 1, rows: [{ ref, revision, proof: "b".repeat(64) }] };
  const fresh = { ...review, card: stamp + "e".repeat(24), rows: [{ ref, revision: maybe.review_revision, proof: "f".repeat(64) }] };
  const session = { owner: "owner", account: "default", start: "2030-10-01", end: "2030-11-01", zone: "UTC", current: () => true };
  const card = (current: CalendarInvitation, signed: typeof review) =>
    <CalendarSeriesReview session={{ ...session, review: signed }} events={[current]} complete
      getIdToken={async () => "test"} onBusyChange={() => undefined} />;
  mock.pod.mockImplementation(async (_path: string, init: RequestInit) => {
    const [item] = JSON.parse(String(init.body)).items;
    return Response.json({ results: [{ ...item, status: item.response, undo_until: Date.now() / 1000 + 600 }] });
  });
  const ui = render(card(event, review));
  fireEvent.click(screen.getByRole("button", { name: "Open invitation: Client Sync" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Tentative" }));
  expect(await screen.findByText("1 reply confirmed")).toBeVisible();
  ui.rerender(card(maybe, review));
  expect(screen.queryByRole("button", { name: /^(Undo|Accept|Decline)/ })).toBeNull();
  expect(canAnswerSeries(maybe, review)).toBe(false);
  expect(canAnswerSeries(maybe, fresh)).toBe(true);
  expect(canAnswerSeries({ ...maybe, response_status: "accepted" }, fresh)).toBe(false);
  expect(canAnswerSeries({ ...maybe, response_status: "declined" }, fresh)).toBe(false);
  ui.rerender(card(maybe, fresh));
  expect(screen.queryByText("Nothing RSVPed yet.")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Open invitation: Client Sync" }));
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.queryByRole("button", { name: /Maybe|Tentative/ })).toBeNull();
  expect(dialog.queryByText("Offer another time")).toBeNull();
  expect(dialog.getByRole("button", { name: "Accept" })).toBeEnabled();
  fireEvent.click(dialog.getByRole("button", { name: "This event" }));
  fireEvent.click(dialog.getByRole("button", { name: "Decline" }));
  expect(await screen.findByText("1 reply confirmed")).toBeVisible();
  expect(mock.pod).toHaveBeenCalledTimes(2);
  expect(JSON.parse(mock.pod.mock.calls[1]![1].body)).toMatchObject({
    card: fresh.card, items: [{ ref, revision: maybe.review_revision, response: "declined", scope: "instance", attempt: 0 }],
  });
  expect(screen.queryByRole("button", { name: /^(Undo|Accept|Decline)/ })).toBeNull();
});

it("requires a final selection before including Maybe in a mixed batch", async () => {
  const { CalendarSeriesReview } = await import("@/components/calendar/calendar-series-review");
  const events = ["Standup", "Huddle"].map((title, i) => ({
    ...pending, title, review_ref: String(i).repeat(64), review_revision: "a".repeat(64),
    response_status: i ? "needsAction" as const : "tentative" as const, series_available: true,
  }));
  const rows = events.map((event, i) => ({ ref: event.review_ref, revision: event.review_revision,
    proof: "b".repeat(64), decision: i ? "declined" as const : "tentative" as const, scope: "series" as const, reason: "" }));
  const review = { card: Math.floor(Date.now() / 1000) + "." + "c".repeat(24), chat: "chat", total: 2, asked: events.map((event) => event.review_ref), rows };
  const session = { owner: "owner", account: "default", start: "2030-10-01", end: "2030-11-01", zone: "UTC", review, current: () => true };
  mock.pod.mockImplementation(async (_path: string, init: RequestInit) => {
    const { items } = JSON.parse(String(init.body));
    return Response.json({ results: items.map((item: { response: string }) => ({ ...item, status: item.response })) });
  });
  render(<CalendarSeriesReview session={session} events={events} complete getIdToken={async () => "test"} onBusyChange={() => undefined} />);
  expect(screen.queryByRole("button", { name: "Apply 2 replies" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Open invitation: Standup" }));
  const choices = within(screen.getByRole("group", { name: "Change batch choice" }));
  expect(choices.queryByRole("button", { name: "Maybe" })).toBeNull();
  fireEvent.click(choices.getByRole("button", { name: "Accept" }));
  fireEvent.keyDown(document, { key: "Escape" });
  fireEvent.click(screen.getByRole("button", { name: "Apply 2 replies" }));
  expect(await screen.findByText("2 replies confirmed")).toBeVisible();
  expect(JSON.parse(mock.pod.mock.calls[0]![1].body).items).toMatchObject([
    { response: "accepted", scope: "series" }, { response: "declined", scope: "series" },
  ]);
});

it("lets the owner deselect a preselected multi-RSVP row so it is excluded from Apply and uses text-foreground for suggested labels", async () => {
  const { CalendarSeriesReview } = await import("@/components/calendar/calendar-series-review");
  const events = ["Standup", "Budget Review", "Optional Sync"].map((title, i) => ({
    ...pending,
    title,
    review_ref: String(i + 1).repeat(64),
    review_revision: "a".repeat(64),
    response_status: "needsAction" as const,
    series_available: true,
  }));
  const rows = [
    {
      ref: events[0]!.review_ref,
      revision: events[0]!.review_revision,
      proof: "b".repeat(64),
      decision: "accepted" as const,
      scope: "instance" as const,
      reason: "Asked",
    },
    {
      ref: events[1]!.review_ref,
      revision: events[1]!.review_revision,
      proof: "b".repeat(64),
      decision: "accepted" as const,
      scope: "instance" as const,
      reason: "Asked",
    },
    {
      ref: events[2]!.review_ref,
      revision: events[2]!.review_revision,
      proof: "b".repeat(64),
      suggested_decision: "declined" as const,
      suggested_scope: "instance" as const,
      reason: "Advisory",
    },
  ];
  const review = {
    card: Math.floor(Date.now() / 1000) + "." + "d".repeat(24),
    chat: "chat",
    total: 3,
    asked: [events[0]!.review_ref, events[1]!.review_ref],
    rows,
  };
  const session = {
    owner: "owner",
    account: "default",
    start: "2030-10-01",
    end: "2030-11-01",
    zone: "UTC",
    review,
    current: () => true,
  };
  mock.pod.mockImplementation(async (_path: string, init: RequestInit) => {
    const { items } = JSON.parse(String(init.body));
    return Response.json({
      results: items.map((item: { response: string }) => ({ ...item, status: item.response })),
    });
  });

  // 1. Advisory suggestion label on unasked row uses high-contrast text-foreground.
  const advisoryOnly = render(
    <CalendarSeriesReview
      session={{ ...session, review: { ...review, asked: undefined } }}
      events={events}
      complete
      getIdToken={async () => "test"}
      onBusyChange={() => undefined}
    />,
  );
  const suggestedLabel = advisoryOnly.getByText(/Suggested: Decline/i);
  expect(suggestedLabel.className).toContain("text-foreground");
  advisoryOnly.unmount();

  // 2. Deselecting a preselected asked row removes it from the Apply batch instead of reselecting the original.
  const threeAsked = {
    ...session,
    review: {
      ...review,
      asked: events.map((e) => e.review_ref),
      rows: events.map((e) => ({
        ref: e.review_ref,
        revision: e.review_revision,
        proof: "b".repeat(64),
        decision: "accepted" as const,
        scope: "instance" as const,
        reason: "Asked",
      })),
    },
  };
  render(
    <CalendarSeriesReview
      session={threeAsked}
      events={events}
      complete
      getIdToken={async () => "test"}
      onBusyChange={() => undefined}
    />,
  );
  expect(screen.getByRole("button", { name: "Apply 3 replies" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Open invitation: Standup" }));
  const choices = within(screen.getByRole("group", { name: "Change batch choice" }));
  const acceptBtn = choices.getByRole("button", { name: "Accept" });
  expect(acceptBtn).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(acceptBtn);
  expect(acceptBtn).toHaveAttribute("aria-pressed", "false");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("button", { name: "Apply 3 replies" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Apply 2 replies" }));
  expect(await screen.findByText("2 replies confirmed")).toBeVisible();
  const submittedRefs = JSON.parse(mock.pod.mock.calls[0]![1].body).items.map(
    (item: { ref: string }) => item.ref,
  );
  expect(submittedRefs).toEqual([events[1]!.review_ref, events[2]!.review_ref]);
});

it("guards the shared batch transport against expired sessions, stale revisions and invalid results",async()=>{
  const {submitInvitations,readReview}=await import("@/lib/calendar/invitation-review");
  const ref="d".repeat(64),revision="e".repeat(64),proof="a".repeat(64);
  const review={chat:"chat",card:"1893456000."+"b".repeat(24),total:1,rows:[{ref,revision,proof}]};
  const event={...pending,review_ref:ref,review_revision:revision,series_available:false};
  const selected={event,choice:{response:"declined" as const,scope:"instance" as const,note:"Thanks"},attempt:0};
  const session={owner:"owner",account:"default",start:"2030-01-01",end:"2030-02-01",zone:"UTC",review,
    current:()=>true, custody:"shared" as const,getIdToken:async()=>"verified"};
  expect(readReview({...review,rows:[...review.rows,...review.rows]},"chat")).toBeUndefined();
  expect(readReview({...review,rows:[{...review.rows[0],proof:""}]},"chat")).toBeUndefined();
  await expect(submitInvitations({...session,current:()=>false},[selected])).rejects.toThrow("closed");
  await expect(submitInvitations(session,[{...selected,event:{...event,review_revision:"f".repeat(64)}}])).rejects.toThrow("changed");
  await expect(submitInvitations(session,[{...selected,choice:{...selected.choice,scope:"series"}}])).rejects.toThrow("changed");
  for (const response_status of ["accepted", "declined"] as const) {
    await expect(submitInvitations(session, [{ ...selected, event: { ...event, response_status } }])).rejects.toThrow("changed");
  }
  await expect(submitInvitations(session, [{ ...selected, event: { ...event, response_status: "tentative" },
    choice: { ...selected.choice, response: "tentative" } }])).rejects.toThrow("changed");
  await expect(submitInvitations(session, [{ ...selected, choice: { ...selected.choice, response: "needsAction" as never } }])).rejects.toThrow("changed");
  expect(mock.apiFetch).not.toHaveBeenCalled();
  mock.apiFetch.mockResolvedValueOnce(response({results:[]}));
  await expect(submitInvitations(session,[selected])).rejects.toThrow("Unconfirmed");
  const confirmed={ref,scope:"instance",response:"declined",status:"declined",attempt:0};
  mock.apiFetch.mockResolvedValueOnce(response({results:[confirmed]}));
  const refresh = vi.fn();
  const stop = CacheService.getInstance().subscribe(change => {
    if (change.type === "set" && change.key === calendarRefreshKey(session.owner)) refresh();
  });
  try {
    expect(await submitInvitations(session,[selected])).toEqual([confirmed]);
    expect(refresh).toHaveBeenCalledOnce();
  } finally { stop(); }
  expect(mock.apiFetch.mock.calls[1]![0]).toBe("/api/one/calendar/attendance/rsvp/batch");
  expect(mock.apiFetch.mock.calls[1]![1].headers.Authorization).toBe("Bearer verified");
  expect(mock.pod).not.toHaveBeenCalled();
});

it("restores only read-only replies and checks today's event before showing Join", async () => {
  const { CalendarReplyHistory } = await import("@/components/calendar/calendar-reply-history");
  const owner = await import("@/lib/auth/session-owner");
  const { AuthService } = await import("@/lib/services/auth-service");
  const reads = await import("@/lib/calendar/calendar-invitation-reads");
  vi.spyOn(owner, "snapshotValidatedAuthSessionOwner").mockReturnValue({ userId: "owner", generation: 1 });
  vi.spyOn(owner, "isValidatedAuthSessionOwnerCurrent").mockReturnValue(true);
  vi.spyOn(AuthService, "getIdToken").mockResolvedValue("synthetic-firebase");
  const locator = {
    accountId: "default", timeZone: "UTC", startAt: "2030-10-14T00:00:00Z",
    endAt: "2030-10-15T00:00:00Z", card: "1893456000." + "c".repeat(24),
  };
  const ref = "b".repeat(64);
  const read = vi.spyOn(reads, "readInvitations").mockResolvedValue({
    custody: "private", time_zone: "UTC", start_at: locator.startAt, end_at: locator.endAt,
    complete: true, unreadable_calendars: [], pending_count: 0,
    events: [{ ...pending, review_ref: ref, response_status: "declined" }],
    receipts: [{ ref, response: "accepted", scope: "series", status: "accepted", attempt: 0 },
      { ref: "d".repeat(64), response: "needsAction", undoes: "declined", scope: "instance", status: "needsAction", attempt: 1 },
      { ref: "e".repeat(64), response: "needsAction", undoes: "declined", scope: "instance", status: "failed", attempt: 1 }],
  });
  vi.stubGlobal("IntersectionObserver", undefined);
  try {
    render(<CalendarReplyHistory locator={locator} chat="chat" />);
    fireEvent.click(await screen.findByText("Accepted · Client Sync · All events"));
    expect(screen.getByText("Undone · Invitation · This event")).toBeVisible();
    expect(screen.getByText("Declined · Invitation · This event")).toBeVisible();
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ review: { card: locator.card, chat: "chat" } }));
    expect(screen.getByText("Attendees (2)")).toBeVisible();
    expect(screen.queryByText("Join meeting")).toBeNull();
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    expect(mock.pod).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("never selects unsolicited recommendations or other invitations beside a focused decline", async () => {
  const { CalendarSeriesReview } = await import("@/components/calendar/calendar-series-review");
  const events = ["Huddle", "Standup"].map((title, i) => ({
    ...pending, title, review_ref: String(i).repeat(64), review_revision: "a".repeat(64), series_available: true,
  }));
  const rows = events.map((event, i) => ({ ref: event.review_ref, revision: event.review_revision,
    proof: "b".repeat(64), decision: i ? "declined" as const : "accepted" as const, reason: "Advice" }));
  const review = { card: "1893456000." + "c".repeat(24), chat: "chat", total: 2, rows };
  const session = { owner: "owner", account: "default", start: "2030-10-01", end: "2030-11-01", zone: "UTC", review, current: () => true };
  const props = { events, complete: true, getIdToken: async () => "test", onBusyChange: () => undefined };
  const { rerender } = render(<CalendarSeriesReview session={session} {...props}/>);
  expect(screen.queryByRole("button", { name: "Apply 2 replies" })).toBeNull();
  rerender(<CalendarSeriesReview session={{ ...session, review: { ...review, focus: rows[1]!.ref } }} {...props} />);
  expect(screen.queryByRole("button", { name: "Open invitation: Huddle" })).toBeNull();
  expect(screen.getByRole("button", { name: "Open invitation: Standup" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Apply 1 reply" })).toBeNull();
  rerender(<CalendarSeriesReview session={{ ...session, review: { ...review, asked: [rows[1]!.ref] } }} {...props} />);
  expect(screen.queryByRole("button", { name: "Open invitation: Huddle" })).toBeNull();
  expect(screen.getByRole("button", { name: "Open invitation: Standup" })).toBeVisible();
  expect(mock.pod).not.toHaveBeenCalled();
});
