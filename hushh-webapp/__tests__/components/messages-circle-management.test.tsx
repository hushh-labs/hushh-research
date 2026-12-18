import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MessagesCircleManagement } from "@/components/direct-messages/messages-circle-management";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { uid: "owner-1", getIdToken: vi.fn().mockResolvedValue("id-tok") } }),
}));

vi.mock("@/lib/auth/session-owner", () => ({
  getAuthSessionGeneration: () => 1,
  subscribeAuthSessionGeneration: () => () => {},
  snapshotValidatedAuthSessionOwner: () => ({ userId: "owner-1", generation: 1 }),
  isValidatedAuthSessionOwnerCurrent: () => true,
}));

vi.mock("@/lib/navigation/back-layers", () => ({
  useBackLayer: vi.fn(),
  unwindBackLayer: vi.fn(),
}));

vi.mock("@/components/connect/circles/connect-circle-actions", () => ({
  createConnectCircleActions: () => ({
    loadCircleDetail: vi.fn(),
    loadCircleOverview: vi.fn(),
    loadCircleMembersPage: vi.fn(),
    loadEligibleConnections: vi.fn(),
    loadEligibleConnectionsPage: vi.fn(),
    createCircle: vi.fn(),
    copyCode: vi.fn(),
    shareCode: vi.fn(),
  }),
}));

vi.mock("@/components/one-location/redesign/circles/named-circle-flows", () => ({
  CircleDetailFlow: () => <div data-testid="mock-circle-detail">Circle detail</div>,
  CreateCircleFlowBody: () => <div data-testid="mock-create-circle">Create circle</div>,
  useCreateCircleFlow: () => ({ step: "details", mutationPending: () => false, savedCircle: null }),
}));

describe("MessagesCircleManagement stacking contract", () => {
  it("renders at feature-page z-layer so nested Edit/Invite/Add-people sheets stack above it", () => {
    render(
      <MessagesCircleManagement
        scope={{ ownerId: "owner-1", token: "tok", vaultKey: "vk" }}
        circle={{
          id: "circle-1",
          name: "Hussh team",
          kind: "other",
          memberCount: 2,
          activeMemberCount: 2,
          role: "owner",
        } as never}
        onClose={vi.fn()}
        onCreated={vi.fn().mockResolvedValue(true)}
        onRetired={vi.fn()}
      />,
    );

    const dialogContent = screen.getByRole("dialog");
    expect(dialogContent.style.zIndex).toBe("calc(var(--z-sheet-overlay) - 1)");
    const overlay = document.querySelector<HTMLElement>("[data-slot='dialog-overlay']");
    if (overlay) {
      expect(overlay.style.zIndex).toBe("calc(var(--z-sheet-overlay) - 2)");
    }
  });
});
