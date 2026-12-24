import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isNetworkOnline } from "@/lib/runtime/network-status";
import { ApiService } from "@/lib/services/api-service";

const request = vi.fn<typeof fetch>();
const setOnLine = (value: boolean) =>
  Object.defineProperty(navigator, "onLine", { configurable: true, value });

describe("API replies and the offline signal", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", request);
    request.mockReset();
    setOnLine(true);
    expect(isNetworkOnline()).toBe(true);
    setOnLine(false);
    expect(isNetworkOnline()).toBe(false);
  });

  afterEach(() => {
    Reflect.deleteProperty(navigator, "onLine");
    vi.unstubAllGlobals();
  });

  it.each([
    ["apiFetch", 200, () => ApiService.apiFetch("/api/example")],
    ["apiFetch", 500, () => ApiService.apiFetch("/api/example")],
    ["apiFetchStream", 200, () => ApiService.apiFetchStream("/api/example")],
  ])("%s with status %i clears a false offline signal", async (_name, status, send) => {
    request.mockResolvedValue(new Response("{}", { status }));
    await send();
    expect(isNetworkOnline()).toBe(true);
  });

  it("a request that never reached a server does not", async () => {
    request.mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(ApiService.apiFetch("/api/example")).rejects.toThrow("Failed to fetch");
    expect(isNetworkOnline()).toBe(false);
  });
});
