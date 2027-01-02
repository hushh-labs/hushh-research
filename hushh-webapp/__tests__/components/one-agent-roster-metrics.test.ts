import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  hasActiveLocationActivity,
  resolveCachedAgentMetrics,
  useOneAgentRosterModel,
} from "@/components/dashboard/one-agent-roster";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import type { OneLocationState } from "@/lib/one-location/types";
import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import { clearMarkdownMemory, loadMarkdownMemory } from "@/lib/pkm/markdown-memory";
import { MEMORY_V2_SLOT } from "@/lib/pkm/memory-slot";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";

const summary = vi.hoisted(() => ({ count: null as number | null }));
vi.mock("@/lib/consent/use-consent-pending-summary-count", () => ({
  useConsentPendingSummaryCount: () => summary.count,
}));

function locationState(
  overrides: Partial<OneLocationState> = {},
): OneLocationState {
  return {
    ownerGrants: [],
    receivedGrants: [],
    recipients: [],
    requests: [],
    referrals: [],
    publicInvites: [],
    publicInviteSubmissions: [],
    capabilityScopes: [],
    ...overrides,
  } as OneLocationState;
}

function loadSavedMemory(userId: string, facts: string) {
  const markdown = `# memory.md\n\n## Facts\n\n${facts}`;
  vi.spyOn(PkmDomainResourceService, "getStaleFirst").mockResolvedValue({
    data: { [MEMORY_V2_SLOT]: { markdown } },
  } as never);
  return loadMarkdownMemory({
    userId,
    vaultKey: "key",
    vaultOwnerToken: "token",
  });
}

describe("One agent roster live indicators", () => {
  afterEach(() => {
    clearMarkdownMemory();
    CacheService.getInstance().clear();
    vi.restoreAllMocks();
  });

  it("counts saved memories, not every private data attribute", async () => {
    CacheService.getInstance().set(
      CACHE_KEYS.PKM_METADATA("u-memory"),
      { totalAttributes: 460 },
      60_000,
    );
    // Not loaded yet: the roster must not borrow another number.
    expect(resolveCachedAgentMetrics("u-memory").pkm).toBeUndefined();

    await loadSavedMemory("u-memory", "- Lives in Powai\n- Has a brother\n");
    expect(resolveCachedAgentMetrics("u-memory").pkm).toEqual({
      value: "2",
      label: "saved",
    });
  });

  it("follows memory loading and clearing on the mounted roster", async () => {
    const { result } = renderHook(() =>
      useOneAgentRosterModel({ capabilityStatusById: {}, userId: "u-live" }),
    );
    const pkm = () =>
      result.current.modes.find((mode) => mode.id === "pkm")?.primaryMetric;

    await act(() => loadSavedMemory("u-live", ""));
    expect(pkm()).toEqual({ value: "0", label: "saved" });

    act(() => clearMarkdownMemory("u-live"));
    expect(pkm()).toEqual({ value: "--", label: "checking" });
  });

  it("only treats genuine active location sharing as live", () => {
    expect(hasActiveLocationActivity(locationState())).toBe(false);
    expect(
      hasActiveLocationActivity(
        locationState({ ownerGrants: [{ status: "expired" } as any] }),
      ),
    ).toBe(false);
    expect(
      hasActiveLocationActivity(
        locationState({ ownerGrants: [{ status: "active" } as any] }),
      ),
    ).toBe(true);
    expect(
      hasActiveLocationActivity(
        locationState({
          ownerGrants: [
            {
              id: "self-grant",
              ownerUserId: "u-owner",
              recipientUserId: "u-owner",
              status: "active",
            } as any,
          ],
        }),
        "u-owner",
      ),
    ).toBe(false);
    expect(
      hasActiveLocationActivity(
        locationState({
          ownerGrants: [
            {
              id: "expired-ts",
              ownerUserId: "u-owner",
              recipientUserId: "u-friend",
              status: "active",
              expiresAt: "2020-01-01T00:00:00.000Z",
            } as any,
          ],
        }),
        "u-owner",
      ),
    ).toBe(false);
    expect(
      hasActiveLocationActivity(
        locationState({ receivedGrants: [{ status: "approved" } as any] }),
      ),
    ).toBe(false);
  });

  it("shows only active outbound share counts for the validated owner without relative timestamps", () => {
    publishValidatedAuthSessionOwner("u-loc-owner");
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const pastIso = new Date(Date.now() - 3_600_000).toISOString();
    CacheService.getInstance().set(
      CACHE_KEYS.ONE_LOCATION_STATE("u-loc-owner"),
      locationState({
        ownerGrants: [
          { ownerUserId: "other", recipientUserId: "third", status: "active" } as any,
          { ownerUserId: "u-loc-owner", status: "active", revokedAt: pastIso } as any,
          {
            id: "g-self",
            ownerUserId: "u-loc-owner",
            recipientUserId: "u-loc-owner",
            status: "active",
            expiresAt: futureIso,
          } as any,
          {
            id: "g-expired",
            ownerUserId: "u-loc-owner",
            recipientUserId: "u-old",
            status: "active",
            expiresAt: pastIso,
          } as any,
          {
            id: "g-ankit-1",
            ownerUserId: "u-loc-owner",
            recipientUserId: "u-ankit",
            status: "active",
            expiresAt: futureIso,
          } as any,
          {
            id: "g-ankit-2",
            ownerUserId: "u-loc-owner",
            recipientUserId: "u-ankit",
            status: "active",
            expiresAt: futureIso,
          } as any,
        ],
      }),
      60_000,
    );

    try {
      clock.mockReturnValue(Date.now() + 180_000);
      expect(resolveCachedAgentMetrics("u-loc-owner").location).toEqual({
        value: "1",
        label: "share",
      });
      CacheService.getInstance().set(
        CACHE_KEYS.ONE_LOCATION_STATE("u-loc-owner"),
        locationState({ ownerGrants: [] }),
        60_000,
      );
      expect(resolveCachedAgentMetrics("u-loc-owner").location).toEqual({
        value: "0",
        label: "shares",
      });
      publishValidatedAuthSessionOwner("other");
      expect(resolveCachedAgentMetrics("u-loc-owner").location).toBeUndefined();
    } finally {
      publishValidatedAuthSessionOwner(null);
    }
  });

  it("updates Access from the live summary, including a resolved zero", () => {
    CacheService.getInstance().set(CACHE_KEYS.PENDING_CONSENTS("u-access"), [{ id: "old" }], 60_000);
    const { result, rerender } = renderHook(() =>
      useOneAgentRosterModel({ userId: "u-access", capabilityStatusById: {} }),
    );
    const accessMetric = () =>
      result.current.visibleModes.find((mode) => mode.id === "consent")?.primaryMetric;
    try {
      summary.count = 2;
      rerender();
      expect(accessMetric()).toEqual({ value: "2", label: "requests" });
      summary.count = 0;
      rerender();
      expect(accessMetric()).toEqual({ value: "0", label: "requests" });
    } finally {
      summary.count = null;
    }
  });

  it("maps cached Mail attention counts under gmail without leaking consent requests", () => {
    const cache = CacheService.getInstance();
    cache.set(CACHE_KEYS.PENDING_CONSENTS("u-mail"), [{ id: "c1" }, { id: "c2" }], 60_000);
    cache.set("mail_attention_count_u-mail", 3, 60_000);

    const metrics = resolveCachedAgentMetrics("u-mail");
    expect(metrics.gmail).toEqual({ value: "3", label: "actions" });
    expect(metrics.consent).toEqual({ value: "2", label: "requests" });
    expect(metrics.email).toBeUndefined();
  });

  it("maps cached Goals domain and live Goals action counts under goals", () => {
    const cache = CacheService.getInstance();
    cache.set(CACHE_KEYS.GOALS_ACTION_COUNT("u-goals-count"), 1, 60_000);
    expect(resolveCachedAgentMetrics("u-goals-count").goals).toEqual({
      value: "1",
      label: "action",
    });

    cache.set(
      CACHE_KEYS.DOMAIN_DATA("u-goals-domain", "one_todos"),
      {
        _private: {
          goals: {
            schemaVersion: 1,
            items: [
              {
                id: "goal_1",
                title: "Plan trip",
                outcome: "Book flights and hotel",
                category: null,
                status: "active",
                taskIds: ["task_1", "task_2"],
                revision: 1,
                createdAt: "2026-12-21T10:00:00.000Z",
                updatedAt: "2026-12-21T10:00:00.000Z",
                completedAt: null,
                deletedAt: null,
              },
            ],
          },
          tasks: [
            {
              id: "task_1",
              title: "Book flights",
              type: "manual",
              date: null,
              time: null,
              status: "pending",
              sourceAgent: null,
              sourceId: null,
              link: null,
              notes: null,
              createdAt: "2026-12-21T10:00:00.000Z",
              updatedAt: "2026-12-21T10:00:00.000Z",
              completedAt: null,
              deletedAt: null,
              revision: 1,
            },
            {
              id: "task_2",
              title: "Book hotel",
              type: "manual",
              date: null,
              time: null,
              status: "pending",
              sourceAgent: null,
              sourceId: null,
              link: null,
              notes: null,
              createdAt: "2026-12-21T10:00:00.000Z",
              updatedAt: "2026-12-21T10:00:00.000Z",
              completedAt: null,
              deletedAt: null,
              revision: 1,
            },
          ],
        },
      },
      60_000,
    );
    expect(resolveCachedAgentMetrics("u-goals-domain").goals).toEqual({
      value: "2",
      label: "actions",
    });
  });

  it("pluralizes multiple distinct active outbound location shares without relative timestamps", () => {
    publishValidatedAuthSessionOwner("u-loc-plural");
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    CacheService.getInstance().set(
      CACHE_KEYS.ONE_LOCATION_STATE("u-loc-plural"),
      locationState({
        ownerGrants: [
          {
            id: "g-recipient-1",
            ownerUserId: "u-loc-plural",
            recipientUserId: "u-recipient-1",
            status: "active",
            expiresAt: futureIso,
          } as any,
          {
            id: "g-recipient-2",
            ownerUserId: "u-loc-plural",
            recipientUserId: "u-recipient-2",
            status: "active",
            expiresAt: futureIso,
          } as any,
        ],
      }),
      60_000,
    );

    try {
      expect(resolveCachedAgentMetrics("u-loc-plural").location).toEqual({
        value: "2",
        label: "shares",
      });
    } finally {
      publishValidatedAuthSessionOwner(null);
    }
  });
});
