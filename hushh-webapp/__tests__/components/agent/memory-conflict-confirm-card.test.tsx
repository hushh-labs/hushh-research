import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MemoryConflictConfirmCard,
  type MemoryConflictConfirmCardProps,
} from "@/components/agent/memory-conflict-confirm-card";
import { advanceVaultSessionEpoch, snapshotVaultUnlockGeneration } from "@/lib/vault/session-epoch";

afterEach(cleanup);

function props() {
  const binding = {
    ownerId: "owner-a",
    conversationId: "chat-a",
    turnId: "turn-a",
    timestampMs: 1_800_000_000_000,
  };
  return {
    ...binding,
    review: {
      origin: { ...binding, id: "review-a", unlockGeneration: snapshotVaultUnlockGeneration() },
      title: "Which monthly budget should I remember?",
      kind: "conflict" as const,
      existing: "$800 a month",
      proposed: "$900 a month",
    },
    onChoose: vi.fn<MemoryConflictConfirmCardProps["onChoose"]>(),
  };
}

const alex = [
  { id: "work", label: "Alex", detail: "Design team" },
  { id: "friend", label: "Alex", detail: "Chess club" },
] as const;

describe("MemoryConflictConfirmCard", () => {
  it.each([
    ["Keep existing", "$800 a month", "keep_existing"],
    ["Replace with new", "$900 a month", "replace_with_new"],
  ])("describes %s and emits only its bound choice", async (label, detail, action) => {
    const card = props();
    const bubble = vi.fn();
    const submit = vi.fn();
    render(
      <form onClick={bubble} onSubmit={submit}>
        <MemoryConflictConfirmCard {...card} />
      </form>,
    );
    const region = screen.getByRole("region", { name: card.review.title });
    expect(region).toHaveAttribute("data-sentry-block");
    expect(region).toHaveAttribute("data-clarity-mask", "true");
    const button = screen.getByRole("button", { name: label });
    expect(button).toHaveAccessibleDescription(detail);
    expect(button).toHaveAttribute("type", "button");
    button.focus();
    expect(button).toHaveFocus();
    expect(card.onChoose).not.toHaveBeenCalled();
    await act(async () => { button.click(); });
    expect(card.onChoose).toHaveBeenCalledExactlyOnceWith({ origin: card.review.origin, action });
    expect(bubble).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(screen.getAllByRole("button")).toHaveLength(2);
    expect(screen.queryByText(/saved|updated/i)).toBeNull();
  });

  it("distinguishes names by visible detail and returns the opaque choice ID only", async () => {
    const card = props();
    const review = {
      origin: card.review.origin,
      title: "Which Alex?",
      kind: "same_name" as const,
      choices: alex,
    };
    render(<MemoryConflictConfirmCard {...card} review={review} />);
    expect(screen.getByRole("button", { name: "Alex Design team" })).toBeEnabled();
    await act(async () => { screen.getByRole("button", { name: "Alex Chess club" }).click(); });
    expect(card.onChoose).toHaveBeenCalledExactlyOnceWith({
      origin: review.origin, action: "choose_person", choiceId: "friend",
    });
  });

  it("rejects missing, duplicate or indistinguishable options", () => {
    const card = props();
    const { container, rerender } = render(
      <MemoryConflictConfirmCard {...card} review={{ ...card.review, proposed: " " }} />,
    );
    expect(container).toBeEmptyDOMElement();
    for (const choices of [
      alex.slice(0, 1),
      [alex[0], { ...alex[1], id: "work" }],
      [alex[0], { ...alex[1], detail: " Design  team " }],
    ]) {
      rerender(<MemoryConflictConfirmCard {...card} review={{
        origin: card.review.origin, kind: "same_name", title: "Which Alex?", choices,
      }} />);
      expect(container).toBeEmptyDOMElement();
    }
  });

  it("withholds private content from a different owner, conversation or turn", () => {
    const card = props();
    const { container, rerender } = render(<MemoryConflictConfirmCard {...card} ownerId={null} />);
    expect(container).toBeEmptyDOMElement();
    for (const mismatch of [
      { ownerId: "other" }, { conversationId: "other" }, { turnId: "other" },
      { timestampMs: card.timestampMs + 1 },
    ]) {
      rerender(<MemoryConflictConfirmCard {...card} {...mismatch} />);
      expect(container).toBeEmptyDOMElement();
    }
  });

  it("survives renewal but blocks a tap in the same tick as a vault rotation", () => {
    const card = props();
    const { container } = render(<MemoryConflictConfirmCard {...card} />);
    act(() => advanceVaultSessionEpoch({ renewal: true }));
    const button = screen.getByRole("button", { name: "Replace with new" });
    act(() => {
      advanceVaultSessionEpoch();
      button.click();
    });
    expect(card.onChoose).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });

  it("serializes decisions and never displays a late error on another review", async () => {
    const card = props();
    let reject!: (error: Error) => void;
    card.onChoose.mockReturnValueOnce(new Promise<void>((_, fail) => { reject = fail; }));
    const { rerender } = render(<MemoryConflictConfirmCard {...card} />);
    fireEvent.click(screen.getByRole("button", { name: "Keep existing" }));
    const replace = screen.getByRole("button", { name: "Replace with new" });
    expect(replace).toBeDisabled();
    fireEvent.click(replace);
    expect(card.onChoose).toHaveBeenCalledTimes(1);
    rerender(<MemoryConflictConfirmCard {...card} review={{
      ...card.review, origin: { ...card.review.origin, id: "review-b" },
    }} />);
    await act(async () => { reject(new Error("private")); });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Replace with new" })).toBeEnabled();
  });

  it("allows retry without showing private failure details or claiming success", async () => {
    const card = props();
    card.onChoose.mockRejectedValueOnce(new Error("private details"));
    render(<MemoryConflictConfirmCard {...card} />);
    const button = screen.getByRole("button", { name: "Keep existing" });
    fireEvent.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent("Please try again");
    expect(screen.queryByText(/private details/)).toBeNull();
    await act(async () => { button.click(); });
    expect(card.onChoose).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
