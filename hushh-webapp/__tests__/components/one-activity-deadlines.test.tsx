import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { FeedActivityDetail } from "@/components/feed/feed-activity-detail";
import { FilesOrganizationHistory } from "@/components/files/files-organization-history";
import type { FeedItem } from "@/lib/services/feed-service";

const { feedActivity, filesHistory } = vi.hoisted(() => ({
  feedActivity: vi.fn(),
  filesHistory: vi.fn(),
}));

vi.mock("@/lib/services/feed-service", () => ({ FeedService: { activityDetail: feedActivity } }));
vi.mock("@/lib/files/service", () => ({ FilesService: { history: filesHistory } }));
vi.mock("@/components/app-ui/settings-ui", () => ({
  SettingsDetailPanel: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/components/feed/feed-payment-result", () => ({ FeedPaymentResult: () => null }));
vi.mock("@/lib/navigation/back-layers", () => ({ useBackLayer: vi.fn() }));

const worldModelItem: FeedItem = {
  id: "synthetic-world-model",
  source_domain: "pwm",
  event_type: "pwm_research",
  actor_label: null,
  metadata: {},
  read: false,
  created_at: "2026-12-01T12:00:00Z",
};

describe("bounded One activity reads", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    cleanup();
    vi.resetAllMocks();
    vi.useRealTimers();
  });

  it("aborts a stalled Files Activity request and lets the owner refresh", async () => {
    filesHistory
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce({ entries: [], cursor: "" });
    render(<FilesOrganizationHistory ownerId="synthetic-owner" />);
    const signal = filesHistory.mock.calls[0]?.[1] as AbortSignal;
    expect(signal.aborted).toBe(false);

    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(signal.aborted).toBe(true);
    expect(screen.getByText("Activity could not load. Try refreshing.")).toBeVisible();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Refresh activity" })); });
    expect(screen.getByText("No organization jobs recorded.")).toBeVisible();
  });

  it("aborts a stalled World Model detail request and lets the owner retry", async () => {
    feedActivity
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce({ item: worldModelItem, milestones: [], next_cursor: null });
    render(<FeedActivityDetail item={worldModelItem} getToken={() => Promise.resolve("synthetic-token")}
      isCurrent={() => true} onClose={vi.fn()} />);
    await act(async () => {});
    const signal = feedActivity.mock.calls[0]?.[0].signal as AbortSignal;

    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(signal.aborted).toBe(true);
    expect(screen.getByText("Activity unavailable")).toBeVisible();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Try again" })); });
    expect(screen.queryByText("Activity unavailable")).not.toBeInTheDocument();
    expect(feedActivity).toHaveBeenCalledTimes(2);
  });
});
