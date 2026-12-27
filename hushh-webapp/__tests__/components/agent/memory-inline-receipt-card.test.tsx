import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MemoryInlineReceiptCard,
  type MemoryInlineReceiptCardProps,
} from "@/components/agent/memory-inline-receipt-card";
import { advanceVaultSessionEpoch, snapshotVaultUnlockGeneration } from "@/lib/vault/session-epoch";

function props(): MemoryInlineReceiptCardProps {
  const binding = {
    ownerId: "owner-a",
    conversationId: "conversation-a",
    turnId: "turn-a",
    timestampMs: Date.parse("2026-12-27T15:43:00.123Z"),
  };
  return {
    ...binding,
    receipt: {
      origin: { ...binding, id: "change-a", unlockGeneration: snapshotVaultUnlockGeneration() },
      state: "updated",
      summary: "Your preferred meeting day changed from Tuesday to Friday.",
    },
  };
}

afterEach(() => vi.restoreAllMocks());

describe("MemoryInlineReceiptCard", () => {
  it.each([
    ["saved", "Saved to Memory", ["View", "Edit", "Forget", "Undo"]],
    ["updated", "Memory updated", ["View", "Edit", "Forget", "Undo"]],
    ["forgotten", "Removed from Memory", ["Undo"]],
    ["undone", "Memory change undone", ["View"]],
  ] as const)("shows the acknowledged %s state and valid actions", (state, title, labels) => {
    const input = props();
    const action = vi.fn();
    render(
      <MemoryInlineReceiptCard
        {...input}
        receipt={{ ...input.receipt, state }}
        onView={action}
        onEdit={action}
        onForget={action}
        onUndo={action}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(title);
    expect(screen.getByText(input.receipt.summary)).toBeVisible();
    const buttons = screen.getAllByRole("button");
    expect(buttons.map((button) => button.textContent)).toEqual(labels);
    for (const button of buttons) expect(button).toHaveAttribute("type", "button");
    expect(action).not.toHaveBeenCalled();
  });

  it("renders once in the matching turn even when a later turn shares its timestamp", () => {
    const input = props();
    render(
      <>
        <p>Earlier message</p>
        <MemoryInlineReceiptCard {...input} />
        <p>Later message</p>
        <MemoryInlineReceiptCard {...input} turnId="turn-b" />
      </>,
    );
    const card = screen.getByRole("region", { name: "Memory change" });
    expect(card.previousElementSibling).toHaveTextContent("Earlier message");
    expect(card.nextElementSibling).toHaveTextContent("Later message");
    expect(card.querySelector("time")).toHaveAttribute("datetime", "2026-12-27T15:43:00.123Z");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each([
    { ownerId: null },
    { ownerId: "owner-b" },
    { conversationId: "conversation-b" },
    { turnId: "turn-b" },
    { timestampMs: Date.parse("2026-12-27T15:43:00.124Z") },
  ])("withholds the entire receipt outside its original binding %o", (override) => {
    const { container } = render(<MemoryInlineReceiptCard {...props()} {...override} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("survives token renewal and clears the receipt when the vault locks", () => {
    const { container } = render(<MemoryInlineReceiptCard {...props()} />);
    act(() => advanceVaultSessionEpoch({ renewal: true }));
    expect(screen.getByRole("status")).toBeVisible();
    act(() => advanceVaultSessionEpoch());
    expect(container).toBeEmptyDOMElement();
  });

  it("disallows concurrent changes and retries only on request without exposing raw errors", async () => {
    const input = props();
    const write = vi.spyOn(window.localStorage, "setItem");
    const error = vi.spyOn(console, "error");
    let reject!: (reason: Error) => void;
    const first = new Promise<void>((_, fail) => { reject = fail; });
    const undo = vi.fn().mockReturnValueOnce(first).mockResolvedValueOnce(undefined);
    const forget = vi.fn();
    const { container } = render(
      <MemoryInlineReceiptCard {...input} onUndo={undo} onForget={forget} />,
    );
    const button = screen.getByRole("button", { name: "Undo" });
    button.focus();
    expect(button).toHaveFocus();
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(screen.getByRole("button", { name: "Forget" }));
    expect(undo).toHaveBeenCalledTimes(1);
    expect(forget).not.toHaveBeenCalled();
    expect(button).toBeDisabled();
    await act(async () => reject(new Error("private-memory-error")));
    expect(screen.getByRole("alert")).toHaveTextContent("Please try again");
    expect(container.innerHTML).not.toContain("private-memory-error");
    expect(container.innerHTML).not.toContain("owner-a");
    fireEvent.click(screen.getByRole("button", { name: "Retry Undo" }));
    await waitFor(() => expect(button).toBeEnabled());
    expect(undo).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Memory updated");
    expect(write).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("isolates a late failure from the next receipt in the same turn", async () => {
    const input = props();
    let reject!: (reason: Error) => void;
    const pending = new Promise<void>((_, fail) => { reject = fail; });
    const { rerender } = render(<MemoryInlineReceiptCard {...input} onEdit={() => pending} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const receipt = { ...input.receipt, origin: { ...input.receipt.origin, id: "change-b" } };
    rerender(<MemoryInlineReceiptCard {...input} receipt={receipt} onEdit={vi.fn()} />);
    await act(async () => reject(new Error("private")));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Edit" })).toBeEnabled();
  });
});
