// @vitest-environment node
import { expect, it, vi } from "vitest";
import { builtinEnvironments } from "vitest/environments";

import { readEncryptedOwnerUiRecord, writeEncryptedOwnerUiRecord } from "@/lib/storage/encrypted-owner-ui-cache";

it("finishes a waiting save quietly after the page is torn down", async () => {
  const page = await builtinEnvironments.jsdom.setup(globalThis, {});
  let idle = () => {};
  window.requestIdleCallback = (run) => {
    idle = () => run({ didTimeout: false, timeRemaining: () => 0 });
    return 1;
  };
  let built = false;
  const save = writeEncryptedOwnerUiRecord({
    ownerId: "owner",
    vaultKey: "ab".repeat(32),
    namespace: "teardown",
    buildValue: () => {
      built = true;
      return null;
    },
  });
  await page.teardown(globalThis);
  expect(typeof window).toBe("undefined");
  expect(idle).not.toThrow();
  await save;
  expect(built).toBe(true);
});

it("reads large sealed copies across native and legacy Base64 encoders", async () => {
  const key = { ownerId: "owner", vaultKey: "ab".repeat(32), namespace: "large" };
  const value = "x".repeat(128 * 1024);
  const original = Object.getOwnPropertyDescriptor(Uint8Array.prototype, "toBase64");
  const sizes: number[] = [];
  function native(this: Uint8Array) {
    sizes.push(this.byteLength);
    return typeof original?.value === "function" ? original.value.call(this) : Buffer.from(this).toString("base64");
  }
  const idle = vi.fn<(resume: () => void) => void>();
  vi.stubGlobal("window", Object.assign(new EventTarget(), { requestIdleCallback: idle }));
  vi.stubGlobal("document", new EventTarget());
  try {
    Object.defineProperty(Uint8Array.prototype, "toBase64", { configurable: true, value: undefined });
    const pending = writeEncryptedOwnerUiRecord({ ...key, value });
    await vi.waitFor(() => expect(idle).toHaveBeenCalledOnce());
    expect(await readEncryptedOwnerUiRecord(key)).toBeNull();
    idle.mock.calls[0]![0]();
    expect(await pending).toBe(true);
    Object.defineProperty(Uint8Array.prototype, "toBase64", { configurable: true, value: native });
    expect((await readEncryptedOwnerUiRecord(key))?.value === value).toBe(true);
    expect(await writeEncryptedOwnerUiRecord({ ...key, value: value + "!" })).toBe(true);
    expect(sizes.some(size => size > value.length)).toBe(true);
    expect(idle).toHaveBeenCalledOnce();
    Object.defineProperty(Uint8Array.prototype, "toBase64", { configurable: true, value: undefined });
    expect((await readEncryptedOwnerUiRecord(key))?.value === value + "!").toBe(true);
  } finally {
    vi.unstubAllGlobals();
    if (original) Object.defineProperty(Uint8Array.prototype, "toBase64", original);
    else Reflect.deleteProperty(Uint8Array.prototype, "toBase64");
  }
});
