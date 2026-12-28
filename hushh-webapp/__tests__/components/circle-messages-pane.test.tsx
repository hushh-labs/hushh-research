import { useEffect } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { toast } from "sonner";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { CircleMessagesPane } from "@/components/connect/circles/circle-messages-pane";
import { formatConversationTime } from "@/lib/direct-messages/message-timestamps";
import { MessagesCircleDescription } from "@/components/direct-messages/messages-circle-description";
import { parseLastMessagesSelection, readLastMessagesSelection, writeLastMessagesSelection } from "@/lib/direct-messages/last-selection";
import { dispatchCircleChatChanged } from "@/lib/circle-chat/events";
import { ONE_LOCATION_STATE_CHANGED_EVENT } from "@/lib/one-location/one-location-state-events";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { MEMBER_ACTIONS_SHEET_QUERY } from "@/components/one-location/redesign/circles/circle-member-actions-menu";
import type { OneLocationCircleDetail, OneLocationCircleSummary } from "@/lib/one-location/types";

const mocks = vi.hoisted(() => ({ ownerId: "viewer", inbox: vi.fn(), open: vi.fn(), listCircles: vi.fn(), startChat: vi.fn(), stopChat: vi.fn(),
  overview: vi.fn(), members: vi.fn(), create: vi.fn(), eligible: vi.fn(), update: vi.fn(), add: vi.fn(),
  router: { push: vi.fn(), replace: vi.fn() },
}));

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { uid: mocks.ownerId }, userId: mocks.ownerId }) }));
vi.mock("@/lib/services/auth-service", () => ({
  AuthService: { getIdTokenWithRetry: async () => "fixture-token" },
}));
vi.mock("@/lib/services/connections-service", () => ({
  ConnectionsService: {
    listConnectionsPage: async () => ({ items: [], page: 1, hasMore: false, totalCount: 0 }),
  },
}));
vi.mock("next/navigation", () => ({
  useRouter: () => mocks.router,
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/vault/vault-context", async () => {
  const { createContext } = await import("react");
  return { VaultContext: createContext({ vaultOwnerToken: "vault-token", vaultKey: "vault-key" }) };
});
vi.mock("@/lib/one-location/service", () => ({ OneLocationService: {
  listCircles: (...args: unknown[]) => mocks.listCircles(...args),
  getCircleOverview: (...args: unknown[]) => mocks.overview(...args),
  listCircleMembersPage: (...args: unknown[]) => mocks.members(...args),
  createNamedCircle: (...args: unknown[]) => mocks.create(...args),
  updateNamedCircle: (...args: unknown[]) => mocks.update(...args),
  listNamedCircleEligibleConnectionsPage: (...args: unknown[]) => mocks.eligible(...args),
  addNamedCircleMembers: (...args: unknown[]) => mocks.add(...args),
} }));
vi.mock("@/lib/services/circle-chat-service", () => ({ CircleChatService: {
  inbox: (...args: unknown[]) => mocks.inbox(...args),
  preview: (...args: unknown[]) => mocks.open(...args),
} }));
beforeEach(() => { mocks.inbox.mockResolvedValue({ items: [] }); mocks.open.mockResolvedValue({ text: "A group update" }); });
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

const circle = (id: string): OneLocationCircleSummary => ({ id, name: id, kind: "family", role: "owner", memberCount: 2, memberLimit: null });
function detail(id: string): OneLocationCircleDetail {
  return { ...circle(id), memberLimit: 20,
    viewerCapabilities: { canInviteMembers: true, canViewInviteCode: true, canRotateInviteCode: true,
      canManageCircle: true, canModerateInvites: true, canDeleteCircle: true, canLeaveCircle: false },
    members: [
      { userId: "viewer", displayName: "Owner", role: "owner", phoneVerified: true, secureLocationReady: true, relationship: "self", canConnect: false },
      { userId: "teammate", displayName: "Teammate", publicPersonRef: "person-teammate", role: "member", phoneVerified: true, secureLocationReady: true, relationship: "connected", canConnect: false },
    ],
  };
}

describe("CircleMessagesPane saved selection", () => {
  it("formats empty-Circle creation times across today, yesterday, and older dates without inventing missing or invalid times", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-23T15:00:00Z"));
    try {
      mocks.listCircles.mockResolvedValue([
        { ...circle("today"), createdAt: "2026-12-23T11:30:00Z" },
        { ...circle("yesterday"), createdAt: "2026-12-22T11:30:00Z" },
        { ...circle("older"), createdAt: "2026-10-01T08:30:00Z" },
        { ...circle("legacy"), createdAt: null },
        { ...circle("invalid"), createdAt: "not-a-date" },
      ]);
      render(<CircleMessagesPane />);

      const todayRow = await screen.findByRole("group", { name: "today circle" });
      const todayTime = todayRow.querySelector("time");
      expect(todayTime).toHaveAttribute("datetime", "2026-12-23T11:30:00Z");
      expect(todayTime).toHaveTextContent(formatConversationTime("2026-12-23T11:30:00Z"));
      expect(within(todayRow).getByText("2 members")).toBeVisible();
      expect(within(todayRow).queryByLabelText(/unread messages/)).not.toBeInTheDocument();

      const yesterdayRow = screen.getByRole("group", { name: "yesterday circle" });
      const yesterdayTime = yesterdayRow.querySelector("time");
      expect(yesterdayTime).toHaveAttribute("datetime", "2026-12-22T11:30:00Z");
      expect(yesterdayTime).toHaveTextContent("Yesterday");

      const olderRow = screen.getByRole("group", { name: "older circle" });
      const olderTime = olderRow.querySelector("time");
      expect(olderTime).toHaveAttribute("datetime", "2026-10-01T08:30:00Z");
      expect(olderTime).toHaveTextContent(formatConversationTime("2026-10-01T08:30:00Z"));
      expect(olderTime?.textContent).not.toMatch(/AM|PM/i);

      for (const name of ["legacy circle", "invalid circle"]) {
        expect(screen.getByRole("group", { name }).querySelector("time")).toBeNull();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows an opened preview, timestamp and unread count from one inbox batch", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-23T15:00:00Z"));
    try {
      mocks.inbox.mockResolvedValue({ items: [{ circleId: "family", unreadCount: 3, latest: { id: "message", createdAt: "2026-12-22T10:00:00Z" } }] });
      mocks.listCircles.mockResolvedValue([{ ...circle("family"), createdAt: "2026-10-01T08:30:00Z" }]);
      render(<CircleMessagesPane />);
      expect(await screen.findByText("A group update")).toBeVisible();
      expect(screen.getByLabelText("3 unread messages")).toBeVisible();
      const time = document.querySelector('time[datetime="2026-12-22T10:00:00Z"]');
      expect(time).not.toBeNull();
      expect(time).toHaveTextContent("Yesterday");
      expect(document.querySelector('time[datetime="2026-10-01T08:30:00Z"]')).toBeNull();
      expect(mocks.inbox).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains unread metadata when this device cannot open a historical preview", async () => {
    mocks.inbox.mockResolvedValue({ items: [{ circleId: "family", unreadCount: 2, latest: { id: "old-message", createdAt: "2026-12-22T10:00:00Z" } }] });
    mocks.open.mockRejectedValueOnce(new Error("Historical key unavailable"));
    mocks.listCircles.mockResolvedValue([circle("family")]);
    render(<CircleMessagesPane />);
    expect(await screen.findByText("Encrypted message")).toBeVisible();
    expect(screen.getByLabelText("2 unread messages")).toBeVisible();
    expect(mocks.inbox).toHaveBeenCalledTimes(1);
  });

  it("refreshes the preview and unread badge after a message-change signal", async () => {
    const latest = { id: "message", createdAt: "2026-12-22T10:00:00Z" };
    mocks.inbox.mockResolvedValue({ items: [{ circleId: "family", unreadCount: 3, latest }] });
    mocks.listCircles.mockResolvedValue([circle("family")]);
    render(<CircleMessagesPane />);
    await screen.findByLabelText("3 unread messages");
    mocks.open.mockResolvedValue({ text: "New group message" });
    mocks.inbox.mockResolvedValue({ items: [{ circleId: "family", unreadCount: 0, latest }] });
    act(() => dispatchCircleChatChanged("viewer", "family", { messagesChanged: true }));
    expect(await screen.findByText("New group message")).toBeVisible();
    expect(screen.queryByLabelText("3 unread messages")).not.toBeInTheDocument();
  });

  beforeEach(() => {
    mocks.ownerId = "viewer";
    publishValidatedAuthSessionOwner("viewer");
    mocks.router.push.mockClear(); mocks.router.replace.mockClear();
    mocks.overview.mockReset().mockImplementation(async ({ circleId }: { circleId: string }) => {
      const { members: _members, ...overview } = detail(circleId);
      return overview;
    });
    mocks.members.mockReset().mockImplementation(async ({ circleId }: { circleId: string }) => ({ items: detail(circleId).members, page: 1, hasMore: false, totalCount: 2 }));
    mocks.create.mockReset().mockImplementation(async ({ name }: { name: string }) => ({ ...detail("created-circle"), name }));
    mocks.update.mockReset().mockImplementation(async ({ circleId, description }: { circleId: string; description: string | null }) => ({
      ...detail(circleId), description, updatedAt: "2026-12-15T12:00:00Z",
    }));
    mocks.eligible.mockReset().mockResolvedValue({ eligibleConnections: [], pendingInvites: [], remainingCapacity: 18, page: 1, hasMore: false, totalCount: 0 });
    window.sessionStorage.clear();
    mocks.listCircles.mockReset();
    mocks.startChat.mockClear();
    mocks.stopChat.mockClear();
  });
  afterEach(() => act(() => publishValidatedAuthSessionOwner(null)));

  it("saves a Circle description in Messages and keeps the chat mounted", async () => {
    mocks.listCircles.mockResolvedValue([circle("room")]);
    render(<CircleMessagesPane active initialCircleId="room" />);
    await screen.findByTestId("circle-chat");
    fireEvent.click(screen.getByRole("button", { name: "Open room circle details", exact: true }));
    const dialog = await screen.findByRole("dialog", { name: "Circle members" });
    fireEvent.click(await within(dialog).findByRole("button", { name: "Add description" }));
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Circle description" }), { target: { value: "  Plans for next week  " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save", exact: true }));
    await within(dialog).findByText("Plans for next week", { exact: true });
    expect(mocks.update).toHaveBeenCalledWith({ vaultOwnerToken: "vault-token", circleId: "room", description: "Plans for next week" });
    expect(mocks.stopChat).not.toHaveBeenCalled();
    expect(mocks.router.push).not.toHaveBeenCalled();
  });

  it("preserves a description draft through refresh and lets Back cancel only the editor", async () => {
    const save = vi.fn(async () => undefined);
    const initial = { ...detail("room"), description: "Published" };
    const view = render(<MessagesCircleDescription circle={initial} busy={false} onSave={save} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit description" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Circle description" }), { target: { value: "Unsaved draft" } });
    view.rerender(<MessagesCircleDescription circle={{ ...initial, description: "Updated elsewhere" }} busy={false} onSave={save} />);
    expect(screen.getByRole("textbox", { name: "Circle description" })).toHaveValue("Unsaved draft");
    act(() => { expect(unwindBackLayer(ROUTES.ONE_MESSAGES, new URLSearchParams())).toBe(true); });
    expect(screen.queryByRole("textbox", { name: "Circle description" })).toBeNull();
    expect(screen.getByText("Updated elsewhere")).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
    view.rerender(<MessagesCircleDescription circle={{ ...initial, viewerCapabilities: { ...initial.viewerCapabilities!, canManageCircle: false } }}
      busy={false} onSave={save} />);
    expect(screen.queryByRole("button", { name: "Edit description" })).toBeNull();
  });

  it("retires a description write before it can publish into a new vault epoch", async () => {
    mocks.listCircles.mockResolvedValue([circle("room")]);
    let finish!: (value: OneLocationCircleDetail) => void;
    mocks.update.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    render(<CircleMessagesPane active initialCircleId="room" />);
    await screen.findByTestId("circle-chat");
    fireEvent.click(screen.getByRole("button", { name: "Open room circle details", exact: true }));
    const dialog = await screen.findByRole("dialog", { name: "Circle members" });
    fireEvent.click(await within(dialog).findByRole("button", { name: "Add description" }));
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Circle description" }), { target: { value: "Retired draft" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save", exact: true }));
    await waitFor(() => expect(finish).toBeDefined());
    act(() => { advanceVaultSessionEpoch(); });
    await act(async () => finish({ ...detail("room"), description: "Retired draft" }));
    expect(screen.queryByText("Retired draft", { exact: true })).toBeNull();
    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(mocks.router.push).not.toHaveBeenCalled();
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
    act(() => window.dispatchEvent(new CustomEvent(ONE_LOCATION_STATE_CHANGED_EVENT, { detail: {
      userId: "viewer", domains: ["circles"], changedAt: Date.now(),
    } })));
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
    expect(screen.getAllByRole("button", { name: "Create a circle" })[0]).toBeEnabled();
    expect(screen.getByRole("link", { name: "Join a circle" })).toHaveAttribute(
      "href",
      "/one/connect?tab=circles&action=join-circle",
    );

    mocks.listCircles.mockResolvedValue([circle("room")]);
    act(() => window.dispatchEvent(new CustomEvent(ONE_LOCATION_STATE_CHANGED_EVENT, { detail: {
      userId: "viewer", domains: ["circles"], changedAt: Date.now(),
    } })));
    expect(await screen.findByRole("button", { name: "room 2 members" })).toBeInTheDocument();
    const search = screen.getByRole("searchbox", { name: "Search circles" });
    fireEvent.change(search, { target: { value: "missing" } });
    expect(screen.getByText("No matching circles")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(screen.getByRole("button", { name: "room 2 members" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "room 2 members" }));
    await screen.findByTestId("circle-chat");
    fireEvent.click(screen.getByRole("button", { name: "Open room circle details" }));
    const members = await screen.findByRole("dialog", { name: "Circle members" });
    expect(await within(members).findByText("Teammate")).toBeVisible();
    expect(mocks.overview).toHaveBeenCalledWith({ vaultOwnerToken: "vault-token", circleId: "room" });
    expect(mocks.router.push).not.toHaveBeenCalled();
    fireEvent.click(within(members).getByRole("button", { name: "Back to chat" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Circle members" })).not.toBeInTheDocument());
    expect(screen.getByTestId("circle-chat")).toHaveTextContent("room");
    expect(mocks.startChat).toHaveBeenCalledOnce();
    expect(mocks.stopChat).not.toHaveBeenCalled();
  });

  it.each([
    [["friend"], "success", "Added 1 of 2 people."],
    [[], "warning", "No people were added."],
  ] as const)("reports who was added from Messages: %j", async (added, kind, message) => {
    const notice = vi.spyOn(toast, kind);
    const announce = vi.spyOn(CacheSyncService, "onOneLocationStateMutated");
    mocks.listCircles.mockResolvedValue([circle("room")]);
    mocks.eligible.mockResolvedValue({ pendingInvites: [], remainingCapacity: 18, page: 1, hasMore: false, totalCount: 2,
      eligibleConnections: [{ userId: "friend", displayName: "Friend" }, { userId: "former", displayName: "Former" }] });
    mocks.add.mockResolvedValue({ added, invited: [], skipped: [], skippedReasons: {} });
    render(<CircleMessagesPane active initialCircleId="room" />);
    fireEvent.click(await screen.findByRole("button", { name: "Open room circle details" }));
    fireEvent.click(await screen.findByRole("button", { name: /add people/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Select Friend" }));
    fireEvent.click(screen.getByRole("button", { name: "Select Former" }));
    fireEvent.click(screen.getByRole("button", { name: /^Add 2/ }));
    await waitFor(() => expect(notice).toHaveBeenCalledWith(message, expect.any(Object)));
    expect(announce).toHaveBeenCalledTimes(added.length);
    notice.mockRestore(); announce.mockRestore();
  });

  it("returns a member profile fallback to Messages while retaining the Circle chat", async () => {
    const matchMedia = window.matchMedia;
    const media = matchMedia(MEMBER_ACTIONS_SHEET_QUERY);
    window.matchMedia = query => ({ ...media, media: query, matches: query === MEMBER_ACTIONS_SHEET_QUERY });
    try {
      mocks.listCircles.mockResolvedValue([circle("room")]);
      render(<CircleMessagesPane active initialCircleId="room" />);
      await screen.findByTestId("circle-chat");
      fireEvent.click(screen.getByRole("button", { name: "Open room circle details" }));
      const members = await screen.findByRole("dialog", { name: "Circle members" });
      fireEvent.click(await within(members).findByRole("button", { name: "Actions for Teammate" }));
      expect(await screen.findByRole("menuitem", { name: "View profile" })).toHaveAttribute(
        "href", "/people/person-teammate?from=%2Fone%2Fmessages",
      );
      expect(mocks.startChat).toHaveBeenCalledOnce();
      expect(mocks.stopChat).not.toHaveBeenCalled();
      expect(mocks.router.push).not.toHaveBeenCalled();
    } finally { window.matchMedia = matchMedia; }
  });

  it("cancels local Circle creation back to the same Messages search and selected chat", async () => {
    mocks.listCircles.mockResolvedValue([circle("room")]);
    render(<CircleMessagesPane active initialCircleId="room" />);
    await screen.findByTestId("circle-chat");
    const search = screen.getByRole("searchbox", { name: "Search circles" });
    fireEvent.change(search, { target: { value: "missing circle" } });
    const sidebar = within(screen.getByRole("complementary", { name: "Circles" }));
    fireEvent.click(sidebar.getByRole("button", { name: "Create a circle", exact: true }));
    const create = await screen.findByRole("dialog", { name: "Create circle", exact: true });
    expect(within(create).getByRole("textbox", { name: "Circle name" })).toBeVisible();
    fireEvent.click(within(create).getByRole("button", { name: "Close", exact: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(search).toHaveValue("missing circle");
    expect(screen.getByText("No matching circles")).toBeVisible();
    expect(screen.getByTestId("circle-chat")).toHaveTextContent("room");
    expect(mocks.startChat).toHaveBeenCalledOnce();
    expect(mocks.stopChat).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.router.push).not.toHaveBeenCalled();
    expect(mocks.router.replace).not.toHaveBeenCalled();
  });

  it("retries admission of a saved Circle without creating it again, then opens only an admitted chat", async () => {
    mocks.listCircles.mockResolvedValue([circle("room")]);
    render(<CircleMessagesPane active />);
    await screen.findByRole("button", { name: "room 2 members" });
    fireEvent.click(screen.getByRole("button", { name: "Create circle", exact: true }));
    const create = await screen.findByRole("dialog", { name: "Create circle", exact: true });
    fireEvent.change(within(create).getByRole("textbox", { name: "Circle name" }), { target: { value: "Roommates" } });
    mocks.listCircles.mockRejectedValue(new Error("synthetic directory failure"));
    fireEvent.click(within(create).getByRole("button", { name: "Create circle", exact: true }));
    expect(mocks.create).not.toHaveBeenCalled();
    fireEvent.click(await within(create).findByRole("button", { name: "Create without people" }));
    expect(await within(create).findByRole("alert")).toHaveTextContent("Your circle was saved");
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith({ vaultOwnerToken: "vault-token", name: "Roommates", kind: "family" });
    expect(screen.queryByTestId("circle-chat")).not.toBeInTheDocument();
    mocks.listCircles.mockResolvedValue([circle("room"), { ...circle("created-circle"), name: "Roommates" }]);
    fireEvent.click(within(create).getByRole("button", { name: "Open circle", exact: true }));
    expect(await screen.findByTestId("circle-chat")).toHaveTextContent("created-circle");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(parseLastMessagesSelection(readLastMessagesSelection("viewer"))).toEqual({ lane: "circles", circleId: "created-circle" });
    expect(mocks.router.push).not.toHaveBeenCalled();
  });

  it("uses Messages Back for the create people step and dismisses the unsaved draft", async () => {
    mocks.listCircles.mockResolvedValue([circle("room")]);
    render(<CircleMessagesPane active />);
    await screen.findByRole("button", { name: "room 2 members" });
    fireEvent.click(screen.getByRole("button", { name: "Create circle", exact: true }));
    const create = await screen.findByRole("dialog", { name: "Create circle", exact: true });
    fireEvent.change(within(create).getByRole("textbox", { name: "Circle name" }), { target: { value: "Roommates" } });
    fireEvent.click(within(create).getByRole("button", { name: "Create circle", exact: true }));
    await within(create).findByRole("button", { name: "Create without people" });
    act(() => { expect(unwindBackLayer(ROUTES.ONE_MESSAGES, new URLSearchParams())).toBe(true); });
    expect(within(create).getByRole("textbox", { name: "Circle name" })).toHaveValue("Roommates");
    expect(mocks.create).not.toHaveBeenCalled();
    act(() => { expect(unwindBackLayer(ROUTES.ONE_MESSAGES, new URLSearchParams())).toBe(true); });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.router.push).not.toHaveBeenCalled();
  });

  it("rejects a pending Members read immediately when canonical ownership retires despite retained props", async () => {
    let finish!: (value: unknown) => void;
    let finishMembers!: (value: unknown) => void;
    mocks.overview.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    mocks.members.mockImplementationOnce(() => new Promise(resolve => { finishMembers = resolve; }));
    mocks.listCircles.mockResolvedValue([circle("room")]);
    render(<CircleMessagesPane active initialCircleId="room" />);
    await screen.findByTestId("circle-chat");
    fireEvent.click(screen.getByRole("button", { name: "Open room circle details", exact: true }));
    await screen.findByRole("dialog", { name: "Circle members" });
    await waitFor(() => expect(mocks.overview).toHaveBeenCalledOnce());
    await waitFor(() => expect(mocks.members).toHaveBeenCalledOnce());
    act(() => publishValidatedAuthSessionOwner("another-owner"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await act(async () => {
      finish(detail("room"));
      finishMembers({ items: detail("room").members, page: 1, hasMore: false, totalCount: 2 });
    });
    expect(screen.queryByText("Teammate")).not.toBeInTheDocument();
    expect(mocks.members).toHaveBeenCalledOnce();
    expect(mocks.router.push).not.toHaveBeenCalled();
  });


  it.each(["auth", "lane"] as const)("does not admit a saved Circle after its pending open loses %s authority", async change => {
    const saved = { ...circle("created-circle"), name: "Roommates" };
    mocks.listCircles.mockResolvedValueOnce([circle("room")]).mockResolvedValue([circle("room"), saved]);
    const view = render(<CircleMessagesPane active />);
    await screen.findByRole("button", { name: "room 2 members" });
    fireEvent.click(screen.getByRole("button", { name: "Create circle", exact: true }));
    const create = await screen.findByRole("dialog", { name: "Create circle", exact: true });
    fireEvent.change(within(create).getByRole("textbox", { name: "Circle name" }), { target: { value: "Roommates" } });
    fireEvent.click(within(create).getByRole("button", { name: "Create circle", exact: true }));
    const save = await within(create).findByRole("button", { name: "Create without people" });
    expect(mocks.create).not.toHaveBeenCalled();
    let finish!: (items: OneLocationCircleSummary[]) => void;
    mocks.listCircles
      .mockResolvedValueOnce([circle("room"), saved])
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fireEvent.click(save);
    await waitFor(() => expect(finish).toBeDefined());
    if (change === "auth") act(() => publishValidatedAuthSessionOwner(null));
    else view.rerender(<CircleMessagesPane active={false} />);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await act(async () => finish([circle("room"), saved]));
    expect(mocks.startChat).not.toHaveBeenCalled();
    expect(readLastMessagesSelection("viewer")).toBe("");
    if (change === "auth") act(() => publishValidatedAuthSessionOwner("viewer"));
    else view.rerender(<CircleMessagesPane active />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mocks.startChat).not.toHaveBeenCalled();
  });

  it.each(["create", "members"] as const)("retires the %s portal and Back layer when the Circles lane becomes inactive", async kind => {
    mocks.listCircles.mockResolvedValue([circle("room")]);
    const view = render(<CircleMessagesPane active initialCircleId={kind === "members" ? "room" : null} />);
    await screen.findByRole("button", { name: "room 2 members" });
    fireEvent.click(screen.getByRole("button", { name: kind === "members" ? "Open room circle details" : "Create circle", exact: true }));
    await screen.findByRole("dialog", { name: kind === "members" ? "Circle members" : "Create circle", exact: true });
    view.rerender(<CircleMessagesPane active={false} />);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(unwindBackLayer(ROUTES.ONE_MESSAGES, new URLSearchParams())).toBe(false);
    view.rerender(<CircleMessagesPane active />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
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
    expect(screen.queryByRole("button", { name: "Refresh circles" })).not.toBeInTheDocument();
    act(() => window.dispatchEvent(new CustomEvent(ONE_LOCATION_STATE_CHANGED_EVENT, { detail: {
      userId: "viewer", domains: ["circles"], changedAt: Date.now(),
    } })));
    await waitFor(() => expect(mocks.listCircles).toHaveBeenCalledTimes(2));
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
    act(() => window.dispatchEvent(new CustomEvent(ONE_LOCATION_STATE_CHANGED_EVENT, { detail: {
      userId: "viewer", domains: ["circles"], changedAt: Date.now(),
    } })));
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


  it("offers an Unlock your vault CTA when vault credentials are locked", async () => {
    const { VaultContext } = await import("@/lib/vault/vault-context");
    render(
      <VaultContext.Provider value={{ vaultOwnerToken: null, vaultKey: null } as never}>
        <CircleMessagesPane active />
      </VaultContext.Provider>,
    );
    expect(screen.getByText("Unlock your vault to view your circles.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Unlock your vault" })).toBeEnabled();
  });


it("retains the selected Circle across lane changes without restarting its chat", async () => {
  mocks.listCircles.mockResolvedValue([circle("room")]);
  const view = render(<CircleMessagesPane active initialCircleId="room" />);
  await screen.findByTestId("circle-chat");
  view.rerender(<CircleMessagesPane active={false} initialCircleId="room" />);
  view.rerender(<CircleMessagesPane active initialCircleId="room" />);
  expect(await screen.findByTestId("circle-chat")).toHaveTextContent("room");
  expect(mocks.startChat).toHaveBeenCalledOnce();
  expect(mocks.stopChat).not.toHaveBeenCalled();
});

it("filters Circles by unread messages and removes the duplicate header Circle details icon", async () => {
  mocks.listCircles.mockResolvedValue([circle("room"), circle("family")]);
  mocks.inbox.mockResolvedValue({
    items: [
      { circleId: "room", unreadCount: 2, latest: { id: "m1", createdAt: "2026-12-24T10:00:00Z", deletedForEveryoneAt: null } },
      { circleId: "family", unreadCount: 0, latest: { id: "m2", createdAt: "2026-12-24T09:00:00Z", deletedForEveryoneAt: null } },
    ],
  });
  render(<CircleMessagesPane active initialCircleId="room" />);
  await screen.findByTestId("circle-chat");
  expect(screen.queryByRole("button", { name: "Circle details", exact: true })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Open room circle details", exact: true })).toBeInTheDocument();

  const filterGroup = screen.getByRole("group", { name: "Filter Circles chats" });
  const allBtn = within(filterGroup).getByRole("button", { name: "All" });
  const unreadBtn = within(filterGroup).getByRole("button", { name: "Unread" });
  expect(allBtn).toHaveAttribute("aria-pressed", "true");
  expect(unreadBtn).toHaveAttribute("aria-pressed", "false");

  const sidebar = within(screen.getByRole("complementary", { name: "Circles" }));
  fireEvent.click(unreadBtn);
  expect(unreadBtn).toHaveAttribute("aria-pressed", "true");
  expect(sidebar.getByRole("button", { name: /room/i })).toBeInTheDocument();
  expect(sidebar.queryByRole("button", { name: /family/i })).not.toBeInTheDocument();

  fireEvent.click(allBtn);
  expect(sidebar.getByRole("button", { name: /family/i })).toBeInTheDocument();
});

it("shows No unread circles empty state and recovers via Show all circles", async () => {
  mocks.listCircles.mockResolvedValue([circle("room")]);
  mocks.inbox.mockResolvedValue({ items: [] });
  render(<CircleMessagesPane active />);
  await screen.findByRole("button", { name: "room 2 members" });
  const filterGroup = screen.getByRole("group", { name: "Filter Circles chats" });
  fireEvent.click(within(filterGroup).getByRole("button", { name: "Unread" }));
  expect(screen.getByText("No unread circles")).toBeInTheDocument();
  expect(screen.getByText("You're all caught up.")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Show all circles" }));
  expect(screen.getByRole("button", { name: "room 2 members" })).toBeInTheDocument();
});

it("shows an unavailable alert instead of No unread circles when inbox projection fails", async () => {
  mocks.listCircles.mockResolvedValue([{ ...circle("room"), createdAt: "2026-10-01T08:30:00Z" }]);
  mocks.inbox.mockRejectedValueOnce(new Error("inbox down")).mockResolvedValueOnce({
    items: [{ circleId: "room", unreadCount: 1, latest: { id: "m1", createdAt: "2026-12-24T10:00:00Z", deletedForEveryoneAt: null } }],
  });
  render(<CircleMessagesPane active />);
  await screen.findByRole("button", { name: "room 2 members" });
  expect(screen.getByRole("group", { name: "room circle" }).querySelector("time")).toBeNull();
  const filterGroup = screen.getByRole("group", { name: "Filter Circles chats" });
  fireEvent.click(within(filterGroup).getByRole("button", { name: "Unread" }));
  expect(screen.getByRole("alert")).toHaveTextContent("Unread circles are unavailable.");
  expect(screen.queryByText("No unread circles")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  const recoveredRow = screen.getByRole("group", { name: "room circle" });
  expect(recoveredRow.querySelector('time[datetime="2026-12-24T10:00:00Z"]')).not.toBeNull();
  expect(within(screen.getByRole("complementary", { name: "Circles" })).getByRole("button", { name: /room/i })).toBeInTheDocument();
});

it("excludes archived unread circles from Unread search, offers Show all circles, and resets filter on auth switch", async () => {
  window.localStorage.setItem(
    "one.messages.circle-row-prefs.v1:viewer",
    JSON.stringify({ pinnedIds: [], archivedIds: ["secret-archived"] }),
  );
  mocks.listCircles.mockResolvedValue([circle("room"), circle("secret-archived")]);
  mocks.inbox.mockResolvedValue({
    items: [
      { circleId: "room", unreadCount: 0, latest: { id: "m1", createdAt: "2026-12-24T10:00:00Z", deletedForEveryoneAt: null } },
      { circleId: "secret-archived", unreadCount: 3, latest: { id: "m2", createdAt: "2026-12-24T10:05:00Z", deletedForEveryoneAt: null } },
    ],
  });
  render(<CircleMessagesPane active />);
  await screen.findByRole("button", { name: /room/i });
  const filterGroup = screen.getByRole("group", { name: "Filter Circles chats" });
  fireEvent.click(within(filterGroup).getByRole("button", { name: "Unread" }));
  fireEvent.change(screen.getByRole("searchbox", { name: "Search circles" }), { target: { value: "secret" } });
  expect(screen.queryByRole("button", { name: /secret-archived/i })).not.toBeInTheDocument();
  expect(screen.getByText("No matching circles")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Show all circles" })).toBeInTheDocument();
  act(() => publishValidatedAuthSessionOwner("another-owner"));
  expect(within(filterGroup).getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
  expect(within(filterGroup).getByRole("button", { name: "Unread" })).toHaveAttribute("aria-pressed", "false");
});

it("filters Favorites without adding a star badge to circle rows", async () => {
  window.localStorage.setItem(
    "one.messages.circle-row-prefs.v1:viewer",
    JSON.stringify({ pinnedIds: [], archivedIds: [], favoriteIds: ["room"] }),
  );
  mocks.listCircles.mockResolvedValue([circle("room"), circle("family")]);
  render(<CircleMessagesPane active />);
  await screen.findByRole("button", { name: "room 2 members" });
  const sidebar = within(screen.getByRole("complementary", { name: "Circles" }));
  const filterGroup = screen.getByRole("group", { name: "Filter Circles chats" });
  const favoritesBtn = within(filterGroup).getByRole("button", { name: "Favorites" });
  fireEvent.click(favoritesBtn);
  expect(favoritesBtn).toHaveAttribute("aria-pressed", "true");
  expect(sidebar.getByRole("button", { name: "room 2 members" })).toBeInTheDocument();
  expect(sidebar.queryByRole("button", { name: "family 2 members" })).not.toBeInTheDocument();
  expect(sidebar.queryByLabelText(/favorite|starred/i)).not.toBeInTheDocument();
});

});
