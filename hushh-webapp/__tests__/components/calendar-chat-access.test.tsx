import { resetCalendarChatFixture } from "./calendar-chat-workspace-fixture";
import type { ComponentProps } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import { ApiService } from "@/lib/services/api-service";
import * as profile from "@/lib/navigation/profile-pane";
import * as google from "@/lib/services/private-google-connections";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";

// Supply only the generated surface. Render the actual bubble, card and Chat callbacks.
vi.mock("@/components/agent/workspace/agent-bubble", async importOriginal => {
  const original = await importOriginal<typeof import("@/components/agent/workspace/agent-bubble")>();
  const { applyA2uiMessage, ONE_A2UI_CATALOG } = await import("@/lib/a2ui/surface-store");
  const calendar = applyA2uiMessage(new Map(), {
    version: "1.0",
    createSurface: {
      surfaceId: "calendar-access", catalogId: ONE_A2UI_CATALOG,
      components: [
        { id: "root", component: "SurfaceCard", title: "Google Calendar", children: ["actions"] },
        { id: "actions", component: "ActionRow", actions: [
          { label: "Review access", intent: "connector.open_hub:calendar", variant: "outline" },
        ] },
      ],
      dataModel: { surfaceKind: "connector_status", provider: "calendar", status: "connected" },
    },
  });
  return {
    ...original,
    AgentBubble: (props: ComponentProps<typeof original.AgentBubble>) => (
      <original.AgentBubble {...props} nativeSurfaces={props.message.role === "assistant" && props.message.status === "done" ? calendar : undefined} />
    ),
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  publishValidatedAuthSessionPrincipal(null);
});

it("opens Calendar detail from Chat Review access with a return to the original card", async () => {
  resetCalendarChatFixture();
  const open = vi.spyOn(profile, "openProfilePane").mockImplementation(() => {});
  vi.spyOn(google, "privateGoogleAccounts").mockResolvedValue([{
    accountId: "a".repeat(32), credentialId: "12345678-1234-4abc-8abc-123456789abc",
    connectorId: "calendar", provider: "google", email: "owner@example.test", isDefault: true,
    status: "connected", accessLevel: "read", capabilities: { read: true, manage: false },
  }]);
  vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async (_url, init) => {
    const { threadId } = JSON.parse(String(init?.body));
    const events = [
      { type: "RUN_STARTED", threadId, runId: "review" },
      { type: "TEXT_MESSAGE_START", messageId: "reply", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "reply", delta: "Review Calendar access." },
      { type: "TEXT_MESSAGE_END", messageId: "reply" },
      { type: "RUN_FINISHED", threadId, runId: "review" },
    ];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "Content-Type": "text/event-stream" } });
  });
  render(<AgentDockProvider><AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary><AgentChatWorkspace /></AgentDockProvider>);
  fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "Calendar access" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  const review = await screen.findByRole("button", { name: "Review access" });
  review.focus();
  fireEvent.click(review);
  await waitFor(() => expect(open).toHaveBeenCalledWith(
    expect.any(String), expect.any(String), { panel: "connectors", detail: "connector:calendar" },
    { returnsToOrigin: true, returnFocus: review },
  ));
});
