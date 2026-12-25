// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: null, loading: false }),
}));

vi.mock("@/lib/profile/gmail-connector-store", () => ({
  useGmailConnectorStatus: () => ({ status: null, loading: false, refresh: vi.fn() }),
}));

vi.mock("@/lib/calendar/use-calendar-connection-status", () => ({
  useCalendarConnectionStatus: () => ({ status: null, loading: false, refresh: vi.fn() }),
}));

import {
  AgentConnectorConnectingContext,
  WorkspaceConnectorSetupCard,
} from "@/components/agent/connector-read-receipt";
import { WORKSPACE_CONNECTOR_SETUP_EXPERIENCE_TYPE } from "@/lib/agent/connector-read-receipt";

describe("WorkspaceConnectorSetupCard single-state connecting (BUG-010)", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders exactly one Signing in to Google Calendar message and Cancel button without duplicate badges", () => {
    render(
      <AgentConnectorConnectingContext.Provider
        value={{ connectingProvider: "calendar", cancelConnect: vi.fn() }}
      >
        <WorkspaceConnectorSetupCard
          experience={{
            type: WORKSPACE_CONNECTOR_SETUP_EXPERIENCE_TYPE,
            provider: "calendar",
            status: "connect_required",
          }}
          onOpenConnections={vi.fn()}
        />
      </AgentConnectorConnectingContext.Provider>,
    );

    const signingInMatches = screen.getAllByText(/Signing in to Calendar/i);
    expect(signingInMatches).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Connect Calendar/i })).toBeNull();
  });

  it("renders single-state Signing in to Gmail and hides Cancel when non-cancellable", () => {
    const { rerender } = render(
      <AgentConnectorConnectingContext.Provider
        value={{ connectingProvider: "gmail", cancelConnect: undefined }}
      >
        <WorkspaceConnectorSetupCard
          experience={{
            type: WORKSPACE_CONNECTOR_SETUP_EXPERIENCE_TYPE,
            provider: "gmail",
            status: "connect_required",
          }}
          onOpenConnections={vi.fn()}
        />
      </AgentConnectorConnectingContext.Provider>,
    );

    expect(screen.getAllByText(/Signing in to Gmail/i)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();

    rerender(
      <AgentConnectorConnectingContext.Provider
        value={{ connectingProvider: null, cancelConnect: vi.fn() }}
      >
        <WorkspaceConnectorSetupCard
          experience={{
            type: WORKSPACE_CONNECTOR_SETUP_EXPERIENCE_TYPE,
            provider: "calendar",
            status: "connect_required",
          }}
          onOpenConnections={vi.fn()}
        />
      </AgentConnectorConnectingContext.Provider>,
    );

    expect(screen.getByText(/you can stop it anytime/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect Calendar" })).toBeInTheDocument();
  });

  it("never flips historical GoogleConnectorSetupCard to Signing in when allowAction is false", () => {
    render(
      <AgentConnectorConnectingContext.Provider
        value={{ connectingProvider: "calendar", cancelConnect: vi.fn() }}
      >
        <WorkspaceConnectorSetupCard
          experience={{
            type: WORKSPACE_CONNECTOR_SETUP_EXPERIENCE_TYPE,
            provider: "calendar",
            status: "connect_required",
          }}
          allowAction={false}
          onOpenConnections={vi.fn()}
        />
      </AgentConnectorConnectingContext.Provider>,
    );

    expect(screen.queryByText(/Signing in to Calendar/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it("settles the connector action when Not now is clicked", () => {
    const onDismissConnect = vi.fn();
    render(
      <AgentConnectorConnectingContext.Provider
        value={{ connectingProvider: null, onDismissConnect }}
      >
        <WorkspaceConnectorSetupCard
          experience={{
            type: WORKSPACE_CONNECTOR_SETUP_EXPERIENCE_TYPE,
            provider: "calendar",
            status: "connect_required",
          }}
          onOpenConnections={vi.fn()}
        />
      </AgentConnectorConnectingContext.Provider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(onDismissConnect).toHaveBeenCalledTimes(1);
  });
});
