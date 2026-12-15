import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  getIdToken: vi.fn(),
  getSummary: vi.fn(),
  getPoints: vi.fn(),
  getPolicy: vi.fn(),
  getLeaderboard: vi.fn(),
  getCircleLeaderboard: vi.fn(),
  getMilestones: vi.fn(),
  getEngagement: vi.fn(),
  getHandle: vi.fn(), setHandle: vi.fn(), clearHandle: vi.fn(),
  getChallenge: vi.fn(),
  getCircleSelection: vi.fn(),
  getCircleWarsState: vi.fn(),
  optInCircleWars: vi.fn(),
  listCircles: vi.fn(),
  onReferralChange: () => {},
  claimReward: vi.fn(),
  recordAppOpen: vi.fn(),
  shareLink: vi.fn(),
  hasSeenReferralIntroduction: vi.fn(),
  markReferralIntroductionSeen: vi.fn(),
  workspaceCapabilities: vi.fn(),
  workspaceOptions: null as null | {
    content: import("@/lib/capacitor/use-native-workspace").NativeWorkspaceContent;
    actions: ReadonlyMap<string, (choice: never) => unknown>;
    presentationOwner: import("@/lib/capacitor/native-workspace-presence").NativeWorkspacePresentationOwner;
  },
}));

vi.mock("@/lib/capacitor/use-native-workspace", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/capacitor/use-native-workspace")>(),
  useNativeWorkspace: (options: NonNullable<typeof mocks.workspaceOptions>) => {
    mocks.workspaceOptions = options;
    return "native";
  },
}));

vi.mock("@/lib/capacitor/native-drawers", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/capacitor/native-drawers")>(),
  nativeDrawers: {
    getCapabilities: mocks.workspaceCapabilities,
    applyWorkspace: vi.fn(), retireWorkspace: vi.fn(), confirmWorkspaceChoice: vi.fn(),
    settleWorkspaceChoice: vi.fn(), getWorkspaceState: vi.fn(),
  },
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }) }));

let currentUser: { uid: string; getIdToken: typeof mocks.getIdToken } | null = {
  uid: "user-a",
  getIdToken: mocks.getIdToken,
};

vi.mock("@/lib/firebase/auth-context", () => ({
  useAuth: () => ({ user: currentUser, userId: currentUser?.uid ?? null }),
}));

vi.mock("@/lib/referral/use-referral-stream", () => ({
  useReferralStream: (_user: unknown, onChange: () => void) => { mocks.onReferralChange = onChange; return { connected: true }; },
}));

vi.mock("@/lib/services/onboarding-local-service", () => ({
  OnboardingLocalService: {
    hasSeenReferralIntroduction: mocks.hasSeenReferralIntroduction,
    markReferralIntroductionSeen: mocks.markReferralIntroductionSeen,
  },
}));

vi.mock("@/lib/share/share-link", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/share/share-link")>(),
  shareLink: mocks.shareLink,
}));

vi.mock("@/lib/services/referral-service", () => ({
  ReferralService: {
    getSummary: mocks.getSummary,
    getPoints: mocks.getPoints,
    getPolicy: mocks.getPolicy,
    getLeaderboard: mocks.getLeaderboard,
    getCircleLeaderboard: mocks.getCircleLeaderboard,
    getMilestones: mocks.getMilestones,
    getEngagement: mocks.getEngagement,
    getHandle: mocks.getHandle, setHandle: mocks.setHandle, clearHandle: mocks.clearHandle,
    getChallenge: mocks.getChallenge,
    getCircleSelection: mocks.getCircleSelection,
    claimReward: mocks.claimReward,
    recordAppOpen: mocks.recordAppOpen,
  },
}));

vi.mock("@/lib/services/circle-wars-service", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/services/circle-wars-service")>(), CircleWarsService: { getState: mocks.getCircleWarsState, optIn: mocks.optInCircleWars } }));
vi.mock("@/lib/one-location/service", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/one-location/service")>(),
  OneLocationService: { listCircles: mocks.listCircles },
}));
import { VaultContext } from "@/lib/vault/vault-context";

import { CacheService } from "@/lib/services/cache-service";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { useDailyAppActivity } from "@/lib/referral/use-daily-app-activity";

import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { navigateTopShellBack } from "@/lib/navigation/top-shell-back";
import { ReferralDashboardPage, formatCountdown, useReferralDashboardModel } from "@/components/referrals/referral-dashboard-page";
import { useReferralHandleModel } from "@/components/referrals/referral-handle-editor";

const SUMMARY = {
  joined_count: 15,
  slug: "ankit-42",
  link: "https://one.hushh.ai/r/ankit-42-real",
  qualified_count: 11,
  in_progress_count: 4,
  under_review_count: 0,
  required_active_minutes: 30,
  new_users_only: true,
  referrals: [],
};

function neverResolves<T = unknown>(): Promise<T> {
  return new Promise<T>(() => {});
}

describe("formatCountdown", () => {
  it("makes days and remaining hours explicit", () => {
    const ms = (137 * 3600 + 22 * 60 + 10) * 1000;
    expect(formatCountdown(ms)).toBe("5d 17h 22m 10s");
  });

  it("clamps an expired deadline instead of showing a negative value", () => {
    expect(formatCountdown(-5000)).toBe("00h 00m 00s");
    expect(formatCountdown(0)).toBe("00h 00m 00s");
  });
});

describe("ReferralDashboardPage", () => {
  it.each([false, true])("You tab opens scheduled Circle selection and enrolls only on confirmation; expired=%s", async expired => {
    const period = { status: "scheduled", round_id: "mentor-review-round", week_start: "2026-12-14",
      starts_at: "2026-12-14T00:00:00Z", ends_at: expired ? "2026-12-15T00:00:00Z" : "2026-12-20T11:46:03Z",
      timezone: "UTC", server_now: "2026-12-15T00:00:00Z", seconds_remaining: expired ? 0 : 474363 };
    mocks.getCircleWarsState.mockResolvedValue({ period, participation: null });
    mocks.listCircles.mockResolvedValue([{ id: "chosen-circle", name: "Our existing Circle", memberCount: 5 }]);
    render(<VaultContext.Provider value={{ vaultOwnerToken: "synthetic-owner-token" } as never}>
      <ReferralDashboardPage />
    </VaultContext.Provider>);
    expect(screen.getByRole("tab", { name: "You" })).toHaveAttribute("aria-selected", "true");
    const join = await screen.findByRole("button", { name: "Join Circle Wars" });
    if (expired) {
      expect(join).toBeDisabled();
      fireEvent.click(join);
      expect(mocks.listCircles).not.toHaveBeenCalled();
      expect(mocks.optInCircleWars).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();
      return;
    }
    expect(join).toBeEnabled();
    fireEvent.click(join);
    const dialog = screen.getByRole("dialog");
    const choice = await within(dialog).findByRole("radio", { name: /Our existing Circle/ });
    expect(mocks.listCircles).toHaveBeenCalledExactlyOnceWith("synthetic-owner-token");
    expect(mocks.optInCircleWars).not.toHaveBeenCalled();
    fireEvent.click(choice);
    const enrolled = { period, participation: { status: "active", opted_in_at: period.server_now, team: null } };
    mocks.optInCircleWars.mockResolvedValue(enrolled);
    mocks.getCircleWarsState.mockResolvedValue(enrolled);
    fireEvent.click(within(dialog).getByRole("button", { name: "Join with this Circle" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mocks.optInCircleWars).toHaveBeenCalledExactlyOnceWith("synthetic-owner-token", "chosen-circle");
  });

  it("keeps handle withdrawal available when the independent referral summary fails", async () => {
    mocks.getSummary.mockRejectedValue(new Error("Summary unavailable"));
    render(<ReferralDashboardPage />);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Leaderboard handle" })).toHaveValue("existing-handle"));
    fireEvent.click(screen.getByRole("button", { name: "Clear handle" }));
    await waitFor(() => expect(mocks.clearHandle).toHaveBeenCalledWith({ idToken: "token-a" }));
  });
  it("Back closes the native handle editor before leaving the dashboard", async () => {
    const hook = renderHook(() => useReferralDashboardModel());
    await waitFor(() => expect(hook.result.current.handleEditor.handle).toBe("existing-handle"));
    act(() => hook.result.current.handleEditor.begin());
    expect(hook.result.current.handleEditor.editing).toBe(true);
    act(() => { unwindBackLayer("/one/referrals"); });
    expect(hook.result.current.handleEditor.editing).toBe(false);
    expect(mocks.setHandle).not.toHaveBeenCalled();
    expect(mocks.clearHandle).not.toHaveBeenCalled();
    hook.unmount();
  });
  it("keeps the current handle editable and clears it through the authenticated service", async () => {
    render(<ReferralDashboardPage />);
    const field = await screen.findByRole("textbox", { name: "Leaderboard handle" });
    await waitFor(() => expect(field).toHaveValue("existing-handle"));
    fireEvent.change(field, { target: { value: "changed-handle" } });
    fireEvent.click(screen.getByRole("button", { name: "Save handle" }));
    await waitFor(() => expect(mocks.setHandle).toHaveBeenCalledWith({ idToken: "token-a", handle: "changed-handle" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Clear handle" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Clear handle" }));
    await waitFor(() => expect(mocks.clearHandle).toHaveBeenCalledWith({ idToken: "token-a" }));
    await waitFor(() => expect(field).toHaveValue(""));
    expect(screen.getByRole("button", { name: "Clear handle" })).toBeDisabled();
  });

  it("cannot publish an old owner's handle save into a replacement owner's editor or cache", async () => {
    let finish!: (value: { handle: string }) => void;
    mocks.setHandle.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const hook = renderHook(({ owner, user }) => useReferralHandleModel(user as never, owner), {
      initialProps: { owner: "user-a", user: currentUser },
    });
    await waitFor(() => expect(hook.result.current.value).toBe("existing-handle"));
    let saved!: Promise<boolean>;
    act(() => { hook.result.current.change("old-draft"); saved = hook.result.current.save(); });
    await waitFor(() => expect(mocks.setHandle).toHaveBeenCalledOnce());
    mocks.getHandle.mockResolvedValue({ handle: "new-owner-handle" });
    act(() => {
      publishValidatedAuthSessionOwner("user-b");
      currentUser = { uid: "user-b", getIdToken: mocks.getIdToken };
      hook.rerender({ owner: "user-b", user: currentUser });
    });
    await waitFor(() => expect(hook.result.current.value).toBe("new-owner-handle"));
    await act(async () => { finish({ handle: "old-confirmed" }); await saved; });
    expect(hook.result.current.value).toBe("new-owner-handle");
    expect(CacheService.getInstance().peek("referral_handle_user-a")).toBeNull();
    hook.unmount();
  });

  it("reconciles a handle read begun before a newer save instead of overwriting the shared cache", async () => {
    const hook = renderHook(() => useReferralHandleModel(currentUser as never, "user-a"));
    await waitFor(() => expect(hook.result.current.value).toBe("existing-handle"));
    let finish!: (value: { handle: string }) => void;
    mocks.getHandle.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    let reload!: ReturnType<typeof hook.result.current.reload>;
    act(() => { reload = hook.result.current.reload(); });
    await waitFor(() => expect(mocks.getHandle).toHaveBeenCalledTimes(2));
    await act(async () => { hook.result.current.change("saved-handle"); await hook.result.current.save(); });
    await act(async () => { finish({ handle: "stale-handle" }); await reload; });
    expect(CacheService.getInstance().peek<{ handle: string }>("referral_handle_user-a")?.data.handle).toBe("saved-handle");
    expect(hook.result.current.value).toBe("saved-handle");
    hook.unmount();
  });

  it("preserves the complete dashboard with experimental native rendering disabled", async () => {
    const bootstrap = Object.getOwnPropertyDescriptor(window, "__HUSHH_NATIVE_DRAWER_BOOTSTRAP__");
    Object.defineProperty(window, "__HUSHH_NATIVE_DRAWER_BOOTSTRAP__", { configurable: true,
      value: { contractVersion: 1, enabled: false, coherentShell: true } });
    mocks.workspaceCapabilities.mockResolvedValue({ contractVersion: 1, supported: true,
      wholePresentation: true, routeWorkspaces: ["referrals"] });
    try {
      render(<VaultContext.Provider value={{ vaultOwnerToken: "synthetic-owner-token" } as never}>
        <ReferralDashboardPage />
      </VaultContext.Provider>);
      expect(await screen.findByRole("heading", { name: "Good things grow together" })).toBeInTheDocument();
      expect(screen.getByRole("region", { name: "Your progress" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Invite" })).toBeInTheDocument();
      expect(screen.getByText("2,450")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("tab", { name: "Rewards" }));
      expect(screen.getByRole("region", { name: "Rewards" })).toBeInTheDocument();
      expect(mocks.claimReward).not.toHaveBeenCalled();
      expect(mocks.workspaceOptions).toBeNull();
    } finally {
      if (bootstrap) Object.defineProperty(window, "__HUSHH_NATIVE_DRAWER_BOOTSTRAP__", bootstrap);
      else Reflect.deleteProperty(window, "__HUSHH_NATIVE_DRAWER_BOOTSTRAP__");
    }
  });
  it("maps progress including streak and native tab actions to the existing dashboard model", async () => {
    const bootstrap = Object.getOwnPropertyDescriptor(window, "__HUSHH_NATIVE_DRAWER_BOOTSTRAP__");
    Object.defineProperty(window, "__HUSHH_NATIVE_DRAWER_BOOTSTRAP__", { configurable: true,
      value: { contractVersion: 1, enabled: true, coherentShell: true } });
    mocks.getMilestones.mockResolvedValue({ joined_referral_count: 11, earned: [],
      next_milestone: { milestone_key: "earbuds_100", threshold: 100, reward: "Wireless earbuds", progress: 11 },
      available_milestones: [{ milestone_key: "earbuds_100", threshold: 100, reward: "Wireless earbuds" }] });
    publishValidatedAuthSessionOwner("user-a");
    try {
      render(<VaultContext.Provider value={{ vaultOwnerToken: "synthetic-owner-token" } as never}>
        <ReferralDashboardPage />
      </VaultContext.Provider>);
      await waitFor(() => expect(mocks.workspaceOptions?.content.sections.flatMap(section => section.rows)).toEqual(
        expect.arrayContaining([expect.objectContaining({ label: "Coins", detail: "2,450" }),
          expect.objectContaining({ label: "Referral streak", detail: "6 days" })])));
      const ranking = mocks.workspaceOptions!.content.tabs!.options.find(option => option.label === "Ranking")!;
      await act(async () => { await mocks.workspaceOptions!.actions.get(ranking.id)!({} as never); });
      expect(mocks.workspaceOptions!.content.tabs!.options.find(option => option.label === "Ranking")!.selected).toBe(true);
      const rewards = mocks.workspaceOptions!.content.tabs!.options.find(option => option.label === "Rewards")!;
      await act(async () => { await mocks.workspaceOptions!.actions.get(rewards.id)!({} as never); });
      expect(mocks.workspaceOptions!.content.sections.flatMap(section => section.rows)).toEqual(
        expect.arrayContaining([expect.objectContaining({ label: "Wireless earbuds" })]));
      const rules = mocks.workspaceOptions!.content.sections.flatMap(section => section.rows).find(row => row.label === "How it works")!;
      await act(async () => { await mocks.workspaceOptions!.actions.get(rules.id)!({} as never); });
      expect(mocks.workspaceOptions!.content).toMatchObject({ page: "rules", backEnabled: false });
      await act(async () => { unwindBackLayer("/one/referrals"); });
      expect(mocks.workspaceOptions!.content.tabs!.options.find(option => option.label === "Rewards")!.selected).toBe(true);
      const oldRankingAction = mocks.workspaceOptions!.actions.get(ranking.id)!;
      publishValidatedAuthSessionOwner("user-b");
      await act(async () => { await oldRankingAction({} as never); });
      expect(mocks.workspaceOptions!.content.tabs!.options.find(option => option.label === "Rewards")!.selected).toBe(true);
      expect(mocks.claimReward).not.toHaveBeenCalled();
    } finally {
      publishValidatedAuthSessionOwner(null);
      if (bootstrap) Object.defineProperty(window, "__HUSHH_NATIVE_DRAWER_BOOTSTRAP__", bootstrap);
      else Reflect.deleteProperty(window, "__HUSHH_NATIVE_DRAWER_BOOTSTRAP__");
    }
  });
  it("unmounts the native feature after unsupported retirement before mounting the complete fallback", async () => {
    const bootstrap = Object.getOwnPropertyDescriptor(window, "__HUSHH_NATIVE_DRAWER_BOOTSTRAP__");
    Object.defineProperty(window, "__HUSHH_NATIVE_DRAWER_BOOTSTRAP__", { configurable: true,
      value: { contractVersion: 1, enabled: true, coherentShell: true } });
    publishValidatedAuthSessionOwner("user-a");
    try {
      const view = render(<VaultContext.Provider value={{ vaultOwnerToken: "synthetic-owner-token" } as never}>
        <ReferralDashboardPage />
      </VaultContext.Provider>);
      await waitFor(() => expect(mocks.workspaceOptions).not.toBeNull());
      const owner = mocks.workspaceOptions!.presentationOwner, identity = {};
      act(() => { owner.register(identity, async () => true); owner.report(identity, "web", "unsupported"); });
      expect(await screen.findByRole("heading", { name: "Good things grow together" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Invite" })).toBeVisible();
      expect(view.container.querySelector("[data-native-referral-workspace]")).toBeNull();
    } finally {
      publishValidatedAuthSessionOwner(null);
      if (bootstrap) Object.defineProperty(window, "__HUSHH_NATIVE_DRAWER_BOOTSTRAP__", bootstrap);
      else Reflect.deleteProperty(window, "__HUSHH_NATIVE_DRAWER_BOOTSTRAP__");
    }
  });
  it("uses Apple Watch artwork and label for the approved 500-referral reward", async () => {
    mocks.getMilestones.mockResolvedValue({ joined_referral_count: 120, earned: [],
      next_milestone: { milestone_key: "airpods_500", threshold: 500, reward: "Apple Watch", progress: 120 },
      available_milestones: [{ milestone_key: "airpods_500", threshold: 500, reward: "Apple Watch" }],
    });
    render(<ReferralDashboardPage />);
    await screen.findByRole("button", { name: "Invite" });
    fireEvent.click(screen.getByRole("tab", { name: "Rewards" }));
    for (const image of screen.getAllByRole("img", { name: "Apple Watch" })) {
      expect(image).toHaveAttribute("src", "/referrals/product-apple-watch-premium.svg");
    }
    expect(screen.queryByText("Apple AirPods")).toBeNull();
  });
  it("removes AirPods from the showcase without inventing a replacement or completing the milestones", async () => {
    mocks.getMilestones.mockResolvedValue({ joined_referral_count: 120, earned: [],
      next_milestone: { milestone_key: "airpods_500", threshold: 500, reward: "Apple AirPods", progress: 120 },
      available_milestones: [
        { milestone_key: "airpods_500", threshold: 500, reward: "Apple AirPods" },
        { milestone_key: "iphone_10000", threshold: 10000, reward: "iPhone" },
      ],
    });
    await act(async () => { render(<ReferralDashboardPage />); });
    fireEvent.click(screen.getByRole("tab", { name: "Rewards" }));
    const rewards = within(screen.getByRole("region", { name: "Rewards" }));
    expect(rewards.queryByText("Apple AirPods")).toBeNull();
    expect(rewards.queryByRole("img", { name: "Apple AirPods" })).toBeNull();
    expect(rewards.queryByText("Apple Watch")).toBeNull();
    expect(rewards.queryByText("All milestones reached")).toBeNull();
    expect(rewards.queryByRole("progressbar")).toBeNull();
    expect(rewards.getByRole("heading", { level: 4, name: "iPhone" })).toBeInTheDocument();
    expect(mocks.claimReward).not.toHaveBeenCalled();
  });
  it("renders viewer-permitted profile names without the rank gap", async () => {
    mocks.getLeaderboard.mockResolvedValue({ entries: [
      { rank: 1, handle: "Anonymous referrer", display_name: "Priya Rao", points: 100, is_viewer: false },
      { rank: 2, handle: "Anonymous referrer", display_name: "Meera Shah", points: 80, is_viewer: true },
    ], viewer: null, stale: false, snapshot_generated_at: null });
    render(<ReferralDashboardPage />);
    await screen.findByText("#2");
    fireEvent.click(screen.getByRole("tab", { name: "Ranking" }));
    expect(screen.getByText("Priya Rao")).toBeInTheDocument();
    expect(screen.getByText("Meera Shah")).toBeInTheDocument();
    expect(screen.queryByText(/coins to pass/)).toBeNull();
    expect(within(screen.getByRole("list", { name: "Individual standings" })).queryByRole("progressbar")).toBeNull();
  });

  it("omits Weekly prizes and the entire Recent referrals section", async () => {
    mocks.getSummary.mockResolvedValue({ ...SUMMARY, referrals: [
      { id: "recent-example", display_name: "Recent example member", status: "In progress", step: "Joined", started_on: "2026-10-09" },
    ] });
    render(<ReferralDashboardPage />);
    expect(await screen.findByText("2,450")).toBeInTheDocument();
    expect(screen.queryByText(/Weekly prizes/)).toBeNull();
    expect(screen.queryByText("Recent referrals")).toBeNull();
    expect(screen.queryByText("Recent example member")).toBeNull();
    expect(mocks.getChallenge).not.toHaveBeenCalled();
  });

  it("revalidates a change received while the first request is still in flight", async () => {
    let finish: (value: typeof SUMMARY) => void = () => {};
    mocks.getSummary.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    mocks.getSummary.mockResolvedValue({ ...SUMMARY, qualified_count: 88, in_progress_count: 0, joined_count: 88, total_count: 88 });
    render(<ReferralDashboardPage />);
    await act(async () => { mocks.onReferralChange(); finish(SUMMARY); });
    expect(await screen.findByText("88")).toBeInTheDocument();
    expect(mocks.getSummary).toHaveBeenCalledTimes(2);
  });
  it("shows the owner's server circle rank outside the first leaderboard page", async () => {
    mocks.getCircleWarsState.mockResolvedValue({
      period: { round_id: "current-week", week_start: "2026-10-12", timezone: "Asia/Kolkata", seconds_remaining: 1000 },
      participation: { status: "active", team: { circle_id: "existing-circle", name: "Our circle", rank: 41,
        participating_members: 2, qualified_referrals: 3, next_rank: 40, referrals_to_next_rank: 1 } },
    });
    render(<VaultContext.Provider value={{ vaultOwnerToken: "test-owner-token" } as never}><ReferralDashboardPage /></VaultContext.Provider>);
    expect(await screen.findByText("Rank #41")).toBeInTheDocument();
    expect(screen.getByText("Our circle")).toBeInTheDocument();
  });

  it("keeps a threshold unearned until the backend records an entitlement", async () => {
    mocks.getMilestones.mockResolvedValue({ joined_referral_count: 10, earned: [],
      next_milestone: { milestone_key: "voucher_10", threshold: 10, reward: "Saved voucher", progress: 10 },
      available_milestones: [{ milestone_key: "voucher_10", threshold: 10, reward: "Saved voucher" }],
    });
    render(<ReferralDashboardPage />);
    await screen.findByRole("button", { name: "Invite" });
    fireEvent.click(screen.getByRole("tab", { name: "Rewards" }));
    expect(screen.getByText("0 of 1 unlocked")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Claim reward" })).toBeNull();
    expect(screen.queryByText("All milestones reached")).toBeNull();
  });
  it("keeps progress and earning glyphs free of interior shading", async () => {
    mocks.getPolicy.mockResolvedValue({ version: 4, points: { qualified_referral_points: 100, flash_window_total_points: 200, referral_in_progress_points: 5, referral_qualified_activity_total_points: 15, streak_three_day_bonus_points: 15, pkm_daily_points: 15, connection_created_points: 5, agent_usage_points: 10 }, streak_rules: { run_length_days: 3, bonus_points: 15 }, challenge_duration_days: 7, weekly_prizes_enabled: false, flash_bonus_enabled: true });
    const { container } = render(<ReferralDashboardPage />);
    await screen.findByRole("button", { name: "Invite" });
    const progress = container.querySelectorAll('.referral-stat-icon svg, .referral-streak-card [role="img"] svg');
    expect(progress).toHaveLength(4);
    for (const icon of progress) expect(icon.querySelector('[opacity="0.2"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "How it works" }));
    const earnings = container.querySelectorAll('[data-earning] > span:first-child svg');
    expect(earnings).toHaveLength(6);
    for (const icon of earnings) expect(icon.querySelector('[opacity="0.2"]')).toBeNull();
  });

  it.each(["verified_sources", "all_features"] as const)("explains active-period qualification and scope %s without legacy bonuses", async scope => {
    mocks.getPolicy.mockResolvedValue({ version: 5,
      scoring_period: { period_id: "fresh", starts_at: "2026-12-08T00:00:00Z", points_per_completion: 10,
        required_active_seconds: 900, qualification_rule: "completed_activity_or_active_time", coverage_scope: scope },
      points: { qualified_referral_points: 100, flash_window_total_points: 200, agent_usage_points: 10 },
      streak_rules: { run_length_days: 3, bonus_points: 15 }, challenge_duration_days: 7, weekly_prizes_enabled: false });
    render(<ReferralDashboardPage />);
    fireEvent.click(await screen.findByRole("button", { name: "How it works" }));
    expect(await screen.findByText("After setup, a referral qualifies after 15 active minutes or one verified completed action.")).toBeInTheDocument();
    expect(screen.getByText("They sign up: In progress")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Verified completed actions" })).toBeInTheDocument();
    expect(screen.getByText("+10")).toBeInTheDocument();
    expect(screen.getByText("No referral or streak bonuses apply in this period.")).toBeInTheDocument();
    expect(screen.getByText("Past earned rewards are retained.")).toBeInTheDocument();
    expect(screen.queryByText("100 coins")).toBeNull();
    expect(screen.queryByText("Keep your streak")).toBeNull();
    expect(screen.queryByText("Flash boost")).toBeNull();
    const notice = screen.queryByText("This UAT pilot counts only confirmed email sends, Calendar changes, and confirmed saves. Other actions are not counted.");
    if (scope === "verified_sources") expect(notice).toBeInTheDocument();
    else expect(notice).toBeNull();
  });

  it.each(["verified_sources", "all_features"] as const)("uses the same active-period rules and scope %s in the native workspace", async scope => {
    const bootstrap = Object.getOwnPropertyDescriptor(window, "__HUSHH_NATIVE_DRAWER_BOOTSTRAP__");
    Object.defineProperty(window, "__HUSHH_NATIVE_DRAWER_BOOTSTRAP__", { configurable: true,
      value: { contractVersion: 1, enabled: true, coherentShell: true } });
    mocks.getPolicy.mockResolvedValue({ version: 5,
      scoring_period: { period_id: "fresh", starts_at: "2026-12-08T00:00:00Z", points_per_completion: 10,
        required_active_seconds: 900, qualification_rule: "completed_activity_or_active_time", coverage_scope: scope },
      points: { qualified_referral_points: 100, flash_window_total_points: 200, agent_usage_points: 10 },
      streak_rules: { run_length_days: 3, bonus_points: 15 }, challenge_duration_days: 7, weekly_prizes_enabled: false });
    publishValidatedAuthSessionOwner("user-a");
    try {
      render(<VaultContext.Provider value={{ vaultOwnerToken: "synthetic-owner-token" } as never}>
        <ReferralDashboardPage />
      </VaultContext.Provider>);
      const rules = mocks.workspaceOptions!.content.sections.flatMap(section => section.rows)
        .find(row => row.label === "How it works")!;
      await act(async () => { await mocks.workspaceOptions!.actions.get(rules.id)!({} as never); });
      const rows = mocks.workspaceOptions!.content.sections.flatMap(section => section.rows);
      expect(rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ label: "They sign up: In progress" }),
        expect.objectContaining({ detail: "After setup, a referral qualifies after 15 active minutes or one verified completed action." }),
        expect.objectContaining({ label: "Verified completed actions", detail: "+10 points per completed action. Counted once when an action completes successfully." }),
        expect.objectContaining({ detail: "No referral or streak bonuses apply in this period." }),
        expect.objectContaining({ detail: "Past earned rewards are retained." }),
      ]));
      expect(rows.some(row => row.label === "Keep your streak" || row.label === "Flash boost" || row.label === "Earn 100 coins")).toBe(false);
      expect(rows.some(row => row.label === "UAT activity coverage" && row.detail ===
        "This UAT pilot counts only confirmed email sends, Calendar changes, and confirmed saves. Other actions are not counted.")).toBe(scope === "verified_sources");
    } finally {
      publishValidatedAuthSessionOwner(null);
      if (bootstrap) Object.defineProperty(window, "__HUSHH_NATIVE_DRAWER_BOOTSTRAP__", bootstrap);
      else Reflect.deleteProperty(window, "__HUSHH_NATIVE_DRAWER_BOOTSTRAP__");
    }
  });

  it("renders a configured catalogue without imposing frontend thresholds", async () => {
    mocks.getMilestones.mockResolvedValue({
      joined_referral_count: 0, earned: [],
      next_milestone: { milestone_key: "current_reward", threshold: 42, reward: "Current program reward", progress: 0 },
      available_milestones: [{ milestone_key: "current_reward", threshold: 42, reward: "Current program reward" }],
    });
    await act(async () => { render(<ReferralDashboardPage />); });
    fireEvent.click(screen.getByRole("tab", { name: "Rewards" }));
    expect(await screen.findByRole("heading", { level: 3, name: "Current program reward" })).toBeInTheDocument();
    expect(screen.queryByText("Rewards policy unavailable")).toBeNull();
    expect(screen.queryByText("All milestones reached")).toBeNull();
  });

  it("keeps loaded content visible and deduplicates focus refreshes", async () => {
    render(<ReferralDashboardPage />);
    await screen.findByText("2,450");
    mocks.getSummary.mockReturnValue(neverResolves());
    mocks.getPoints.mockReturnValue(neverResolves());
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(screen.queryByText("Loading your referrals…")).toBeNull();
    expect(screen.getByText("2,450")).toBeInTheDocument();
    expect(mocks.getSummary).toHaveBeenCalledTimes(2);
    expect(mocks.getPoints).toHaveBeenCalledTimes(2);
  });

  it("shows rules independently of a pending summary and lets shared Back return to One", async () => {
    mocks.getSummary.mockReturnValue(neverResolves());
    render(<ReferralDashboardPage />);
    fireEvent.click(await screen.findByRole("button", { name: "How it works" }));
    expect(await screen.findByText("100 coins")).toBeInTheDocument();
    const navigate = ({ href }: { href: string }) => mocks.push(href);
    act(() => { navigateTopShellBack({ pathname: "/one/referrals", navigate }); });
    expect(screen.getByText("Loading your referrals…")).toBeInTheDocument();
    expect(mocks.push).not.toHaveBeenCalled();
    act(() => { navigateTopShellBack({ pathname: "/one/referrals", navigate }); });
    expect(mocks.push).toHaveBeenCalledWith("/one");
  });

  it("opens the device share sheet directly without social icons or a disclosure layer", async () => {
    publishValidatedAuthSessionOwner("user-a");
    const view = render(<ReferralDashboardPage />);
    const invite = await screen.findByRole("button", { name: "Invite" });
    fireEvent.click(invite);
    await waitFor(() => expect(mocks.shareLink).toHaveBeenCalledExactlyOnceWith({
      title: "Join me on Hushh One", text: "Join me on Hushh One", dialogTitle: "Share your invite", url: SUMMARY.link,
    }, expect.any(Function)));
    const isCurrent = mocks.shareLink.mock.calls.at(-1)![1] as () => boolean;
    expect(isCurrent()).toBe(true);
    expect(invite).not.toHaveAttribute("aria-expanded");
    expect(invite.querySelector("svg")).toBeNull();
    expect(screen.queryByRole("link", { name: "Share on WhatsApp" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Share by SMS" })).toBeNull();
    expect(screen.queryByRole("button", { name: "More share options" })).toBeNull();
    expect(unwindBackLayer("/one/referrals")).toBe(false);
    view.unmount();
    expect(isCurrent()).toBe(false);
    publishValidatedAuthSessionOwner(null);
  });
  it("renders Rules amounts from the active backend policy", async () => {
    mocks.getPolicy.mockResolvedValue({ version: 3, points: { qualified_referral_points: 123, flash_window_total_points: 246 }, streak_rules: { run_length_days: 3, bonus_points: 17 }, challenge_duration_days: 7, weekly_prizes_enabled: false });
    render(<ReferralDashboardPage />);
    await screen.findByRole("button", { name: "Invite" });
    expect(screen.queryByRole("region", { name: "How referrals work" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "How it works" }));
    expect(screen.queryByRole("button", { name: "View welcome screen" })).not.toBeInTheDocument();
    expect(await screen.findByText("123 coins")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Keep your streak" }).closest("article")).toHaveTextContent("+17 coins");
    expect(screen.getByRole("heading", { name: "Flash boost" }).closest("article")).toHaveTextContent("246 coins");
    act(() => { expect(unwindBackLayer("/one/referrals")).toBe(true); });
    expect(screen.queryByRole("region", { name: "How referrals work" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Invite" })).toBeInTheDocument();
    expect(mocks.push).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "How it works" }));
    act(() => { expect(unwindBackLayer("/one/referrals")).toBe(true); });
    expect(screen.queryByRole("region", { name: "How referrals work" })).not.toBeInTheDocument();
    expect(unwindBackLayer("/one/referrals")).toBe(false);
  });

  it.each([
    [0, "₹250 Amazon voucher", 10], [9, "₹250 Amazon voucher", 10],
    [10, "Wireless earbuds", 100], [99, "Wireless earbuds", 100],
    [100, "Apple Watch", 500], [499, "Apple Watch", 500],
    [500, "iPhone", 10000], [9999, "iPhone", 10000],
    [10000, null, null], [12000, null, null],
  ] as const)("selects the correct reward at %s joined referrals", async (count, title, threshold) => {
    const catalogue = [
      { milestone_key: "voucher_10", threshold: 10, reward: "₹250 Amazon voucher" },
      { milestone_key: "earbuds_100", threshold: 100, reward: "Wireless earbuds, worth ₹10,000" },
      { milestone_key: "airpods_500", threshold: 500, reward: "Apple Watch" },
      { milestone_key: "iphone_10000", threshold: 10000, reward: "iPhone" },
    ];
    const next = catalogue.find((entry) => entry.threshold === threshold);
    mocks.getMilestones.mockResolvedValue({
      joined_referral_count: count,
      earned: catalogue.filter((entry) => entry.threshold <= count).map((entry) => ({ ...entry, earned_at: "2026-10-14T00:00:00Z" })),
      next_milestone: next ? { ...next, progress: count } : null,
      available_milestones: catalogue,
    });
    await act(async () => { render(<ReferralDashboardPage />); });
    await screen.findByRole("button", { name: "Invite" });
    fireEvent.click(screen.getByRole("tab", { name: "Rewards" }));
    expect(within(screen.getByRole("region", { name: "Rewards" })).getAllByRole("heading", { level: 4 })).toHaveLength(4);
    if (title && threshold) {
      expect(screen.getByRole("heading", { level: 3, name: title })).toBeInTheDocument();
      expect(screen.getByRole("progressbar", { name: `${title} milestone` })).toHaveAttribute(
        "aria-valuetext", `${Number(count).toLocaleString("en-IN")} of ${threshold.toLocaleString("en-IN")} joined referrals; ${(threshold - Number(count)).toLocaleString("en-IN")} more to go`,
      );
    } else {
      expect(screen.getByText("All milestones reached")).toBeInTheDocument();
      expect(within(screen.getByRole("region", { name: "Rewards" })).queryByRole("progressbar")).toBeNull();
    }
    expect(screen.queryByText("hushh_tee")).toBeNull();
  });

  it("omits historical AirPods from the board and keeps other saved rewards and confirmation", async () => {
    mocks.getMilestones.mockResolvedValue({
      joined_referral_count: 10000,
      earned: [
        { milestone_key: "voucher_10", reward: "₹250 Amazon voucher", earned_at: "2026-10-01T00:00:00Z" },
        { milestone_key: "earbuds_100", reward: "Wireless earbuds", earned_at: "2026-10-01T00:00:00Z" },
        { milestone_key: "airpods_500", reward: "Apple AirPods, worth ₹30,000", earned_at: "2026-10-01T00:00:00Z" },
      ],
      next_milestone: { milestone_key: "iphone_10000", threshold: 10000, reward: "iPhone", progress: 10000 },
      available_milestones: [
        { milestone_key: "voucher_10", threshold: 10, reward: "$25 Amazon voucher" },
        { milestone_key: "earbuds_100", threshold: 100, reward: "Wireless earbuds" },
        { milestone_key: "airpods_500", threshold: 500, reward: "Apple Watch" },
        { milestone_key: "iphone_10000", threshold: 10000, reward: "iPhone" },
      ],
    });
    await act(async () => { render(<ReferralDashboardPage />); });
    await screen.findByRole("button", { name: "Invite" });
    fireEvent.click(screen.getByRole("tab", { name: "Rewards" }));
    const rewards = within(screen.getByRole("region", { name: "Rewards" }));
    expect(rewards.queryByRole("heading", { level: 4, name: "Apple AirPods" })).toBeNull();
    expect(rewards.queryByText("Apple Watch")).not.toBeInTheDocument();
    expect(rewards.queryByRole("img", { name: "Apple AirPods" })).toBeNull();
    expect(rewards.getByText("2 of 3 unlocked")).toBeInTheDocument();
    expect(rewards.getByRole("heading", { level: 4, name: "iPhone" }).closest("[data-reward]")).toHaveAttribute("data-reward-state", "next");
    expect(rewards.queryByText(/AirPods/i)).toBeNull();
    expect(rewards.queryByRole("region", { name: "Previously earned rewards" })).toBeNull();
    expect(rewards.getByRole("heading", { level: 4, name: "₹250 Amazon voucher" })).toBeInTheDocument();
    expect(rewards.getByText("Your reward is being confirmed.")).toBeInTheDocument();
    expect(rewards.queryByText("All milestones reached")).not.toBeInTheDocument();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.workspaceOptions = null;
    mocks.getCircleWarsState.mockReset().mockReturnValue(neverResolves());
    mocks.optInCircleWars.mockReset();
    mocks.listCircles.mockReset();
    mocks.shareLink.mockResolvedValue("web-share");
    CacheService.getInstance().clear();
    mocks.recordAppOpen.mockReturnValue(neverResolves());
    mocks.hasSeenReferralIntroduction.mockReset().mockResolvedValue(true);
    mocks.markReferralIntroductionSeen.mockReset().mockResolvedValue(undefined);
    currentUser = { uid: "user-a", getIdToken: mocks.getIdToken };
    publishValidatedAuthSessionOwner("user-a");
    mocks.getHandle.mockResolvedValue({ handle: "existing-handle" });
    mocks.setHandle.mockImplementation(async ({ handle }) => { mocks.getHandle.mockResolvedValue({ handle }); return { handle }; });
    mocks.clearHandle.mockImplementation(async () => { mocks.getHandle.mockResolvedValue({ handle: null }); return { handle: null }; });
    mocks.getIdToken.mockResolvedValue("token-a");
    mocks.getSummary.mockResolvedValue(SUMMARY);
    mocks.getPoints.mockResolvedValue({ points: 2450, coins: 2450 });
    mocks.getPolicy.mockResolvedValue({ version: 2, points: { qualified_referral_points: 100, flash_window_total_points: 200, streak_three_day_bonus_points: 15 }, streak_rules: { run_length_days: 3, bonus_points: 15 }, challenge_duration_days: 7, weekly_prizes_enabled: false });
    mocks.getLeaderboard.mockResolvedValue({
      snapshot_generated_at: null,
      entries: [],
      viewer: null,
      stale: true,
    });
    mocks.getCircleLeaderboard.mockResolvedValue({ teams: [] });
    mocks.getMilestones.mockResolvedValue({
      joined_referral_count: 11,
      earned: [],
      next_milestone: { milestone_key: "earbuds_100", threshold: 100, reward: "Wireless earbuds", progress: 11 },
    });
    mocks.getEngagement.mockResolvedValue({
      streak: { current_run_days: 6, run_length_days: 9 },
      flash: { active: false, ends_at: null },
    });
    mocks.getCircleSelection.mockResolvedValue({ circle_id: null });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens the dashboard directly without reading or writing welcome preferences", async () => {
    mocks.hasSeenReferralIntroduction.mockResolvedValue(false);
    render(<ReferralDashboardPage />);
    expect(await screen.findByText("2,450")).toBeInTheDocument();
    expect(screen.queryByText("Your agents. Yours to own.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "View welcome screen" })).not.toBeInTheDocument();
    expect(mocks.hasSeenReferralIntroduction).not.toHaveBeenCalled();
    expect(mocks.markReferralIntroductionSeen).not.toHaveBeenCalled();
  });

  it("keeps the reference colours through a route-scoped accent override", async () => {
    render(<ReferralDashboardPage />);

    await screen.findByRole("button", { name: "Invite" });

    const inviteButton = screen.getByRole("button", { name: "Invite" });
    // The shared token is deliberately overridden at this route, so a saved
    // account accent cannot recolour the approved referral design.
    const css = readFileSync(path.join(process.cwd(), "app/globals.css"), "utf8");
    const routeStyle = document.createElement("style");
    routeStyle.textContent = css.match(/^\.referral-dashboard(?:\s*,\s*\[data-referral-introduction="true"\])?\s*\{[^}]*\}/m)?.[0] ?? "";
    document.head.appendChild(routeStyle);
    try {
      const dashboard = inviteButton.closest(".referral-dashboard")!;
      expect(getComputedStyle(dashboard).getPropertyValue("--app-accent").trim()).toBe("#007aff");
    } finally {
      routeStyle.remove();
    }
  });

  it("shows the Day streak flame for an active streak and marks it accessibly", async () => {
    render(<ReferralDashboardPage />);

    expect(await screen.findByText("6")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "6 day streak" })).toBeInTheDocument();
    expect(screen.queryByText("9-day bonus target")).not.toBeInTheDocument();
    expect(screen.queryByText(/best run is/)).toBeNull();
  });

  it("never turns an unavailable streak into a zero", async () => {
    mocks.getEngagement.mockRejectedValue(new Error("network"));

    render(<ReferralDashboardPage />);

    const cell = await screen.findByRole("region", { name: "Referral streak" });
    expect(within(cell).getByText("—")).toBeInTheDocument();
    expect(within(cell).queryByText("0")).toBeNull();
    expect(within(cell).queryByRole("img")).toBeNull();
  });

  it("keeps personal points visible when the leaderboard fails", async () => {
    mocks.getLeaderboard.mockRejectedValue(new Error("network"));

    render(<ReferralDashboardPage />);

    expect(await screen.findByText("2,450")).toBeInTheDocument();
    const rankLabel = within(screen.getByRole("region", { name: "Your progress" })).getByText("Rank");
    const rankCell = rankLabel.parentElement as HTMLElement;
    expect(within(rankCell).getByText("Unable to load")).toBeInTheDocument();
  });

  it("discards a stale account's in-flight response after an account switch", async () => {
    let resolvePointsForA: ((value: { points: number; coins: number }) => void) | undefined;
    mocks.getPoints.mockImplementation(() => {
      return new Promise((resolve) => {
        resolvePointsForA = resolve;
      });
    });

    const { rerender } = render(<ReferralDashboardPage />);
    await screen.findByRole("button", { name: "Invite" });

    // Switch accounts before account A's points request resolves.
    currentUser = { uid: "user-b", getIdToken: mocks.getIdToken };
    mocks.getPoints.mockResolvedValue({ points: 9, coins: 9 });
    rerender(<ReferralDashboardPage />);
    await screen.findByText("9");

    // Account A's late response must not overwrite account B's real balance.
    await act(async () => {
      resolvePointsForA?.({ points: 2450, coins: 2450 });
    });
    expect(screen.getByText("9")).toBeInTheDocument();
    expect(screen.queryByText("2,450")).toBeNull();
    // Returning to A must not resurrect its cancelled request through memory cache.
    currentUser = { uid: "user-a", getIdToken: mocks.getIdToken };
    mocks.getPoints.mockReturnValue(neverResolves());
    rerender(<ReferralDashboardPage />);
    expect(screen.queryByText("2,450")).toBeNull();
  });

  it("shows legacy earnings and joined progress without points or qualification subtitles", async () => {
    mocks.getPoints.mockResolvedValue({ points: 50, coins: 50 });
    mocks.getSummary.mockResolvedValue({ ...SUMMARY, joined_count: 2, total_count: 2, qualified_count: 0,
      in_progress_count: 2, referrals: ["one","two"].map((id) => ({id,display_name:id,status:"In progress",step:"Finish setup",started_on:"2026-10-14"})) });
    mocks.getMilestones.mockResolvedValue({joined_referral_count:2,lifetime_qualified_count:0,earned:[],
      next_milestone:{milestone_key:"voucher_10",threshold:10,reward:"Amazon voucher",progress:2},
      available_milestones:[{milestone_key:"voucher_10",threshold:10,reward:"Amazon voucher"}]});
    render(<ReferralDashboardPage />);
    expect(await screen.findByText("50")).toBeInTheDocument();
    expect(screen.queryByText(/total points/i)).toBeNull();
    const referrals=screen.getAllByText("Referrals").find((node)=>node.closest(".referral-stat"))!.closest(".referral-stat")!;
    expect(within(referrals as HTMLElement).getByText("2")).toBeInTheDocument();
    expect(referrals).not.toHaveTextContent(/qualified|in progress/i);
    expect(screen.queryByText("In progress")).toBeNull();
    fireEvent.click(screen.getByRole("tab",{name:"Rewards"}));
    expect(screen.getByText("2 / 10 referrals")).toBeInTheDocument();
    expect(screen.getByText("20% complete")).toBeInTheDocument();
    expect(screen.queryByRole("button",{name:"Claim reward"})).toBeNull();
  });

  it("retains real warm values on navigation and reports refresh failure", async () => {
    const first=render(<ReferralDashboardPage />);
    await screen.findByText("2,450");first.unmount();
    mocks.getPoints.mockRejectedValue(new Error("offline"));
    render(<ReferralDashboardPage />);
    expect(screen.getByText("2,450")).toBeInTheDocument();
    expect(await screen.findByRole("status")).toHaveTextContent("Showing the last update");
    CacheService.getInstance().invalidateUser("user-a");
    expect(CacheService.getInstance().peek("referral_dashboard_user-a_points")).toBeNull();
  });

  it("keeps an off-page viewer discoverable without adding an eleventh list row", async () => {
    mocks.getLeaderboard.mockResolvedValue({entries:[],viewer:{rank:41,points:50,handle:"safe-handle",is_viewer:true},stale:false,snapshot_generated_at:"2026-10-14T00:00:00Z"});
    render(<ReferralDashboardPage />);
    await screen.findByText("#41");
    fireEvent.click(screen.getByRole("tab",{name:"Ranking"}));
    expect(screen.getByRole("button", { name: "Your rank #41" })).toBeInTheDocument();
    expect(screen.queryByText("safe-handle")).toBeNull();
  });

  it("records only visible dashboard days at the server midnight and retries failures", async () => {
    vi.useFakeTimers();
    const onRecorded=vi.fn();
    mocks.recordAppOpen.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({server_now:"2026-10-14T18:29:59Z",next_day_at:"2026-10-15T00:00:00+05:30"}).mockResolvedValue({server_now:"2026-10-14T18:30:00Z",next_day_at:"2026-10-16T00:00:00+05:30"});
    const hook=renderHook(()=>useDailyAppActivity(currentUser as Parameters<typeof useDailyAppActivity>[0],onRecorded));
    await act(async()=>{});
    expect(onRecorded).not.toHaveBeenCalled();
    await act(async()=>{window.dispatchEvent(new Event("online"));});
    expect(onRecorded).toHaveBeenCalledTimes(1);
    await act(async()=>{await vi.advanceTimersByTimeAsync(1025);});
    expect(onRecorded).toHaveBeenCalledTimes(2);
    Object.defineProperty(document,"visibilityState",{configurable:true,value:"hidden"});
    await act(async()=>{await vi.advanceTimersByTimeAsync(86_400_025);});
    expect(onRecorded).toHaveBeenCalledTimes(2);
    Object.defineProperty(document,"visibilityState",{configurable:true,value:"visible"});
    await act(async()=>{document.dispatchEvent(new Event("visibilitychange"));});
    expect(onRecorded).toHaveBeenCalledTimes(3);
    hook.unmount();
  });
});
