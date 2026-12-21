// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const ownerPodRequest = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    ownerPodRequest,
  },
}));

import { AgentQueuedStack, QueuedJoinedCaption } from "@/components/agent/agent-queued-stack";
import { humanizeToolBadge } from "@/components/app-ui/stream-progress-panel";
import { getCalendarDirectiveFromToolEvent } from "@/lib/agent/calendar-directive-runtime";
import type { AgentChatToolEvent, SpecialistDirectiveEvent } from "@/lib/services/agent-chat-client";
import { streamNativeCloudChat } from "@/lib/services/native-cloud-chat";

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("native cloud chat calendar directives & plain-English polish", () => {
  it("forwards calendar.execute_proposal to onSpecialistDirective and does not clear on stripped activity tool results", async () => {
    const proposalPayload = {
      type: "calendar.execute_proposal",
      proposalId: "gcal_abc1234567890",
      action: "create",
      title: "Product Review",
      summary: "Schedule Product Review for Thu at 2:00 PM",
      confirmLabel: "Add to Calendar",
      expiresAt: "2026-04-23T22:00:00Z",
    };

    ownerPodRequest.mockResolvedValueOnce(
      sseResponse([
        'event: start\ndata: {"sessionId":"conv-cal-1"}\n\n',
        'event: activity\ndata: {"phase":"start","callId":"call-1","tool":"propose_calendar_event"}\n\n',
        `event: client_directive\ndata: ${JSON.stringify({
          id: "dir-cal-1",
          kind: "action",
          payload: proposalPayload,
        })}\n\n`,
        'event: activity\ndata: {"phase":"result","callId":"call-1","tool":"propose_calendar_event","adk_trace":{"tool":"propose_calendar_event","provider":"calendar","status":"proposal_ready"}}\n\n',
        'event: done\ndata: {}\n\n',
      ]),
    );

    let pendingDirective: SpecialistDirectiveEvent | null = null;
    const receivedDirectives: SpecialistDirectiveEvent[] = [];
    const receivedToolResults: AgentChatToolEvent[] = [];

    await streamNativeCloudChat({
      request: {
        method: "POST",
        headers: { Authorization: "Bearer test-token" },
        body: JSON.stringify({ prompt: "Schedule Product Review tomorrow at 2pm" }),
      },
      conversationId: "conv-cal-1",
      ownerId: "owner-1",
      isCurrent: () => true,
      handlers: {
        onSpecialistDirective: (directive) => {
          receivedDirectives.push(directive);
          pendingDirective = directive;
        },
        onToolResult: (toolEvent) => {
          receivedToolResults.push(toolEvent);
          // Mirror the workspace clearing rule: only clear on an actual non-directive
          // tool result payload, never on a stripped activity frame with raw.result === undefined.
          const calendarDirective = getCalendarDirectiveFromToolEvent(toolEvent);
          const rawToolName = String(toolEvent.raw?.toolName ?? "");
          if (
            !calendarDirective &&
            toolEvent.raw?.result !== undefined &&
            ["propose_calendar_event", "propose_calendar_reschedule", "propose_calendar_cancellation"].includes(
              rawToolName,
            )
          ) {
            pendingDirective = pendingDirective?.delegateAgentId === "agent_calendar" ? null : pendingDirective;
          }
        },
      },
    });

    expect(receivedDirectives).toHaveLength(1);
    expect(receivedDirectives[0]).toMatchObject({
      delegateAgentId: "agent_calendar",
      directive: { kind: "action", payload: proposalPayload },
      message: "Schedule Product Review for Thu at 2:00 PM",
      stateChanged: true,
    });
    expect(receivedToolResults).toHaveLength(1);
    expect(receivedToolResults[0]?.raw?.toolName).toBe("propose_calendar_event");
    expect(receivedToolResults[0]?.raw?.result).toBeUndefined();
    // Stripped activity frame MUST NOT wipe out the pending calendar proposal directive.
    expect(pendingDirective).not.toBeNull();
    expect(pendingDirective?.directive.payload.type).toBe("calendar.execute_proposal");
  });

  it("forwards calendar.connect and calendar.invitations client directives to agent_calendar", async () => {
    ownerPodRequest.mockResolvedValueOnce(
      sseResponse([
        'event: start\ndata: {"sessionId":"conv-cal-2"}\n\n',
        `event: client_directive\ndata: ${JSON.stringify({
          id: "dir-cal-connect",
          kind: "action",
          payload: {
            type: "calendar.connect",
            accessLevel: "manage",
            summary: "Allow Google Calendar scheduling to continue.",
          },
        })}\n\n`,
        `event: client_directive\ndata: ${JSON.stringify({
          id: "dir-cal-inv",
          kind: "action",
          payload: {
            type: "calendar.invitations",
            filter: "pending",
            accountId: "default",
          },
        })}\n\n`,
        'event: done\ndata: {}\n\n',
      ]),
    );

    const received: SpecialistDirectiveEvent[] = [];
    await streamNativeCloudChat({
      request: {
        method: "POST",
        headers: { Authorization: "Bearer test-token" },
        body: JSON.stringify({ prompt: "Check my invitations" }),
      },
      conversationId: "conv-cal-2",
      ownerId: "owner-1",
      isCurrent: () => true,
      handlers: {
        onSpecialistDirective: (directive) => {
          received.push(directive);
        },
      },
    });

    expect(received).toHaveLength(2);
    expect(received[0]?.delegateAgentId).toBe("agent_calendar");
    expect(received[0]?.directive.payload.type).toBe("calendar.connect");
    expect(received[1]?.delegateAgentId).toBe("agent_calendar");
    expect(received[1]?.directive.payload.type).toBe("calendar.invitations");
    expect(received[1]?.message).toBe("Review your Calendar change");
  });

  it("renders plain-English copy in AgentQueuedStack, QueuedJoinedCaption, and humanized tool badges", () => {
    render(
      <>
        <AgentQueuedStack
          prompts={[
            {
              id: "q-1",
              text: "Make that 1 hour instead",
              createdAtMs: 1_000,
              joinable: true,
              placement: "joining",
            },
          ]}
          editingId={null}
          editingText=""
          onEditStart={vi.fn()}
          onEditChange={vi.fn()}
          onEditSave={vi.fn()}
          onEditCancel={vi.fn()}
          onRemove={vi.fn()}
        />
        <QueuedJoinedCaption />
      </>,
    );

    expect(screen.getByText("Reading next")).toBeInTheDocument();
    expect(screen.queryByText("One reads these at its next step")).not.toBeInTheDocument();
    expect(screen.getByText("Included in this reply")).toBeInTheDocument();
    expect(screen.queryByText("Joined this reply")).not.toBeInTheDocument();

    expect(humanizeToolBadge("propose_calendar_event")).toBe("Calendar proposal");
    expect(humanizeToolBadge("confirm_prepared_calendar_proposal")).toBe("Calendar confirmation");
    expect(humanizeToolBadge("calendar_free_slots")).toBe("Free times");
  });
});
