import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { resetCalendarChatFixture } from "./calendar-chat-workspace-fixture";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import * as chatClient from "@/lib/services/agent-chat-client";
import { ApiService } from "@/lib/services/api-service";

/**
 * One confirmation means one tap.
 *
 * Confirming an action in chat used to take two. The first button said
 * "Authorize" and did nothing at all: it called `async () => \`agui:${callId}\``,
 * stored that template string as a `receipt`, toasted "Tap Run to continue",
 * and returned WITHOUT executing. No signature, no permission check, no ledger
 * proof -- a second tap that bought nothing while reading, to a person, as a
 * security step they had just cleared.
 *
 * Nothing in the suite asserted any of it, which is how it shipped. That is the
 * reason this file exists: the defect was not that someone wrote a bad step, it
 * was that a step could exist unexamined on the one surface where a person
 * authorises another person's access to their information.
 *
 * The real binding is the directive ledger
 * (`_GOVERNED_LEDGER_CONFIRMATION_ACTION_IDS` in action_tools.py). A local
 * placeholder standing next to it does not add safety; it dilutes the meaning
 * of the tap that does.
 */

const WEB_ROOT = path.resolve(__dirname, "../..");

/**
 * Source with comments removed.
 *
 * Needed because the first version of this file failed on its own explanation:
 * the comment describing the removed `agui:${callId}` receipt matched the
 * pattern forbidding it. A gate that cannot tell code from prose about code
 * will be silenced rather than fixed.
 */
function read(relative: string): string {
  return readFileSync(path.join(WEB_ROOT, relative), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, " ");
}

describe("agent chat action confirmation", () => {
  const workspace = read("components/agent/agent-chat-workspace.tsx");

  it("never mints a receipt the app did not earn", () => {
    // The exact shape of the old no-op. A receipt must come from something that
    // actually authorised the action, never from interpolating its own call id.
    expect(workspace).not.toMatch(/authorize:\s*async\s*\(\)\s*=>\s*`agui:/);
    expect(workspace).not.toMatch(/`agui:\$\{[^}]*callId[^}]*\}`/);
  });

  it("labels the confirm button with the action, not with a step before it", () => {
    // A label chosen by `authorize && !receipt` always read "Authorize" first,
    // because authorize was always set and receipt always started undefined.
    expect(workspace).toContain(
      'confirmLabel={pending.event.label || "Run"}',
    );
    expect(workspace).not.toContain('? "Authorize"');
  });

  it("executes on the confirming tap rather than returning early", () => {
    // The early return is the whole defect: the person confirmed, and nothing
    // happened. If a future step needs to run before execute(), it must still
    // end in execute() on that same tap.
    expect(workspace).toMatch(/await pending\.execute\([^)]*\);/);
    expect(workspace).not.toMatch(/Authorized\.\s*Tap/);
  });
});

describe("agent turn stream sections", () => {
  const panel = read("components/app-ui/stream-progress-panel.tsx");

  it("does not render two stacked sections under the same glyph", () => {
    // `AppStreamSection` defaults its icon to Activity. Both call sites took the
    // default, so a turn that reasoned produced two collapsibles with identical
    // icon, chevron and shell -- which reads as the app saying one thing twice
    // rather than as two different kinds of detail.
    const sectionCalls = panel.match(/<AppStreamSection\b/g) || [];
    expect(sectionCalls.length).toBeGreaterThan(1);

    // The reasoning section must name its own.
    expect(panel).toMatch(/title=\{thinkingTitle\}[\s\S]{0,600}?icon=\{Brain\}/);
  });
});

describe("the confirm card itself", () => {
  it("runs the action on the first press, with no step in between", async () => {
    // The source contract above proves onConfirm reaches execute(). This proves
    // the other half: that ONE press reaches onConfirm. Together they are the
    // whole claim -- one press, one execution -- which is what the removed
    // Authorize step broke by consuming the first press and doing nothing.
    const { SpecialistDirectiveCard } = await import(
      "@/components/agent/specialist-directive-card"
    );

    const onConfirm = vi.fn();
    render(
      <SpecialistDirectiveCard
        summary="One is ready to send the request."
        confirmLabel="Send request"
        onConfirm={onConfirm}
        onCancel={() => undefined}
      />,
    );

    const button = screen.getByTestId("specialist-directive-confirm");

    // The label is the action. It must never be the name of a step before it.
    expect(button).toHaveTextContent("Send request");
    expect(button).not.toHaveTextContent("Authorize");

    fireEvent.click(button);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  }, 30_000);
});

describe("task directives in chat", { timeout: 15_000 }, () => {
  beforeEach(resetCalendarChatFixture);
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    publishValidatedAuthSessionPrincipal(null);
  });

  async function sendTask(payload: Record<string, unknown>) {
    const events = [
      { type: "RUN_STARTED", threadId: "tasks", runId: "run" },
      { type: "STATE_DELTA", delta: [{
        op: "add", path: "/hussh:pending_directive:tasks",
        value: { kind: "action", payload },
      }] },
      { type: "RUN_FINISHED", threadId: "tasks", runId: "run" },
    ];
    vi.spyOn(ApiService, "apiFetchStream").mockResolvedValue(new Response(
      events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "Content-Type": "text/event-stream" } },
    ));
    render(
      <AgentDockProvider>
        <AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary>
        <AgentChatWorkspace />
      </AgentDockProvider>,
    );
    const composer = await screen.findByRole("textbox", { name: "Message One" });
    fireEvent.change(composer, { target: { value: "Update my task" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  }

  it("never reports a confirmed removal proposal as a completed deletion", async () => {
    const success = vi.spyOn(morphyToast, "success");
    const failure = vi.spyOn(morphyToast, "error");
    // Observe the result sent back through AG-UI's otherwise empty state callback.
    const resume = vi.fn().mockResolvedValue(undefined);
    const stream = chatClient.streamAgentChat;
    vi.spyOn(chatClient, "streamAgentChat").mockImplementation(input => stream({
      ...input,
      handlers: {
        ...input.handlers,
        onToolWaiting: event => input.handlers?.onToolWaiting?.({
          ...event, raw: { ...event.raw, resume },
        }),
      },
    }));
    await sendTask({
      actionId: "tasks.remove", type: "tasks.remove_confirm",
      proposalId: "task_rm_1", taskId: "task_1", title: "Prepare notes",
    });
    const confirm = await screen.findByRole("button", { name: "Remove task" });
    expect(success).not.toHaveBeenCalled();
    expect(failure).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm).not.toBeInTheDocument());
    expect(success).not.toHaveBeenCalled();
    expect(failure).toHaveBeenCalledWith("I couldn’t remove this task from Chat.");
    expect(resume).toHaveBeenCalledExactlyOnceWith("resolved", {
      actionId: "tasks.remove",
      status: "failed",
      summary: "I couldn’t remove this task from Chat.",
    });
  });

  it("says a reminder moved only when the saved one did", async () => {
    const success = vi.spyOn(morphyToast, "success");
    const failure = vi.spyOn(morphyToast, "error");
    // Nothing saved matches here, so there is nothing to move.
    await sendTask({ actionId: "tasks.reschedule", type: "tasks.rescheduled", taskId: "task_1", title: "Prepare notes", dueAt: "2030-01-02T09:00:00+00:00" });
    await waitFor(() => expect(failure).toHaveBeenCalledWith("I couldn’t change this reminder. Try again from Tasks."));
    expect(success).not.toHaveBeenCalled();
  });

  it.each([
    [{ actionId: "tasks.create", type: "tasks.created", task: { title: "Prepare notes" } }, "I couldn’t save this to Tasks. Ask me again to retry."],
    [{ actionId: "tasks.complete", type: "tasks.completed", taskId: "task_1", completed: true }, "I couldn’t update this in Tasks. Try again from Tasks."],
  ] as const)("never calls it saved when Tasks did not take it: %j", async (payload, message) => {
    const sync = await import("@/lib/todos/chat-task-sync");
    const failed = { synced: false as const, reason: "pkm_write_failed" };
    vi.spyOn(sync, "syncChatCreatedTaskToTodoList").mockResolvedValue(failed);
    vi.spyOn(sync, "syncChatCompletedTaskToTodoList").mockResolvedValue(failed);
    const success = vi.spyOn(morphyToast, "success"), failure = vi.spyOn(morphyToast, "error");
    await sendTask(payload);
    await waitFor(() => expect(failure).toHaveBeenCalledWith(message));
    expect(success).not.toHaveBeenCalled();
  });

  it.each([
    [{ actionId: "tasks.create", type: "tasks.created", task: { title: "Prepare notes" } }, "Task saved."],
    [{ actionId: "tasks.complete", type: "tasks.completed", taskId: "task_1", completed: true }, "Task updated."],
    [{ actionId: "tasks.complete", type: "tasks.completed", taskId: "task_1", completed: false }, "Task updated."],
    [{ actionId: "tasks.complete", taskId: "task_1", title: "Prepare notes", completed: false }, "Reopened task: Prepare notes."],
  ] as const)("keeps the successful receipt for %j", async (payload, message) => {
    const success = vi.spyOn(morphyToast, "success");
    await sendTask(payload);
    await waitFor(() => expect(success).toHaveBeenCalledWith(message));
  });
});
