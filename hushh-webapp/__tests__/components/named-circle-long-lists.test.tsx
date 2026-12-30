import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CircleDetailFlow,
  CirclesSection,
} from "@/components/one-location/redesign/circles/named-circle-flows";
import type {
  OneLocationCircleDetail,
  OneLocationCircleMember,
  OneLocationCircleOverview,
  OneLocationCircleSummary,
} from "@/lib/one-location/types";

vi.mock("@/components/one-location/redesign/native-location-workspace", () => ({
  NativeLocationLayer: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  useNativeLocationEnabled: () => false,
  useNativeLocationClose: () => vi.fn(),
}));
vi.mock("@/lib/navigation/back-layers", () => ({ useBackLayer: vi.fn() }));
vi.mock("@/lib/observability/client", () => ({ trackEvent: vi.fn() }));
vi.mock("@/lib/capacitor/native-feedback", () => ({
  nativeFeedbackToast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

function makeMember(index: number): OneLocationCircleMember {
  return {
    userId: `member-${String(index).padStart(3, "0")}`,
    displayName: `Member ${String(index).padStart(3, "0")}`,
    role: index === 1 ? "owner" : "member",
    joinedAt: "2026-01-01T00:00:00Z",
    secureLocationReady: true,
    relationship: index === 1 ? "self" : "connected",
  } as OneLocationCircleMember;
}

function makeOverview(memberCount: number): OneLocationCircleOverview {
  return {
    id: "circle-1",
    name: "Weekend Crew",
    kind: "friends",
    role: "owner",
    memberCount,
    activeMemberCount: memberCount,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    isSystem: false,
    systemKind: null,
  } as OneLocationCircleOverview;
}

function baseDetailProps() {
  return {
    circleId: "circle-1",
    currentUserId: "member-001",
    busy: false,
    onBack: vi.fn(),
    onLoad: vi.fn(),
    onRename: vi.fn(),
    onGenerateCode: vi.fn(),
    onCopyCode: vi.fn(),
    onShareCode: vi.fn(),
    onShareWithMember: vi.fn(),
    onRemoveMember: vi.fn(),
    onConnectMember: vi.fn(),
    onLoadEligibleConnections: vi.fn().mockResolvedValue({
      eligibleConnections: [],
      pendingInvites: [],
      remainingCapacity: 10,
    }),
    onInviteConnections: vi.fn().mockResolvedValue([]),
    onCancelMemberInvite: vi.fn(),
    onLeave: vi.fn(),
    onDelete: vi.fn(),
  };
}

let reachEnd: (() => void) | null = null;

beforeEach(() => {
  reachEnd = null;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
        reachEnd = () => callback([{ isIntersecting: true }]);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        reachEnd = null;
      }
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("Named circles long-list pagination", () => {
  it("pages CirclesSection 20 circles at a time through LongListEnd", () => {
    const circles: OneLocationCircleSummary[] = Array.from({ length: 35 }, (_, index) => ({
      id: `c-${index + 1}`,
      name: `Circle ${String(index + 1).padStart(2, "0")}`,
      kind: "friends",
      role: index < 25 ? "owner" : "member",
      memberCount: 3,
      activeMemberCount: 3,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    })) as OneLocationCircleSummary[];

    render(
      <CirclesSection
        circles={circles}
        incomingInvites={[]}
        incomingInvitesLoading={false}
        incomingInvitesError={null}
        focusedInviteId={null}
        focusedInviteResolutionReady
        inviteBusy={false}
        onCreate={vi.fn()}
        onJoin={vi.fn()}
        onOpen={vi.fn()}
        onAcceptInvite={vi.fn()}
        onDeclineInvite={vi.fn()}
        onRetryInvites={vi.fn()}
        onDismissFocusedInvite={vi.fn()}
      />,
    );

    const list = screen.getByTestId("one-location-circle-list");
    expect(list.querySelectorAll('[data-testid^="one-location-circle-c-"]')).toHaveLength(20);
    expect(screen.getByTestId("long-list-end")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(list.querySelectorAll('[data-testid^="one-location-circle-c-"]')).toHaveLength(35);
    expect(screen.queryByTestId("long-list-end")).toBeNull();
  });

  it("pages CircleDetailFlow members 20 at a time and fetches server pages via LongListEnd", async () => {
    const firstPage = Array.from({ length: 40 }, (_, index) => makeMember(index + 1));
    const secondPage = Array.from({ length: 12 }, (_, index) => makeMember(41 + index));
    const onLoadOverview = vi.fn().mockResolvedValue(makeOverview(52));
    const onLoadMembersPage = vi
      .fn()
      .mockResolvedValueOnce({
        items: firstPage,
        page: 1,
        hasMore: true,
        totalCount: 52,
      })
      .mockResolvedValueOnce({
        items: secondPage,
        page: 2,
        hasMore: false,
        totalCount: 52,
      });

    render(
      <CircleDetailFlow
        {...baseDetailProps()}
        onLoadOverview={onLoadOverview}
        onLoadMembersPage={onLoadMembersPage}
      />,
    );

    const roster = await screen.findByTestId("one-location-circle-members");
    expect(within(roster).getAllByText(/^Member \d{3}$/)).toHaveLength(20);
    expect(within(roster).getByTestId("long-list-end")).toBeVisible();

    // First scroll-triggered page reveals rows 21..40 locally without a network request.
    act(() => reachEnd!());
    expect(within(roster).getAllByText(/^Member \d{3}$/)).toHaveLength(40);
    expect(onLoadMembersPage).toHaveBeenCalledTimes(1);

    // Next Show more fetches server page 2 and reveals rows 41..52.
    fireEvent.click(within(roster).getByRole("button", { name: "Show more" }));
    await waitFor(() =>
      expect(within(roster).getAllByText(/^Member \d{3}$/)).toHaveLength(52),
    );
    expect(onLoadMembersPage).toHaveBeenCalledTimes(2);
    expect(onLoadMembersPage).toHaveBeenLastCalledWith("circle-1", {
      page: 2,
      limit: 50,
      query: undefined,
    });
    expect(within(roster).queryByTestId("long-list-end")).toBeNull();
  });

  it("waits for Try again instead of auto-retrying when loading the next server member page fails", async () => {
    const firstPage = Array.from({ length: 20 }, (_, index) => makeMember(index + 1));
    const secondPage = Array.from({ length: 5 }, (_, index) => makeMember(21 + index));
    const onLoadOverview = vi.fn().mockResolvedValue(makeOverview(25));
    const onLoadMembersPage = vi
      .fn()
      .mockResolvedValueOnce({
        items: firstPage,
        page: 1,
        hasMore: true,
        totalCount: 25,
      })
      .mockRejectedValueOnce(new Error("Network offline"))
      .mockResolvedValueOnce({
        items: secondPage,
        page: 2,
        hasMore: false,
        totalCount: 25,
      });

    render(
      <CircleDetailFlow
        {...baseDetailProps()}
        onLoadOverview={onLoadOverview}
        onLoadMembersPage={onLoadMembersPage}
      />,
    );

    const roster = await screen.findByTestId("one-location-circle-members");
    expect(within(roster).getAllByText(/^Member \d{3}$/)).toHaveLength(20);

    fireEvent.click(within(roster).getByRole("button", { name: "Show more" }));
    const retry = await within(roster).findByRole("button", { name: "Try again" });
    expect(within(roster).getByRole("status")).toHaveTextContent("Network offline");
    // Observer stays disconnected while in error state.
    expect(reachEnd).toBeNull();

    fireEvent.click(retry);
    await waitFor(() =>
      expect(within(roster).getAllByText(/^Member \d{3}$/)).toHaveLength(25),
    );
    expect(within(roster).queryByTestId("long-list-end")).toBeNull();
  });

  it("pages non-paged CircleDetailFlow members 20 at a time through LongListEnd", async () => {
    const members = Array.from({ length: 35 }, (_, index) => makeMember(index + 1));
    const detail = {
      ...makeOverview(35),
      members,
    } as OneLocationCircleDetail;
    const onLoad = vi.fn().mockResolvedValue(detail);

    render(<CircleDetailFlow {...baseDetailProps()} onLoad={onLoad} />);

    const roster = await screen.findByTestId("one-location-circle-members");
    expect(within(roster).getAllByText(/^Member \d{3}$/)).toHaveLength(20);
    fireEvent.click(within(roster).getByRole("button", { name: "Show more" }));
    expect(within(roster).getAllByText(/^Member \d{3}$/)).toHaveLength(35);
    expect(within(roster).queryByTestId("long-list-end")).toBeNull();
  });
});
