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

describe("Free time card", () => {
  it("requires a fresh choice after the requested time disappears during a refresh", () => {
    const { card, book } = picker("2026-10-21", "UTC");
    const view = render(card("10:00", "11:30"));
    const later = view.container.querySelectorAll<HTMLButtonElement>("[data-opening]")[2]!;
    fireEvent.click(later);
    fireEvent.click(screen.getByRole("button", { name: "View Orbit" }));
    view.rerender(card("10:00", "11:30", false));
    expect(screen.queryByRole("slider")).toBeNull();
    expect(screen.queryByRole("button", { name: "Schedule meeting" })).toBeNull();
    view.rerender(card("10:00", "10:30"));
    expect(screen.getByRole("slider")).toHaveAttribute("aria-valuemax", "1");
    expect(screen.queryByRole("button", { name: "Schedule meeting" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Use 10:00 AM/i }));
    expect(book).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Schedule meeting" }));
    expect(book).toHaveBeenCalledWith({
      start: Date.parse("2026-10-21T10:00:00Z"), end: Date.parse("2026-10-21T10:30:00Z"),
    }, "work", expect.any(HTMLButtonElement));
  });

  it("locks the dial and both steppers when booking is disabled", () => {
    const { card } = picker("2026-10-21", "UTC");
    const view = render(card("10:00", "11:30"));
    fireEvent.click(screen.getByRole("button", { name: "View Orbit" }));
    fireEvent.keyDown(screen.getByRole("slider"), { key: "ArrowRight" });
    view.rerender(card("10:00", "11:30", true, true));
    const dial = screen.getByRole("slider");
    expect(dial).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(dial, { key: "End" });
    expect(dial).toHaveAttribute("aria-valuenow", "2");
    expect(screen.getByRole("button", { name: "Earlier opening" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Later opening" })).toBeDisabled();
  });

  it("clips a spanning window at midnight without losing the last slot", () => {
    const { card } = picker("2026-10-21", "Europe/Athens");
    const view = render(card("20:00", "22:30"));
    fireEvent.click(screen.getByRole("button", { name: "All hours" }));
    expect(view.container.querySelectorAll("[data-opening]")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "View Orbit" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "View Orbit" }));
    expect(screen.getByRole("slider")).toHaveAttribute("aria-valuemax", "2");
  });

  it("skips the spring gap when the booking form would show a different end time", () => {
    const { card } = picker("2027-03-14", "America/New_York");
    const view = render(card("06:30", "07:30"));
    fireEvent.click(screen.getByRole("button", { name: "All hours" }));
    const available = view.container.querySelectorAll("[data-opening]");
    expect(available).toHaveLength(1);
    expect(available[0]).toHaveAttribute("data-opening", String(Date.parse("2027-03-14T07:00:00Z")));
  });

  it("omits repeated wall times on a clock change even if only one occurrence is free", () => {
    const { card } = picker("2027-11-07", "America/New_York");
    const view = render(card("06:00", "07:30"));
    fireEvent.click(screen.getByRole("button", { name: "All hours" }));
    const available = view.container.querySelectorAll("[data-opening]");
    expect(available).toHaveLength(1);
    expect(available[0]).toHaveAttribute("data-opening", String(Date.parse("2027-11-07T07:00:00Z")));
    fireEvent.click(screen.getByRole("button", { name: "View Orbit" }));
    expect(screen.getByRole("slider")).toHaveAttribute("aria-valuemax", "1");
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
