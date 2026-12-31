import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { CacheService, CACHE_KEYS } from "@/lib/services/cache-service";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { markFeedRequestSettled, useSettledFeedRequests } from "../settled-requests";
import { useFeedActionables } from "../use-feed-actionables";

const history = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({}) }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: "owner" }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ isVaultUnlocked: true }) }));
vi.mock("@/lib/finance-sharing/use-finance-share-context", () => {
  const capture = () => ({ userId: "owner", isCurrent: () => true });
  return { useFinanceShareContext: () => ({ ready: true, session: "owner", capture }) };
});
vi.mock("@/lib/finance/plaid-vault/vault-sync", () => ({ loadFinancialForVault: async () => null }));
vi.mock("@/lib/advisor-review/service", () => ({ AdvisorReviewService: { history } }));

afterEach(() => {
  vi.useRealTimers();
  publishValidatedAuthSessionOwner(null);
  CacheService.getInstance().clear();
});

it("hides only the request answered elsewhere while the Feed copy is retained", () => {
  publishValidatedAuthSessionOwner("owner");
  const cache = CacheService.getInstance();
  const key = CACHE_KEYS.CONNECTIONS_INCOMING("owner");
  cache.set(key, ["a", "b"].map(id => ({ id, status: "pending", scopes: [] })));
  const { result, unmount } = renderHook(() => useFeedActionables({ paused: true }));
  const ids = () => result.current.actionables.map(row => row.id).sort();
  expect(ids()).toEqual(["connection:a", "connection:b"]);
  act(() => {
    markFeedRequestSettled("other", "b");
    markFeedRequestSettled("owner", "a");
    cache.invalidate(key);
  });
  expect(ids()).toEqual(["connection:b"]);
  act(() => advanceVaultSessionEpoch({ renewal: true }));
  expect(ids()).toEqual(["connection:b"]);
  unmount();

  const session = renderHook(() => useSettledFeedRequests("owner"));
  expect(session.result.current.has("a")).toBe(true);
  act(() => advanceVaultSessionEpoch());
  expect(session.result.current.size).toBe(0);
  act(() => markFeedRequestSettled("owner", "b"));
  expect(session.result.current.has("b")).toBe(true);
  act(() => publishValidatedAuthSessionOwner(null));
  expect(session.result.current.size).toBe(0);
  session.unmount();
});

it("drops expired advisor reviews on return and times the next one during a slow read", async () => {
  vi.useFakeTimers();
  const server = Date.now() + 60_000;
  history.mockResolvedValueOnce({ items: [100, 300].map(ms => ({
    id: String(ms), advisorUserId: "owner", direction: "received", status: "pending",
    serverNow: new Date(server).toISOString(), expiresAt: new Date(server + ms).toISOString(),
  })) }).mockImplementation(() => new Promise(() => {}));
  const { result, rerender, unmount } = renderHook(
    (paused) => useFeedActionables({ paused, taskSources: [] }), { initialProps: false },
  );
  await act(async () => {});
  const ids = () => result.current.actionables.map(row => row.id).sort();
  expect(ids()).toEqual(["advisor-review:100", "advisor-review:300"]);
  rerender(true);
  vi.setSystemTime(Date.now() + 150);
  rerender(false);
  expect(ids()).toEqual(["advisor-review:300"]);
  act(() => { vi.advanceTimersByTime(151); });
  expect(ids()).toEqual([]);
  unmount();
});
