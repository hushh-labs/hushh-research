import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import {
  AgentFollowUpSuggestions,
  AgentSuggestionList,
  visibleFollowUps,
} from "@/components/agent/agent-follow-up-suggestions";
import type { NextAction } from "@/lib/agent/follow-up-suggestions";

type Message = {
  id: string;
  role: "user" | "assistant";
  status?: "streaming" | "done" | "error";
  followUps?: NextAction[];
};

const FOLLOW_UPS = ["Find a free hour after 2pm", "Move standup to 9:30"];
const step = (label: string, prompt = label, kind: NextAction["kind"] = "reply"): NextAction => ({ label, prompt, kind });

/** Chips below each bubble invoke turn submission into chat directly. */
function Transcript({
  messages,
  busy = false,
  disabled = false,
  onSend,
}: {
  messages: Message[];
  busy?: boolean;
  disabled?: boolean;
  onSend?: (text: string) => void;
}) {
  const [chatLog, setChatLog] = useState<string[]>([]);
  return (
    <>
      {messages.map((message) => (
        <AgentFollowUpSuggestions
          key={message.id}
          suggestions={visibleFollowUps(message, messages.at(-1)?.id, busy)}
          disabled={disabled}
          onSelect={(suggestion) => {
            setChatLog((prev) => [...prev, suggestion]);
            onSend?.(suggestion);
          }}
        />
      ))}
      <div data-testid="chat-turns">{chatLog.join(",")}</div>
    </>
  );
}

const answered: Message[] = [
  { id: "u-1", role: "user", status: "done" },
  { id: "a-1", role: "assistant", status: "done", followUps: FOLLOW_UPS.map((label) => step(label)) },
];

describe("smart follow-ups", () => {
  it.each(["Other", "Others", "Something else"])("keeps %s on the ordinary follow-up path", (choice) => {
    const select = vi.fn();
    render(<AgentFollowUpSuggestions suggestions={[choice]} onSelect={select} />);
    fireEvent.click(screen.getByRole("button", { name: choice }));
    expect(select).toHaveBeenCalledExactlyOnceWith(choice);
  });

  it("balances four starters over two desktop columns without changing shorter sets", () => {
    const props = { label: "Suggestions", testId: "starter", layout: "starter-grid" as const, onSelect: vi.fn() };
    const { rerender } = render(<AgentSuggestionList {...props} suggestions={["a", "b", "c", "d"]} />);
    expect(screen.getByTestId("starter")).toHaveClass("grid-cols-1", "sm:grid-cols-2");
    rerender(<AgentSuggestionList {...props} suggestions={["a", "b", "c"]} />);
    expect(screen.getByTestId("starter")).toHaveClass("sm:grid-cols-3");
  });

  it("does not accept a starter while disabled and resumes after the owner enables it", () => {
    const select = vi.fn();
    const props = {
      suggestions: FOLLOW_UPS,
      label: "Suggestions",
      testId: "agent-chat-suggestions",
      layout: "starter-grid" as const,
      onSelect: select,
    };
    const { rerender } = render(<AgentSuggestionList {...props} disabled />);
    const button = screen.getByRole("button", { name: FOLLOW_UPS[0] });
    expect(screen.getByRole("group", { name: "Suggestions" })).toBeInTheDocument();
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(select).not.toHaveBeenCalled();

    rerender(<AgentSuggestionList {...props} />);
    fireEvent.click(screen.getByRole("button", { name: FOLLOW_UPS[0] }));
    expect(select).toHaveBeenCalledExactlyOnceWith(FOLLOW_UPS[0]);
  });

  it("renders the latest answer's chips and submits a selected recommendation directly into the chat", () => {
    const onSend = vi.fn();
    render(<Transcript messages={answered} onSend={onSend} />);
    const group = screen.getByRole("group", { name: "Suggested follow-ups" });
    expect(Array.from(group.querySelectorAll("button"), (button) => button.textContent)).toEqual(FOLLOW_UPS);

    fireEvent.click(screen.getByRole("button", { name: "Move standup to 9:30" }));
    expect(onSend).toHaveBeenCalledExactlyOnceWith("Move standup to 9:30");
    expect(screen.getByTestId("chat-turns")).toHaveTextContent("Move standup to 9:30");
  });

  it("does not submit recommendation when AgentFollowUpSuggestions is disabled", () => {
    const onSend = vi.fn();
    render(<Transcript messages={answered} disabled onSend={onSend} />);
    const button = screen.getByRole("button", { name: FOLLOW_UPS[0] });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByTestId("chat-turns")).toBeEmptyDOMElement();
  });

  it("hides the chips once the next turn starts", () => {
    const { rerender } = render(<Transcript messages={answered} />);
    expect(screen.getByRole("group", { name: "Suggested follow-ups" })).toBeInTheDocument();

    const nextTurn: Message[] = [
      ...answered,
      { id: "u-2", role: "user", status: "done" },
      { id: "a-2", role: "assistant", status: "streaming" },
    ];
    rerender(<Transcript messages={nextTurn} busy />);
    expect(screen.queryByRole("group", { name: "Suggested follow-ups" })).toBeNull();

    // The next answer settles without calling the tool: still no chips.
    rerender(<Transcript messages={[...nextTurn.slice(0, 3), { id: "a-2", role: "assistant", status: "done" }]} />);
    expect(screen.queryByRole("group", { name: "Suggested follow-ups" })).toBeNull();
  });

  it("shows nothing while a turn is busy, for an error, or when the tool was not called", () => {
    expect(visibleFollowUps(answered[1], "a-1", true)).toEqual([]);
    expect(visibleFollowUps({ ...answered[1], status: "error" }, "a-1", false)).toEqual([]);
    expect(visibleFollowUps({ id: "a-1", role: "assistant", status: "done" }, "a-1", false)).toEqual([]);
    render(<Transcript messages={[answered[0], { id: "a-1", role: "assistant", status: "done" }]} />);
    expect(screen.queryByTestId("agent-follow-up-suggestions")).toBeNull();
  });

  it("sends the exact message behind a button once, and says only its label", () => {
    const onSend = vi.fn();
    const said = "Book Thu 24 Dec, 4:00 to 4:30 PM IST with Sharukh and Neelesh";
    render(<Transcript onSend={onSend} messages={[answered[0]!, {
      ...answered[1]!, followUps: [step("Thu 4:00 PM", said, "time"), step("Show later times")],
    }]} />);
    expect(screen.queryByText(said)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Thu 4:00 PM" }));
    expect(onSend).toHaveBeenCalledExactlyOnceWith(said);
  });

  it("marks the tapped step by the message it sent", () => {
    render(<AgentFollowUpSuggestions suggestions={[step("4 PM", "Take 4 PM"), step("5 PM", "Take 5 PM")]}
      selectedSuggestion="Take 5 PM" onSelect={vi.fn()} />);
    expect(screen.getByRole("button", { name: "5 PM" })).toHaveAttribute("data-selected", "true");
    expect(screen.getByRole("button", { name: "4 PM" })).not.toHaveAttribute("data-selected");
  });

  it("never offers a bare yes or no, or a step that would repeat its Connect button", () => {
    const labels = (message: Message, connectCard = false) =>
      visibleFollowUps(message, message.id, false, connectCard).map(({ label }) => label);
    const message: Message = { ...answered[1]!, followUps: [
      step("Yes"), step("See the details", "go ahead"), step("👍"), step("Hold this one, show the next"),
      step("Connect Gmail", "Connect Gmail", "connect"),
    ] };
    expect(labels(message)).toEqual(["Hold this one, show the next", "Connect Gmail"]);
    expect(labels(message, true)).toEqual(["Hold this one, show the next"]);
  });

  it("handles empty lists, single items, special characters, and long text", () => {
    const onSend = vi.fn();
    const { rerender } = render(<AgentFollowUpSuggestions suggestions={[]} onSelect={onSend} />);
    expect(screen.queryByTestId("agent-follow-up-suggestions")).toBeNull();

    const complexPrompts = [
      "Can you verify my 💳 card & email? ✉️",
      "A very long prompt that describes a detailed query with many instructions to ensure wrapping works cleanly without throwing or breaking targets",
    ];
    rerender(<AgentFollowUpSuggestions suggestions={complexPrompts} onSelect={onSend} />);
    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]);
    expect(onSend).toHaveBeenCalledWith(complexPrompts[0]);
  });
});
