import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FreeTime } from "@/components/calendar/calendar-free-time";

function picker(date: string, zone: string) {
  const props = {
    date, zone, today: "2026-10-01", now: Date.parse("2026-10-01T00:00:00Z"),
    disabled: false, live: true, error: null, loading: false, onDate: vi.fn(),
    onOpenEvent: vi.fn(), onOpenGroup: vi.fn(), onRetry: vi.fn(), onBook: vi.fn(),
  };
  const card = (start: string, end: string, complete = true, disabled = false) =>
    <FreeTime props={{ ...props, disabled }} events={[]} complete={complete} accountId="work" scoped={[]} onBack={vi.fn()}
      openings={[{ start_at: date + "T" + start + ":00Z", end_at: date + "T" + end + ":00Z" }]} />;
  return { card, book: props.onBook };
}

async function choose(name: "Duration" | "Availability", option: string) {
  const control = screen.getByRole("combobox", { name });
  fireEvent.click(control);
  fireEvent.click(await screen.findByRole("option", { name: option }));
  expect(control).toHaveTextContent(option);
}

describe("Free time card", () => {
  it("requires a fresh choice after the requested time disappears during a refresh", () => {
    const { card, book } = picker("2026-10-21", "UTC");
    const view = render(card("10:00", "11:30"));
    const later = view.container.querySelectorAll<HTMLButtonElement>("[data-opening]")[2]!;
    fireEvent.click(later);
    view.rerender(card("10:00", "11:30", false));
    expect(view.container.querySelector("[data-opening]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Schedule meeting" })).toBeNull();
    view.rerender(card("10:00", "10:30"));
    expect(view.container.querySelectorAll("[data-opening]")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Schedule meeting" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Use 10:00 AM/i }));
    expect(book).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Schedule meeting" }));
    expect(book).toHaveBeenCalledWith({
      start: Date.parse("2026-10-21T10:00:00Z"), end: Date.parse("2026-10-21T10:30:00Z"),
    }, "work", expect.any(HTMLButtonElement));
  });

  it("locks the chosen opening and booking controls when booking is disabled", () => {
    const { card, book } = picker("2026-10-21", "UTC");
    const view = render(card("10:00", "11:30"));
    const slots = () => view.container.querySelectorAll<HTMLButtonElement>("[data-opening]");
    fireEvent.keyDown(slots()[0]!, { key: "ArrowRight" });
    expect(slots()[1]).toHaveAttribute("aria-pressed", "true");
    view.rerender(card("10:00", "11:30", true, true));
    for (const slot of slots()) expect(slot).toBeDisabled();
    fireEvent.keyDown(slots()[1]!, { key: "End" });
    expect(slots()[1]).toHaveAttribute("aria-pressed", "true");
    const schedule = screen.getByRole("button", { name: "Schedule meeting" });
    expect(schedule).toBeDisabled();
    fireEvent.click(schedule);
    expect(book).not.toHaveBeenCalled();
  });

  it("retains a valid preferred start when duration and hours change, booking the full new length", async () => {
    const { card, book } = picker("2026-10-21", "UTC");
    const view = render(card("10:00", "12:30"));
    const second = view.container.querySelectorAll<HTMLButtonElement>("[data-opening]")[1]!;
    fireEvent.click(second);
    await choose("Duration", "1 hr");
    expect(view.container.querySelectorAll("[data-opening]")).toHaveLength(4);
    await choose("Availability", "Next openings");
    expect(view.container.querySelectorAll("[data-opening]")).toHaveLength(3);
    const schedule = screen.getByRole("button", { name: "Schedule meeting" });
    expect(schedule).toHaveAttribute("data-book-start", second.dataset.opening);
    expect(book).not.toHaveBeenCalled();
    fireEvent.click(schedule);
    expect(book).toHaveBeenCalledWith({
      start: Date.parse("2026-10-21T10:30:00Z"), end: Date.parse("2026-10-21T11:30:00Z"),
    }, "work", schedule);
  });

  it("clips a spanning window at midnight without losing the last slot", async () => {
    const { card, book } = picker("2026-10-21", "Europe/Athens");
    const view = render(card("20:00", "22:30"));
    await choose("Availability", "All hours");
    const available = view.container.querySelectorAll<HTMLButtonElement>("[data-opening]");
    expect(available).toHaveLength(2);
    fireEvent.click(available[1]!);
    fireEvent.click(screen.getByRole("button", { name: "Schedule meeting" }));
    expect(book).toHaveBeenCalledWith({
      start: Date.parse("2026-10-21T20:30:00Z"), end: Date.parse("2026-10-21T21:00:00Z"),
    }, "work", expect.any(HTMLButtonElement));
  });

  it("skips the spring gap when the booking form would show a different end time", async () => {
    const { card } = picker("2027-03-14", "America/New_York");
    const view = render(card("06:30", "07:30"));
    await choose("Availability", "All hours");
    const available = view.container.querySelectorAll("[data-opening]");
    expect(available).toHaveLength(1);
    expect(available[0]).toHaveAttribute("data-opening", String(Date.parse("2027-03-14T07:00:00Z")));
  });

  it("omits repeated wall times on a clock change even if only one occurrence is free", async () => {
    const { card } = picker("2027-11-07", "America/New_York");
    const view = render(card("06:00", "07:30"));
    await choose("Availability", "All hours");
    const available = view.container.querySelectorAll("[data-opening]");
    expect(available).toHaveLength(1);
    expect(available[0]).toHaveAttribute("data-opening", String(Date.parse("2027-11-07T07:00:00Z")));
    expect(screen.getByRole("button", { name: "Schedule meeting" })).toHaveAttribute("data-book-start", String(Date.parse("2027-11-07T07:00:00Z")));
  });

  it("displays Indian Standard Time only for Asia/Kolkata and its Asia/Calcutta alias", () => {
    const kolkata = picker("2026-10-21", "Asia/Kolkata");
    const kolkataView = render(kolkata.card("05:00", "07:00"));
    expect(screen.getByText("Indian Standard Time")).toBeVisible();
    expect(screen.queryByText("India Standard Time")).toBeNull();
    kolkataView.unmount();

    const calcutta = picker("2026-10-21", "Asia/Calcutta");
    const calcuttaView = render(calcutta.card("05:00", "07:00"));
    expect(screen.getByText("Indian Standard Time")).toBeVisible();
    expect(screen.queryByText("India Standard Time")).toBeNull();
    calcuttaView.unmount();

    const colomboExpected = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Colombo",
      timeZoneName: "long",
    }).formatToParts(Date.parse("2026-10-21T05:00:00Z")).find(part => part.type === "timeZoneName")?.value ?? "Asia/Colombo";
    const colombo = picker("2026-10-21", "Asia/Colombo");
    const colomboView = render(colombo.card("05:00", "07:00"));
    expect(screen.getByText(colomboExpected)).toBeVisible();
    expect(screen.queryByText("Indian Standard Time")).toBeNull();
    colomboView.unmount();

    const ny = picker("2026-10-21", "America/New_York");
    render(ny.card("14:00", "16:00"));
    expect(screen.getByText("Eastern Daylight Time")).toBeVisible();
  });
});
