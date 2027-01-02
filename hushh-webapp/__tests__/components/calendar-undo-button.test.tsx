import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CalendarUndoButton } from "@/components/agent/calendar-undo-button";
import { readCalendarUndo, type CalendarUndo } from "@/lib/agent/calendar-undo";
import { GoogleCalendarError } from "@/lib/services/google-calendar-transport";

const undo = (change: Partial<CalendarUndo> = {}): CalendarUndo => ({
  proposalId: "gcal_undo", accountId: "default", action: "reschedule", title: "Gym",
  expiresAt: new Date(Date.now() + 60_000).toISOString(), tellsGuests: false, ...change,
});

afterEach(() => { vi.useRealTimers(); });

describe("CalendarUndoButton", () => {
  it("undoes once, however fast it is tapped", async () => {
    let finish = () => {};
    const run = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    render(<CalendarUndoButton undo={undo()} onUndo={run} />);
    const button = screen.getByRole("button", { name: "Undo: Gym" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(run).toHaveBeenCalledOnce();
    expect(button).toHaveTextContent("Undoing");
    await act(async () => finish());
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says before the tap that guests will hear about it", () => {
    const { rerender } = render(<CalendarUndoButton undo={undo({ action: "create", tellsGuests: true })} onUndo={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Book again: Gym" })).toBeVisible();
    expect(screen.getByText("Guests get an update.")).toBeVisible();
    rerender(<CalendarUndoButton undo={undo()} onUndo={vi.fn()} />);
    expect(screen.queryByText("Guests get an update.")).toBeNull();
  });

  it("goes away when its time is up", () => {
    vi.useFakeTimers();
    render(<CalendarUndoButton undo={undo()} onUndo={vi.fn()} />);
    act(() => { vi.advanceTimersByTime(61_000); });
    expect(screen.queryByTestId("calendar-undo")).toBeNull();
  });

  it("sends nothing when its time passed while the page was asleep", () => {
    const run = vi.fn();
    render(<CalendarUndoButton undo={undo()} onUndo={run} />);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    fireEvent.click(screen.getByRole("button"));
    expect(run).not.toHaveBeenCalled();
    expect(screen.queryByTestId("calendar-undo")).toBeNull();
    vi.restoreAllMocks();
  });

  it("can be tapped again after a try that changed nothing", async () => {
    const run = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(undefined);
    render(<CalendarUndoButton undo={undo()} onUndo={run}
      failure={() => ({ text: "Nothing changed. Try again.", over: false })} />);
    fireEvent.click(screen.getByRole("button"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Nothing changed. Try again.");
    await act(async () => { fireEvent.click(screen.getByRole("button")); });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it.each([
    [Object.assign(new Error("x"), { reasonCode: "calendar_undo_out_of_date" }), /changed after that, so nothing was undone/, false],
    [new GoogleCalendarError("used", null, 409), /can’t be undone any more/, false],
    [new Error("dropped"), /didn’t confirm this/, false],
    [new GoogleCalendarError("busy", null, 429), /busy right now/, true],
    [Object.assign(new Error("x"), { reasonCode: "vault_locked" }), /Unlock your vault and try again/, true],
  ])("says plainly why it did not go through (%#)", async (error, text, again) => {
    render(<CalendarUndoButton undo={undo()} onUndo={vi.fn().mockRejectedValue(error)} />);
    fireEvent.click(screen.getByRole("button"));
    expect(await screen.findByRole("alert")).toHaveTextContent(text);
    expect(Boolean(screen.queryByRole("button", { name: "Undo: Gym" }))).toBe(again);
  });
});

it("offers nothing when the server sent no usable way back", () => {
  const change = { accountId: "default", title: "Gym" };
  const good = { proposal_id: "gcal_undo", action: "cancel", expires_at: "2099-01-01T00:00:00Z", tells_guests: false };
  expect(readCalendarUndo(good, change)).toMatchObject({ proposalId: "gcal_undo", title: "Gym" });
  for (const bad of [undefined, {}, { ...good, action: "respond" }, { ...good, expires_at: "2001-01-01T00:00:00Z" }, { ...good, tells_guests: undefined }]) {
    expect(readCalendarUndo(bad, change)).toBeNull();
  }
});
