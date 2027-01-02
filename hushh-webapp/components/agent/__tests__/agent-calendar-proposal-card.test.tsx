import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { AgentCalendarProposalCard } from "@/components/agent/agent-calendar-proposal-card";

describe("AgentCalendarProposalCard", () => {
  it("shows only verified guest labels and keeps every exact recipient available before confirming", () => {
    const attendees = Array.from({ length: 9 }, (_, n) => `guest${n}@example.invalid`);
    const onConfirm = vi.fn();
    const props = {
      accountId: "default", action: "reschedule" as const, title: "Growth Sync",
      startAt: "2027-01-01T22:00:00+05:30", endAt: "2027-01-01T22:30:00+05:30",
      attendees, location: null, sendUpdates: true, conflicts: [],
      confirmLabel: "Move meeting", onConfirm, onCancel: vi.fn(),
    };
    const { rerender } = render(<AgentCalendarProposalCard {...props} attendeeNames={{
      [attendees[0]!]: "Sharu Khan", [attendees[1]!]: "Girisangar J", "other@example.invalid": "Wrong guest",
    }} />);
    const summary = screen.getByText("Sharu Khan, Girisangar J + 7 others");
    expect(summary.closest("details")?.open).toBe(false);
    expect(screen.queryByText("Wrong guest")).toBeNull();
    fireEvent.click(summary);
    expect(summary.closest("details")?.open).toBe(true);
    for (const email of attendees) expect(screen.getByText(email)).toBeTruthy();
    rerender(<AgentCalendarProposalCard {...props} />);
    expect(screen.getByText("9 guests")).toBeTruthy();
    expect(screen.queryByText("Sharu Khan")).toBeNull();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("keeps an all-day civil date unchanged in a negative UTC offset", () => {
    render(<AgentCalendarProposalCard accountId="default" action="create" title="Day off"
      startAt="2026-11-01" endAt="2026-11-02" timeZone="America/Los_Angeles"
      attendees={[]} location={null} sendUpdates={false} conflicts={[]}
      confirmLabel="Schedule" onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByText(/Nov 1, 2026 · All day/)).toBeTruthy();
    expect(screen.queryByText(/Oct 31/)).toBeNull();
    expect(screen.queryByText(/1500 min/)).toBeNull();
  });

  it("keeps a removed guest separate from their replacement on the review", () => {
    const confirm = vi.fn();
    render(<AgentCalendarProposalCard accountId="default" action="reschedule" title="Planning"
      startAt="2026-03-01T17:00:00Z" endAt="2026-03-01T17:30:00Z"
      timeZone="America/Los_Angeles" attendees={["new@example.com"]}
      attendeesRemoved={["old@example.com"]} attendeesAdded={["new@example.com"]}
      location={null} sendUpdates conflicts={[]} confirmLabel="Update"
      onConfirm={confirm} onCancel={vi.fn()} />);
    const removed = screen.getByText("Guests to remove: old@example.com");
    const added = screen.getByText("Guests to add: new@example.com");
    expect(removed.tagName).toBe("P");
    expect(added.tagName).toBe("P");
    expect(removed.nextElementSibling).toBe(added);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("shows weekly limits, added guests and effective reminders before confirmation", () => {
    const confirm = vi.fn();
    render(<AgentCalendarProposalCard accountId="default" action="create" title="Planning"
      startAt="2026-03-01T17:00:00Z" endAt="2026-03-01T17:30:00Z"
      timeZone="America/Los_Angeles" attendees={["a@example.com", "b@example.com"]}
      attendeesAdded={["b@example.com"]} location={null} sendUpdates conflicts={[]}
      weeklyRecurrence={{ count: 3, lastDate: "2026-03-15", conflictCoverage: "all_occurrences" }}
      reminders={{ useDefault: false, overrides: [{ method: "popup", minutes: 10 }, { method: "email", minutes: 60 }] }}
      remindersReplacesDefaults confirmLabel="Schedule" onConfirm={confirm} onCancel={vi.fn()} />);
    expect(screen.getByText(/Weekly · 3 occurrences/)).toBeTruthy();
    expect(screen.getByText(/Conflicts checked for all 3 occurrences/)).toBeTruthy();
    expect(screen.getByText("Guests to add: b@example.com")).toBeTruthy();
    expect(screen.getByText("Popup: 10 minutes before")).toBeTruthy();
    expect(screen.getByText("Email: 60 minutes before")).toBeTruthy();
    expect(screen.getByText(/Calendar defaults become the custom reminders/)).toBeTruthy();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("shows the same date, time and zone label the chat reply uses (R207-10)", () => {
    render(<AgentCalendarProposalCard accountId="default" action="create" title="Planning"
      startAt="2026-12-18T09:30:00Z" endAt="2026-12-18T10:00:00Z" timeZone="Asia/Kolkata"
      dateLabel="Fri, Dec 18" timeWindow="3:00 PM - 3:30 PM IST"
      attendees={[]} location={null} sendUpdates={false} conflicts={[]}
      confirmLabel="Add to Calendar" onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByText(/Fri, Dec 18, 3:00 PM - 3:30 PM IST/)).toBeTruthy();
  });

  it("says why a meeting moved to a later day (R207-08)", () => {
    render(<AgentCalendarProposalCard accountId="default" action="create" title="Planning"
      startAt="2026-12-19T04:30:00Z" endAt="2026-12-19T05:00:00Z" timeZone="Asia/Kolkata"
      moveNote="Moved to Sat, Dec 19 at 10:00 AM IST because there was no free 30 min slot on Fri, Dec 18."
      attendees={[]} location={null} sendUpdates={false} conflicts={[]}
      confirmLabel="Add to Calendar" onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByTestId("agent-calendar-move-note").textContent).toContain("no free 30 min slot on Fri, Dec 18");
  });

  it("never shows a time without its zone when the review has no zone", () => {
    render(<AgentCalendarProposalCard accountId="default" action="create" title="Planning"
      startAt="2026-12-18T09:30:00Z" endAt="2026-12-18T10:00:00Z"
      attendees={[]} location={null} sendUpdates={false} conflicts={[]}
      confirmLabel="Add to Calendar" onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByText(/UTC[+-]\d{2}:\d{2}/)).toBeTruthy();
  });

  it("cannot confirm an incomplete review", () => {
    const onConfirm = vi.fn();
    render(<AgentCalendarProposalCard action="create" title={null} startAt={null} endAt={null}
      attendees={[]} location={null} sendUpdates={false} conflicts={[]} confirmLabel="Schedule"
      onConfirm={onConfirm} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByTestId("agent-calendar-proposal-confirm"));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("incomplete");
  });

  it("renders a create proposal with title, time range, and notify copy", () => {
    render(
      <AgentCalendarProposalCard
        accountId="account-b"
        action="create"
        title="Planning"
        startAt="2026-08-11T10:00:00+05:30"
        endAt="2026-08-11T10:30:00+05:30"
        attendees={["person@example.com"]}
        location="Room 4"
        description="Review the quarterly roadmap"
        sendUpdates
        googleMeet
        conflicts={[]}
        confirmLabel="Schedule meeting"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByTestId("agent-calendar-proposal-card")).toBeTruthy();
    expect(screen.getByText("Planning")).toBeTruthy();
    expect(screen.getByText("Room 4")).toBeTruthy();
    expect(screen.getByText("Review the quarterly roadmap")).toBeTruthy();
    expect(screen.getByText(/Guest: person@example.com/)).toBeTruthy();
    expect(screen.getByText(/invite will be emailed/)).toBeTruthy();
    expect(screen.getByText("Request a Google Meet link")).toBeTruthy();
    expect(
      screen.getByText(/Google receives the request after you confirm/),
    ).toBeTruthy();
    expect(screen.getByText("Schedule meeting")).toBeTruthy();
  });

  it("distinguishes private reminders from email about changes guests can see", () => {
    const props = {
      accountId: "default", action: "reschedule" as const, title: "Planning",
      startAt: "2026-08-11T10:00:00Z", endAt: "2026-08-11T10:30:00Z",
      attendees: ["guest@example.invalid"], location: null, metadataOnly: true,
      reminders: { useDefault: false as const, overrides: [{ method: "email" as const, minutes: 10 }] },
      conflicts: [], confirmLabel: "Update", onConfirm: vi.fn(), onCancel: vi.fn(),
    };
    const { rerender } = render(<AgentCalendarProposalCard {...props} sendUpdates />);
    expect(screen.getByText("Email: 10 minutes before")).toBeTruthy();
    expect(screen.getByText(/Reminders are private/)).toBeTruthy();
    expect(screen.queryByText("Guests will be notified by email.")).toBeNull();
    rerender(<AgentCalendarProposalCard {...props} sendUpdates={false} />);
    expect(screen.getByText("Guests will not be notified.")).toBeTruthy();
    expect(screen.queryByText(/Guests get email/)).toBeNull();
    expect(props.onConfirm).not.toHaveBeenCalled();
  });

  it("shows the no-notify copy when sendUpdates is false", () => {
    render(
      <AgentCalendarProposalCard
        accountId="account-b"
        action="reschedule"
        title="Client call"
        startAt="2026-08-11T10:00:00Z"
        endAt="2026-08-11T10:30:00Z"
        attendees={[]}
        location={null}
        sendUpdates={false}
        conflicts={[]}
        confirmLabel="Reschedule"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByText("Guests will not be notified.")).toBeTruthy();
  });

  it("shows every reviewed attendee without truncating the invitation list", () => {
    render(
      <AgentCalendarProposalCard
        accountId="account-b"
        action="create"
        title="All hands"
        startAt="2026-08-11T10:00:00Z"
        endAt="2026-08-11T11:00:00Z"
        attendees={["a@x.com", "b@x.com", "c@x.com", "d@x.com"]}
        location={null}
        sendUpdates
        conflicts={[]}
        confirmLabel="Schedule"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByText("4 guests"));
    for (const guest of ["a@x.com", "b@x.com", "c@x.com", "d@x.com"]) {
      expect(screen.getByText(guest).closest("details")?.open).toBe(true);
    }
  });

  it("renders a conflicts callout when conflicts are present", () => {
    render(
      <AgentCalendarProposalCard
        accountId="account-b"
        action="create"
        title="Client call"
        startAt="2026-08-11T10:00:00Z"
        endAt="2026-08-11T10:30:00Z"
        timeZone="America/Los_Angeles"
        attendees={[]}
        location={null}
        sendUpdates
        conflicts={[
          { title: "Design review", startAt: "2026-08-11T10:00:00Z" },
        ]}
        confirmLabel="Schedule anyway"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByText(/Conflicts with an existing event/)).toBeTruthy();
    expect(screen.getByText(/Design review/)).toBeTruthy();
    expect(screen.getByText(/Design review/).textContent).toMatch(/3:00\s*AM/);
    expect(screen.getByText("Schedule anyway")).toBeTruthy();
  });

  it("renders the cancel variant distinctly and calls the right handlers", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <AgentCalendarProposalCard
        accountId="account-b"
        action="cancel"
        title="Design review"
        startAt="2026-08-11T10:00:00Z"
        endAt="2026-08-11T10:30:00Z"
        attendees={["person@example.com"]}
        location={null}
        sendUpdates
        conflicts={[]}
        confirmLabel="Cancel"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );

    expect(screen.getByText("Ready to cancel")).toBeTruthy();

    fireEvent.click(screen.getByTestId("agent-calendar-proposal-confirm"));
    expect(onConfirm).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("agent-calendar-proposal-cancel"));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("falls back to 'Untitled event' when title is missing", () => {
    render(
      <AgentCalendarProposalCard
        accountId="account-b"
        action="cancel"
        title={null}
        startAt={null}
        endAt={null}
        attendees={[]}
        location={null}
        sendUpdates={false}
        conflicts={[]}
        confirmLabel="Cancel"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByText("Untitled event")).toBeTruthy();
  });

  it("shows busy state on the confirm button", () => {
    render(
      <AgentCalendarProposalCard
        accountId="account-b"
        action="create"
        title="Planning"
        startAt="2026-08-11T10:00:00Z"
        endAt="2026-08-11T10:30:00Z"
        attendees={[]}
        location={null}
        sendUpdates
        conflicts={[]}
        confirmLabel="Schedule"
        busy
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByText("Working")).toBeTruthy();
  });

  it("tags its bottom CTA action row with data-chat-latest-controls for settled-turn reveal and Jump to latest", () => {
    const { container } = render(
      <AgentCalendarProposalCard
        accountId="account-b"
        action="create"
        title="Planning"
        startAt="2026-08-11T10:00:00Z"
        endAt="2026-08-11T10:30:00Z"
        attendees={[]}
        location={null}
        sendUpdates={false}
        conflicts={[]}
        confirmLabel="Schedule meeting"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    const latestControls = container.querySelector('[data-chat-latest-controls="true"]');
    expect(latestControls).toBeTruthy();
    expect(latestControls?.querySelector('[data-testid="agent-calendar-proposal-confirm"]')).toBeTruthy();
    expect(latestControls?.querySelector('[data-testid="agent-calendar-proposal-cancel"]')).toBeTruthy();
  });
});
