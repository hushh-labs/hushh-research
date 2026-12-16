import {
  render,
  screen,
  fireEvent,
  cleanup,
  waitFor,
} from "@testing-library/react";
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { CalendarBooker } from "@/components/calendar/calendar-booker";
import { BookingWorkspace } from "@/components/calendar/booking-workspace";
const fetchMock = vi.fn();
const writeText = vi.fn();
const event = {
  is_active: true,
  title: "Quick chat",
  duration_minutes: 30,
  custom_questions: [],
  requires_owner_confirmation: false,
  location_config: { kind: "google_meet", value: "" },
  destination_account_id: "default",
  conflict_account_ids: ["default"],
};
const slot = {
  date: "2027-01-05",
  start_at: "2027-01-05T10:00:00Z",
  end_at: "2027-01-05T10:30:00Z",
};
const page = {
  event,
  location_kind: "google_meet",
  month: "2027-01",
  first_available_date: slot.date,
  slots: [slot],
  day_counts: { [slot.date]: 1 },
};
function response(value: unknown) {
  return { ok: true, json: async () => value };
}
beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
  window.history.replaceState({}, "", "/calendar/book#private");
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "clipboard");
  window.history.replaceState({}, "", "/");
});
it("preselects the first open day with one anonymous request", async () => {
  fetchMock.mockResolvedValue(response(page));
  render(<CalendarBooker />);
  expect(
    (await screen.findByLabelText(slot.date)).getAttribute("aria-pressed"),
  ).toBe("true");
  expect(screen.getByLabelText("2027-01-04").hasAttribute("disabled")).toBe(
    true,
  );
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0][0]).not.toContain("private");
  expect(window.location.hash).toBe("");
});
it("one time tap holds quietly and one submit confirms with name and email", async () => {
  fetchMock
    .mockResolvedValueOnce(response(page))
    .mockResolvedValueOnce(
      response({
        hold_id: "held",
        expires_at: new Date(Date.now() + 600000).toISOString(),
      }),
    )
    .mockResolvedValueOnce(
      response({
        ...slot,
        status: "confirmed",
        title: event.title,
        manage_token: "manage",
        meet: "https://meet.google.com/abc",
      }),
    );
  render(<CalendarBooker />);
  const label = new Date(slot.start_at).toLocaleString(undefined, {
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  fireEvent.click(await screen.findByRole("button", { name: label }));
  await screen.findByText(/Held for 10 minutes/);
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Sam" } });
  fireEvent.change(screen.getByLabelText("Email"), {
    target: { value: "sam@example.com" },
  });
  fireEvent.click(screen.getByText("Book Meeting"));
  await screen.findByText("Meeting confirmed");
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
    action: "hold",
    start_at: slot.start_at,
  });
  expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toMatchObject({
    action: "submit",
    hold_id: "held",
    guest: {
      guest_name: "Sam",
      guest_email: "sam@example.com",
      custom_answers: [],
    },
  });
  expect(screen.getByText("Join Google Meet").getAttribute("href")).toContain(
    "meet.google.com",
  );
});
it("quick creates with visible accounts, optional advanced settings and one click copy", async () => {
  const accounts = [{ id: "default", label: "Owner", writable: true }];
  const link = { id: "abc", public_token: "secret", event, uses: 0 };
  const data = { accounts, schedules: [], links: [], bookings: [] };
  fetchMock
    .mockResolvedValueOnce(response(data))
    .mockResolvedValueOnce(response({ id: "review", accounts, event }))
    .mockResolvedValueOnce(response(link))
    .mockResolvedValue(response({ ...data, links: [link] }));
  render(<BookingWorkspace getIdToken={async () => "firebase"} />);
  const advanced = await screen.findByText("Advanced Settings");
  expect(advanced.closest("details")?.open).toBe(false);
  fireEvent.click(advanced);
  expect(advanced.closest("details")?.open).toBe(true);
  expect(
    screen.getByLabelText("Require my approval for each booking"),
  ).toBeTruthy();
  fireEvent.click(screen.getByText("New 30-Min Meet Link"));
  fireEvent.click(await screen.findByText("Copy Link"));
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith(
      window.location.origin + "/calendar/book#secret",
    ),
  );
  expect(await screen.findByText("Copied!")).toBeTruthy();
});
it("chat only confirms the displayed authenticated review", async () => {
  const accounts = [{ id: "default", label: "Owner", writable: true }];
  fetchMock
    .mockResolvedValueOnce(response({ accounts, id: "review", event }))
    .mockResolvedValueOnce(
      response({ event, id: "abc", public_token: "secret" }),
    );
  render(
    <BookingWorkspace reviewId="review" getIdToken={async () => "firebase"} />,
  );
  fireEvent.click(await screen.findByText("Confirm"));
  await screen.findByText("Copy Link");
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({
    action: "confirm",
    id: "review",
    destination_account_id: "default",
    conflict_account_ids: ["default"],
  });
});

const accounts = [{ id: "default", label: "Owner", writable: true }];
const stored = { id: "abc", public_token: "original", event, uses: 0 };
const oneUse = { ...event, max_uses: 1 };
const listed = () => response({ accounts, schedules: [], bookings: [], links: [stored] });
const sentBody = (index: number) => JSON.parse(fetchMock.mock.calls[index][1].body);

async function chooseSingleUse() {
  render(<BookingWorkspace getIdToken={async () => "firebase"} />);
  fireEvent.click(await screen.findByText("Copy Single-Use Link"));
}
it("copies a single-use link only when the review and the saved link both carry exactly one use", async () => {
  fetchMock
    .mockResolvedValueOnce(listed())
    .mockResolvedValueOnce(response({ id: "review", accounts, event: oneUse }))
    .mockResolvedValueOnce(response({ id: "once", public_token: "once", event: oneUse, uses: 0 }))
    .mockResolvedValue(listed());
  await chooseSingleUse();
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith(window.location.origin + "/calendar/book#once"),
  );
  expect(sentBody(1)).toMatchObject({ action: "review", event: { max_uses: 1, is_active: true } });
  expect(sentBody(2)).toMatchObject({ action: "confirm", id: "review" });
  await waitFor(() => expect(sentBody(3)).toMatchObject({ action: "workspace" }));
});
it("sends no confirm and copies nothing when the review loses the requested limit", async () => {
  fetchMock
    .mockResolvedValueOnce(listed())
    .mockResolvedValueOnce(response({ id: "review", accounts, event }))
    .mockResolvedValue(listed());
  await chooseSingleUse();
  expect((await screen.findByRole("alert")).textContent).toMatch(/One use was not set/);
  expect(fetchMock.mock.calls.map((call) => JSON.parse(call[1].body).action)).toEqual(["workspace", "review"]);
  expect(writeText).not.toHaveBeenCalled();
});
it.each([
  ["no limit", { ...event }, 0],
  ["a limit written as text", { ...event, max_uses: "1" }, 0],
  ["a limit of two", { ...event, max_uses: 2 }, 0],
  ["a null limit", { ...event, max_uses: null }, 0],
  ["a paused link", { ...oneUse, is_active: false }, 0],
  ["a link already used", oneUse, 1],
])("does not copy a saved single-use link with %s and sends the owner to Booking Links", async (_name, saved, uses) => {
  fetchMock
    .mockResolvedValueOnce(listed())
    .mockResolvedValueOnce(response({ id: "review", accounts, event: oneUse }))
    .mockResolvedValueOnce(response({ id: "leaked", public_token: "leaked", event: saved, uses }))
    .mockResolvedValue(listed());
  await chooseSingleUse();
  expect((await screen.findByRole("alert")).textContent).toMatch(/Check Booking Links before trying again/);
  expect(writeText).not.toHaveBeenCalled();
  // The list is read again, because the link may exist even though it cannot be trusted.
  await waitFor(() => expect(sentBody(3)).toMatchObject({ action: "workspace" }));
});
it("sends the owner to Booking Links when confirming a single-use link fails", async () => {
  fetchMock
    .mockResolvedValueOnce(listed())
    .mockResolvedValueOnce(response({ id: "review", accounts, event: oneUse }))
    .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ detail: "boom" }) })
    .mockResolvedValue(listed());
  await chooseSingleUse();
  expect((await screen.findByRole("alert")).textContent).toMatch(/Check Booking Links before trying again/);
  expect(writeText).not.toHaveBeenCalled();
});
it.each([
  ["Single use", 1],
  ["3 uses", 3],
  ["Reusable", undefined],
  ["Reusable", null],
])("chat review says %s for a limit of %s", async (label, max_uses) => {
  fetchMock.mockResolvedValueOnce(response({ accounts, id: "review", event: { ...event, max_uses } }));
  render(<BookingWorkspace reviewId="review" getIdToken={async () => "firebase"} />);
  await screen.findByText("Confirm");
  expect(screen.getByText(new RegExp(`Instant booking · ${label} ·`))).toBeTruthy();
});
async function confirmReviewedOneUse(saved: object) {
  fetchMock
    .mockResolvedValueOnce(response({ accounts, id: "review", event: oneUse }))
    .mockResolvedValueOnce(response(saved));
  render(<BookingWorkspace reviewId="review" getIdToken={async () => "firebase"} />);
  fireEvent.click(await screen.findByText("Confirm"));
}
it("chat review offers the link when the confirmed link keeps exactly one use", async () => {
  await confirmReviewedOneUse({ id: "abc", public_token: "once", event: oneUse, uses: 0 });
  await screen.findByText("Copy Link");
  expect(screen.queryByRole("alert")).toBeNull();
});
it.each([
  ["no limit", { ...event }, 0],
  ["a limit of two", { ...event, max_uses: 2 }, 0],
  ["a paused link", { ...oneUse, is_active: false }, 0],
  ["a link already used", oneUse, 1],
])("chat review does not offer a confirmed link with %s", async (_name, saved, uses) => {
  await confirmReviewedOneUse({ id: "abc", public_token: "leaked", event: saved, uses });
  expect((await screen.findByRole("alert")).textContent).toMatch(/Check Booking Links before trying again/);
  expect(screen.queryByText("Copy Link")).toBeNull();
  expect(writeText).not.toHaveBeenCalled();
});
