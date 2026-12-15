import { useEffect } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CircleMessagesPane } from "@/components/connect/circles/circle-messages-pane";
import { parseLastMessagesSelection, readLastMessagesSelection, writeLastMessagesSelection } from "@/lib/direct-messages/last-selection";
import { dispatchCircleChatChanged } from "@/lib/circle-chat/events";
import { ONE_LOCATION_STATE_CHANGED_EVENT } from "@/lib/one-location/one-location-state-events";

const mocks = vi.hoisted(() => ({ ownerId: "viewer", listCircles: vi.fn(), startChat: vi.fn(), stopChat: vi.fn() }));

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { uid: mocks.ownerId }, userId: mocks.ownerId }) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/vault/vault-context", async () => {
  const { createContext } = await import("react");
  return { VaultContext: createContext({ vaultOwnerToken: "vault-token", vaultKey: "vault-key" }) };
});
vi.mock("@/lib/one-location/service", () => ({ OneLocationService: { listCircles: (...args: unknown[]) => mocks.listCircles(...args) } }));
vi.mock("@/components/connect/circles/circle-chat", () => ({
  CircleChat: ({ session, active = true }: { session: { circleId: string }; active?: boolean }) => {
    useEffect(() => {
      mocks.startChat(session.circleId);
      return () => { mocks.stopChat(session.circleId); };
    }, [session]);
    return <div data-testid={active ? "circle-chat" : undefined}>{session.circleId}</div>;
  },
}));
vi.mock("@/components/agent/agent-dock", () => ({ AgentDockPortal: () => null }));

const circle = (id: string) => ({ id, name: id, kind: "custom", role: "owner", memberCount: 2, memberLimit: null });

describe("CircleMessagesPane saved selection", () => {
  beforeEach(() => {
    mocks.ownerId = "viewer";
    window.sessionStorage.clear();
    mocks.listCircles.mockReset();
    mocks.startChat.mockClear();
    mocks.stopChat.mockClear();
  });

  it("reopens a saved Circle only when its membership is returned", async () => {
    writeLastMessagesSelection("viewer", { lane: "circles", circleId: "circle-owned" });
    mocks.listCircles.mockResolvedValue([circle("circle-owned")]);

    render(<CircleMessagesPane active initialCircleId="circle-owned" />);

    expect(await screen.findByTestId("circle-chat")).toHaveTextContent("circle-owned");
    expect(parseLastMessagesSelection(readLastMessagesSelection("viewer"))).toEqual({ lane: "circles", circleId: "circle-owned" });
  });

  it("retains stable chat sessions through header updates and circle switches", async () => {
    mocks.listCircles.mockResolvedValue([circle("room"), circle("family")]);
    const view = render(<CircleMessagesPane active initialCircleId="room" theme="light" />);
    expect(await screen.findByTestId("circle-chat")).toHaveTextContent("room");
    await waitFor(() => expect(mocks.startChat).toHaveBeenCalledTimes(1));

    view.rerender(<CircleMessagesPane active initialCircleId="room" theme="dark" headerActions={<span>Updated header</span>} />);
    expect(mocks.stopChat).not.toHaveBeenCalled();
    expect(mocks.startChat).toHaveBeenCalledTimes(1);

    view.rerender(<CircleMessagesPane active initialCircleId="family" theme="dark" />);
    await waitFor(() => expect(screen.getByTestId("circle-chat")).toHaveTextContent("family"));
    await waitFor(() => {
      expect(mocks.stopChat).not.toHaveBeenCalled();
      expect(mocks.startChat).toHaveBeenCalledTimes(2);
    });
    expect(mocks.startChat).toHaveBeenLastCalledWith("family");
    view.rerender(<CircleMessagesPane active initialCircleId="room" theme="dark" />);
    await waitFor(() => expect(screen.getByTestId("circle-chat")).toHaveTextContent("room"));
    expect(mocks.startChat).toHaveBeenCalledTimes(2);
  });

  it("evicts the least recently selected chat beyond four retained circles", async () => {
    mocks.listCircles.mockResolvedValue([1, 2, 3, 4, 5].map(id => circle(`circle-${id}`)));
    render(<CircleMessagesPane active initialCircleId="circle-1" />);
    await screen.findByTestId("circle-chat");
    for (const id of [2, 3, 4, 5]) fireEvent.click(screen.getByRole("button", { name: `circle-${id} 2 members` }));
    expect(mocks.stopChat).toHaveBeenCalledExactlyOnceWith("circle-1");
    expect(mocks.startChat).toHaveBeenCalledTimes(5);
    fireEvent.click(screen.getByRole("button", { name: "circle-1 2 members" }));
    expect(mocks.startChat).toHaveBeenCalledTimes(6);
    expect(mocks.startChat).toHaveBeenLastCalledWith("circle-1");
  });

  it("clears a saved Circle that is absent from current membership", async () => {
    writeLastMessagesSelection("viewer", { lane: "circles", circleId: "circle-revoked" });
    mocks.listCircles.mockResolvedValue([circle("circle-other")]);

    render(<CircleMessagesPane active initialCircleId="circle-revoked" />);

    await waitFor(() => expect(parseLastMessagesSelection(readLastMessagesSelection("viewer")))
      .toEqual({ lane: "circles", circleId: null }));
    expect(screen.queryByTestId("circle-chat")).not.toBeInTheDocument();
  });

  it("excludes system circles from chats and clears an unsupported saved selection", async () => {
    const count = vi.fn();
    writeLastMessagesSelection("viewer", { lane: "circles", circleId: "trusted" });
    mocks.listCircles.mockResolvedValue([
      circle("group"),
      { ...circle("trusted"), systemKind: "trusted", isSystem: false },
      { ...circle("sms"), systemKind: "sms", isSystem: true },
      { ...circle("legacy-sms"), isSystem: true },
    ]);

    render(<CircleMessagesPane active initialCircleId="trusted" onCircleCountChange={count} />);

    expect(await screen.findByRole("button", { name: /group/ })).toBeInTheDocument();
    await waitFor(() => expect(count).toHaveBeenLastCalledWith(1));
    expect(screen.queryByRole("button", { name: /trusted|sms/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId("circle-chat")).not.toBeInTheDocument();
    expect(parseLastMessagesSelection(readLastMessagesSelection("viewer")))
      .toEqual({ lane: "circles", circleId: null });
  });
  it("filters names without ending the selected chat and refreshes membership", async () => {
    mocks.listCircles.mockResolvedValue([circle("room"), circle("family")]);
    render(<CircleMessagesPane active initialCircleId="room" />);
    expect(await screen.findByTestId("circle-chat")).toHaveTextContent("room");
    const search = screen.getByRole("searchbox", { name: "Search circles" });
    fireEvent.change(search, { target: { value: " FAMILY " } });
    expect(screen.queryByRole("button", { name: "room 2 members" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "family 2 members" })).toBeInTheDocument();
    expect(mocks.startChat).toHaveBeenCalledTimes(1);
    expect(mocks.stopChat).not.toHaveBeenCalled();
    expect(mocks.listCircles).toHaveBeenCalledTimes(1);
    fireEvent.change(search, { target: { value: "missing" } });
    expect(screen.getByText("No matching circles")).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "" } });
    expect(screen.getByRole("button", { name: "room 2 members" })).toBeInTheDocument();
    mocks.listCircles.mockResolvedValue([circle("family")]);
    fireEvent.click(screen.getByRole("button", { name: "Refresh circles" }));
    await waitFor(() => expect(mocks.listCircles).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId("circle-chat")).not.toBeInTheDocument());
    expect(mocks.listCircles).toHaveBeenLastCalledWith("vault-token");
    expect(mocks.stopChat).toHaveBeenCalledWith("room");
  });

  it("refreshes live Circle counts and photos without restarting its selected chat", async () => {
    mocks.listCircles.mockResolvedValueOnce([circle("room")]);
    const view = render(<CircleMessagesPane active initialCircleId="room" />);
    await screen.findByTestId("circle-chat");
    mocks.listCircles.mockResolvedValue([{ ...circle("room"), name: "Updated room", memberCount: 3, photoUrl: "https://example.test/new-circle.png" }]);
    act(() => window.dispatchEvent(new CustomEvent(ONE_LOCATION_STATE_CHANGED_EVENT, { detail: {
      userId: "viewer", domains: ["circles"], notificationType: "location_circle_photo_updated", circleId: "room", changedAt: Date.now(),
    } })));
    await screen.findByRole("button", { name: "Updated room 3 members" });
    expect(screen.getByRole("heading", { name: "Updated room" })).toBeVisible();
    expect(view.container.querySelector("img")).toHaveAttribute("src", "https://example.test/new-circle.png");
    mocks.listCircles.mockResolvedValue([{ ...circle("room"), memberCount: 4 }]);
    act(() => dispatchCircleChatChanged("viewer", "room", { membershipChanged: true }));
    await screen.findByRole("button", { name: "room 4 members" });
    expect(mocks.startChat).toHaveBeenCalledTimes(1);
    expect(mocks.stopChat).not.toHaveBeenCalled();
  });

  it("ignores unrelated metadata events and unsubscribes the directory on unmount", async () => {
    mocks.listCircles.mockResolvedValue([circle("room")]);
    const view = render(<CircleMessagesPane active />);
    await screen.findByRole("button", { name: "room 2 members" });
    act(() => {
      dispatchCircleChatChanged("viewer", "room");
      dispatchCircleChatChanged("viewer", "room", { reactionsChanged: true });
      dispatchCircleChatChanged("another-owner", "room", { membershipChanged: true });
      for (const detail of [{ userId: "another-owner", domains: ["circles"] }, { userId: "viewer", domains: ["map_preferences"] }]) {
        window.dispatchEvent(new CustomEvent(ONE_LOCATION_STATE_CHANGED_EVENT, { detail }));
      }
    });
    expect(mocks.listCircles).toHaveBeenCalledTimes(1);
    view.unmount();
    act(() => {
      dispatchCircleChatChanged("viewer", "room", { membershipChanged: true });
      window.dispatchEvent(new CustomEvent(ONE_LOCATION_STATE_CHANGED_EVENT, { detail: { userId: "viewer", domains: ["circles"] } }));
    });
    expect(mocks.listCircles).toHaveBeenCalledTimes(1);
  });

  it("does not restore stale membership when overlapping refreshes finish out of order", async () => {
    let finishOlder!: (items: ReturnType<typeof circle>[]) => void;
    mocks.listCircles.mockResolvedValueOnce([circle("room")])
      .mockImplementationOnce(() => new Promise(resolve => { finishOlder = resolve; }))
      .mockResolvedValueOnce([circle("family")]);
    render(<CircleMessagesPane active />);
    expect(await screen.findByRole("button", { name: "room 2 members" })).toBeInTheDocument();
    fireEvent(window, new Event("focus"));
    fireEvent(window, new Event("focus"));
    expect(await screen.findByRole("button", { name: "family 2 members" })).toBeInTheDocument();
    await act(async () => { finishOlder([circle("room")]); });
    // An unguarded older response would replace the newer membership here.
    expect(screen.queryByRole("button", { name: "room 2 members" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "family 2 members" })).toBeInTheDocument();
  });

  it("exposes unlock, retry, empty create/join, search reset, and Circle details header actions without dead ends", async () => {
    mocks.listCircles.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([]);
    render(<CircleMessagesPane active />);
    await screen.findByText("Circles are unavailable.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("No circles yet")).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: "Create a circle" })[0]).toHaveAttribute(
      "href",
      "/one/connect?tab=circles&action=create-circle",
    );
    expect(screen.getByRole("link", { name: "Join a circle" })).toHaveAttribute(
      "href",
      "/one/connect?tab=circles&action=join-circle",
    );

    mocks.listCircles.mockResolvedValue([circle("room")]);
    fireEvent.click(screen.getByRole("button", { name: "Refresh circles" }));
    expect(await screen.findByRole("button", { name: "room 2 members" })).toBeInTheDocument();
    const search = screen.getByRole("searchbox", { name: "Search circles" });
    fireEvent.change(search, { target: { value: "missing" } });
    expect(screen.getByText("No matching circles")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(screen.getByRole("button", { name: "room 2 members" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "room 2 members" }));
    await screen.findByTestId("circle-chat");
    expect(screen.getByRole("link", { name: "Open room circle details" })).toHaveAttribute(
      "href",
      "/one/connect?tab=circles&action=circle-detail&circleId=room",
    );
    expect(screen.getByRole("link", { name: "Circle details" })).toHaveAttribute(
      "href",
      "/one/connect?tab=circles&action=circle-detail&circleId=room",
    );
  });

  it("reports an unknown Circle count until an authoritative empty result arrives", async () => {
    const count = vi.fn();
    let finish!: (items: ReturnType<typeof circle>[]) => void;
    mocks.listCircles.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    render(<CircleMessagesPane active onCircleCountChange={count} />);
    expect(count).toHaveBeenLastCalledWith(null);
    expect(screen.getByRole("status")).toHaveTextContent("Loading circles");
    expect(screen.queryByText("No circles yet")).not.toBeInTheDocument();
    await act(async () => finish([]));
    expect(count).toHaveBeenLastCalledWith(0);
    expect(screen.getByText("No circles yet")).toBeVisible();
  });

  it("retains the last admitted Circle count while refresh fails and recovers on retry", async () => {
    const count = vi.fn();
    let fail!: (error: Error) => void;
    mocks.listCircles.mockResolvedValueOnce([circle("room"), circle("family")])
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }))
      .mockResolvedValueOnce([circle("room")]);
    render(<CircleMessagesPane active onCircleCountChange={count} />);
    await screen.findByRole("button", { name: "room 2 members" });
    expect(count).toHaveBeenLastCalledWith(2);
    fireEvent.click(screen.getByRole("button", { name: "Refresh circles" }));
    expect(screen.getByRole("button", { name: "Refresh circles" })).toHaveAttribute("aria-busy", "true");
    expect(count).toHaveBeenLastCalledWith(2);
    await act(async () => fail(new Error("synthetic refresh failure")));
    expect(count).toHaveBeenLastCalledWith(2);
    expect(screen.getByRole("button", { name: "room 2 members" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(count).toHaveBeenLastCalledWith(1));
  });

  it.each(["owner", "token", "key"] as const)("retires a Circle count when its %s changes and rejects the previous read", async change => {
    const { VaultContext } = await import("@/lib/vault/vault-context");
    const count = vi.fn();
    let finishOld!: (items: ReturnType<typeof circle>[]) => void;
    let finishNew!: (items: ReturnType<typeof circle>[]) => void;
    mocks.listCircles.mockResolvedValueOnce([circle("old")])
      .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
    const vault = { vaultOwnerToken: "old-token", vaultKey: "old-key" };
    const renderPane = (value: typeof vault) => <VaultContext.Provider value={value as never}>
      <CircleMessagesPane active onCircleCountChange={count} />
    </VaultContext.Provider>;
    const view = render(renderPane(vault));
    await screen.findByRole("button", { name: "old 2 members" });
    fireEvent.click(screen.getByRole("button", { name: "Refresh circles" }));
    await waitFor(() => expect(mocks.listCircles).toHaveBeenCalledTimes(2));
    if (change === "owner") mocks.ownerId = "next-owner";
    const nextVault = {
      vaultOwnerToken: change === "token" ? "next-token" : vault.vaultOwnerToken,
      vaultKey: change === "key" ? "next-key" : vault.vaultKey,
    };
    view.rerender(renderPane(nextVault));
    expect(count).toHaveBeenLastCalledWith(null);
    expect(screen.queryByRole("button", { name: "old 2 members" })).not.toBeInTheDocument();
    expect(screen.queryByText("No circles yet")).not.toBeInTheDocument();
    await waitFor(() => expect(mocks.listCircles).toHaveBeenCalledTimes(3));
    await act(async () => finishOld([circle("retired")]));
    expect(count).toHaveBeenLastCalledWith(null);
    await act(async () => finishNew([circle("current"), circle("second")]));
    await screen.findByRole("button", { name: "current 2 members" });
    expect(count).toHaveBeenLastCalledWith(2);
    expect(screen.queryByRole("button", { name: "retired 2 members" })).not.toBeInTheDocument();
  });


  it("offers an Unlock One CTA when vault credentials are locked", async () => {
    const { VaultContext } = await import("@/lib/vault/vault-context");
    render(
      <VaultContext.Provider value={{ vaultOwnerToken: null, vaultKey: null } as never}>
        <CircleMessagesPane active />
      </VaultContext.Provider>,
    );
    expect(screen.getByText("Unlock One to view your circles.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Unlock One" })).toBeEnabled();
  });

});
