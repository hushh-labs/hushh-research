import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useStaleResource } from "@/lib/cache/use-stale-resource";
import { CacheService } from "@/lib/services/cache-service";

function Harness({
  refreshKey,
  load,
  onRender,
}: {
  refreshKey: string;
  load: () => Promise<string | null>;
  onRender?: () => void;
}) {
  onRender?.();
  const resource = useStaleResource<string | null>({
    cacheKey: "test-resource",
    enabled: true,
    refreshKey,
    load,
  });

  return <div data-testid="value">{resource.data ?? "empty"}</div>;
}

describe("useStaleResource", () => {
  beforeEach(() => {
    CacheService.getInstance().clear();
    vi.clearAllMocks();
  });

  it("mounts a fresh warm-cached resource in a single React commit without redundant effect re-renders", async () => {
    CacheService.getInstance().set("test-resource", "warm-cached-value", 60_000);
    const load = vi.fn(async () => "network-value");
    let commits = 0;

    await act(async () => {
      render(
        <Harness
          refreshKey="warm"
          load={load}
          onRender={() => {
            commits += 1;
          }}
        />,
      );
    });

    expect(screen.getByTestId("value").textContent).toBe("warm-cached-value");
    expect(load).not.toHaveBeenCalled();
    expect(commits).toBe(1);
  });

  it("re-runs the loader when refreshKey changes for the same cache key", async () => {
    const lockedLoad = vi.fn(async () => null);
    const unlockedLoad = vi.fn(async () => "hydrated-from-secure-cache");

    const view = render(<Harness refreshKey="locked" load={lockedLoad} />);

    await waitFor(() => {
      expect(lockedLoad).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId("value").textContent).toBe("empty");

    view.rerender(<Harness refreshKey="unlocked" load={unlockedLoad} />);

    await waitFor(() => {
      expect(unlockedLoad).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(screen.getByTestId("value").textContent).toBe("hydrated-from-secure-cache");
    });
  });

  it("keeps retained data visible with loading=false when enabled toggles on an unchanged requestKey after cache invalidation", async () => {
    function RetainedHarness({
      enabled,
      requestScope = "session-1",
      load,
    }: {
      enabled: boolean;
      requestScope?: string;
      load: () => Promise<string | null>;
    }) {
      const resource = useStaleResource<string | null>({
        cacheKey: "retained-tab-resource",
        enabled,
        requestScope,
        retainOnInvalidate: true,
        load,
      });
      return (
        <div>
          <div data-testid="value">{resource.data ?? "empty"}</div>
          <div data-testid="loading">{String(resource.loading)}</div>
          <div data-testid="refreshing">{String(resource.refreshing)}</div>
        </div>
      );
    }

    let resolveSecond!: (value: string) => void;
    const load = vi
      .fn<() => Promise<string | null>>()
      .mockImplementationOnce(async () => {
        CacheService.getInstance().set("retained-tab-resource", "initial-feed-rows", 60_000);
        return "initial-feed-rows";
      })
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const view = render(<RetainedHarness enabled={true} load={load} />);
    await waitFor(() => {
      expect(screen.getByTestId("value").textContent).toBe("initial-feed-rows");
      expect(screen.getByTestId("loading").textContent).toBe("false");
    });

    // Invalidate while mounted (for example markSeen on Feed), then switch tabs away & back.
    act(() => {
      CacheService.getInstance().invalidate("retained-tab-resource");
    });
    view.rerender(<RetainedHarness enabled={false} load={load} />);
    view.rerender(<RetainedHarness enabled={true} load={load} />);

    // Must keep previous safe rows on screen without flashing a cold skeleton.
    expect(screen.getByTestId("value").textContent).toBe("initial-feed-rows");
    expect(screen.getByTestId("loading").textContent).toBe("false");

    await act(async () => {
      CacheService.getInstance().set("retained-tab-resource", "updated-feed-rows", 60_000);
      resolveSecond("updated-feed-rows");
    });
    await waitFor(() => {
      expect(screen.getByTestId("value").textContent).toBe("updated-feed-rows");
    });

    // Negative control: switching session scope wipes data immediately.
    view.rerender(<RetainedHarness enabled={true} requestScope="session-2" load={load} />);
    expect(screen.getByTestId("value").textContent).toBe("updated-feed-rows");
    act(() => {
      CacheService.getInstance().clear();
    });
    view.rerender(<RetainedHarness enabled={false} requestScope="session-3" load={load} />);
    expect(screen.getByTestId("value").textContent).toBe("empty");
  });
});
