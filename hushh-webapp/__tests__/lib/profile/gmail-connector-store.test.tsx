import { act, renderHook, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const trackEventMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/observability/client", () => ({
  trackEvent: trackEventMock,
}));

vi.mock("@/lib/services/app-background-task-service", () => ({
  AppBackgroundTaskService: {
    getTask: vi.fn(() => null),
    startTask: vi.fn(),
    updateTask: vi.fn(),
    failTask: vi.fn(),
    cancelTask: vi.fn(),
    completeTask: vi.fn(),
  },
}));

vi.mock("@/lib/services/gmail-receipts-service", () => ({
  GmailReceiptsService: {
    getStatus: vi.fn(),
    reconcile: vi.fn(),
    disconnect: vi.fn(),
    syncNow: vi.fn(),
    getSyncRun: vi.fn(),
  },
}));

import {
  beginGmailOAuthCompletion,
  clearConnectorStatus,
  failGmailOAuthCompletion,
  getConnectorView,
  primeConnectorStatus,
  useGmailConnectorStatus,
} from "@/lib/profile/gmail-connector-store";
import { OwnerPodError } from "@/lib/services/owner-pod-crypto";
import { AppBackgroundTaskService } from "@/lib/services/app-background-task-service";
import { CacheService } from "@/lib/services/cache-service";
import { GmailReceiptsService } from "@/lib/services/gmail-receipts-service";
import { getCachedGmailReceipts, primeCachedGmailReceipts } from "@/lib/profile/gmail-receipts-cache";

describe("gmail-connector-store", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearConnectorStatus("user-snapshot");
    clearConnectorStatus("user-hook");
    clearConnectorStatus("user-backfill");
    clearConnectorStatus("user-backfill-complete");
    clearConnectorStatus("user-cancelled-poll");
    if (typeof window !== "undefined") {
      window.sessionStorage.clear();
    }
  });

  it("gates every background sync outcome against the active connector owner", () => {
    const source = readFileSync(
      join(process.cwd(), "lib/profile/gmail-connector-store.ts"),
      "utf8",
    );
    expect(source).toContain("activeConnectorOwnerId !== userId");
    expect(source.match(/trackEvent\("gmail_sync_result"/g)).toHaveLength(1);
  });

  it("returns a stable snapshot object until the entry actually changes", () => {
    const emptyFirst = getConnectorView("user-snapshot");
    const emptySecond = getConnectorView("user-snapshot");
    expect(emptyFirst).toBe(emptySecond);

    primeConnectorStatus({
      userId: "user-snapshot",
      status: {
        configured: true,
        connected: true,
        status: "connected",
        google_email: "akshat@hushh.ai",
        scope_csv: "gmail.readonly",
        auto_sync_enabled: true,
        revoked: false,
        connection_state: "connected",
        sync_state: "idle",
        bootstrap_state: "completed",
        watch_status: "active",
        needs_reauth: false,
      },
      source: "status",
    });

    const populatedFirst = getConnectorView("user-snapshot");
    const populatedSecond = getConnectorView("user-snapshot");
    expect(populatedFirst).toBe(populatedSecond);
    expect(populatedFirst).not.toBe(emptyFirst);
    expect(populatedFirst.status?.google_email).toBe("akshat@hushh.ai");
  });

  it("clears warm receipt rows when Chat's shared connector action disconnects", async () => {
    const userId = "user-chat-disconnect";
    primeConnectorStatus({
      userId,
      status: {
        configured: true, connected: true, status: "connected", scope_csv: "gmail.readonly",
        auto_sync_enabled: true, revoked: false, last_sync_status: "idle",
      },
    });
    primeCachedGmailReceipts({
      userId, accountKey: "mail@example.com",
      response: {
        items: [{ id: 1, source_kind: "gmail_live", source_id: "source-1", gmail_message_id: "message-1" }],
        page: 1, per_page: 20, total: 1, has_more: false,
      },
    });
    vi.mocked(GmailReceiptsService.disconnect).mockResolvedValue({
      configured: true, connected: false, status: "disconnected", scope_csv: "",
      auto_sync_enabled: false, revoked: false, last_sync_status: "idle",
    });
    const hook = renderHook(() => useGmailConnectorStatus({
      userId, idTokenProvider: async () => "id-token",
    }));

    await act(async () => { await hook.result.current.disconnectGmail(); });

    expect(getCachedGmailReceipts(userId, "mail@example.com")).toBeNull();
    expect(hook.result.current.status?.connected).toBe(false);
    hook.unmount();
    clearConnectorStatus(userId);
  });

  it("purges only the disconnected owner's Mail copies without opening Mail", async () => {
    const userId = "owner-disconnecting";
    const cache = CacheService.getInstance();
    const keys = [`mail_overview_${userId}_inventory`, `mail_brief_${userId}_primary`, `mail_attention_count_${userId}`];
    const other = "mail_overview_another_inventory";
    for (const key of [...keys, other]) cache.set(key, 1);
    vi.mocked(GmailReceiptsService.disconnect).mockResolvedValueOnce({
      configured: true, connected: false, status: "disconnected", scope_csv: "",
      auto_sync_enabled: false, revoked: false, last_sync_status: "idle",
    });
    const hook = renderHook(() => useGmailConnectorStatus({
      userId, idTokenProvider: async () => "id-token",
    }));
    try {
      await act(async () => { await hook.result.current.disconnectGmail(); });
      expect(keys.map((key) => cache.get(key))).toEqual([null, null, null]);
      expect(cache.get(other)).toBe(1);
    } finally {
      hook.unmount();
      clearConnectorStatus(userId);
      for (const key of [...keys, other]) cache.invalidate(key);
    }
  });

  it("does not restore connected status from a request started before disconnect", async () => {
    const userId = "user-racing-disconnect";
    let releaseStatus!: (status: Awaited<ReturnType<typeof GmailReceiptsService.getStatus>>) => void;
    vi.mocked(GmailReceiptsService.getStatus).mockImplementationOnce(() =>
      new Promise((resolve) => { releaseStatus = resolve; }));
    vi.mocked(GmailReceiptsService.disconnect).mockResolvedValue({
      configured: true, connected: false, status: "disconnected", scope_csv: "",
      auto_sync_enabled: false, revoked: false, last_sync_status: "idle",
    });
    const hook = renderHook(() => useGmailConnectorStatus({
      userId, idTokenProvider: async () => "id-token",
    }));
    await waitFor(() => expect(GmailReceiptsService.getStatus).toHaveBeenCalled());

    await act(async () => { await hook.result.current.disconnectGmail(); });
    await act(async () => {
      releaseStatus({
        configured: true, connected: true, status: "connected", scope_csv: "gmail.readonly",
        auto_sync_enabled: true, revoked: false, last_sync_status: "idle",
      });
      await Promise.resolve();
    });

    expect(getConnectorView(userId).status?.connected).toBe(false);
    hook.unmount();
    clearConnectorStatus(userId);
  });

  it("keeps a direct OAuth completion in memory and clears it only on a verified outcome", () => {
    beginGmailOAuthCompletion("user-oauth-return");
    expect(getConnectorView("user-oauth-return")).toMatchObject({
      loadingStatus: true,
      oauthCompletionPending: true,
    });
    expect(
      window.sessionStorage.getItem("kai_gmail_connector_cache_v1"),
    ).not.toContain('"isOAuthCompletionPending":true');

    primeConnectorStatus({
      userId: "user-oauth-return",
      source: "status",
      status: {
        configured: true,
        connected: false,
        status: "disconnected",
        scope_csv: "",
        auto_sync_enabled: false,
        revoked: false,
      },
    });
    expect(getConnectorView("user-oauth-return").oauthCompletionPending).toBe(true);

    failGmailOAuthCompletion(
      "user-oauth-return",
      "Gmail connection could not be completed.",
    );
    expect(getConnectorView("user-oauth-return")).toMatchObject({
      loadingStatus: false,
      oauthCompletionPending: false,
    });
    clearConnectorStatus("user-oauth-return");
  });

  it("keeps same-run receipt progress monotonic when a lagging status response arrives", () => {
    const baseStatus = {
      configured: true,
      connected: true,
      status: "connected" as const,
      google_email: "progress@hushh.ai",
      scope_csv: "gmail.readonly",
      auto_sync_enabled: true,
      revoked: false,
      connection_state: "connected" as const,
      sync_state: "bootstrap_running" as const,
      bootstrap_state: "running" as const,
      watch_status: "active" as const,
      needs_reauth: false,
      last_sync_status: "running" as const,
    };

    primeConnectorStatus({
      userId: "user-progress",
      source: "status",
      status: {
        ...baseStatus,
        latest_run: {
          run_id: "run_progress",
          user_id: "user-progress",
          trigger_source: "connect",
          sync_mode: "bootstrap",
          status: "running",
          listed_count: 40,
          filtered_count: 16,
          synced_count: 12,
          extracted_count: 8,
          duplicates_dropped: 2,
          extraction_success_rate: 0.9,
        },
      },
    });

    primeConnectorStatus({
      userId: "user-progress",
      source: "status",
      status: {
        ...baseStatus,
        latest_run: {
          run_id: "run_progress",
          user_id: "user-progress",
          trigger_source: "connect",
          sync_mode: "bootstrap",
          status: "queued",
          listed_count: 0,
          filtered_count: 0,
          synced_count: 0,
          extracted_count: 0,
          duplicates_dropped: 0,
          extraction_success_rate: 0,
        },
      },
    });

    const view = getConnectorView("user-progress");
    expect(view.syncRun).toEqual(
      expect.objectContaining({
        status: "running",
        listed_count: 40,
        filtered_count: 16,
        synced_count: 12,
        extracted_count: 8,
      }),
    );
    clearConnectorStatus("user-progress");
  });

  it("renders the hook without triggering an external-store snapshot loop", () => {
    primeConnectorStatus({
      userId: "user-hook",
      status: {
        configured: true,
        connected: true,
        status: "connected",
        google_email: "user-hook@hushh.ai",
        scope_csv: "gmail.readonly",
        auto_sync_enabled: true,
        revoked: false,
        connection_state: "connected",
        sync_state: "idle",
        bootstrap_state: "completed",
        watch_status: "active",
        needs_reauth: false,
      },
      source: "status",
    });

    const { result, rerender } = renderHook(
      ({ userId }) =>
        useGmailConnectorStatus({
          userId,
          enabled: false,
        }),
      {
        initialProps: {
          userId: "user-hook",
        },
      },
    );

    expect(result.current.status?.google_email).toBe("user-hook@hushh.ai");
    rerender({ userId: "user-hook" });
    expect(result.current.status?.google_email).toBe("user-hook@hushh.ai");
  });

  it("falls back to a plain status fetch when reconcile times out", async () => {
    vi.mocked(GmailReceiptsService.reconcile).mockRejectedValueOnce(
      new Error(
        "Gmail is taking too long to respond right now. Please try again in a moment.",
      ),
    );
    vi.mocked(GmailReceiptsService.getStatus).mockResolvedValue({
      configured: true,
      connected: true,
      status: "connected",
      google_email: "fallback@hushh.ai",
      scope_csv: "gmail.readonly",
      auto_sync_enabled: true,
      revoked: false,
      connection_state: "connected",
      sync_state: "idle",
      bootstrap_state: "completed",
      watch_status: "active",
      needs_reauth: false,
    } as Awaited<ReturnType<typeof GmailReceiptsService.getStatus>>);

    const { result } = renderHook(() =>
      useGmailConnectorStatus({
        userId: "user-hook",
        enabled: true,
        idTokenProvider: async () => "id-token",
      }),
    );

    await waitFor(() => {
      expect(GmailReceiptsService.getStatus).toHaveBeenCalled();
    });

    vi.mocked(GmailReceiptsService.getStatus).mockClear();

    await act(async () => {
      await result.current.refreshStatus({ force: true });
    });

    await waitFor(() => {
      expect(GmailReceiptsService.reconcile).toHaveBeenCalled();
      expect(GmailReceiptsService.getStatus).toHaveBeenCalled();
      expect(result.current.status?.google_email).toBe("fallback@hushh.ai");
    });
    expect(GmailReceiptsService.getStatus).toHaveBeenCalledWith({
      idToken: "id-token",
      userId: "user-hook",
      force: true,
    });
  });

  it("backs off automatic status retries after a failure while allowing an explicit retry", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const userId = "user-status-cooldown";
    vi.mocked(GmailReceiptsService.getStatus).mockRejectedValue(
      new Error("Gmail status unavailable"),
    );

    try {
      const { result, rerender } = renderHook(
        ({ enabled }) =>
          useGmailConnectorStatus({
            userId,
            enabled,
            idTokenProvider: async () => "id-token",
          }),
        { initialProps: { enabled: true } },
      );

      await waitFor(() => {
        expect(GmailReceiptsService.getStatus).toHaveBeenCalledTimes(1);
        expect(result.current.statusError).toBeTruthy();
      });

      rerender({ enabled: false });
      rerender({ enabled: true });
      await Promise.resolve();

      expect(GmailReceiptsService.getStatus).toHaveBeenCalledTimes(1);

      await act(async () => {
        await result.current.refreshStatus({
          force: true,
          reconcile: false,
        });
      });

      expect(GmailReceiptsService.getStatus).toHaveBeenCalledTimes(2);
    } finally {
      errorSpy.mockRestore();
      clearConnectorStatus(userId);
    }
  });

  it("treats enrollment denied to the reviewer as an unavailable Mail status", async () => {
    const userId = "user-pod-admission-denied";
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.mocked(GmailReceiptsService.getStatus).mockRejectedValue(
      new OwnerPodError("POD_ENROLLMENT_REQUIRES_OWNER_SESSION"),
    );

    try {
      const { result } = renderHook(() => useGmailConnectorStatus({
        userId,
        idTokenProvider: async () => "id-token",
      }));
      await waitFor(() => expect(result.current.statusError).toBeTruthy());
      expect(error).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith("[gmail-connector-store] Mail status requires an owner session.");
    } finally {
      error.mockRestore();
      warn.mockRestore();
      clearConnectorStatus(userId);
    }
  });

  it("uses a fresh persisted-status read when an OAuth popup closes", async () => {
    const connected = {
      configured: true,
      connected: true,
      status: "connected",
      google_email: "recovered@hushh.ai",
      scope_csv: "gmail.readonly",
      auto_sync_enabled: true,
      revoked: false,
      connection_state: "connected",
      sync_state: "idle",
      bootstrap_state: "completed",
      watch_status: "active",
      needs_reauth: false,
    } as Awaited<ReturnType<typeof GmailReceiptsService.getStatus>>;
    // The service's short-lived cache can still hold the pre-OAuth result.
    // Only forwarding force bypasses it and observes the committed connection.
    vi.mocked(GmailReceiptsService.getStatus).mockImplementation(async ({ force }) =>
      force ? connected : { ...connected, connected: false, status: "disconnected" },
    );

    const { result } = renderHook(() =>
      useGmailConnectorStatus({
        userId: "user-popup-recovery",
        enabled: true,
        idTokenProvider: async () => "id-token",
      }),
    );

    await waitFor(() => expect(GmailReceiptsService.getStatus).toHaveBeenCalled());
    expect(result.current.status?.connected).toBe(false);
    vi.mocked(GmailReceiptsService.getStatus).mockClear();

    await act(async () => {
      await result.current.refreshStatus({ force: true, reconcile: false });
    });

    expect(GmailReceiptsService.getStatus).toHaveBeenCalledWith({
      idToken: "id-token",
      userId: "user-popup-recovery",
      force: true,
    });
    expect(result.current.status?.connected).toBe(true);
    expect(GmailReceiptsService.reconcile).not.toHaveBeenCalled();
  });

  it("keeps a timed-out active run in a stale running state instead of collapsing to idle", async () => {
    const owner = renderHook(() =>
      useGmailConnectorStatus({ userId: "user-timeout", enabled: false }),
    );
    let nowMs = 0;
    const setTimeoutSpy = vi.spyOn(window, "setTimeout").mockImplementation(((
      handler: TimerHandler,
      _timeout?: number,
      ...args: unknown[]
    ) => {
      if (_timeout === 10_000) return realTimeout(handler, _timeout, ...args);
      if (typeof handler === "function") {
        queueMicrotask(() => handler(...args));
      }
      return 0 as unknown as number;
    }) as typeof window.setTimeout);
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      nowMs = 0;
      const activeRun = {
        run_id: "run_timeout",
        user_id: "user-timeout",
        trigger_source: "connect",
        sync_mode: "bootstrap",
        status: "running",
        listed_count: 2,
        filtered_count: 1,
        synced_count: 1,
        extracted_count: 1,
        duplicates_dropped: 0,
        extraction_success_rate: 1,
      } as const;

      vi.mocked(GmailReceiptsService.getSyncRun).mockImplementation(
        async () => {
          nowMs = 2 * 60 * 1000 + 1;
          return {
            run: activeRun,
          };
        },
      );
      vi.mocked(GmailReceiptsService.reconcile).mockResolvedValue({
        configured: true,
        connected: true,
        status: "connected",
        google_email: "timeout@hushh.ai",
        scope_csv: "gmail.readonly",
        auto_sync_enabled: true,
        revoked: false,
        connection_state: "connected",
        sync_state: "bootstrap_running",
        bootstrap_state: "running",
        watch_status: "active",
        needs_reauth: false,
        last_sync_status: "running",
        latest_run: activeRun,
      } as Awaited<ReturnType<typeof GmailReceiptsService.reconcile>>);

      primeConnectorStatus({
        userId: "user-timeout",
        status: {
          configured: true,
          connected: true,
          status: "connected",
          google_email: "timeout@hushh.ai",
          scope_csv: "gmail.readonly",
          auto_sync_enabled: true,
          revoked: false,
          connection_state: "connected",
          sync_state: "bootstrap_running",
          bootstrap_state: "running",
          watch_status: "active",
          needs_reauth: false,
          last_sync_status: "running",
          latest_run: activeRun,
        },
        source: "status",
        idTokenProvider: async () => "id-token",
      });

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(GmailReceiptsService.getSyncRun).toHaveBeenCalledWith({
        idToken: "id-token",
        userId: "user-timeout",
        runId: "run_timeout",
      });

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(GmailReceiptsService.reconcile).toHaveBeenCalledTimes(1);
      expect(trackEventMock).toHaveBeenCalledTimes(1);
      expect(trackEventMock).toHaveBeenCalledWith("gmail_sync_result", {
        action: "poll",
        result: "error",
      });

      const view = getConnectorView("user-timeout");
      expect(view.presentation.state).toBe("syncing");
      expect(view.syncingRun).toBe(true);
      expect(view.isStale).toBe(true);
      clearConnectorStatus("user-timeout");
    } finally {
      owner.unmount();
      setTimeoutSpy.mockRestore();
      dateNowSpy.mockRestore();
    }
  });

  it("records a run that completes during the final polling backoff as success", async () => {
    const owner = renderHook(() =>
      useGmailConnectorStatus({ userId: "user-final-refresh", enabled: false }),
    );
    let nowMs = 0;
    const setTimeoutSpy = vi.spyOn(window, "setTimeout").mockImplementation(((
      handler: TimerHandler,
      _timeout?: number,
      ...args: unknown[]
    ) => {
      if (typeof handler === "function") queueMicrotask(() => handler(...args));
      return 0 as unknown as number;
    }) as typeof window.setTimeout);
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      const activeRun = {
        run_id: "run-final-refresh",
        user_id: "user-final-refresh",
        trigger_source: "connect",
        sync_mode: "bootstrap",
        status: "running",
        listed_count: 2,
        filtered_count: 1,
        synced_count: 1,
        extracted_count: 1,
        duplicates_dropped: 0,
        extraction_success_rate: 1,
      } as const;
      const completedRun = { ...activeRun, status: "completed" as const };
      vi.mocked(GmailReceiptsService.getSyncRun).mockImplementation(async () => {
        nowMs = 2 * 60 * 1000 + 1;
        return { run: activeRun };
      });
      vi.mocked(GmailReceiptsService.reconcile).mockResolvedValue({
        configured: true,
        connected: true,
        status: "connected",
        scope_csv: "gmail.readonly",
        auto_sync_enabled: true,
        revoked: false,
        last_sync_status: "completed",
        latest_run: completedRun,
      } as Awaited<ReturnType<typeof GmailReceiptsService.reconcile>>);

      primeConnectorStatus({
        userId: "user-final-refresh",
        status: {
          configured: true,
          connected: true,
          status: "connected",
          scope_csv: "gmail.readonly",
          auto_sync_enabled: true,
          revoked: false,
          last_sync_status: "running",
          latest_run: activeRun,
        },
        source: "status",
        idTokenProvider: async () => "id-token",
      });

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(trackEventMock).toHaveBeenCalledWith("gmail_sync_result", {
        action: "complete",
        result: "success",
      });
      expect(trackEventMock).not.toHaveBeenCalledWith(
        "gmail_sync_result",
        expect.objectContaining({ action: "poll" }),
      );
      expect(getConnectorView("user-final-refresh").syncingRun).toBe(false);
      clearConnectorStatus("user-final-refresh");
    } finally {
      owner.unmount();
      setTimeoutSpy.mockRestore();
      dateNowSpy.mockRestore();
    }
  });

  it("does not erase a replacement generation after cancellation during the final refresh", async () => {
    let nowMs = 0;
    let resolveFinalStatus:
      | ((
          status: Awaited<ReturnType<typeof GmailReceiptsService.reconcile>>,
        ) => void)
      | null = null;
    const setTimeoutSpy = vi.spyOn(window, "setTimeout").mockImplementation(((
      handler: TimerHandler,
      _timeout?: number,
      ...args: unknown[]
    ) => {
      if (typeof handler === "function") queueMicrotask(() => handler(...args));
      return 0 as unknown as number;
    }) as typeof window.setTimeout);
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      const activeRun = {
        run_id: "run-final-cancel",
        user_id: "user-final-cancel",
        trigger_source: "connect",
        sync_mode: "bootstrap",
        status: "running",
        listed_count: 1,
        filtered_count: 1,
        synced_count: 0,
        extracted_count: 0,
        duplicates_dropped: 0,
        extraction_success_rate: 0,
      } as const;
      vi.mocked(GmailReceiptsService.getSyncRun).mockImplementation(
        async ({ runId }) => {
          if (runId === activeRun.run_id) {
            nowMs = 2 * 60 * 1000 + 1;
            return { run: activeRun };
          }
          return new Promise(() => undefined);
        },
      );
      vi.mocked(GmailReceiptsService.reconcile).mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveFinalStatus = resolve;
          }),
      );

      primeConnectorStatus({
        userId: "user-final-cancel",
        status: {
          configured: true,
          connected: true,
          status: "connected",
          scope_csv: "gmail.readonly",
          auto_sync_enabled: true,
          revoked: false,
          last_sync_status: "running",
          latest_run: activeRun,
        },
        source: "status",
        idTokenProvider: async () => "id-token",
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(GmailReceiptsService.reconcile).toHaveBeenCalledTimes(1);

      clearConnectorStatus("user-final-cancel");
      const replacementRun = {
        ...activeRun,
        run_id: "run-replacement",
        status: "running" as const,
      };
      const replacementStatus = {
        configured: true,
        connected: true,
        status: "connected",
        scope_csv: "gmail.readonly",
        auto_sync_enabled: true,
        revoked: false,
        last_sync_status: "running",
        latest_run: replacementRun,
      };
      primeConnectorStatus({
        userId: "user-final-cancel",
        status: replacementStatus,
        source: "status",
        idTokenProvider: async () => "replacement-token",
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      resolveFinalStatus?.({
        configured: true,
        connected: true,
        status: "connected",
        scope_csv: "gmail.readonly",
        auto_sync_enabled: true,
        revoked: false,
        last_sync_status: "completed",
        latest_run: { ...activeRun, status: "completed" },
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(trackEventMock).not.toHaveBeenCalledWith(
        "gmail_sync_result",
        expect.anything(),
      );
      expect(getConnectorView("user-final-cancel").status).toMatchObject({
        latest_run: { run_id: "run-replacement" },
      });
      primeConnectorStatus({
        userId: "user-final-cancel",
        status: replacementStatus,
        source: "status",
        idTokenProvider: async () => "replacement-token",
      });
      await act(async () => Promise.resolve());
      expect(GmailReceiptsService.getSyncRun).toHaveBeenCalledTimes(2);
    } finally {
      clearConnectorStatus("user-final-cancel");
      setTimeoutSpy.mockRestore();
      dateNowSpy.mockRestore();
    }
  });

  it("does not emit an error or recreate state when polling is intentionally cleared", async () => {
    let rejectRun: ((reason?: unknown) => void) | null = null;
    vi.mocked(GmailReceiptsService.getSyncRun).mockImplementationOnce(
      () => new Promise((_, reject) => {
        rejectRun = reject;
      }),
    );
    const activeRun = {
      run_id: "run_cancelled",
      user_id: "user-cancelled-poll",
      trigger_source: "connect",
      sync_mode: "bootstrap",
      status: "running",
      listed_count: 0,
      filtered_count: 0,
      synced_count: 0,
      extracted_count: 0,
      duplicates_dropped: 0,
      extraction_success_rate: 0,
    } as const;

    primeConnectorStatus({
      userId: "user-cancelled-poll",
      status: {
        configured: true,
        connected: true,
        status: "connected",
        scope_csv: "gmail.readonly",
        auto_sync_enabled: true,
        revoked: false,
        last_sync_status: "running",
        latest_run: activeRun,
      },
      source: "status",
      idTokenProvider: async () => "id-token",
    });

    await waitFor(() => expect(GmailReceiptsService.getSyncRun).toHaveBeenCalled());
    clearConnectorStatus("user-cancelled-poll");
    await act(async () => {
      rejectRun?.(new Error("request canceled during cleanup"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(trackEventMock).not.toHaveBeenCalledWith(
      "gmail_sync_result",
      expect.objectContaining({ action: "poll", result: "error" }),
    );
    expect(getConnectorView("user-cancelled-poll").status).toBeNull();
  });

  it("starts polling active runs discovered from a plain status fetch and hands off to backfill", async () => {
    const realTimeout = window.setTimeout.bind(window);
    const setTimeoutSpy = vi.spyOn(window, "setTimeout").mockImplementation(((
      handler: TimerHandler,
      _timeout?: number,
      ...args: unknown[]
    ) => {
      if (_timeout === 10_000) return realTimeout(handler, _timeout, ...args);
      if (typeof handler === "function") {
        queueMicrotask(() => handler(...args));
      }
      return 0 as unknown as number;
    }) as typeof window.setTimeout);

    try {
      vi.mocked(GmailReceiptsService.getStatus).mockResolvedValue({
        configured: true,
        connected: true,
        status: "connected",
        google_email: "handoff@hushh.ai",
        scope_csv: "gmail.readonly",
        auto_sync_enabled: true,
        revoked: false,
        connection_state: "connected",
        sync_state: "bootstrap_running",
        bootstrap_state: "running",
        watch_status: "active",
        needs_reauth: false,
        latest_run: {
          run_id: "run_bootstrap",
          user_id: "user-hook",
          trigger_source: "connect",
          sync_mode: "bootstrap",
          status: "running",
          listed_count: 2,
          filtered_count: 1,
          synced_count: 1,
          extracted_count: 1,
          duplicates_dropped: 0,
          extraction_success_rate: 1,
        },
      } as Awaited<ReturnType<typeof GmailReceiptsService.getStatus>>);
      vi.mocked(GmailReceiptsService.getSyncRun).mockImplementation(
        async ({ runId }) => {
          if (runId === "run_bootstrap") {
            return {
              run: {
                run_id: "run_bootstrap",
                user_id: "user-hook",
                trigger_source: "connect",
                sync_mode: "bootstrap",
                status: "completed",
                listed_count: 2,
                filtered_count: 1,
                synced_count: 1,
                extracted_count: 1,
                duplicates_dropped: 0,
                extraction_success_rate: 1,
              },
            };
          }
          return {
            run: {
              run_id: "run_backfill",
              user_id: "user-hook",
              trigger_source: "backfill",
              sync_mode: "backfill",
              status: "completed",
              listed_count: 3,
              filtered_count: 2,
              synced_count: 2,
              extracted_count: 2,
              duplicates_dropped: 0,
              extraction_success_rate: 1,
            },
          };
        },
      );
      vi.mocked(GmailReceiptsService.reconcile)
        .mockResolvedValueOnce({
          configured: true,
          connected: true,
          status: "connected",
          google_email: "handoff@hushh.ai",
          scope_csv: "gmail.readonly",
          auto_sync_enabled: true,
          revoked: false,
          connection_state: "connected",
          sync_state: "backfill_running",
          bootstrap_state: "completed",
          watch_status: "active",
          needs_reauth: false,
          last_sync_status: "running",
          latest_run: {
            run_id: "run_backfill",
            user_id: "user-hook",
            trigger_source: "backfill",
            sync_mode: "backfill",
            status: "running",
            listed_count: 3,
            filtered_count: 2,
            synced_count: 2,
            extracted_count: 2,
            duplicates_dropped: 0,
            extraction_success_rate: 1,
          },
        } as Awaited<ReturnType<typeof GmailReceiptsService.reconcile>>)
        .mockResolvedValueOnce({
          configured: true,
          connected: true,
          status: "connected",
          google_email: "handoff@hushh.ai",
          scope_csv: "gmail.readonly",
          auto_sync_enabled: true,
          revoked: false,
          connection_state: "connected",
          sync_state: "idle",
          bootstrap_state: "completed",
          watch_status: "active",
          needs_reauth: false,
          last_sync_status: "completed",
          latest_run: {
            run_id: "run_backfill",
            user_id: "user-hook",
            trigger_source: "backfill",
            sync_mode: "backfill",
            status: "completed",
            listed_count: 3,
            filtered_count: 2,
            synced_count: 2,
            extracted_count: 2,
            duplicates_dropped: 0,
            extraction_success_rate: 1,
          },
        } as Awaited<ReturnType<typeof GmailReceiptsService.reconcile>>);

      renderHook(() =>
        useGmailConnectorStatus({
          userId: "user-hook",
          enabled: true,
          idTokenProvider: async () => "id-token",
        }),
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(GmailReceiptsService.getSyncRun).toHaveBeenCalledWith({
        idToken: "id-token",
        userId: "user-hook",
        runId: "run_bootstrap",
      });
      expect(GmailReceiptsService.getSyncRun).toHaveBeenCalledWith({
        idToken: "id-token",
        userId: "user-hook",
        runId: "run_backfill",
      });
      await waitFor(() => {
        expect(trackEventMock).toHaveBeenCalledTimes(2);
      });
      expect(trackEventMock.mock.calls).toEqual([
        ["gmail_sync_result", { action: "complete", result: "success" }],
        ["gmail_sync_result", { action: "complete", result: "success" }],
      ]);
      clearConnectorStatus("user-hook");
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it("treats background backfill as passive instead of blocking the UI", () => {
    primeConnectorStatus({
      userId: "user-backfill",
      status: {
        configured: true,
        connected: true,
        status: "connected",
        google_email: "backfill@hushh.ai",
        scope_csv: "gmail.readonly",
        auto_sync_enabled: true,
        revoked: false,
        connection_state: "connected",
        sync_state: "backfill_running",
        bootstrap_state: "completed",
        watch_status: "active",
        needs_reauth: false,
        latest_run: {
          run_id: "run_backfill",
          user_id: "user-backfill",
          trigger_source: "backfill",
          sync_mode: "backfill",
          status: "running",
          listed_count: 12,
          filtered_count: 6,
          synced_count: 6,
          extracted_count: 5,
          duplicates_dropped: 0,
          extraction_success_rate: 0.83,
        },
      },
      source: "status",
    });

    const view = getConnectorView("user-backfill");
    expect(view.activeTaskKind).toBe("gmail_backfill");
    expect(view.syncingRun).toBe(false);
  });

  it("normalizes completed backfill status and completes the background task", () => {
    primeConnectorStatus({
      userId: "user-backfill-complete",
      status: {
        configured: true,
        connected: true,
        status: "connected",
        google_email: "backfill@hushh.ai",
        scope_csv: "gmail.readonly",
        auto_sync_enabled: true,
        revoked: false,
        connection_state: "connected",
        sync_state: "backfill_running",
        bootstrap_state: "completed",
        watch_status: "active",
        needs_reauth: false,
        last_sync_status: "completed",
        latest_run: {
          run_id: "run_backfill_done",
          user_id: "user-backfill-complete",
          trigger_source: "backfill",
          sync_mode: "backfill",
          status: "completed",
          listed_count: 12,
          filtered_count: 6,
          synced_count: 6,
          extracted_count: 5,
          duplicates_dropped: 0,
          extraction_success_rate: 0.83,
        },
      },
      source: "status",
    });

    const view = getConnectorView("user-backfill-complete");
    expect(view.status?.sync_state).toBe("idle");
    expect(view.activeTaskKind).toBeNull();
    expect(view.presentation.state).toBe("connected");
    expect(AppBackgroundTaskService.completeTask).toHaveBeenCalledWith(
      "gmail_gmail_backfill_run_backfill_done",
      "One is getting older mail in the background.",
      expect.objectContaining({
        runId: "run_backfill_done",
        syncMode: "backfill",
      }),
    );
  });

  it.each([undefined, false])("shares consumers and preserves queued reconcile intent (%s)", async reconcile => {
  const owner = `synthetic-force-burst-${String(reconcile)}`; clearConnectorStatus(owner);
  const status = { configured: true, connected: true, status: "connected", scope_csv: "gmail.readonly", auto_sync_enabled: false, revoked: false };
  let finish!: (value: typeof status) => void;
  vi.mocked(GmailReceiptsService.getStatus).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  if (reconcile === false) vi.mocked(GmailReceiptsService.getStatus).mockResolvedValueOnce(status);
  else vi.mocked(GmailReceiptsService.reconcile).mockResolvedValueOnce(status);
  const provider = vi.fn().mockResolvedValue("synthetic-id-token");
  const view = renderHook(() => useGmailConnectorStatus({ userId: owner, idTokenProvider: provider }));
  await waitFor(() => expect(GmailReceiptsService.getStatus).toHaveBeenCalledOnce());
  const requests: Promise<unknown>[] = [];
  act(() => { for (let i = 0; i < 10; i++) requests.push(view.result.current.refreshStatus({ force: true, reconcile })); });
  await act(async () => { finish(status); await Promise.all(requests); });
  expect(GmailReceiptsService.getStatus).toHaveBeenCalledTimes(reconcile === false ? 2 : 1);
  expect(GmailReceiptsService.reconcile).toHaveBeenCalledTimes(reconcile === false ? 0 : 1);
  expect(view.result.current.refreshingStatus).toBe(false);
  view.unmount(); clearConnectorStatus(owner);
});

it("bounds token acquisition before any status request", async () => {
  const owner = "synthetic-hung-token"; clearConnectorStatus(owner);
  const provider = vi.fn(() => new Promise<string>(() => {}));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.useFakeTimers();
  const view = renderHook(() => useGmailConnectorStatus({ userId: owner, idTokenProvider: provider }));
  await act(async () => { await vi.advanceTimersByTimeAsync(10_001); });
  expect(provider).toHaveBeenCalledOnce();
  expect(GmailReceiptsService.getStatus).not.toHaveBeenCalled();
  expect(GmailReceiptsService.reconcile).not.toHaveBeenCalled();
  expect(view.result.current.refreshingStatus).toBe(false);
  expect(view.result.current.statusError).toBeTruthy();
  view.unmount(); clearConnectorStatus(owner); vi.useRealTimers(); log.mockRestore();
});

});
