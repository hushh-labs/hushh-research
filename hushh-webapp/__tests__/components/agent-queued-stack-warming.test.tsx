import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AgentQueuedStack } from "@/components/agent/agent-queued-stack";
import {
  SerialAgentOperationQueue,
  type QueuedAgentPrompt,
} from "@/lib/agent/agent-chat-prompt-queue";

const samplePrompt = (id: string, text: string): QueuedAgentPrompt => ({
  id,
  text,
  createdAtMs: 1_000,
  joinable: true,
  placement: "waiting",
});

describe("AgentQueuedStack warming wait experience", () => {
  it("renders the calm warming status and keeps edit, remove and Send now on each row", () => {
    const onEditStart = vi.fn();
    const onRemove = vi.fn();
    const onSendNow = vi.fn();
    render(
      <AgentQueuedStack
        prompts={[
          samplePrompt("p1", "Check my schedule"),
          samplePrompt("p2", "And summarize unread emails"),
        ]}
        warmingUp
        editingId={null}
        editingText=""
        onEditStart={onEditStart}
        onEditChange={vi.fn()}
        onEditSave={vi.fn()}
        onEditCancel={vi.fn()}
        onRemove={onRemove}
        onSendNow={onSendNow}
      />,
    );

    expect(screen.getByText("2 queued")).toBeInTheDocument();
    expect(
      screen.getByTestId("agent-chat-queue-warming-status"),
    ).toHaveTextContent("Waking One · Sends automatically when ready");
    // Starting up is not a dead end: each message can still be sent now.
    fireEvent.click(screen.getByLabelText("Send queued message 1 now"));
    expect(onSendNow).toHaveBeenCalledExactlyOnceWith("p1");

    fireEvent.click(screen.getByLabelText("Edit queued message 1"));
    expect(onEditStart).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByLabelText("Remove queued message 2"));
    expect(onRemove).toHaveBeenCalledWith("p2");
  });

  it("holds queued operations in snapshot during beforeShift so edits apply before dispatch", async () => {
    const queue = new SerialAgentOperationQueue<{ id: string; text: string }>();
    let releaseWarmup!: () => void;
    const warmupGate = new Promise<void>((resolve) => {
      releaseWarmup = resolve;
    });
    const dispatched: string[] = [];

    queue.enqueue({ id: "1", text: "Original draft" });
    const drainPromise = queue.drain(
      async (item) => {
        dispatched.push(item.text);
      },
      async () => {
        await warmupGate;
      },
    );

    expect(queue.snapshot()).toEqual([{ id: "1", text: "Original draft" }]);
    queue.replace([{ id: "1", text: "Edited while waking" }]);
    queue.enqueue({ id: "2", text: "Follow-up while waking" });

    releaseWarmup();
    await drainPromise;

    expect(dispatched).toEqual([
      "Edited while waking",
      "Follow-up while waking",
    ]);
  });
});
