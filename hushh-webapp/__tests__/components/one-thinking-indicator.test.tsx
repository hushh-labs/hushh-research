import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  ONE_PERSONA_THINKING_PHRASES,
  ONE_TURN_PHASE_LABELS,
  OneThinkingIndicator,
} from "@/components/agent/one-thinking-indicator";

describe("OneThinkingIndicator in the transcript", () => {
  it("draws only three dots and keeps the exact runtime phase for screen readers", () => {
    expect(ONE_PERSONA_THINKING_PHRASES).toEqual([ONE_TURN_PHASE_LABELS.thinking]);

    const { rerender, container } = render(<OneThinkingIndicator phase="waking" />);
    const indicator = screen.getByTestId("one-thinking-indicator");
    expect(screen.getByRole("status", { name: "Starting up…" })).toBe(indicator);
    expect(indicator).toHaveAttribute("aria-live", "polite");
    expect(indicator).toHaveAttribute("data-turn-phase", "waking");
    expect(container.querySelectorAll(".one-typing-rhythm-dot")).toHaveLength(3);
    // The words are announced, never drawn: the top of the chat names the job.
    const announced = screen.getByText("Starting up…");
    expect(announced).toHaveClass("sr-only");
    expect(screen.queryByText(/Distilling context|Consulting your wiki/i)).toBeNull();

    rerender(<OneThinkingIndicator phase="unlocking" />);
    expect(screen.getByRole("status", { name: "Unlocking memory…" })).toBe(indicator);

    rerender(<OneThinkingIndicator phase="thinking" />);
    expect(screen.getByText("Thinking…")).toHaveClass("sr-only");

    rerender(<OneThinkingIndicator phase="working" label="Checking calendar availability…" />);
    expect(screen.getByRole("status", { name: "Checking calendar availability…" })).toBe(indicator);
    expect(screen.getByText("Checking calendar availability…")).toHaveClass("sr-only");
    expect(container.querySelectorAll(".one-typing-rhythm-dot")).toHaveLength(3);
  });
});
