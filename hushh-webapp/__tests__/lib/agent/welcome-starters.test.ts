import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { useWelcomeStarters } from "@/lib/agent/use-welcome-starters";
import { writePrivateGoogleConnectorStatuses } from "@/lib/cache/connector-status-cache";
import { advanceVaultSessionEpoch, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

it("uses only local snapshots, resets on account change and lock, and reacts to disconnection", () => {
  const network = vi.spyOn(globalThis, "fetch");
  const epoch = snapshotVaultSessionEpoch();
  const { result, rerender, unmount } = renderHook(
    (owner: string | null) => useWelcomeStarters(owner, epoch), { initialProps: "ana" as string | null },
  );
  const cold = result.current;
  expect(cold).not.toContain("Which emails need a reply?");
  const change = (connected: boolean) => act(() => {
    writePrivateGoogleConnectorStatuses("ana", epoch, {
      statuses: { gmail: connected ? "connected" : "absent" }, managed: {}, readable: { gmail: true },
    });
  });
  change(true);
  expect(result.current).toContain("Which emails need a reply?");
  rerender("ben");
  expect(result.current).toEqual(cold);
  rerender(null);
  expect(result.current).toEqual(cold);
  rerender("ana");
  expect(result.current).not.toEqual(cold);
  change(false);
  expect(result.current).toEqual(cold);
  change(true);
  act(() => { advanceVaultSessionEpoch(); });
  rerender("ana");
  expect(result.current).toEqual(cold);
  expect(network).not.toHaveBeenCalled();
  unmount();
  network.mockRestore();
});
