import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  user: { uid: "stream-panel-reviewer", getIdToken: vi.fn(async () => "test-token") },
  getViewer: vi.fn(),
}));

// Answer links route in-app; the panel test only needs a router to exist.
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: mocks.user, userId: mocks.user?.uid ?? null, loading: false }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    isVaultUnlocked: true,
    vaultKey: "test-vault-key",
    vaultOwnerToken: "test-owner-token",
  }),
}));

vi.mock("@/lib/services/person-profile-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/services/person-profile-service")>();
  return {
    ...actual,
    PersonProfileService: {
      ...actual.PersonProfileService,
      getViewer: mocks.getViewer,
    },
  };
});

vi.mock("@/lib/services/one-kyc-client-zk-service", () => ({
  OneKycClientZkService: {
    ensureConnector: vi.fn(async () => ({ connector_key_id: "test-connector" })),
  },
}));

beforeEach(() => {
  mocks.getViewer.mockResolvedValue({
    personRef: "1234567890abcdef",
    displayName: "Alex Morgan",
    photoUrl: null,
    verifiedRole: null,
    relationship: {
      status: "connected",
      connectionId: "test-connection",
      connectedAt: null,
      requestId: null,
    },
    grants: [],
    requestHistory: [],
    requestableScopes: [
      {
        scopeRef: "scope_ref_private_123",
        label: "Employment status",
        description: "Current employment eligibility status.",
        domain: "Identity",
        sensitivity: "sensitive",
        wildcard: false,
      },
      {
        scopeRef: "scope_ref_private_456",
        label: "Tax residency",
        description: null,
        domain: "Financial",
        sensitivity: "restricted",
        wildcard: false,
      },
    ],
    scopeCatalog: {
      page: 1,
      nextPage: null,
      limit: 100,
      totalCount: 2,
      hasMore: false,
      catalogRevision: "test-revision",
      paginationReset: false,
      domains: [],
    },
  });
});

import {
  AgentTurnStreamPanel,
  PRIVATE_MEMORY_PREPARATION_EVENT_ID,
  ROUTINE_STEP_SLOW_MS,
  agentToolEventToVisibleStreamEvent,
  driveBatchProgressToVisibleStreamEvent,
} from "@/components/agent/agent-turn-stream-panel";
import { AgentMarkdown } from "@/components/agent/agent-markdown";
import { AgentBubble } from "@/components/agent/workspace/agent-bubble";
import { applyA2uiMessage, ONE_A2UI_CATALOG } from "@/lib/a2ui/surface-store";
import { HoldingsSurfaceSpecimen } from "@/components/design-system/holdings-surface-specimen";
import { driveOwnerCompileKey } from "@/lib/agent/connector-read-receipt";
import type { AgentChatToolEvent } from "@/lib/services/agent-chat-client";

it("shows a browser observation without stale controls or an executable bridge", () => {
  const nativeSurfaces = applyA2uiMessage(new Map(), {
    version: "1.0", createSurface: {
      catalogId: ONE_A2UI_CATALOG, surfaceId: "browser",
      components: [
        { id: "root", component: "SurfaceCard", title: "Private Browser", children: ["preview"] },
        { id: "preview", component: "LivePreviewFrame", title: "Private Browser",
          taskId: "browser_" + "a".repeat(32), phase: "running", openIntent: "open_browser_split_pane",
          haltIntent: "halt_browser_agent" },
      ],
    },
  });
  const bridge = vi.fn();
  render(<AgentTurnStreamPanel streamEvents={[]} responseText="" isStreaming={false}
    nativeSurfaces={nativeSurfaces} onA2uiBridgeReady={bridge} />);
  expect(screen.getByText(/Private Browser · Last update · Running/)).toBeVisible();
  expect(screen.queryByRole("button", { name: /Open browser|Stop/ })).toBeNull();
  expect(bridge).not.toHaveBeenCalled();
});

it("opens a native statement picker only for a live owner action message", async () => {
  const nativeSurfaces = applyA2uiMessage(new Map(), {
    version: "1.0", createSurface: {
      catalogId: ONE_A2UI_CATALOG, surfaceId: "upload",
      components: [{ id: "root", component: "FinancePortfolioUpload" }],
    },
  });
  const props = { streamEvents: [], responseText: "", isStreaming: false, nativeSurfaces };
  const view = render(<AgentTurnStreamPanel {...props} isStreaming nativeFinanceActionMessageId="owner-message" />);
  expect(screen.getByTestId("one-thinking-indicator")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Upload your portfolio" })).toBeNull();
  view.rerender(<AgentTurnStreamPanel {...props} />);
  expect(screen.getByText("Portfolio upload offered.")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Upload your portfolio" })).toBeNull();
  view.rerender(<AgentTurnStreamPanel {...props} nativeFinanceActionMessageId="owner-message" />);
  expect(await screen.findByRole("button", { name: "Upload your portfolio" })).toBeEnabled();
  view.rerender(<AgentTurnStreamPanel {...props} />);
  expect(screen.queryByRole("button", { name: "Upload your portfolio" })).toBeNull();
});

it("defers after-placed finance A2UI cards during streaming with a bottom loading placeholder so prose never inserts between blocks", () => {
  const nativeSurfaces = applyA2uiMessage(new Map(), {
    version: "1.0",
    createSurface: {
      catalogId: ONE_A2UI_CATALOG,
      surfaceId: "finance-card-1",
      components: [
        { id: "root", component: "SurfaceCard", title: "Portfolio summary", children: ["body"] },
        { id: "body", component: "TextBlock", text: "Total value $100,000" },
      ],
    },
  });
  const financeStep = agentToolEventToVisibleStreamEvent(
    "result",
    makeToolEvent({
      callId: "finance-read-1",
      label: "Finance",
      message: "Checked your portfolio snapshot.",
      raw: { toolName: "read_portfolio_snapshot" },
    }),
    1_700_000,
  );

  // Phase 1: finance tool finished and emitted A2UI card before prose starts.
  const view = render(
    <AgentTurnStreamPanel
      streamEvents={[financeStep]}
      responseText=""
      isStreaming
      nativeSurfaces={nativeSurfaces}
    />,
  );
  expect(screen.getByTestId("one-thinking-indicator")).toBeInTheDocument();
  expect(screen.queryByTestId("agent-deferred-card-loading")).not.toBeInTheDocument();
  expect(screen.queryByText("Portfolio summary")).not.toBeInTheDocument();

  // Phase 2: prose starts streaming; loading placeholder appends strictly below prose.
  view.rerender(
    <AgentTurnStreamPanel
      streamEvents={[financeStep]}
      responseText="Here is your portfolio summary."
      isStreaming
      nativeSurfaces={nativeSurfaces}
    />,
  );
  const prose = screen.getByText("Here is your portfolio summary.");
  const placeholder = screen.getByTestId("agent-deferred-card-loading");
  expect(placeholder).toHaveClass("max-w-[32rem]");
  expect(placeholder).not.toHaveAttribute("role", "status");
  expect(placeholder).not.toHaveAttribute("aria-live");
  expect(placeholder.querySelector(".text-foreground")).toHaveTextContent("Preparing interactive view");
  expect(prose.compareDocumentPosition(placeholder) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByText("Portfolio summary")).not.toBeInTheDocument();

  // Phase 3: turn completes; placeholder is replaced by the real A2UI card below prose.
  view.rerender(
    <AgentTurnStreamPanel
      streamEvents={[financeStep]}
      responseText="Here is your portfolio summary."
      isStreaming={false}
      nativeSurfaces={nativeSurfaces}
    />,
  );
  expect(screen.queryByTestId("agent-deferred-card-loading")).not.toBeInTheDocument();
  const cardHeading = screen.getByText("Portfolio summary");
  expect(prose.compareDocumentPosition(cardHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("uses plural loading copy for multiple deferred cards and mounts all cards below prose on completion", () => {
  let nativeSurfaces = applyA2uiMessage(new Map(), {
    version: "1.0",
    createSurface: {
      catalogId: ONE_A2UI_CATALOG,
      surfaceId: "finance-card-a",
      components: [
        { id: "root", component: "SurfaceCard", title: "Holdings breakdown", children: ["body"] },
        { id: "body", component: "TextBlock", text: "12 holdings" },
      ],
    },
  });
  nativeSurfaces = applyA2uiMessage(nativeSurfaces, {
    version: "1.0",
    createSurface: {
      catalogId: ONE_A2UI_CATALOG,
      surfaceId: "finance-card-b",
      components: [
        { id: "root", component: "SurfaceCard", title: "Risk overview", children: ["body"] },
        { id: "body", component: "TextBlock", text: "Balanced allocation" },
      ],
    },
  });

  const view = render(
    <AgentTurnStreamPanel
      streamEvents={[]}
      responseText="Here is your breakdown."
      isStreaming
      nativeSurfaces={nativeSurfaces}
    />,
  );
  const placeholder = screen.getByTestId("agent-deferred-card-loading");
  expect(placeholder).toHaveTextContent("Preparing interactive views");
  expect(screen.queryByText("Holdings breakdown")).not.toBeInTheDocument();
  expect(screen.queryByText("Risk overview")).not.toBeInTheDocument();

  view.rerender(
    <AgentTurnStreamPanel
      streamEvents={[]}
      responseText="Here is your breakdown."
      isStreaming={false}
      nativeSurfaces={nativeSurfaces}
    />,
  );
  expect(screen.queryByTestId("agent-deferred-card-loading")).not.toBeInTheDocument();
  const prose = screen.getByText("Here is your breakdown.");
  const cardA = screen.getByText("Holdings breakdown");
  const cardB = screen.getByText("Risk overview");
  expect(prose.compareDocumentPosition(cardA) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(cardA.compareDocumentPosition(cardB) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("mounts a card-only turn as soon as streaming completes without stranding a loading placeholder", () => {
  const nativeSurfaces = applyA2uiMessage(new Map(), {
    version: "1.0",
    createSurface: {
      catalogId: ONE_A2UI_CATALOG,
      surfaceId: "card-only-1",
      components: [
        { id: "root", component: "SurfaceCard", title: "Market movers", children: ["body"] },
        { id: "body", component: "TextBlock", text: "Top gainers today" },
      ],
    },
  });

  const view = render(
    <AgentTurnStreamPanel
      streamEvents={[]}
      responseText=""
      isStreaming
      nativeSurfaces={nativeSurfaces}
    />,
  );
  expect(screen.getByTestId("one-thinking-indicator")).toBeInTheDocument();
  expect(screen.queryByTestId("agent-deferred-card-loading")).not.toBeInTheDocument();
  expect(screen.queryByText("Market movers")).not.toBeInTheDocument();

  view.rerender(
    <AgentTurnStreamPanel
      streamEvents={[]}
      responseText=""
      isStreaming={false}
      nativeSurfaces={nativeSurfaces}
    />,
  );
  expect(screen.queryByTestId("one-thinking-indicator")).not.toBeInTheDocument();
  expect(screen.queryByTestId("agent-deferred-card-loading")).not.toBeInTheDocument();
  expect(screen.getByText("Market movers")).toBeVisible();
});

it("does not defer live browser preview surfaces while streaming", () => {
  const nativeSurfaces = applyA2uiMessage(new Map(), {
    version: "1.0",
    createSurface: {
      catalogId: ONE_A2UI_CATALOG,
      surfaceId: "live-browser",
      components: [
        { id: "root", component: "SurfaceCard", title: "Private Browser", children: ["preview"] },
        {
          id: "preview",
          component: "LivePreviewFrame",
          title: "Private Browser",
          taskId: "browser_" + "b".repeat(32),
          phase: "running",
        },
      ],
    },
  });

  render(
    <AgentTurnStreamPanel
      streamEvents={[]}
      responseText="Checking that site now."
      isStreaming
      nativeSurfaces={nativeSurfaces}
    />,
  );
  expect(screen.queryByTestId("agent-deferred-card-loading")).not.toBeInTheDocument();
  expect(screen.getByText(/Private Browser · Last update · Running/)).toBeVisible();
});

it("does not leave a deferred loading placeholder visible on error turns", () => {
  const nativeSurfaces = applyA2uiMessage(new Map(), {
    version: "1.0",
    createSurface: {
      catalogId: ONE_A2UI_CATALOG,
      surfaceId: "error-turn-card",
      components: [
        { id: "root", component: "SurfaceCard", title: "Portfolio summary", children: ["body"] },
        { id: "body", component: "TextBlock", text: "Partial snapshot" },
      ],
    },
  });

  render(
    <AgentTurnStreamPanel
      streamEvents={[]}
      responseText="Something went wrong."
      isStreaming
      isError
      nativeSurfaces={nativeSurfaces}
    />,
  );
  expect(screen.queryByTestId("agent-deferred-card-loading")).not.toBeInTheDocument();
  expect(screen.getByText("Portfolio summary")).toBeVisible();
});

it("keeps a live browser preview immediate while still deferring companion finance cards", () => {
  let nativeSurfaces = applyA2uiMessage(new Map(), {
    version: "1.0",
    createSurface: {
      catalogId: ONE_A2UI_CATALOG,
      surfaceId: "live-browser-mixed",
      components: [
        { id: "root", component: "SurfaceCard", title: "Private Browser", children: ["preview"] },
        {
          id: "preview",
          component: "LivePreviewFrame",
          title: "Private Browser",
          taskId: "browser_" + "c".repeat(32),
          phase: "running",
        },
      ],
    },
  });
  nativeSurfaces = applyA2uiMessage(nativeSurfaces, {
    version: "1.0",
    createSurface: {
      catalogId: ONE_A2UI_CATALOG,
      surfaceId: "finance-companion",
      components: [
        { id: "root", component: "SurfaceCard", title: "Portfolio summary", children: ["body"] },
        { id: "body", component: "TextBlock", text: "Total value $100,000" },
      ],
    },
  });

  const view = render(
    <AgentTurnStreamPanel
      streamEvents={[]}
      responseText="Checking your holdings alongside the live browser."
      isStreaming
      nativeSurfaces={nativeSurfaces}
    />,
  );
  expect(screen.getByText(/Private Browser · Last update · Running/)).toBeVisible();
  expect(screen.getByTestId("agent-deferred-card-loading")).toHaveTextContent("Preparing interactive view");
  expect(screen.queryByText("Portfolio summary")).not.toBeInTheDocument();

  view.rerender(
    <AgentTurnStreamPanel
      streamEvents={[]}
      responseText="Checking your holdings alongside the live browser."
      isStreaming={false}
      nativeSurfaces={nativeSurfaces}
    />,
  );
  expect(screen.queryByTestId("agent-deferred-card-loading")).not.toBeInTheDocument();
  expect(screen.getByText(/Private Browser · Last update · Running/)).toBeVisible();
  expect(screen.getByText("Portfolio summary")).toBeVisible();
});

it("excludes null-rendering mail receipts from deferred card count and placeholder", () => {
  const cleanMailReceipt = {
    id: "mail-receipt-clean",
    experience: {
      type: "one.connector_read.v1" as const,
      connector: "mail" as const,
      status: "ok" as const,
      sourceRefs: ["mail:1"],
      metadataOnly: true as const,
      truncated: false,
    },
  };
  const nativeSurfaces = applyA2uiMessage(new Map(), {
    version: "1.0",
    createSurface: {
      catalogId: ONE_A2UI_CATALOG,
      surfaceId: "finance-single",
      components: [
        { id: "root", component: "SurfaceCard", title: "Portfolio summary", children: ["body"] },
        { id: "body", component: "TextBlock", text: "Total value $100,000" },
      ],
    },
  });

  const view = render(
    <AgentTurnStreamPanel
      streamEvents={[]}
      responseText="Checked your mail and portfolio."
      isStreaming
      nativeSurfaces={nativeSurfaces}
      structuredExperiences={[cleanMailReceipt]}
    />,
  );
  expect(screen.getByTestId("agent-deferred-card-loading")).toHaveTextContent("Preparing interactive view");
  expect(screen.getByTestId("agent-deferred-card-loading")).not.toHaveTextContent("Preparing interactive views");

  // A null-rendering receipt by itself never mounts a deferred loading placeholder.
  view.rerender(
    <AgentTurnStreamPanel
      streamEvents={[]}
      responseText="Checked your mail."
      isStreaming
      structuredExperiences={[cleanMailReceipt]}
    />,
  );
  expect(screen.queryByTestId("agent-deferred-card-loading")).not.toBeInTheDocument();
});

it("transitions a deferred finance card through AgentBubble to error with retry and to settled done", () => {
  const nativeSurfaces = applyA2uiMessage(new Map(), {
    version: "1.0",
    createSurface: {
      catalogId: ONE_A2UI_CATALOG,
      surfaceId: "bubble-finance-1",
      components: [
        { id: "root", component: "SurfaceCard", title: "Portfolio summary", children: ["body"] },
        { id: "body", component: "TextBlock", text: "Total value $100,000" },
      ],
    },
  });
  const onRetry = vi.fn();

  const streamingMessage = {
    id: "assistant-bubble-1",
    role: "assistant" as const,
    text: "Here is your portfolio summary.",
    status: "streaming" as const,
    textSettled: false,
    nativeSurfaces,
  };

  const view = render(
    <AgentBubble
      message={streamingMessage}
      nativeSurfaces={nativeSurfaces}
      onRetry={onRetry}
    />,
  );
  expect(screen.getByTestId("agent-deferred-card-loading")).toBeVisible();
  expect(screen.queryByText("Portfolio summary")).not.toBeInTheDocument();

  // Transition to error: pending placeholder clears and Retry remains available.
  view.rerender(
    <AgentBubble
      message={{
        ...streamingMessage,
        status: "error",
        errorNotice: "Connection interrupted.",
      }}
      nativeSurfaces={nativeSurfaces}
      onRetry={onRetry}
    />,
  );
  expect(screen.queryByTestId("agent-deferred-card-loading")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();

  // Transition to settled done: deferred finance card renders once below prose.
  view.rerender(
    <AgentBubble
      message={{
        ...streamingMessage,
        status: "done",
        textSettled: true,
      }}
      nativeSurfaces={nativeSurfaces}
      onRetry={onRetry}
    />,
  );
  expect(screen.queryByTestId("agent-deferred-card-loading")).not.toBeInTheDocument();
  expect(screen.getAllByText("Portfolio summary")).toHaveLength(1);
});

function makeToolEvent(overrides: Partial<AgentChatToolEvent> = {}): AgentChatToolEvent {
  return {
    callId: "tool-call-1",
    actionId: "route.private.internal",
    label: "Open workspace",
    execution: "frontend",
    slots: { secret_path: "/internal" },
    message: "Opening the right workspace.",
    raw: { action_id: "route.private.internal", token: "hidden" },
    ...overrides,
  };
}

describe("AgentTurnStreamPanel", () => {
  it("shows an A2UI surface when the native tool completes without an answer string", () => {
    render(<HoldingsSurfaceSpecimen />);
    const table = screen.getByRole("table", { name: "Sample portfolio holdings" });
    expect(within(table).getAllByRole("row")).toHaveLength(6);
    fireEvent.click(screen.getByRole("button", { name: "Show all 52 rows" }));
    expect(within(table).getAllByRole("row")).toHaveLength(53);
    expect(within(table).getByText("DEMO52")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Show fewer rows" }));
    expect(within(table).getAllByRole("row")).toHaveLength(6);
  });
  it("renders a completed turn the same live and reopened, with its markdown and no thinking", () => {
    // Founder report 2026-09-27: a live answer sat in a tinted card with a
    // timing line and Activity; reopened, the same answer came back as a bare
    // paragraph. Both now go through this one panel and must match.
    const answer = "Here is **tomorrow**:\n\n1. [Standup](https://example.test)\n2. Run `sync`";
    const step = agentToolEventToVisibleStreamEvent(
      "result",
      makeToolEvent({ callId: "call-events", label: "Google Calendar", message: "Reading your calendar events." }),
      1_700_000,
    );
    const turn = (isStreaming: boolean) => (
      <AgentTurnStreamPanel
        streamEvents={[{ ...step, status: isStreaming ? "running" : "done" }]}
        responseText={answer}
        isStreaming={isStreaming}
        response={<AgentMarkdown text={answer} />}
      />
    );
    const live = render(turn(true));
    // Single running tool uses Antigravity single-line focus (no duplicate expanded echo).
    expect(screen.getByRole("button", { name: /Activity/ })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: /Thinking|Reasoning/ })).not.toBeInTheDocument();
    live.rerender(turn(false));
    const reopened = render(turn(false));
    const markup = (node: HTMLElement) => node.innerHTML.replace(/radix-[^"]+/g, "radix");
    expect(markup(live.container)).toBe(markup(reopened.container));
    const region = within(reopened.container).getByRole("region", { name: "One activity" });
    expect(region.querySelector("strong")).toHaveTextContent("tomorrow");
    expect(region.querySelectorAll("ol li")).toHaveLength(2);
    expect(region.querySelector("a")).toHaveTextContent("Standup");
    expect(region.querySelector("code")).toHaveTextContent("sync");
    expect(within(region).getByRole("button", { name: /Activity/ })).toHaveAttribute("aria-expanded", "false");
    expect(region.textContent).not.toMatch(/Response complete|first text|Thinking|Reasoning/);
  });
  it("renders metadata provenance and opens Connectors only on explicit click", () => {
    const onOpenConnections = vi.fn();
    const experience = { type: "one.connector_read.v1" as const, connector: "mail" as const,
      status: "ok" as const, sourceRefs: ["mail:1"], metadataOnly: true as const, truncated: true };
    const { rerender } = render(<AgentTurnStreamPanel streamEvents={[]} responseText="Your answer."
      isStreaming={false} structuredExperience={experience} onOpenConnections={onOpenConnections} />);
    expect(screen.getByRole("region", { name: "Mail read details" })).toBeInTheDocument();
    expect(screen.queryByText("Metadata only · 1 cited source")).not.toBeInTheDocument();
    expect(screen.queryByText("Mail 1")).not.toBeInTheDocument();
    expect(screen.getByText("Mail coverage was incomplete.")).toBeInTheDocument();
    expect(onOpenConnections).not.toHaveBeenCalled();
    rerender(<AgentTurnStreamPanel streamEvents={[]} responseText="Reconnect your Mail."
      isStreaming={false} structuredExperience={{ ...experience, status: "reconnect_required", sourceRefs: [] }}
      onOpenConnections={onOpenConnections} />);
    fireEvent.click(screen.getByRole("button", { name: "Review Gmail access" }));
    expect(onOpenConnections).toHaveBeenCalledOnce();
    expect(onOpenConnections).toHaveBeenCalledWith("gmail", expect.any(HTMLButtonElement));
    expect(screen.queryByText("Mail 1")).not.toBeInTheDocument();
  });
  it("shows live Gmail ADK tool activity and Email specialist provenance alongside the persistent tool summary", () => {
    const tool = makeToolEvent({
      callId: "mail-read",
      label: "Gmail",
      message: "4 threads found.",
      raw: { toolName: "gmail_search_mail" },
      adkTrace: { tool: "gmail_search_mail", provider: "gmail", status: "ok", item_count: 4 },
    });
    const running = agentToolEventToVisibleStreamEvent("start", tool, 1_700_000);
    const finished = { ...agentToolEventToVisibleStreamEvent("result", tool, 1_700_000), durationMs: 420 };
    const { rerender } = render(<AgentTurnStreamPanel
      streamEvents={[running]} responseText="" isStreaming />);
    // Single running tool renders once as a concise live line without the legacy duplicate banner.
    expect(screen.queryByText("Checking your email…")).not.toBeInTheDocument();
    const liveActivity = screen.getByRole("button", { name: /Activity/ });
    expect(liveActivity).toHaveAttribute("aria-expanded", "false");
    expect(liveActivity).toHaveTextContent(/4 threads found\./);
    fireEvent.click(liveActivity);
    expect(screen.getByText("Mail search")).toHaveAttribute("data-adk-tool-badge", "gmail_search_mail");

    rerender(<AgentTurnStreamPanel streamEvents={[finished]} responseText="Four threads found."
      sources={[{ agentId: "agent_email", label: "Mail", reason: "read" }]}
      structuredExperience={{ type: "one.connector_read.v1", connector: "mail",
        status: "ok", sourceRefs: ["mail:1"], metadataOnly: true, truncated: false }}
      isStreaming={false} />);
    expect(screen.queryByText("Checking your email…")).not.toBeInTheDocument();
    const summaryButton = screen.getByRole("button", { name: /Checked 2 sources · 0\.4s/i });
    expect(summaryButton).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(summaryButton);
    expect(screen.getByText("Mail search")).toHaveAttribute("data-adk-tool-badge", "gmail_search_mail");
    expect(screen.getByText("4 threads found.")).toBeInTheDocument();
    expect(screen.getByText("Mail assistant consulted.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Mail read details" })).not.toBeInTheDocument();
    expect(screen.getByText("Four threads found.")).toBeInTheDocument();
  });
  it("renders tool progress without leaking raw action payloads", () => {
    const event = {
      ...agentToolEventToVisibleStreamEvent("result", makeToolEvent(), 1_700_000),
      durationMs: 1300,
    };

    render(
      <AgentTurnStreamPanel
        streamEvents={[event]}
        responseText=""
        isStreaming
      />
    );

    const activityButton = screen.getByRole("button", { name: /Activity/ });
    expect(activityButton).toHaveTextContent(/Open workspace · Opening the right workspace\./);
    fireEvent.click(activityButton);
    expect(screen.getByText("Open workspace")).toBeInTheDocument();
    expect(screen.getByText("Opening the right workspace.")).toBeInTheDocument();
    expect(screen.getByText("1.3s").getAttribute("data-operation-timing")).toBe("done");
    expect(screen.queryByText("route.private.internal")).not.toBeInTheDocument();
    expect(screen.queryByText("hidden")).not.toBeInTheDocument();
    expect(screen.queryByText("Preparing response")).not.toBeInTheDocument();
  });

  it("shows elapsed time only while active work or tokens stream, never on initial wait or after completion", () => {
    let now = 1000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const { rerender } = render(<AgentTurnStreamPanel streamEvents={[]} responseText="" isStreaming />);
    expect(screen.getByTestId("one-thinking-indicator")).toBeInTheDocument();
    expect(screen.queryByText(/Working for/)).not.toBeInTheDocument();
    now = 3000;
    rerender(<AgentTurnStreamPanel streamEvents={[]} responseText="A private" isStreaming />);
    expect(screen.getByText(/^Working for \d+s$/)).toBeInTheDocument();
    rerender(<AgentTurnStreamPanel streamEvents={[]} responseText="A private answer" isStreaming={false} />);
    expect(screen.queryByText(/Working for|Response complete/)).not.toBeInTheDocument();
    clock.mockRestore();
  });

  it("uses the originating call for a parked directive so one tool stays one activity", () => {
    const event = agentToolEventToVisibleStreamEvent(
      "waiting",
      makeToolEvent({ callId: "call-42:directive", directiveId: "call-42" }),
      1_700_000,
    );

    expect(event.id).toBe("call-42");
  });

  it("renders a streaming response with the cursor affordance", () => {
    render(
      <AgentTurnStreamPanel
        streamEvents={[]}
        responseText="Here is the answer."
        isStreaming
      />
    );

    expect(screen.getByText("Here is the answer.")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "One activity" })).toHaveClass("w-full", "max-w-none");
  });

  it("shows an app-owned pending state while progress is available but response text has not arrived", () => {
    const event = agentToolEventToVisibleStreamEvent("start", makeToolEvent(), 1_700_001);

    render(
      <AgentTurnStreamPanel
        streamEvents={[event]}
        responseText=""
        isStreaming
      />
    );

    // An opted-in trace remains visible alongside the pending indicator.
    expect(screen.getByRole("button", { name: /Activity/ })).toHaveTextContent(/Opening the right workspace\./);
    expect(screen.getByTestId("one-thinking-indicator")).toBeInTheDocument();
    expect(screen.queryByText("One is preparing your response.")).not.toBeInTheDocument();
    expect(screen.queryByText("Waiting for response tokens.")).not.toBeInTheDocument();
  });

  it("keeps a routine turn's quick readiness checks out of Activity", () => {
    // Founder report: every answer carried "Private memory ready." and
    // "Connector access checked." rows that told the person nothing.
    const memoryReady = {
      id: PRIVATE_MEMORY_PREPARATION_EVENT_ID,
      label: "Private memory",
      message: "Private memory ready.",
      status: "done" as const,
      createdAtMs: 1,
      durationMs: 400,
    };
    const connectorAccess = agentToolEventToVisibleStreamEvent("result", makeToolEvent({
      callId: "access", actionId: null, label: "Connector access", execution: "server",
      message: "Connector access checked.", raw: { protocol: "ag-ui", toolName: "discover_workspace_tools", provider: "calendar" },
    }), 2);
    const { rerender } = render(
      <AgentTurnStreamPanel streamEvents={[memoryReady, connectorAccess]} responseText="Hello." isStreaming={false} />,
    );
    expect(screen.queryByRole("button", { name: /Activity/ })).not.toBeInTheDocument();
    expect(screen.queryByText("Private memory ready.")).not.toBeInTheDocument();
    expect(screen.queryByText("Connector access checked.")).not.toBeInTheDocument();

    // A failed memory load and a slow readiness check still show. A completed
    // Mail read belongs in the answer and its coverage, not Activity.
    const mailRead = agentToolEventToVisibleStreamEvent("result", makeToolEvent({
      callId: "mail", actionId: null, label: "Gmail", execution: "server",
      message: "Mail read finished.", raw: { protocol: "ag-ui", toolName: "ask_email_agent" },
    }), 3);
    rerender(
      <AgentTurnStreamPanel
        streamEvents={[
          { ...memoryReady, status: "error", message: "Private memory could not load." },
          { ...connectorAccess, id: "slow-access", durationMs: ROUTINE_STEP_SLOW_MS },
          connectorAccess,
          mailRead,
        ]}
        responseText="Hello."
        isStreaming={false}
      />,
    );
    const activity = screen.getByRole("button", { name: /Activity/ });
    if (activity.getAttribute("aria-expanded") === "false") fireEvent.click(activity);
    expect(screen.getByText("Private memory could not load.")).toBeInTheDocument();
    expect(screen.getAllByText("Connector access checked.")).toHaveLength(1);
    expect(screen.getByText("Mail read finished.")).toBeInTheDocument();
  });

  it("shows a still-running memory preparation only once it is slow", () => {
    vi.useFakeTimers();
    try {
      const preparation = {
        id: PRIVATE_MEMORY_PREPARATION_EVENT_ID,
        label: "Private memory",
        message: "Preparing your private memory.",
        status: "running" as const,
        createdAtMs: Date.now(),
      };
      render(<AgentTurnStreamPanel streamEvents={[preparation]} responseText="" isStreaming />);
      expect(screen.queryByText("Preparing your private memory.")).not.toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent("Thinking");

      act(() => { vi.advanceTimersByTime(ROUTINE_STEP_SLOW_MS); });
      expect(screen.getByText("Preparing your private memory.")).toBeInTheDocument();
      expect(screen.getByTestId("one-thinking-indicator")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows only reported Drive file counts and advances the meter from actual checks", () => {
    const first = driveBatchProgressToVisibleStreamEvent(
      { phase: "fetching", completed: 1, total: 30, failed: 0 }, "activity-1", 1_700_001,
    );
    const { rerender } = render(
      <AgentTurnStreamPanel streamEvents={[first]} responseText="" isStreaming />,
    );

    expect(screen.getByText("Checked 1 of 30 files.")).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", String(100 / 30));
    expect(screen.getByTestId("one-thinking-indicator")).toBeInTheDocument();

    const second = driveBatchProgressToVisibleStreamEvent(
      { phase: "fetching", completed: 2, total: 30, failed: 1 }, "activity-1", 1_700_002,
    );
    expect(second.id).toBe(first.id);
    rerender(<AgentTurnStreamPanel streamEvents={[second]} responseText="" isStreaming />);
    expect(screen.getByText("Checked 2 of 30 files. 1 file could not be read or processed.")).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", String(200 / 30));
    expect(screen.queryByText("Checked 1 of 30 files.")).not.toBeInTheDocument();
  });

  it("does not show a made-up percentage before the server knows the batch size", () => {
    const searching = driveBatchProgressToVisibleStreamEvent(
      { phase: "searching", completed: 0, total: 0, failed: 0 }, "activity-1", 1_700_001,
    );
    const { rerender } = render(
      <AgentTurnStreamPanel streamEvents={[searching]} responseText="" isStreaming />,
    );
    expect(screen.getByText("Finding matching Drive files.")).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();

    const finished = driveBatchProgressToVisibleStreamEvent(
      { phase: "partial", completed: 29, total: 30, failed: 1 }, "activity-1", 1_700_002,
    );
    rerender(<AgentTurnStreamPanel streamEvents={[finished]} responseText="The available notes are below." isStreaming={false} />);
    expect(screen.getByText(/Document batch finished with some files unavailable/)).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  });

  it("keeps real progress visible when owner compilation runs after the chat turn", () => {
    const searching = driveBatchProgressToVisibleStreamEvent(
      { phase: "searching", completed: 0, total: 0, failed: 0 }, "owner-compile", 1_700_001,
    );
    const { container, rerender } = render(
      <AgentTurnStreamPanel streamEvents={[searching]} responseText="Drive matches found."
        isStreaming={false} driveCompilation={{ status: "running" }} />,
    );
    expect(container.querySelector(".animate-pulse")).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();

    const fetching = driveBatchProgressToVisibleStreamEvent(
      { phase: "fetching", completed: 0, total: 0, failed: 0 }, "owner-compile", 1_700_002,
    );
    rerender(<AgentTurnStreamPanel streamEvents={[fetching]} responseText="Drive matches found."
      isStreaming={false} driveCompilation={{ status: "running" }} />);
    expect(container.querySelector(".animate-pulse")).toBeInTheDocument();

    const checked = driveBatchProgressToVisibleStreamEvent(
      { phase: "fetching", completed: 1, total: 30, failed: 0 }, "owner-compile", 1_700_003,
    );
    rerender(<AgentTurnStreamPanel streamEvents={[checked]} responseText="Drive matches found."
      isStreaming={false} driveCompilation={{ status: "running" }} />);
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", String(100 / 30));
  });

  it("offers compilation only for an owner-authorized metadata receipt", () => {
    const onCompileDriveNotes = vi.fn();
    const onDownloadDriveNotes = vi.fn();
    const experience = {
      type: "one.connector_read.v1" as const, connector: "drive" as const,
      status: "ok" as const, sourceRefs: [], metadataOnly: true, truncated: false,
      ownerCompileAvailable: true, ownerCompileQuery: "share all last 30 days standup notes",
      ownerCompileWindow: { start_date: "2026-08-27", end_date: "2026-09-25",
        timezone: "Asia/Kolkata" },
    };
    const { rerender } = render(<AgentTurnStreamPanel streamEvents={[]} responseText=""
      isStreaming={false} structuredExperience={experience}
      onCompileDriveNotes={onCompileDriveNotes} onDownloadDriveNotes={onDownloadDriveNotes} />);
    fireEvent.click(screen.getByRole("button", { name: "Compile original notes" }));
    expect(onCompileDriveNotes).toHaveBeenCalledWith(
      experience.ownerCompileQuery, experience.ownerCompileWindow,
    );
    expect(screen.queryByRole("list", { name: "Document sources" })).not.toBeInTheDocument();

    rerender(<AgentTurnStreamPanel streamEvents={[]} responseText="" isStreaming={false}
      structuredExperience={experience} onCompileDriveNotes={onCompileDriveNotes}
      onDownloadDriveNotes={onDownloadDriveNotes}
      driveCompilation={{ status: "partial", matched: 30, included: 29, failed: 1,
        sourceKey: driveOwnerCompileKey(experience.ownerCompileQuery, experience.ownerCompileWindow) }} />);
    expect(screen.getByText(/Compiled 29 of 30 matching files/)).toBeInTheDocument();
    expect(screen.getByText(/Some notes were unavailable or omitted/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Download Markdown notes" }));
    expect(onDownloadDriveNotes).toHaveBeenCalledOnce();

    rerender(<AgentTurnStreamPanel streamEvents={[]} responseText="" isStreaming={false}
      structuredExperience={{ ...experience, ownerCompileAvailable: false }}
      onCompileDriveNotes={onCompileDriveNotes} />);
    expect(screen.queryByRole("button", { name: "Compile original notes" })).not.toBeInTheDocument();

    rerender(<AgentTurnStreamPanel streamEvents={[]} responseText="" isStreaming={false}
      structuredExperience={{ ...experience, ownerCompileWindow: undefined }}
      onCompileDriveNotes={onCompileDriveNotes} />);
    expect(screen.queryByRole("button", { name: "Compile original notes" })).not.toBeInTheDocument();
  });

  it("sends each listing button's own validated query and window", () => {
    const onCompileDriveNotes = vi.fn();
    const first = {
      type: "one.connector_read.v1" as const, connector: "drive" as const,
      status: "ok" as const, sourceRefs: [], metadataOnly: true, truncated: false,
      ownerCompileAvailable: true, ownerCompileQuery: "all last 30 days standup notes",
      ownerCompileWindow: { start_date: "2026-08-27", end_date: "2026-09-25",
        timezone: "Asia/Kolkata" },
    };
    const second = {
      ...first, ownerCompileQuery: "all last 7 days planning notes",
      ownerCompileWindow: { start_date: "2026-09-19", end_date: "2026-09-25",
        timezone: "Asia/Kolkata" },
    };
    const { rerender } = render(<AgentTurnStreamPanel streamEvents={[]} responseText="" isStreaming={false}
      structuredExperiences={[{ id: "first", experience: first }, { id: "second", experience: second }]}
      onCompileDriveNotes={onCompileDriveNotes} />);
    const buttons = screen.getAllByRole("button", { name: "Compile original notes" });
    fireEvent.click(buttons[0]!);
    fireEvent.click(buttons[1]!);
    expect(onCompileDriveNotes.mock.calls).toEqual([
      [first.ownerCompileQuery, first.ownerCompileWindow],
      [second.ownerCompileQuery, second.ownerCompileWindow],
    ]);
    rerender(<AgentTurnStreamPanel streamEvents={[]} responseText="" isStreaming={false}
      structuredExperiences={[{ id: "first", experience: first }, { id: "second", experience: second }]}
      onCompileDriveNotes={onCompileDriveNotes} onDownloadDriveNotes={vi.fn()}
      driveCompilation={{ status: "ready", matched: 30, included: 30, failed: 0,
        sourceKey: driveOwnerCompileKey(first.ownerCompileQuery, first.ownerCompileWindow) }} />);
    expect(screen.getAllByRole("button", { name: "Download Markdown notes" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Compile original notes" })).toHaveLength(1);
  });

  it("never renders legacy reasoning during a turn or after the answer arrives", () => {
    const legacyProps = { thinkingText: "Private provider reasoning." };
    const { rerender } = render(
      <AgentTurnStreamPanel
        {...legacyProps}
        streamEvents={[]}
        responseText=""
        isStreaming
      />
    );

    expect(screen.queryByText(legacyProps.thinkingText)).not.toBeInTheDocument();
    expect(screen.queryByRole("log", { name: "Thinking details" })).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Thinking");
    expect(screen.queryByText("One is preparing your response.")).not.toBeInTheDocument();
    expect(screen.queryByText("Waiting for response tokens.")).not.toBeInTheDocument();

    rerender(
      <AgentTurnStreamPanel
        {...legacyProps}
        streamEvents={[]}
        responseText="The settings are ready."
        isStreaming
      />,
    );
    expect(screen.queryByRole("button", { name: /One is thinking/i })).not.toBeInTheDocument();
    expect(screen.queryByText(legacyProps.thinkingText)).not.toBeInTheDocument();
    expect(screen.getByText("The settings are ready.")).toBeInTheDocument();
  });

  it("presents consulted specialists as bounded provenance without internal ids or request text", async () => {
    render(
      <AgentTurnStreamPanel
        streamEvents={[]}
        responseText="The Finance specialist reviewed this."
        isStreaming={false}
        sources={[
          {
            agentId: "agent_kai",
            label: "Finance",
            reason: "Review the portfolio question.",
          },
          {
            agentId: "agent_kai",
            label: "Finance",
            reason: "Duplicate source.",
          },
        ]}
      />
    );

    // A finished turn keeps Activity one tap away under the persistent source count pill.
    fireEvent.click(screen.getByRole("button", { name: /Checked 1 source/i }));
    expect(screen.getByText("Finance")).toBeInTheDocument();
    expect(screen.getByText("Finance specialist consulted.")).toBeInTheDocument();
    expect(screen.queryByText("agent_kai")).not.toBeInTheDocument();
    expect(screen.queryByText("Review the portfolio question.")).not.toBeInTheDocument();
    expect(screen.queryByText("Duplicate source.")).not.toBeInTheDocument();
  });

  it("collapses finished single-domain traces cleanly without an Always expand toggle and expands flat step rows on click", () => {
    const slotsStep = {
      ...agentToolEventToVisibleStreamEvent(
        "result",
        makeToolEvent({
          callId: "cal-slots",
          actionId: null,
          label: "Google Calendar",
          execution: "server",
          message: "3 slots found.",
          raw: { protocol: "ag-ui", toolName: "calendar_free_slots" },
          adkTrace: { tool: "calendar_free_slots", provider: "calendar", status: "ok", item_count: 3 },
        }),
        10,
      ),
      durationMs: 800,
    };
    const proposeStep = {
      ...agentToolEventToVisibleStreamEvent(
        "result",
        makeToolEvent({
          callId: "cal-propose",
          actionId: null,
          label: "Google Calendar",
          execution: "server",
          message: "Ready for your confirmation.",
          raw: { protocol: "ag-ui", toolName: "propose_calendar_event" },
          adkTrace: { tool: "propose_calendar_event", provider: "calendar", status: "proposal_ready" },
        }),
        20,
      ),
      durationMs: 400,
    };

    render(
      <AgentTurnStreamPanel
        streamEvents={[slotsStep, proposeStep]}
        responseText="Prepared your 2pm event."
        isStreaming={false}
      />,
    );

    const summary = screen.getByRole("button", { name: /Checked 2 sources · 1\.2s/i });
    expect(summary).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: /Always expand/i })).not.toBeInTheDocument();

    fireEvent.click(summary);
    expect(summary).toHaveAttribute("aria-expanded", "true");
    // Single-domain finished trace renders flat 1-line steps without a redundant nested domain disclosure.
    expect(screen.queryByRole("button", { name: /Google Calendar.*2 steps/i })).not.toBeInTheDocument();
    expect(screen.getByText("Free times")).toHaveAttribute("data-adk-tool-badge", "calendar_free_slots");
    expect(screen.getByText("Calendar proposal")).toHaveAttribute("data-adk-tool-badge", "propose_calendar_event");
    expect(screen.getByText("3 slots found.")).toBeInTheDocument();
    expect(screen.getByText("0.8s")).toBeInTheDocument();
    expect(screen.getByText("0.4s")).toBeInTheDocument();
  });

  it("collapses finished connector-blocked turns cleanly until the person expands them", () => {
    const blockedStep = {
      ...agentToolEventToVisibleStreamEvent(
        "result",
        makeToolEvent({
          callId: "cal-blocked",
          actionId: null,
          label: "Google Calendar",
          execution: "blocked",
          message: "Needs Google Calendar access.",
          raw: { protocol: "ag-ui", toolName: "calendar_invitations" },
          adkTrace: { tool: "calendar_invitations", provider: "calendar", status: "blocked" },
        }),
        10,
      ),
      durationMs: 600,
    };

    render(
      <AgentTurnStreamPanel
        streamEvents={[blockedStep]}
        responseText="Connect Google Calendar to check invitations."
        isStreaming={false}
      />,
    );

    const summary = screen.getByRole("button", { name: /Checked 1 source · 0\.6s/i });
    expect(summary).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(summary);
    expect(screen.getByText("Needs Google Calendar access.")).toBeInTheDocument();
  });

  it("keeps live activity out of the default transcript and retains settled errors", () => {
    const doneStep: AgentVisibleStreamEvent = {
      id: "step-done",
      label: "Connections",
      message: "9 connections found.",
      toolBadge: "list_my_connections",
      status: "done",
      createdAtMs: 1_000,
      durationMs: 420,
    };
    const { rerender } = render(
      <AgentTurnStreamPanel
        showAgentTrace={false}
        streamEvents={[doneStep]}
        responseText="Here are your connections."
        isStreaming={false}
      />,
    );
    expect(screen.queryByRole("button", { name: /Used 1 tool|Checked 1 source/i })).not.toBeInTheDocument();
    expect(screen.getByText("Here are your connections.")).toBeInTheDocument();

    const activeStep = { ...doneStep, status: "running" as const, message: "Checking connections." };
    rerender(
      <AgentTurnStreamPanel
        showAgentTrace={false}
        streamEvents={[activeStep]}
        responseText=""
        isStreaming
        pendingPhase="working"
        pendingLabel="Checking your connections…"
      />,
    );
    const dots = screen.getByRole("status", { name: "Checking your connections…" });
    expect(dots.querySelectorAll(".one-typing-rhythm-dot")).toHaveLength(3);
    expect(screen.queryByText("Checking connections.")).not.toBeInTheDocument();

    rerender(
      <AgentTurnStreamPanel
        showAgentTrace={false}
        streamEvents={[{ ...activeStep, status: "waiting" }]}
        responseText=""
        isStreaming
        pendingPhase="reconnecting"
      />,
    );
    expect(screen.getByRole("status", { name: "Reconnecting to One" })).toBe(dots);
    expect(screen.queryByText("Checking connections.")).not.toBeInTheDocument();

    rerender(
      <AgentTurnStreamPanel
        showAgentTrace={false}
        streamEvents={[activeStep]}
        responseText="Here"
        isStreaming
      />,
    );
    expect(screen.getByText("Here")).toBeInTheDocument();
    expect(dots).not.toBeInTheDocument();
    expect(screen.queryByText("Checking connections.")).not.toBeInTheDocument();

    rerender(
      <AgentTurnStreamPanel
        showAgentTrace={false}
        streamEvents={[{ ...doneStep, status: "error", message: "Could not load connections." }]}
        responseText="Something went wrong."
        isStreaming={false}
      />,
    );
    expect(screen.getByText("Could not load connections.")).toBeInTheDocument();
  });

  it("renders validated AG-UI scope discovery as a Morphy information surface", async () => {
    render(
      <AgentTurnStreamPanel
        streamEvents={[]}
        responseText="You can review these fields before asking for access."
        isStreaming={false}
        structuredExperience={{
          type: "one.scope_discovery.v1",
          person: {
            personRef: "1234567890abcdef",
            displayName: "Alex Morgan",
            profilePath: "/people/1234567890abcdef",
            relationship: "connected",
          },
          domainFilter: "Financial",
          scopes: [
            {
              scopeRef: "scope_ref_private_123",
              label: "Employment status",
              description: "Current employment eligibility status.",
              domain: "Identity",
              sensitivity: "sensitive",
            },
            {
              scopeRef: "scope_ref_private_456",
              label: "Tax residency",
              description: null,
              domain: "Financial",
              sensitivity: "restricted",
            },
          ],
        }}
      />,
    );

    expect(
      screen.getByRole("region", { name: "Information available from Alex Morgan" }),
    ).toHaveAttribute("data-experience-type", "one.scope_discovery.v1");
    await waitFor(() => expect(mocks.getViewer).toHaveBeenCalled());
    await act(async () => {
      screen.getByRole("button", { name: "Open Identity" }).click();
    });
    expect(await screen.findByRole("button", { name: "Employment status" })).toBeInTheDocument();
    await act(async () => {
      screen.getByTestId("scope-discovery-scopes-back").click();
    });
    await act(async () => {
      screen.getByRole("button", { name: "Open Financial" }).click();
    });
    expect(await screen.findByRole("button", { name: "Tax residency" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Tax residency" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View profile" })).toHaveAttribute(
      "href",
      "/people/1234567890abcdef",
    );
    expect(screen.queryByText("scope_ref_private_123")).not.toBeInTheDocument();
    expect(
      screen.queryByText("You can review these fields before asking for access."),
    ).toBeInTheDocument();
  });

  it("shows safe discovery descriptors while current authority is refreshing", async () => {
    mocks.getViewer.mockReturnValue(new Promise(() => undefined));

    render(
      <AgentTurnStreamPanel
        streamEvents={[]}
        responseText="I found information you can review."
        isStreaming={false}
        structuredExperience={{
          type: "one.scope_discovery.v1",
          person: {
            personRef: "1234567890abcdef",
            displayName: "Alex Morgan",
            profilePath: "/people/1234567890abcdef",
            relationship: "connected",
          },
          domainFilter: "Professional",
          scopes: [
            {
              scopeRef: "scope_ref_private_789",
              label: "Employment status",
              description: "Current employment eligibility status.",
              domain: "Professional",
              sensitivity: "standard",
            },
          ],
        }}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Open Professional" }));
    expect(screen.getByText("Employment status")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Review request/ })).toBeDisabled();
    expect(screen.getByText("Checking what is currently available to request.")).toBeInTheDocument();
  });

  it("keeps supplementary notes alongside multiple distinct cards", () => {
    render(
      <AgentTurnStreamPanel
        streamEvents={[]}
        responseText="A short clarification."
        isStreaming={false}
        structuredExperiences={[
          {
            id: "activity-1",
            experience: {
              type: "one.scope_discovery.v1",
              person: {
                displayName: "Alex Morgan",
                profilePath: "/people/1234567890abcdef",
                relationship: "connected",
              },
              domainFilter: null,
              scopes: [],
              presentation: "primary_card",
            },
          },
          {
            id: "activity-2",
            experience: {
              type: "one.scope_discovery.v1",
              person: {
                displayName: "Alex Morgan",
                profilePath: "/people/1234567890abcdef",
                relationship: "connected",
              },
              domainFilter: "Professional",
              scopes: [],
              presentation: "supplementary_note",
            },
          },
        ]}
      />,
    );

    expect(screen.getAllByRole("region", { name: "Information available from Alex Morgan" })).toHaveLength(2);
    expect(screen.getByText("A short clarification.")).toBeInTheDocument();
  });

  it("shows a connector step by the owner's name with its review tag, never a success mark on failure", () => {
    const read = agentToolEventToVisibleStreamEvent("result", makeToolEvent({
      callId: "mcp-read", actionId: null, label: "Microsoft Learn", execution: "server",
      message: "Connector call finished.", tag: "Read",
    }), 1);
    const review = agentToolEventToVisibleStreamEvent("result", makeToolEvent({
      callId: "mcp-review", actionId: null, label: "Hussh Wiki", execution: "server",
      status: "waiting", message: "Waiting for your review.", tag: "Needs review",
    }), 2);
    const failed = agentToolEventToVisibleStreamEvent("result", makeToolEvent({
      callId: "mcp-failed", actionId: null, label: "DeepWiki", execution: "blocked",
      message: "Connector call needs attention.",
    }), 3);
    expect(read).toMatchObject({ status: "done", tag: "Read" });
    expect(review).toMatchObject({ status: "waiting", tag: "Needs review" });
    expect(failed.status).toBe("blocked");
    expect(failed.tag).toBeUndefined();
    const { container } = render(<AgentTurnStreamPanel streamEvents={[read, review, failed]}
      responseText="" isStreaming={false} />);
    const activity = screen.getByRole("button", { name: /One activity|Activity/ });
    if (activity.getAttribute("aria-expanded") === "false") fireEvent.click(activity);
    expect(screen.getByText("Microsoft Learn")).toBeInTheDocument();
    expect(screen.getByText("Read")).toBeInTheDocument();
    expect(screen.getByText("Needs review")).toBeInTheDocument();
    const failedRow = screen.getByText("DeepWiki").closest("li");
    expect(failedRow?.querySelector(".text-destructive")).not.toBeNull();
    expect(failedRow?.querySelector(".text-emerald-600")).toBeNull();
    const reviewRow = screen.getByText("Hussh Wiki").closest("li");
    expect(reviewRow?.querySelector(".text-emerald-600")).toBeNull();
    expect(container.querySelector('[data-status="waiting"]')).not.toBeNull();
  });

  it("labels Google connector steps with their official mark, and nothing for private connectors", () => {
    const calendar = agentToolEventToVisibleStreamEvent("result", makeToolEvent({
      callId: "calendar-read", actionId: null, label: "Connected app read", execution: "server",
      message: "Connector access checked.", raw: { protocol: "ag-ui", toolName: "read_workspace_tool", provider: "calendar" },
    }), 1);
    const mail = agentToolEventToVisibleStreamEvent("result", makeToolEvent({
      callId: "mail-read", actionId: null, label: "Gmail", execution: "server",
      message: "Mail read finished.", raw: { protocol: "ag-ui", toolName: "ask_email_agent" },
    }), 2);
    const custom = agentToolEventToVisibleStreamEvent("result", makeToolEvent({
      callId: "mcp-read", actionId: null, label: "Microsoft Learn", execution: "server",
      message: "Connector call finished.", tag: "Read", raw: { protocol: "ag-ui", toolName: `mcp_${"a".repeat(40)}` },
    }), 3);
    const spoofed = agentToolEventToVisibleStreamEvent("result", makeToolEvent({
      callId: "spoof", actionId: null, label: "Connector access", execution: "server",
      message: "Connector access checked.", raw: { protocol: "ag-ui", toolName: "discover_workspace_tools", provider: "https://evil.test/logo" },
    }), 4);
    expect(calendar.brand).toBe("calendar");
    expect(mail.brand).toBe("gmail");
    expect(custom.brand).toBeUndefined();
    expect(spoofed.brand).toBeUndefined();
    render(<AgentTurnStreamPanel streamEvents={[calendar, mail, custom]} responseText="" isStreaming={false} />);
    const activity = screen.getByRole("button", { name: /One activity|Activity/ });
    if (activity.getAttribute("aria-expanded") === "false") fireEvent.click(activity);
    const calendarRow = screen.getByText("Connected app read").closest("li");
    expect(calendarRow?.querySelector('img[data-connector-brand="calendar"]')).toHaveAttribute("src", "/icons/connectors/calendar.svg");
    expect(screen.getByText("Microsoft Learn").closest("li")?.querySelector("img")).toBeNull();
    expect(screen.getByText("Read")).toBeInTheDocument();
  });

  it("keeps current Drive reads and non-provider actions identifiable without inventing logos", () => {
    const events = [
      ["read_selected_drive_search_result", "Selected file"],
      ["propose_drive_bulk_share", "Review sharing"],
      ["ask_memory_agent", "Your memory"],
      ["inspect_private_connectors", "Connectors"],
    ].map(([toolName, label], index) => agentToolEventToVisibleStreamEvent("result", makeToolEvent({
      callId: `mark-${index}`, actionId: null, label, execution: "server",
      raw: { protocol: "ag-ui", toolName },
    }), index));
    render(<AgentTurnStreamPanel streamEvents={events} responseText="" isStreaming={false} />);
    const activity = screen.getByRole("button", { name: /One activity|Activity/ });
    if (activity.getAttribute("aria-expanded") === "false") fireEvent.click(activity);
    for (const label of ["Selected file", "Review sharing"])
      expect(screen.getByText(label).closest("li")?.querySelector('[data-connector-brand="drive"]')).not.toBeNull();
    expect(screen.getByText("Your memory").closest("li")?.querySelector('[data-agent-activity-icon="memory"]')).not.toBeNull();
    expect(screen.getByText("Connectors").closest("li")?.querySelector('[data-agent-activity-icon="connectors"]')).not.toBeNull();
  });

  it("renders rich live Mail source rows with 1-tap Read thread and Reply actions", () => {
    const onMailQuickAction = vi.fn();
    render(
      <AgentTurnStreamPanel
        streamEvents={[
          agentToolEventToVisibleStreamEvent("result", makeToolEvent({
            callId: "gmail-search-1",
            actionId: null,
            label: "Gmail",
            execution: "server",
            message: "Mail search finished.",
            raw: { protocol: "ag-ui", toolName: "gmail_search_mail" },
          }), 1),
        ]}
        responseText="Found your email from Ravi."
        isStreaming={false}
        onMailQuickAction={onMailQuickAction}
        structuredExperience={{
          type: "one.connector_read.v1",
          connector: "mail",
          status: "ok",
          sourceRefs: ["mail:1"],
          truncated: false,
          metadataOnly: false,
          liveSources: [
            {
              ordinal: 1,
              sourceRef: "mail:1",
              sender: "Ravi Gupta",
              subject: "Term sheet notes",
              receivedAt: "2026-10-09T08:30:00Z",
              unread: true,
              hasBody: true,
              attachments: ["TermSheet.pdf"],
            },
          ],
        }}
      />,
    );

    expect(screen.getByText("Ravi Gupta")).toBeInTheDocument();
    expect(screen.getByText("Term sheet notes")).toBeInTheDocument();
    expect(screen.getByText(/1 attachment: TermSheet\.pdf/)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("mail-source-read-1"));
    expect(onMailQuickAction).toHaveBeenCalledWith("Read email #1 in full.");

    fireEvent.click(screen.getByTestId("mail-source-reply-1"));
    expect(onMailQuickAction).toHaveBeenCalledWith("Draft a reply to email #1.");
  });
});
