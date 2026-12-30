import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { DeviceResourceCacheService } from "@/lib/services/device-resource-cache-service";

it("misses promptly behind an old tab and closes the late upgrade connection", async () => {
  const old = indexedDB.open("hushh-device-resource-cache", 1);
  await new Promise<void>((resolve) => { old.onsuccess = () => resolve(); });
  const open = vi.spyOn(indexedDB, "open");
  const read = () => DeviceResourceCacheService.read({
    userId: "__shared__", resourceKey: "kai:ticker-universe:v2",
  });
  try {
    const first = read();
    const upgrade = open.mock.results[0].value as IDBOpenDBRequest;
    await new Promise<void>((resolve) => upgrade.addEventListener("blocked", () => resolve()));
    await expect(Promise.all([first, read()])).resolves.toEqual([null, null]);
    const finished = new Promise<void>((resolve) =>
      upgrade.addEventListener("success", () => resolve()));
    old.result.close();
    await finished;
    expect(() => upgrade.result.transaction("resource_cache")).toThrow();
  } finally {
    old.result.close();
    open.mockRestore();
  }
});
