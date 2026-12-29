import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cacheStore = vi.hoisted(() => new Map<string, unknown>());

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: { uid: "owner-1", getIdToken: vi.fn(async () => "tok") },
    userId: "owner-1",
    loading: false,
  }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    isVaultUnlocked: true,
    vaultKey: "test-vault-key",
    vaultOwnerToken: "test-owner-token",
  }),
}));

vi.mock("@/lib/services/secure-durable-resource-service", () => ({
  subscribeDurableOwnerReset: () => () => undefined,
  SecureDurableResourceService: {
    version: vi.fn(async () => ({ generation: 1 })),
  },
}));

vi.mock("@/lib/services/secure-resource-cache-service", () => ({
  SecureResourceCacheService: {
    writeRequired: vi.fn(async ({ resourceKey, value }: { resourceKey: string; value: unknown }) => {
      cacheStore.set(resourceKey, structuredClone(value));
    }),
    read: vi.fn(async ({ resourceKey }: { resourceKey: string }) => {
      return cacheStore.has(resourceKey) ? structuredClone(cacheStore.get(resourceKey)) : null;
    }),
    listResourceKeys: vi.fn(async (_userId: string, prefix: string) => {
      return [...cacheStore.keys()].filter((key) => key.startsWith(prefix));
    }),
    invalidateResource: vi.fn(async (_userId: string, resourceKey: string) => {
      cacheStore.delete(resourceKey);
    }),
  },
}));

vi.mock("@/lib/capacitor/native-drawers", () => ({
  nativeDrawersPlatformEligible: () => false,
}));

vi.mock("@/lib/capacitor/native-interface-revision", () => ({
  interfacePresentationSnapshot: () => 0,
  useInterfaceRevision: () => 0,
}));

vi.mock("@/lib/agent/use-one-display-name", () => ({
  useOneDisplayName: () => "KT",
}));

vi.mock("@/components/dashboard/one-agent-presence", () => ({
  OneAgentPresenceForOwner: () => <span>Ready</span>,
}));

vi.mock("@/components/profile/live-mirror-preview", () => ({
  LiveMirrorPreview: () => <div>Profile</div>,
}));

vi.mock("@/components/agent/one-todo-preview", () => ({
  OneTodoPreview: () => <div>Tasks</div>,
}));

import {
  ACTION_LOG_CHUNK_SIZE,
  attachAgentActionLogStore,
  clearAgentActionLog,
  flushAgentActionLogForTests,
  loadNextAgentActionLogPage,
  peekAgentActionRuns,
  recordAgentActionRun,
  sanitizeActionLogText,
} from "@/lib/agent/agent-action-log-store";
import {
  AgentTurnStreamPanel,
  agentToolEventToVisibleStreamEvent,
} from "@/components/agent/agent-turn-stream-panel";
import { groupStreamProgressItems } from "@/components/app-ui/stream-progress-panel";
import { OneAgentProfileSheet } from "@/components/agent/one-agent-profile-sheet";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { SecureResourceCacheService } from "@/lib/services/secure-resource-cache-service";

describe("Antigravity Chat Harness & Encrypted Run-Tree Action Log", () => {
  beforeEach(() => {
    cacheStore.clear();
    clearAgentActionLog();
    vi.clearAllMocks();
    publishValidatedAuthSessionOwner("owner-1");
  });

  afterEach(() => {
    clearAgentActionLog();
    publishValidatedAuthSessionOwner(null);
  });

  it("sanitizes secrets, emails, and URL query strings out of action log records", () => {
    const cleaned = sanitizeActionLogText(
      "Checked https://mail.google.com/mail/u/0?token=secret123#inbox for ankit@example.com Bearer abc.def.ghi",
      120,
    );
    expect(cleaned).not.toContain("secret123");
    expect(cleaned).not.toContain("ankit@example.com");
    expect(cleaned).not.toContain("Bearer");
    expect(cleaned).toContain("https://mail.google.com/mail/u/0");
    expect(cleaned).toContain("[email]");
    expect(cleaned).toContain("[redacted]");
  });

  it("groups multi-step Gmail and Calendar ADK chains into ordered phases with collapsible substeps", () => {
    const steps = [
      {
        ...agentToolEventToVisibleStreamEvent(
          "result",
          {
            callId: "g1",
            actionId: null,
            label: "Gmail",
            execution: "server",
            message: "Searched October 2026 Hushh receipts (8 threads).",
            raw: { toolName: "gmail_search_mail" },
            adkTrace: { tool: "gmail_search_mail", provider: "gmail", status: "ok", item_count: 8 },
          },
          1000,
        ),
        durationMs: 400,
      },
      {
        ...agentToolEventToVisibleStreamEvent(
          "result",
          {
            callId: "g2",
            actionId: null,
            label: "Gmail",
            execution: "server",
            message: "Read refund thread for October 29.",
            raw: { toolName: "gmail_read_thread" },
            adkTrace: { tool: "gmail_read_thread", provider: "gmail", status: "ok" },
          },
          1500,
        ),
        durationMs: 300,
      },
      {
        ...agentToolEventToVisibleStreamEvent(
          "result",
          {
            callId: "g3",
            actionId: null,
            label: "Gmail",
            execution: "server",
            message: "Read Agreement.pdf attachment.",
            raw: { toolName: "gmail_read_attachment" },
            adkTrace: { tool: "gmail_read_attachment", provider: "gmail", status: "ok" },
          },
          2000,
        ),
        durationMs: 500,
      },
      {
        ...agentToolEventToVisibleStreamEvent(
          "result",
          {
            callId: "c1",
            actionId: null,
            label: "Google Calendar",
            execution: "server",
            message: "Checked recurring series occurrences.",
            raw: { toolName: "calendar_events" },
            adkTrace: { tool: "calendar_events", provider: "calendar", status: "ok" },
          },
          2600,
        ),
        durationMs: 350,
      },
      {
        ...agentToolEventToVisibleStreamEvent(
          "result",
          {
            callId: "c2",
            actionId: null,
            label: "Google Calendar",
            execution: "server",
            message: "Inspected event notes and recording links.",
            raw: { toolName: "calendar_event_detail" },
            adkTrace: { tool: "calendar_event_detail", provider: "calendar", status: "ok" },
          },
          3000,
        ),
        durationMs: 250,
      },
    ];

    const groups = groupStreamProgressItems(
      steps.map((s) => ({
        id: s.id,
        label: s.label,
        message: s.message,
        status: s.status,
        toolBadge: s.toolBadge,
        durationMs: s.durationMs,
      })),
    );
    expect(groups).toHaveLength(2);
    expect(groups[0]?.label).toBe("Gmail");
    expect(groups[0]?.items).toHaveLength(3);
    expect(groups[1]?.label).toBe("Google Calendar");
    expect(groups[1]?.items).toHaveLength(2);

    render(
      <AgentTurnStreamPanel
        streamEvents={steps}
        responseText="Reconciled 8 receipts and 2 calendar events."
        isStreaming={false}
      />,
    );

    const summary = screen.getByRole("button", { name: /Checked 5 sources · 1\.8s · Gmail, Google Calendar/i });
    expect(summary).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(summary);

    const gmailPhase = screen.getByRole("button", { name: /Gmail.*3 steps/i });
    const calPhase = screen.getByRole("button", { name: /Google Calendar.*2 steps/i });
    expect(gmailPhase).toHaveAttribute("aria-expanded", "true");
    expect(calPhase).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Mail attachment")).toHaveAttribute("data-adk-tool-badge", "gmail_read_attachment");
    expect(screen.getByText("Event details")).toHaveAttribute("data-adk-tool-badge", "calendar_event_detail");

    // Collapsing one phase hides its substeps while keeping the other phase intact.
    fireEvent.click(gmailPhase);
    expect(gmailPhase).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Mail attachment")).not.toBeInTheDocument();
    expect(screen.getByText("Event details")).toHaveAttribute("data-adk-tool-badge", "calendar_event_detail");
  });

  it("persists encrypted run trees, lazy-loads 20-item pages, and expands substeps in Action logs", async () => {
    // Session 1: record 25 distinct multi-step runs (> 1 chunk of 20) and flush to encrypted storage.
    const detach1 = attachAgentActionLogStore({ userId: "owner-1", vaultKey: "test-vault-key" });
    const baseTime = Date.now() - 60_000;
    for (let i = 1; i <= 25; i += 1) {
      recordAgentActionRun({
        id: `turn:msg-${i}`,
        category: "chat",
        title: `Gmail & Calendar · Run ${i}`,
        subtitle: `Completed step chain ${i}`,
        icon: "connectors",
        status: "done",
        startedAtMs: baseTime + i * 1000,
        updatedAtMs: baseTime + i * 1000 + 500,
        durationMs: 500,
        substeps: [
          {
            id: `sub-${i}-a`,
            label: "Gmail",
            summary: `Searched mailbox batch ${i}`,
            toolBadge: "gmail_search_mail",
            icon: "connectors",
            status: "done",
            durationMs: 250,
            atMs: baseTime + i * 1000,
          },
          {
            id: `sub-${i}-b`,
            label: "Google Calendar",
            summary: `Verified event ${i}`,
            toolBadge: "calendar_event_detail",
            icon: "connectors",
            status: "done",
            durationMs: 250,
            atMs: baseTime + i * 1000 + 250,
          },
        ],
      });
    }
    await flushAgentActionLogForTests();
    detach1();
    expect(peekAgentActionRuns("owner-1").runs).toHaveLength(0);

    // Session 2 (reload): attach indexes chunk keys only, zero upfront decryption.
    const readSpy = vi.mocked(SecureResourceCacheService.read);
    readSpy.mockClear();
    const detach2 = attachAgentActionLogStore({ userId: "owner-1", vaultKey: "test-vault-key" });
    expect(readSpy).not.toHaveBeenCalled();

    // Render Activity drawer -> lazily loads first 20 runs and exposes Load earlier activity sentinel.
    render(<OneAgentProfileSheet open onOpenChange={() => undefined} />);
    await waitFor(() => {
      expect(screen.getByTestId("action-log-run-turn:msg-25")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("action-log-run-turn:msg-1")).not.toBeInTheDocument();
    expect(screen.getByTestId("action-log-lazy-sentinel")).toBeInTheDocument();

    // Expanding Run 25 reveals its nested ADK substeps.
    const run25Button = screen.getByRole("button", { name: /Gmail & Calendar · Run 25/i });
    expect(run25Button).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(run25Button);
    expect(screen.getByTestId("action-log-substeps-turn:msg-25")).toBeVisible();
    expect(screen.getByText("Mail search")).toHaveAttribute("data-adk-tool-badge", "gmail_search_mail");
    expect(screen.getByText("Event details")).toHaveAttribute("data-adk-tool-badge", "calendar_event_detail");

    // Clicking Load earlier activity lazily decrypts the remaining encrypted chunk.
    fireEvent.click(screen.getByRole("button", { name: "Load earlier activity" }));
    await waitFor(() => {
      expect(screen.getByTestId("action-log-run-turn:msg-1")).toBeInTheDocument();
    });

    // Direct API pagination check confirms all 25 hydrated cleanly and RAM clears on detach.
    const pageResult = await loadNextAgentActionLogPage("owner-1", ACTION_LOG_CHUNK_SIZE);
    expect(pageResult.hasMore).toBe(false);
    expect(peekAgentActionRuns("owner-1").runs).toHaveLength(25);
    detach2();
    expect(peekAgentActionRuns("owner-1").runs).toHaveLength(0);
  });
});
