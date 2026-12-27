// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GoalDetailExtensions } from "@/components/goals/goal-detail-extensions";
import type { Goal } from "@/lib/goals/goal-model";

const goal: Goal = {
  id: "g1",
  title: "Walk regularly",
  outcome: "Track weekly walks",
  category: null,
  status: "active",
  taskIds: [],
  revision: 1,
  createdAt: "2026-12-01T12:00:00Z",
  updatedAt: "2026-12-01T12:00:00Z",
  completedAt: null,
  deletedAt: null,
  measureUnit: "km",
};

function setup(overrides: Partial<Goal> = {}) {
  const save = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
  render(
    <GoalDetailExtensions
      goal={{ ...goal, ...overrides }}
      tasksById={new Map()}
      saving={false}
      onLogEntry={save}
    />,
  );
  return save;
}

function click(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

afterEach(cleanup);

describe("Goal progress", () => {
  it("shows one compact action without an empty card, heading or prompt", () => {
    setup({ entries: [] });
    expect(screen.getByRole("region", { name: "Progress log" }).textContent).toBe("Log progress");
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByLabelText("Entry note")).toBeNull();
    click("Log progress");
    expect(screen.getByLabelText("Unit")).toHaveValue("km");
    click("Cancel");
    expect(screen.queryByLabelText("Entry note")).toBeNull();
  });

  it.each(["archived", "completed", "deleted"] as const)("omits the empty log when %s", status => {
    setup({ status });
    expect(screen.queryByRole("region", { name: "Progress log" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Log progress" })).toBeNull();
  });

  it("retains value, unit and note after a failed save and closes after a successful retry", async () => {
    const save = setup();
    save.mockResolvedValueOnce(false);
    click("Log progress");
    fill("Progress value", "1.5");
    fill("Unit", " mi ");
    fill("Entry note", " Lunch walk ");
    click("Save entry");
    await waitFor(() => expect(save).toHaveBeenCalledWith({
      kind: "progress", value: 1.5, unit: "mi", note: "Lunch walk",
    }));
    expect(screen.getByLabelText("Progress value")).toHaveValue(1.5);
    expect(screen.getByLabelText("Unit")).toHaveValue(" mi ");
    expect(screen.getByLabelText("Entry note")).toHaveValue(" Lunch walk ");
    click("Save entry");
    await screen.findByRole("button", { name: "Log progress" });
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]).toEqual(save.mock.calls[0]);
    click("Log progress");
    expect(screen.getByLabelText("Entry note")).toHaveValue("");
    expect(screen.getByLabelText("Progress value")).toHaveValue(null);
  });

  it("never attaches hidden measurements to a note", async () => {
    const save = setup();
    click("Log progress");
    fill("Progress value", "3");
    click("Note");
    fill("Entry note", "Rest day");
    click("Save entry");
    await screen.findByRole("button", { name: "Log progress" });
    expect(save).toHaveBeenCalledWith({ kind: "note", note: "Rest day" });
  });

  it("keeps completed history read-only and expands ten newest rows to all eleven", () => {
    const entries = Array.from({ length: 11 }, (_, i) => ({
      id: String(i), at: goal.createdAt, kind: "note" as const, note: "Walk " + i,
    }));
    setup({ status: "completed", entries });
    expect(screen.queryByRole("button", { name: "Log progress" })).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(10);
    expect(screen.getAllByRole("listitem")[0]).toHaveTextContent("Walk 10");
    expect(screen.queryByText("Walk 0")).toBeNull();
    click("Show all (11)");
    expect(screen.getAllByRole("listitem")).toHaveLength(11);
    expect(screen.getAllByRole("listitem")[10]).toHaveTextContent("Walk 0");
    click("Show less");
    expect(screen.getAllByRole("listitem")).toHaveLength(10);
    expect(entries[0].note).toBe("Walk 0");
  });

  it("rejects negative progress and percentages over 100, formats % without space, and labels boundary as Rule / limit", async () => {
    const save = setup({
      measureUnit: "%",
      entries: [
        { id: "e1", at: goal.createdAt, kind: "progress", value: 100, unit: "%", note: "Milestone" },
        { id: "e2", at: goal.createdAt, kind: "boundary", note: "Weekdays only" },
      ],
    });
    expect(screen.getByText("100%")).toBeVisible();
    expect(screen.queryByText("100 %")).toBeNull();
    expect(screen.getByText("Rule / limit")).toBeVisible();

    click("Log progress");
    expect(screen.getByRole("button", { name: "Rule / limit" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Boundary" })).toBeNull();

    fill("Progress value", "-10");
    fill("Entry note", "Negative test");
    click("Save entry");
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter 0 or a positive number.");
    expect(save).not.toHaveBeenCalled();

    fill("Progress value", "150");
    fill("Entry note", "Over 100 test");
    click("Save entry");
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter a percentage between 0 and 100.");
    expect(save).not.toHaveBeenCalled();

    fill("Progress value", "85");
    click("Save entry");
    await waitFor(() => expect(save).toHaveBeenCalledWith({
      kind: "progress", value: 85, unit: "%", note: "Over 100 test",
    }));
  });
});
