/** What the booking dialog asks for, what it protects, and whom it offers as guests. */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GoogleCalendarAccount } from "@/lib/services/google-calendar-service";

const state = vi.hoisted(() => ({ review: vi.fn(), execute: vi.fn(), close: vi.fn(), mail: vi.fn() }));
vi.mock("@/lib/services/google-calendar-service", () => ({ GoogleCalendarService: { reviewBoardBooking: state.review, executeProposal: state.execute } }));
vi.mock("@/lib/mail/private-mail-session", () => ({ usePrivateMailSession: state.mail }));
vi.mock("@/lib/observability/client", () => ({ trackEvent: vi.fn() }));

import { CalendarBookingDialog, type BookingOpening } from "@/components/calendar/calendar-booking-dialog";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { storeScheduleDay } from "@/lib/calendar/calendar-schedule-resource";
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { CacheService } from "@/lib/services/cache-service";

const account = { account_id: "account-1", google_email: "owner@example.test", connected: true, status: "connected", access_level: "manage", calendar_list_access: true } satisfies GoogleCalendarAccount;
const slot: BookingOpening = { start_at: "2099-11-18T15:00:00Z", end_at: "2099-11-18T15:30:00Z", accountId: null, scope: "all" };
const cancel: BookingOpening = { ...slot, accountId: "account-1", scope: "account", titleHint: "Planning", reviewFirst: true, change: { kind: "cancel", id: "event-1", calendarId: "primary", date: "2099-11-18" } };

function show(opening: Partial<BookingOpening> = {}, props: { privateOwner?: boolean; timeZone?: string } = {}) {
  render(<CalendarBookingDialog opening={{ ...slot, ...opening }} accounts={[account]} accountPeople={new Map()}
    people={new Map([["known@example.test", { userId: "known", displayName: "Known Person", photoUrl: null }]])}
    userId="owner-a" token="synthetic-token" timeZone={props.timeZone ?? "America/Chicago"} privateOwner={props.privateOwner} alternatives={[]}
    onClose={state.close} onConfirmed={vi.fn()} onConflict={vi.fn()} onRequireWrite={vi.fn()} />);
  return screen.getByRole("dialog");
}
const title = () => screen.getByRole("textbox", { name: "Title" });
const type = (value: string) => fireEvent.change(title(), { target: { value } });
const submit = () => screen.getByRole("button", { name: "Schedule meeting" });

beforeEach(() => {
  vi.clearAllMocks();
  CacheService.getInstance().clear();
  publishValidatedAuthSessionOwner("owner-a");
  state.mail.mockReturnValue(null);
  state.review.mockImplementation(async input => ({ proposal_id: "p", expires_at: "2099-12-01T00:00:00Z", plan: { account_id: input.accountId, start_at: input.startAt, end_at: input.endAt } }));
  state.execute.mockRejectedValue(new TypeError("lost"));
});
afterEach(() => publishValidatedAuthSessionOwner(null));

describe("title", () => {
  it("does not open a phone's keyboard over the times when Mail filled the title in", () => {
    const dialog = show({ personal: true, titleHint: "Payment due", reviewFirst: true });
    expect(title()).toHaveValue("Payment due");
    expect(dialog).toHaveFocus();
  });
  it("starts in the title when the owner schedules in Calendar", () => {
    show();
    expect(title()).toHaveFocus();
  });

  it("blocks an empty title without complaining before the owner has done anything", () => {
    show();
    expect(submit()).toBeDisabled();
    expect(title()).not.toHaveAttribute("aria-invalid");
    expect(screen.queryByText("Enter a meeting title.")).toBeNull();
  });

  it.each([
    ["moves to another field", () => fireEvent.blur(title(), { relatedTarget: screen.getByLabelText("Date") })],
    ["presses Enter", () => fireEvent.keyDown(title(), { key: "Enter" })],
    ["presses the disabled button", () => fireEvent.pointerDown(submit())],
    ["clears what they typed", () => { type("Plan"); type(" "); }],
  ])("says so beside the field once the owner %s", (_case, act) => {
    show();
    act();
    const message = screen.getByText("Enter a meeting title.");
    expect(title()).toHaveAttribute("aria-invalid", "true");
    expect(title()).toHaveAttribute("aria-describedby", message.id);
    expect(submit()).toBeDisabled();
    type("Planning");
    expect(screen.queryByText("Enter a meeting title.")).toBeNull();
    expect(title()).not.toHaveAttribute("aria-describedby");
    expect(submit()).toBeEnabled();
  });

  it("stays quiet when the owner only reaches for Cancel", () => {
    show();
    const leave = screen.getByRole("button", { name: "Cancel" });
    fireEvent.blur(title(), { relatedTarget: leave });
    fireEvent.pointerDown(leave);
    expect(screen.queryByText("Enter a meeting title.")).toBeNull();
  });
});

describe("closing", () => {
  const ways: [string, (dialog: HTMLElement) => void][] = [
    ["Cancel", () => fireEvent.click(screen.getByRole("button", { name: "Cancel" }))],
    ["X", dialog => fireEvent.click(within(dialog).getByRole("button", { name: "Close" }))],
    ["Escape", dialog => fireEvent.keyDown(dialog, { key: "Escape" })],
    ["Back", () => act(() => { unwindBackLayer(ROUTES.CALENDAR); })],
    ["an outside tap", () => { fireEvent.pointerDown(document.body); fireEvent.click(document.body); }],
  ];

  it.each(ways)("closes an untouched booking at once with %s", async (_way, leave) => {
    const dialog = show();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    leave(dialog);
    await waitFor(() => expect(state.close).toHaveBeenCalledOnce());
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it.each(ways)("asks before losing edits with %s", async (_way, leave) => {
    const dialog = show();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    type("Planning");
    leave(dialog);
    const ask = await screen.findByRole("alertdialog", { name: "Discard your changes?" });
    expect(state.close).not.toHaveBeenCalled();
    fireEvent.click(within(ask).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(title()).toHaveValue("Planning");
    expect(state.close).not.toHaveBeenCalled();
    leave(dialog);
    fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
    expect(state.close).toHaveBeenCalledOnce();
  });

  it("counts a half typed guest, and not an edit that was put back", async () => {
    const dialog = show({ titleHint: "Review" });
    type("Other"); type("Review");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(state.close).toHaveBeenCalledOnce();
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Guests" }), { target: { value: "sam" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    expect(state.close).toHaveBeenCalledOnce();
  });

  it("does not offer to discard a booking Google may already hold", async () => {
    const dialog = show();
    type("Planning");
    fireEvent.click(submit());
    await screen.findByText(/The event may have been created/);
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Close" })[0]!);
    expect(state.close).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

it.each([
  ["America/Chicago", "Times are in Central Time."],
  ["Asia/Kolkata", "Times are in India Standard Time."],
  ["UTC", "Times are in Coordinated Universal Time."],
])("names the zone %s once, in plain words", (timeZone, line) => {
  show({}, { timeZone });
  expect(screen.getAllByText(line)).toHaveLength(1);
});

describe("cancelling", () => {
  it("does not ask again for a reason the inspector already has", async () => {
    show({ ...cancel, autoReview: true, cancelReason: "Moved to Friday" });
    expect(await screen.findByRole("button", { name: "Confirm cancellation" })).toBeEnabled();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.getByText("Reason: Moved to Friday")).toBeInTheDocument();
  });

  it.each([["", "No reason given"], ["Sick today", "Sick today"]])("offers one optional reason when nobody asked yet (%s)", async (typed, sent) => {
    show(cancel);
    expect(screen.getByText("Google tells any guests it is cancelled. Your reason is not sent to them unless you email them.")).toBeInTheDocument();
    if (typed) fireEvent.change(screen.getByRole("textbox", { name: "Reason (optional)" }), { target: { value: typed } });
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    await waitFor(() => expect(state.review).toHaveBeenCalledWith(expect.objectContaining({ cancelReason: sent })));
  });
});

describe("guests", () => {
  const remember = (owner: string) => storeScheduleDay(`${owner}:day`, { accounts: [{ events: [{
    title: "Launch", start: null, end: null,
    attendees: [{ email: "Met@Example.test", display_name: "Met Person" }, { email: "alias@example.test", self: true }, { email: "room@resource.calendar.google.com", display_name: "Room 4" }],
  }] }] } as never);
  const lane = { mailbox: { email: "owner.mail@example.test" }, brief: { attention: [{ evidence: [
    { direction: "received", from: "Mail Person", senderAddress: "mail@example.test" },
    { direction: "received", from: "Me", senderAddress: "owner.mail@example.test" },
  ] }], updates: [{ evidence: [{ from: "Shop", senderAddress: "orders@shop.test" }] }] } };
  const offered = (dialog: HTMLElement) => {
    fireEvent.focus(within(dialog).getByRole("combobox", { name: "Guests" }));
    return within(dialog).queryAllByRole("option").map(option => option.querySelector("small")?.textContent);
  };

  it("offers Connections first, then people already met or waiting in Mail", () => {
    remember("owner-a");
    state.mail.mockReturnValue({ owner: "owner-a", private: false, readableLanes: [lane] });
    const dialog = show();
    expect(offered(dialog)).toEqual(["known@example.test", "met@example.test", "mail@example.test"]);
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Guests" }), { target: { value: "met p" } });
    fireEvent.click(within(dialog).getByRole("option", { name: /Met Person/ }));
    expect(within(dialog).getByRole("button", { name: "Remove met@example.test" })).toBeInTheDocument();
    // Offering and choosing are local: nothing was sent anywhere.
    expect(state.review).not.toHaveBeenCalled();
  });

  it("offers nothing held for another person, or read under the other custody", () => {
    remember("owner-b");
    state.mail.mockReturnValue({ owner: "owner-a", private: true, readableLanes: [lane] });
    expect(offered(show())).toEqual(["known@example.test"]);
  });

  it("never offers a private agent's people for a follow-up the shared hub books", () => {
    remember("owner-a");
    state.mail.mockReturnValue({ owner: "owner-a", private: true, readableLanes: [lane] });
    expect(offered(show({ followupRequest: { id: "request", revision: 1 } }, { privateOwner: true }))).toEqual(["known@example.test"]);
  });

  it("offers a private agent's people for a booking that agent makes", () => {
    state.mail.mockReturnValue({ owner: "owner-a", private: true, readableLanes: [lane] });
    expect(offered(show({}, { privateOwner: true }))).toEqual(["known@example.test", "mail@example.test"]);
  });
});
