// SPDX-License-Identifier: Apache-2.0

import React, { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const reloadWindowMock = vi.fn();

vi.mock("@/lib/utils/browser-navigation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils/browser-navigation")>();
  return {
    ...actual,
    reloadWindow: () => reloadWindowMock(),
  };
});

import GlobalError from "@/app/global-error";
import { storedMessagesToAgentMessages as transformStoredMessages } from "@/components/agent/workspace/agent-message-transforms";
import { storedMessagesToAgentMessages as projectStoredMessages } from "@/components/agent/agent-chat-history-projection";
import { normalizeTitle, isPinnedOneStreamConversation } from "@/components/agent/agent-history-sidebar";
import {
  clearAgentChatHistoryCache,
  peekAgentChatHistoryCache,
  upsertAgentChatHistoryConversation,
} from "@/lib/agent/agent-chat-history-cache";
import {
  computeChatTimeSeparators,
  parseChatTimestamp,
  safeIsoTimestamp,
} from "@/lib/agent/chat-time-separators";
import type { AgentChatMessage } from "@/lib/services/agent-chat-client";

describe("Private Pod chat history and chunk-skew crash resilience", () => {
  beforeEach(() => {
    reloadWindowMock.mockReset();
    window.sessionStorage.clear();
    clearAgentChatHistoryCache(undefined, { includeDevice: true });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("survives malformed Private Pod message content, non-array structured experiences, null titles, nanosecond timestamps, and out-of-range epochs", () => {
    const malformedMessages: AgentChatMessage[] = [
      {
        id: "msg-null-user",
        conversation_id: "conv-pod-1",
        role: "user",
        status: "complete",
        content: null as never,
        created_at: 1.79e18 as unknown as string,
        completed_at: null,
        metadata: {
          kind: "selection",
          display: 42 as never,
          structuredExperiences: { corrupted: true } as never,
        },
      },
      {
        id: "msg-valid-assistant",
        conversation_id: "conv-pod-1",
        role: "assistant",
        status: "complete",
        content: "Here is your restored conversation summary.",
        created_at: 1.79e15 as unknown as string,
        completed_at: null,
      },
    ];

    const transformed = transformStoredMessages(malformedMessages);
    const projected = projectStoredMessages(malformedMessages);

    expect(transformed).toHaveLength(2);
    expect(projected).toHaveLength(2);
    expect(transformed[0]?.text).toBe("");
    expect(projected[0]?.text).toBe("");
    expect(transformed[1]?.text).toBe("Here is your restored conversation summary.");

    // Nanoseconds (1.79e18) and microseconds (1.79e15) normalize to valid epoch ms (~2026)
    const nsDate = parseChatTimestamp(1.79e18);
    const usDate = parseChatTimestamp(1.79e15);
    expect(nsDate).not.toBeNull();
    expect(nsDate!.getUTCFullYear()).toBeGreaterThanOrEqual(2026);
    expect(usDate).not.toBeNull();
    expect(usDate!.getUTCFullYear()).toBeGreaterThanOrEqual(2026);

    // Out-of-range Date values (atMs: 9e18 > 8.64e15) must never throw RangeError: Invalid time value
    expect(parseChatTimestamp(9e21)).toBeNull();
    expect(safeIsoTimestamp(9e18)).toBeUndefined();
    const separators = computeChatTimeSeparators([
      { id: "bad-epoch", atMs: 9e18 },
      { id: "good-epoch", atMs: 1_790_000_000_000 },
    ]);
    expect(separators.has("bad-epoch")).toBe(false);
    expect(separators.has("good-epoch")).toBe(true);

    // Null/undefined conversation titles and cache message contents must not throw
    expect(normalizeTitle(undefined as never)).toBe("");
    expect(normalizeTitle(null as never)).toBe("");
    expect(isPinnedOneStreamConversation({ title: undefined as never })).toBe(false);

    expect(() =>
      upsertAgentChatHistoryConversation({
        userId: "owner-crash-test",
        conversationId: "conv-pod-1",
        messages: malformedMessages,
        title: undefined,
      }),
    ).not.toThrow();

    const cached = peekAgentChatHistoryCache("owner-crash-test");
    expect(cached?.conversations[0]?.title).toBe("Conversation");
  });

  it("isolates a throwing transcript row or structured card without taking down sibling messages", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const {
      ChatTranscriptRowErrorBoundary,
      StructuredExperienceErrorBoundary,
    } = await import("@/components/agent/chat-render-error-boundary");

    function FlakyRow({ shouldThrow }: { shouldThrow: boolean }) {
      if (shouldThrow) {
        throw new TypeError("Corrupted historical card payload");
      }
      return <div data-testid="recovered-row">Recovered transcript row</div>;
    }

    function Harness() {
      const [broken, setBroken] = useState(true);
      return (
        <div>
          <div data-testid="healthy-sibling">Healthy message above</div>
          <ChatTranscriptRowErrorBoundary resetKey="msg-flaky">
            <FlakyRow shouldThrow={broken} />
          </ChatTranscriptRowErrorBoundary>
          <div data-testid="assistant-prose">
            <p>Assistant prose remains readable.</p>
            <StructuredExperienceErrorBoundary experienceType="one.open_ended_ask.v1">
              <FlakyRow shouldThrow={broken} />
            </StructuredExperienceErrorBoundary>
          </div>
          <button
            type="button"
            data-testid="fix-payload"
            onClick={() => setBroken(false)}
          >
            Fix payload
          </button>
        </div>
      );
    }

    render(<Harness />);

    expect(screen.getByTestId("healthy-sibling")).toBeTruthy();
    expect(screen.getByText("Assistant prose remains readable.")).toBeTruthy();
    expect(
      screen.getByText("An earlier item in this conversation couldn't be displayed."),
    ).toBeTruthy();
    expect(
      screen.getByText("This interactive card couldn't be displayed."),
    ).toBeTruthy();

    fireEvent.click(screen.getByTestId("fix-payload"));
    const retryButtons = screen.getAllByRole("button", { name: "Retry" });
    for (const button of retryButtons) {
      fireEvent.click(button);
    }

    expect(screen.getAllByTestId("recovered-row")).toHaveLength(2);
    consoleSpy.mockRestore();
  });

  it("performs a one-shot reload on ChunkLoadError across route and global error boundaries without infinite-looping", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { isChunkLoadError, tryOneShotChunkReload } = await import(
      "@/lib/errors/chunk-load-recovery"
    );
    const { default: RouteError } = await import("@/app/error");

    const chunkErr = Object.assign(
      new Error("Loading chunk 4821 failed. (error: https://dev.one.hussh.ai/_next/static/chunks/4821.js)"),
      { name: "ChunkLoadError" },
    );
    const viteDynamicImportErr = new TypeError(
      "Failed to fetch dynamically imported module: https://dev.one.hussh.ai/_next/static/chunks/pod.js",
    );

    expect(isChunkLoadError(chunkErr)).toBe(true);
    expect(isChunkLoadError(viteDynamicImportErr)).toBe(true);
    expect(isChunkLoadError(new Error("Vault locked"))).toBe(false);

    // Direct helper enforces 30s cooldown per scope + pathname
    expect(tryOneShotChunkReload("unit-scope")).toBe(true);
    expect(reloadWindowMock).toHaveBeenCalledTimes(1);
    expect(tryOneShotChunkReload("unit-scope")).toBe(false);
    expect(reloadWindowMock).toHaveBeenCalledTimes(1);

    // Route error boundary auto-reloads once for ChunkLoadError and never loops
    const resetRoute = vi.fn();
    const { unmount } = render(<RouteError error={chunkErr} reset={resetRoute} />);
    expect(reloadWindowMock).toHaveBeenCalledTimes(2);
    unmount();

    render(<RouteError error={chunkErr} reset={resetRoute} />);
    expect(reloadWindowMock).toHaveBeenCalledTimes(2);
    cleanup();

    // GlobalError escalates second manual Retry click to full window reload for non-chunk errors
    const resetGlobal = vi.fn();
    const runtimeErr = new Error("Unexpected render state");
    render(<GlobalError error={runtimeErr} reset={resetGlobal} />);

    const retryBtn = screen.getByRole("button", { name: "Retry" });
    fireEvent.click(retryBtn);
    expect(resetGlobal).toHaveBeenCalledTimes(1);
    expect(reloadWindowMock).toHaveBeenCalledTimes(2);

    fireEvent.click(retryBtn);
    expect(reloadWindowMock).toHaveBeenCalledTimes(3);
    consoleSpy.mockRestore();
  });

  it("never enters a Maximum update depth exceeded loop when A2uiSurfaceView renders under useActiveA2uiMorphySummary with inline callbacks", async () => {
    const { A2uiSurfaceView } = await import("@/components/a2ui/a2ui-surface-view");
    const { useActiveA2uiMorphySummary } = await import("@/lib/a2ui/active-bridge-registry");
    const { ONE_A2UI_CATALOG, applyA2uiMessage } = await import("@/lib/a2ui/surface-store");

    const map = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "incoming_test_req",
        catalogId: ONE_A2UI_CATALOG,
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title: "Request from Advisor",
            capabilityAccent: "consent",
            children: ["actions"],
          },
          {
            id: "actions",
            component: "ActionRow",
            align: "end",
            actions: [
              {
                label: "Check with One",
                intent: "check_fulfillment_with_one",
                variant: "primary",
                semanticRole: "action",
                density: "default",
              },
            ],
          },
        ],
        dataModel: { requestId: "req-1" },
      },
    });
    const entry = map.entries().next().value!;
    const onRenderEffect = vi.fn();
    const actionIntents: string[] = [];

    function RuntimeSubscribedParent() {
      const summary = useActiveA2uiMorphySummary();
      const [counter, setCounter] = useState(0);
      React.useEffect(() => {
        onRenderEffect();
      });
      return (
        <div>
          <span data-testid="active-surface-count">
            {summary?.surface_ids.length ?? 0}:{counter}
          </span>
          <A2uiSurfaceView
            surfaceId={entry[0]}
            surface={entry[1]}
            onSurfaceAction={(_sid, intent) => {
              actionIntents.push(`${intent}:${counter}`);
              setCounter((value) => value + 1);
            }}
          />
        </div>
      );
    }

    render(<RuntimeSubscribedParent />);
    expect(screen.getByTestId("active-surface-count").textContent).toBe("1:0");
    expect(onRenderEffect.mock.calls.length).toBeLessThan(6);

    fireEvent.click(screen.getByRole("button", { name: "Check with One" }));
    expect(actionIntents).toEqual(["check_fulfillment_with_one:0"]);
    expect(screen.getByTestId("active-surface-count").textContent).toBe("1:1");
  });

  it("isolates auxiliary chat panels and guards malformed outgoing consent cards, CSS chunk errors, and React error codes", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { ChatAuxiliarySectionErrorBoundary } = await import(
      "@/components/agent/chat-render-error-boundary"
    );
    const { collectOutgoingRequestCards, foldSubmittedRequestReceipts } = await import(
      "@/lib/agent/consent-continuation"
    );
    const { isChunkLoadError, safeReactErrorCode } = await import(
      "@/lib/errors/chunk-load-recovery"
    );
    const { default: RouteError } = await import("@/app/error");

    function ThrowingAuxPanel() {
      throw new Error("Auxiliary inbox widget failed");
    }

    render(
      <div>
        <ChatAuxiliarySectionErrorBoundary section="open-ended-arrival" resetKey="u1">
          <ThrowingAuxPanel />
        </ChatAuxiliarySectionErrorBoundary>
        <div data-testid="chat-composer-alive">Message One</div>
      </div>,
    );
    expect(screen.getByTestId("chat-composer-alive")).toBeTruthy();

    expect(
      collectOutgoingRequestCards([
        {
          id: "msg-1",
          role: "assistant",
          text: "",
          structuredExperiences: [
            {
              experience: {
                type: "one.information_request_review.v1",
                direction: "outgoing",
                phase: "submitted",
                bundleId: "bundle-abc",
                subjectRef: "person-1",
                personName: "Alex",
                fields: undefined as never,
              } as never,
            },
          ],
        },
      ]),
    ).toEqual([
      {
        messageId: "msg-1",
        bundleId: "bundle-abc",
        subjectRef: "person-1",
        personName: "Alex",
        labels: [],
      },
    ]);

    expect(() =>
      foldSubmittedRequestReceipts([
        {
          id: "msg-receipt",
          role: "assistant",
          text: null as never,
          structuredExperiences: [],
        },
      ]),
    ).not.toThrow();

    expect(
      isChunkLoadError(new Error("Loading CSS chunk 912 failed.")),
    ).toBe(true);
    expect(
      isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'call')")),
    ).toBe(true);
    expect(
      safeReactErrorCode(new Error("Minified React error #185; visit https://react.dev/errors/185")),
    ).toBe("react-185");

    const resetSpy = vi.fn();
    render(
      <RouteError
        error={new Error("Minified React error #185; visit https://react.dev/errors/185")}
        reset={resetSpy}
      />,
    );
    const mainEl = document.querySelector("[data-route-error]");
    expect(mainEl?.getAttribute("data-route-error-code")).toBe("react-185");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(resetSpy).toHaveBeenCalledTimes(1);
    });

    consoleSpy.mockRestore();
  });
});
