import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useNativeWalletArtwork } from "@/components/wallet/use-native-wallet-artwork";
import { buildWalletCardSvg } from "@/lib/wallet/wallet-card-image";

vi.mock("@/lib/wallet/wallet-card-image", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/wallet/wallet-card-image")>(),
  buildWalletCardSvg: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup() {
  const callbacks = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callbacks.set(++id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (key: number) => callbacks.delete(key));
  const frame = async () => {
    await act(async () => {
      const current = [...callbacks.values()];
      callbacks.clear();
      for (const callback of current) callback(0);
    });
  };
  vi.stubGlobal("Image", class {
    naturalWidth = 512;
    naturalHeight = 323;
    onload: (() => void) | null = null;
    set src(url: string) { if (url) this.onload?.(); }
  });
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = vi.fn(() => "blob:test");
    static revokeObjectURL = vi.fn();
  });
  const build = vi.mocked(buildWalletCardSvg).mockReset().mockResolvedValue("<svg/>");
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as never);
  const encode = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,AA==");
  const hook = renderHook((ownerId: string) => useNativeWalletArtwork({ ownerId, displayName: ownerId, shareUrl: null }),
    { initialProps: "first" });
  return { ...hook, build, encode, frame, callbacks };
}

it("leaves the first frame free and shares one SVG or PNG slot per frame across both workers", async () => {
  const { frame, result, build, encode, callbacks } = setup();
  await frame();
  expect(build).not.toHaveBeenCalled();
  for (let step = 1; step <= 6; step++) {
    expect(result.current).toEqual({});
    await frame();
    expect(build.mock.calls.length + encode.mock.calls.length).toBe(step);
  }
  expect(Object.keys(result.current).sort()).toEqual(["agent-one-nws", "agent-one-profile", "agent-one-referral"]);
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(3);
  expect(callbacks.size).toBe(0);
});

it("retires queued encodes and late SVG completions on owner replacement and cancels pending frames on unmount", async () => {
  const { frame, build, encode, result, callbacks, rerender, unmount } = setup();
  let finish!: (svg: string) => void;
  build.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
  await frame();
  await frame();
  await frame();
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  rerender("second");
  await act(async () => { finish("<svg/>"); });
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  await frame();
  expect(encode).not.toHaveBeenCalled();
  expect(result.current).toEqual({});
  await frame();
  expect(build.mock.calls.at(-1)?.[0].profile?.ownerId).toBe("second");
  unmount();
  expect(callbacks.size).toBe(0);
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
  expect(encode).not.toHaveBeenCalled();
});
