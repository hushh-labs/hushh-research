import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { GoalFormSheet, useClosingValue } from "@/components/goals/goal-form-sheet";
import { TaskEditorDialog } from "@/components/goals/task-editor-dialog";

describe("goal and task forms", () => {
  it("keep Save outside the part that scrolls, in a sheet that rides on the keyboard", () => {
    render(<TaskEditorDialog open task={null} goals={[]} saving={false} error={null} onSave={vi.fn()} onClose={vi.fn()} />);
    const sheet = document.querySelector<HTMLElement>("[data-goal-form-sheet]")!;
    const body = sheet.querySelector<HTMLElement>('[data-task-region="body"]')!;
    const save = screen.getByRole("button", { name: /save|add|create/i });
    expect(sheet).toContainElement(save);
    expect(body).toContainElement(screen.getAllByRole("textbox")[0]!);
    expect(body).not.toContainElement(save);
    // A centred dialog pinned to the bottom is what the keyboard covered.
    expect(sheet.className).not.toMatch(/max-sm:bottom-0/);
    expect(sheet.className).toContain("--kb-height");
  });

  it("keeps the last form on screen while the sheet slides away", () => {
    function Host({ value }: { value: string | null }) {
      const sheet = useClosingValue(value);
      return sheet.shown ? <GoalFormSheet open={sheet.open} title="Edit" description="Edit" busy={false} onRequestClose={() => {}}>
        <p>{sheet.shown}</p></GoalFormSheet> : null;
    }
    const seen: string[] = [];
    function Probe({ value }: { value: string | null }) {
      const sheet = useClosingValue(value);
      seen.push(`${sheet.open}:${sheet.shown}`);
      return null;
    }
    const view = render(<><Host value="Run 5 km" /><Probe value="Run 5 km" /></>);
    expect(screen.getByText("Run 5 km")).toBeInTheDocument();
    view.rerender(<><Host value={null} /><Probe value={null} /></>);
    expect(seen.at(-1)).toBe("false:Run 5 km");
  });
});
