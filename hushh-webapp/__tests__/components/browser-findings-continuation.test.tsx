import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  AgentConnectorContinuationContext,
  type AgentConnectorContinuationHandler,
} from "@/components/agent/connector-read-receipt";
import { useBrowserFindingsContinuation } from "@/components/computer-use/use-browser-findings-continuation";
import type { ComputerUseBinding } from "@/lib/computer-use/contracts";
import type { DiscoveredBrowserTask } from "@/lib/services/computer-use-client";

function row(taskId: string, patch: Partial<DiscoveredBrowserTask> = {}): DiscoveredBrowserTask {
  return {
    binding: { taskId } as ComputerUseBinding,
    phase: "completed",
    current: true,
    conversationId: "conv-a",
    findingsPending: true,
    ...patch,
  };
}

function setup(rows: DiscoveredBrowserTask[], handler: AgentConnectorContinuationHandler | null) {
  const refresh = vi.fn();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <AgentConnectorContinuationContext.Provider value={handler}>{children}</AgentConnectorContinuationContext.Provider>
  );
  const view = renderHook(
    ({ list }) => useBrowserFindingsContinuation(list, "conv-a", refresh),
    { wrapper, initialProps: { list: rows } },
  );
  return { refresh, view };
}

describe("browser findings continuation", () => {
  it("asks One for a finished task's result once, as a hidden typed browser turn", () => {
    const handler = { continueAfterConnectorSync: vi.fn() };
    const { view } = setup([row("t1"), row("t2")], handler);
    expect(handler.continueAfterConnectorSync).toHaveBeenCalledOnce();
    const [spec] = handler.continueAfterConnectorSync.mock.calls[0];
    expect(spec).toMatchObject({ provider: "browser", hidden: true });
    expect(spec.prompt).toMatch(/source links/);
    view.rerender({ list: [row("t1"), row("t2")] });
    expect(handler.continueAfterConnectorSync).toHaveBeenCalledOnce();
  });

  it("never fires while a reply streams, for another conversation, or once delivered", () => {
    const handler = { continueAfterConnectorSync: vi.fn() };
    setup([row("t1")], null);
    setup([row("t2", { conversationId: "conv-b" })], handler);
    setup([row("t3", { findingsPending: false })], handler);
    setup([row("t4", { current: false })], handler);
    expect(handler.continueAfterConnectorSync).not.toHaveBeenCalled();
  });

  it("re-reads the task list when a task finishes so pending reflects what One already said", () => {
    const handler = { continueAfterConnectorSync: vi.fn() };
    const { refresh, view } = setup([row("t1", { phase: "running", findingsPending: false })], handler);
    expect(refresh).not.toHaveBeenCalled();
    view.rerender({ list: [row("t1", { findingsPending: false })] });
    expect(refresh).toHaveBeenCalledOnce();
  });
});
