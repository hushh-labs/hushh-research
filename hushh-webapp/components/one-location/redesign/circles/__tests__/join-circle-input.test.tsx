// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { JoinCircleFlow } from "../named-circle-flows";

function setup(busy = false) {
  const onResolve = vi.fn().mockResolvedValue({
    name: "Family", kind: "family", ownerDisplayName: "Owner", memberCount: 2,
    alreadyMember: false, expiresAt: "2026-12-01T00:00:00Z",
  });
  const onJoin = vi.fn().mockResolvedValue(undefined);
  render(<JoinCircleFlow busy={busy} onResolve={onResolve} onJoin={onJoin} />);
  const fields = screen.getAllByRole("textbox") as HTMLInputElement[];
  return { fields, onResolve, onJoin };
}

describe("Circle invite code entry", () => {
  it("advances between groups, preserves a later group when editing, and reviews the complete code", async () => {
    const { fields, onResolve } = setup();
    fireEvent.change(fields[0], { target: { value: "rf58" } });
    expect(fields[1]).toHaveFocus();
    fireEvent.change(fields[1], { target: { value: "dg8g" } });
    expect(fields[2]).toHaveFocus();
    fireEvent.change(fields[2], { target: { value: "w544" } });
    fireEvent.change(fields[1], { target: { value: "" } });
    expect(fields.map((field) => field.value)).toEqual(["RF58", "", "W544"]);
    expect(screen.getByRole("button", { name: "Review Circle" })).toBeDisabled();
    fireEvent.keyDown(fields[1], { key: "Backspace" });
    expect(fields[0]).toHaveFocus();
    fireEvent.change(fields[1], { target: { value: "DG8G" } });
    fireEvent.keyDown(fields[2], { key: "Enter" });
    await waitFor(() => expect(onResolve).toHaveBeenCalledWith("RF58-DG8G-W544"));
  });

  it.each([
    [0, "rf58dg8gw544"],
    [1, "Join my Circle with code RF58-DG8G-W544."],
    [2, "https://one.hushh.ai/circle/join?code=RF58-DG8G-W544"],
  ] as const)("accepts a complete pasted invitation in group %s", (index, text) => {
    const { fields } = setup();
    fireEvent.paste(fields[index], { clipboardData: { getData: () => text } });
    expect(fields.map((field) => field.value)).toEqual(["RF58", "DG8G", "W544"]);
    expect(screen.getByRole("button", { name: "Review Circle" })).toBeEnabled();
  });

  it("omits the Paste from clipboard button while keeping direct paste and manual entry", () => {
    const { fields } = setup();
    expect(screen.queryByRole("button", { name: "Paste from clipboard" })).toBeNull();
    fireEvent.paste(fields[0], { clipboardData: { getData: () => "Not an invite" } });
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(fields[0]).toBeEnabled();
    fireEvent.change(fields[0], { target: { value: "RF58" } });
    expect(fields[0]).toHaveValue("RF58");
  });

  it("disables editing and review while busy", () => {
    const { fields, onResolve } = setup(true);
    for (const field of fields) expect(field).toBeDisabled();
    expect(screen.getByRole("button", { name: /Review/i })).toBeDisabled();
    fireEvent.keyDown(fields[2], { key: "Enter" });
    expect(onResolve).not.toHaveBeenCalled();
  });

  it("does not leak literal separator hyphens into fieldset textContent and includes dark-mode contrast classes", () => {
    const { fields } = setup();
    const fieldset = fields[0]!.closest("fieldset");
    expect(fieldset?.textContent).toBe("");
    expect(fields[0]).toHaveClass(
      "!text-[26px]",
      "dark:bg-[color:var(--app-card-surface-default-solid)]",
    );
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });
});
