import { createElement, type ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { countGoalsActionsFromDomain } from "@/lib/goals/goals-action-count";
import { useGoalsActionCount } from "@/lib/goals/use-goals-action-count";
import { dispatchLocalPkmDomainChanged } from "@/lib/pkm/pkm-domain-change-events";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { TODO_LIST_PKM_DOMAIN } from "@/lib/services/todo-list-pkm-service";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { VaultContext } from "@/lib/vault/vault-context";

const vaultState = {
  isVaultUnlocked: true,
  vaultKey: "vault-key-test" as string | null,
  vaultOwnerToken: "vault-token-test" as string | null,
};

function VaultWrapper({ children }: { children: ReactNode }) {
  return createElement(
    VaultContext.Provider,
    { value: vaultState as never },
    children,
  );
}

const NOW = "2026-12-21T10:00:00.000Z";

function makeGoal(overrides: Record<string, unknown> = {}) {
  return {
    id: "goal_1",
    title: "Ship quarterly plan",
    outcome: "Finalize roadmap",
    category: null,
    status: "active",
    taskIds: [],
    revision: 1,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeTask(overrides: Record<string, unknown> = {}) {
  return {
    id: "task_1",
    title: "Draft outline",
    type: "manual",
    date: null,
    time: null,
    status: "pending",
    sourceAgent: null,
    sourceId: null,
    link: null,
    notes: null,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: null,
    deletedAt: null,
    revision: 1,
    ...overrides,
  };
}

function makeDomain({
  goals = [],
  tasks = [],
}: {
  goals?: Record<string, unknown>[];
  tasks?: Record<string, unknown>[];
}) {
  return {
    _private: {
      goals: { schemaVersion: 1, items: goals },
      tasks,
    },
  };
}

describe("countGoalsActionsFromDomain", () => {
  it("returns null for absent or unsupported domain payloads", () => {
    expect(countGoalsActionsFromDomain(null)).toBeNull();
    expect(countGoalsActionsFromDomain(undefined)).toBeNull();
    expect(
      countGoalsActionsFromDomain({
        _private: { goals: { schemaVersion: 99, items: [] } },
      }),
    ).toBeNull();
  });

  it("returns 0 for an empty domain or completed/archived/deleted goals", () => {
    expect(countGoalsActionsFromDomain({})).toBe(0);
    expect(
      countGoalsActionsFromDomain(
        makeDomain({
          goals: [
            makeGoal({ id: "g_done", status: "completed", completedAt: NOW }),
            makeGoal({ id: "g_arch", status: "archived" }),
            makeGoal({ id: "g_del", status: "deleted", deletedAt: NOW }),
          ],
          tasks: [makeTask({ id: "t_done", status: "done", completedAt: NOW })],
        }),
      ),
    ).toBe(0);
  });

  it("counts active goals without pending steps and open steps without double-counting", () => {
    // 1 active goal with 0 steps -> 1
    expect(
      countGoalsActionsFromDomain(makeDomain({ goals: [makeGoal()] })),
    ).toBe(1);

    // 1 active goal with 2 pending steps and 1 done step -> 2 (not 3)
    expect(
      countGoalsActionsFromDomain(
        makeDomain({
          goals: [makeGoal({ taskIds: ["t1", "t2", "t3"] })],
          tasks: [
            makeTask({ id: "t1", status: "pending" }),
            makeTask({ id: "t2", status: "pending" }),
            makeTask({ id: "t3", status: "done", completedAt: NOW }),
          ],
        }),
      ),
    ).toBe(2);

    // 1 active goal whose steps are all done still counts as 1 until marked complete
    expect(
      countGoalsActionsFromDomain(
        makeDomain({
          goals: [makeGoal({ taskIds: ["t1"] })],
          tasks: [makeTask({ id: "t1", status: "done", completedAt: NOW })],
        }),
      ),
    ).toBe(1);
  });

  it("excludes standalone mail follow-ups and mail reminders while counting linked goal steps", () => {
    const mailSource = "ms1.verified_mail_source_0123456789";
    const mailFollowup = {
      account: "acct@example.com",
      connection: "conn_1",
      source_kind: "mail_thread",
      key: "a".repeat(64),
      thread: mailSource,
      source: mailSource,
      watching: true,
      document: "contract",
      title: "Wait for signed contract",
      participant: "Alex",
      debtor: "alex@example.com",
      waiting_on: "participant",
      fulfilment: "Alex replies with signed contract",
      quote: "Will send tomorrow",
      promised_wording: "tomorrow",
    };
    const mailReminder = {
      account: "acct@example.com",
      connection: "conn_1",
      subject: "reminder",
      item: "rem_invoice_1",
      state: "set",
      stamp: "2026-12-22",
      source: mailSource,
    };

    expect(
      countGoalsActionsFromDomain(
        makeDomain({
          goals: [makeGoal({ id: "g_linked", taskIds: ["t_mail_linked"] })],
          tasks: [
            makeTask({ id: "t_standalone", title: "Buy groceries" }),
            makeTask({ id: "t_mail_only", mailFollowup }),
            makeTask({ id: "t_reminder_only", mailReminder }),
            makeTask({ id: "t_mail_linked", mailFollowup }),
          ],
        }),
      ),
    ).toBe(2);
  });
});

describe("useGoalsActionCount", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "development");
    vaultState.isVaultUnlocked = true;
    vaultState.vaultKey = "vault-key-test";
    vaultState.vaultOwnerToken = "vault-token-test";
    CacheService.getInstance().clear();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    CacheService.getInstance().clear();
    vi.unstubAllEnvs();
  });

  it("fails safe to null when rendered outside a VaultProvider", () => {
    const spy = vi.spyOn(PersonalKnowledgeModelService, "loadDomainData");
    const { result } = renderHook(() => useGoalsActionCount("owner-no-provider"));
    expect(result.current).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it("stays dark in production without reading PKM", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
    const spy = vi.spyOn(PersonalKnowledgeModelService, "loadDomainData");

    const { result } = renderHook(() => useGoalsActionCount("owner-prod"), {
      wrapper: VaultWrapper,
    });
    expect(result.current).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it("returns null and clears cached count when the vault is locked", () => {
    CacheService.getInstance().set(CACHE_KEYS.GOALS_ACTION_COUNT("owner-lock"), 4, 60_000);
    vaultState.isVaultUnlocked = false;
    vaultState.vaultKey = null;
    vaultState.vaultOwnerToken = null;
    const spy = vi.spyOn(PersonalKnowledgeModelService, "loadDomainData");

    const { result } = renderHook(() => useGoalsActionCount("owner-lock"), {
      wrapper: VaultWrapper,
    });
    expect(result.current).toBeNull();
    expect(spy).not.toHaveBeenCalled();
    expect(
      CacheService.getInstance().peek(CACHE_KEYS.GOALS_ACTION_COUNT("owner-lock")),
    ).toBeNull();
  });

  it("loads live one_todos count, treats absent domain as 0, and refreshes on domain changes", async () => {
    const spy = vi
      .spyOn(PersonalKnowledgeModelService, "loadDomainData")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(
        makeDomain({
          goals: [makeGoal({ id: "g1", taskIds: ["t1", "t2"] })],
          tasks: [
            makeTask({ id: "t1", status: "pending" }),
            makeTask({ id: "t2", status: "pending" }),
          ],
        }),
      );

    const { result } = renderHook(() => useGoalsActionCount("owner-live"), {
      wrapper: VaultWrapper,
    });

    await waitFor(() => expect(result.current).toBe(0));
    expect(spy).toHaveBeenCalledWith({
      userId: "owner-live",
      vaultKey: "vault-key-test",
      vaultOwnerToken: "vault-token-test",
      domain: TODO_LIST_PKM_DOMAIN,
    });
    expect(
      CacheService.getInstance().peek(CACHE_KEYS.GOALS_ACTION_COUNT("owner-live"))?.data,
    ).toBe(0);

    act(() => {
      dispatchLocalPkmDomainChanged({
        userId: "owner-live",
        domain: TODO_LIST_PKM_DOMAIN,
        operation: "stored",
        dataVersion: 2,
        updatedAt: NOW,
      });
    });

    await waitFor(() => expect(result.current).toBe(2));
    expect(
      CacheService.getInstance().peek(CACHE_KEYS.GOALS_ACTION_COUNT("owner-live"))?.data,
    ).toBe(2);
  });

  it("renews an unchanged count without notifying cache subscribers again", async () => {
    const userId = "owner-unchanged";
    const key = CACHE_KEYS.GOALS_ACTION_COUNT(userId);
    const load = vi.spyOn(PersonalKnowledgeModelService, "loadDomainData").mockResolvedValue(null);
    const { result } = renderHook(() => useGoalsActionCount(userId), { wrapper: VaultWrapper });
    await waitFor(() => expect(result.current).toBe(0));
    const writes = vi.fn();
    const unsubscribe = CacheService.getInstance().subscribe((event) => {
      if (event.type === "set" && event.key === key) writes();
    });
    try {
      await act(async () => {
        dispatchLocalPkmDomainChanged({
          userId, domain: TODO_LIST_PKM_DOMAIN, operation: "stored", dataVersion: 2, updatedAt: NOW,
        });
      });
      expect(load).toHaveBeenCalledTimes(2);
      expect(writes).not.toHaveBeenCalled();
      expect(CacheService.getInstance().peek(key)?.data).toBe(0);
    } finally {
      unsubscribe();
    }
  });

  it("ignores stale responses after vault session epoch advances", async () => {
    let resolveLoad!: (value: Record<string, unknown> | null) => void;
    vi.spyOn(PersonalKnowledgeModelService, "loadDomainData").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
    );

    const { result } = renderHook(() => useGoalsActionCount("owner-stale"), {
      wrapper: VaultWrapper,
    });
    advanceVaultSessionEpoch();

    await act(async () => {
      resolveLoad(makeDomain({ goals: [makeGoal()] }));
      await Promise.resolve();
    });

    expect(result.current).toBeNull();
    expect(
      CacheService.getInstance().peek(CACHE_KEYS.GOALS_ACTION_COUNT("owner-stale")),
    ).toBeNull();
  });
});
