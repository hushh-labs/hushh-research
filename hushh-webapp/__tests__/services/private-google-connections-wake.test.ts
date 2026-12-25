/**
 * A pod that is waking is looked at again quickly at first, and for at least as long in all as before.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: vi.fn(), apiFetch: vi.fn(), wakePod: vi.fn(async () => undefined) } }));

import { ApiService } from "@/lib/services/api-service";
import { readOwnerConnectorWithWake } from "@/lib/services/private-google-connections";

const waking = () => new Response("starting", { status: 503, headers: { "x-hussh-pod-state": "waking", "content-type": "text/plain" } });
const ok = () => Response.json({ ok: true });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("reading a connector while the pod wakes", () => {
  it("asks again after 0.4 s, not 1.2 s, and returns as soon as the pod answers", async () => {
    const read = vi.fn().mockResolvedValueOnce(waking()).mockResolvedValueOnce(ok());
    const pending = readOwnerConnectorWithWake(read);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(399);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(read).toHaveBeenCalledTimes(2);
    expect((await pending).status).toBe(200);
  });

  it("still waits for a slow pod for at least as long as before (25.2 s), then gives up with the last answer", async () => {
    const read = vi.fn(async () => waking());
    const pending = readOwnerConnectorWithWake(read);
    await vi.advanceTimersByTimeAsync(25_200);
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(8);
    await vi.advanceTimersByTimeAsync(2_000);
    const response = await pending;
    expect(response.status).toBe(503);
  });
});

it("surfaces sleeping reviewer reads without replaying or waking an owner Pod", async () => {
  const previous = window.__HUSHH_NATIVE_TEST__;
  const calls = vi.mocked(ApiService.wakePod).mock.calls.length;
  try {
    window.__HUSHH_NATIVE_TEST__ = {
      enabled: true, autoReviewerLogin: true, reviewerMutationPolicy: "read_only",
    };
    const read = vi.fn().mockResolvedValueOnce(waking()).mockRejectedValueOnce(new Error("SANDBOX_WAKING"));
    expect((await readOwnerConnectorWithWake(read, undefined, true)).status).toBe(503);
    await expect(readOwnerConnectorWithWake(read)).rejects.toThrow("SANDBOX_WAKING");
    expect(read).toHaveBeenCalledTimes(2);
    expect(ApiService.wakePod).toHaveBeenCalledTimes(calls);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    window.__HUSHH_NATIVE_TEST__ = previous;
  }
});
