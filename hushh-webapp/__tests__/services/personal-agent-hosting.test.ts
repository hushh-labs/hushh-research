import { afterEach, expect, it, vi } from "vitest";
import { readPersonalAgentStatus } from "@/lib/services/personal-agent-hosting";

vi.mock("@/lib/auth/session-owner", () => ({ getAuthSessionGeneration: () => 7 }));

afterEach(() => { vi.useRealTimers(); });

it("bounds a hung status body, clears the shared read and ignores late settlement", async () => {
  vi.useFakeTimers();
  const held = Promise.withResolvers<unknown>();
  const fetchOwner = vi.fn(async (_path: string, _init: RequestInit): Promise<Response> =>
    ({ ok: true, json: () => held.promise }) as Response);
  const first = readPersonalAgentStatus("owner", fetchOwner);
  const second = readPersonalAgentStatus("owner", fetchOwner);
  expect(fetchOwner).toHaveBeenCalledTimes(1);
  const results = Promise.allSettled([first, second]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(fetchOwner.mock.calls[0]?.[1].signal?.aborted).toBe(true);
  expect(await results).toMatchObject([
    { status: "rejected", reason: { name: "TimeoutError" } },
    { status: "rejected", reason: { name: "TimeoutError" } },
  ]);
  fetchOwner.mockResolvedValueOnce(Response.json({ state: "active" }));
  await expect(readPersonalAgentStatus("owner", fetchOwner)).resolves.toEqual({ state: "active" });
  held.resolve({ state: "none" });
  expect(fetchOwner).toHaveBeenCalledTimes(2);
});
