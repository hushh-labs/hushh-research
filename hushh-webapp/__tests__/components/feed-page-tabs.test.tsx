import { feedPageTestMocks } from "./fixtures/feed-page-setup";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";

import { FeedPage } from "@/components/feed/feed-page";
import { CacheService } from "@/lib/services/cache-service";

const mocks = feedPageTestMocks();

beforeEach(() => {
  CacheService.getInstance().clear();
  mocks.stayOnOpeningTab = true;
  mocks.actionables = [];
  mocks.actionablesLoading = false;
  mocks.currentUser = mocks.user;
  mocks.markRead.mockReset().mockResolvedValue(undefined);
  mocks.readStarted.mockClear();
});

afterEach(() => {
  mocks.stayOnOpeningTab = false;
  mocks.actionables = [];
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

it("opens on For you when nothing waits, and leaves Notifications unread until the owner looks", async () => {
  render(<div data-app-scroll-root="true"><FeedPage /></div>);
  await screen.findByText("row-5");
  await waitFor(() => expect(screen.getByTestId("feed-tab")).toHaveAttribute("data-tab", "for-you"));
  await flush();
  expect(screen.queryByText("Reconnect notifications")).toBeNull();
  expect(mocks.readStarted).not.toHaveBeenCalled();
  expect(mocks.markRead).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Show Notifications" }));
  await waitFor(() => expect(mocks.markRead).toHaveBeenCalled());
  expect(screen.getByTestId("feed-tab")).toHaveAttribute("data-tab", "notifications");
  expect(screen.getByText("Reconnect notifications")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Show For you" }));
  expect(screen.queryByText("Reconnect notifications")).toBeNull();
});

it("opens on Notifications while a request waits, and keeps the owner's pick", async () => {
  mocks.actionables = [{
    id: "request", title: "Pending request", description: "Needs a decision", icon: () => null,
    iconTone: "capability", actions: [], sortAt: 0,
  }];
  render(<div data-app-scroll-root="true"><FeedPage /></div>);
  const tab = await screen.findByTestId("feed-tab");
  await waitFor(() => expect(tab).toHaveAttribute("data-tab", "notifications"));
  expect(tab).toHaveAttribute("data-waiting", "1");

  fireEvent.click(screen.getByRole("button", { name: "Show For you" }));
  await waitFor(() => expect(tab).toHaveAttribute("data-tab", "for-you"));
  await flush();
  expect(tab).toHaveAttribute("data-tab", "for-you");
});
