import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NetworkStatusBanner } from "@/components/system/network-status-banner";
import { isNetworkOnline, reportNetworkReachable } from "@/lib/runtime/network-status";

type Host = Window & {
  __HUSHH_NETWORK_ONLINE__?: boolean;
  Capacitor?: { isNativePlatform: () => boolean };
};
const host = window as Host;
const probe = vi.fn<typeof fetch>();
const reachable = () => probe.mockImplementation(async () => new Response(null, { status: 404 }));
const unreachable = () => probe.mockImplementation(async () => { throw new TypeError("Failed to fetch"); });
const banner = () => screen.queryByRole("status");
const setOnLine = (value: boolean) =>
  Object.defineProperty(navigator, "onLine", { configurable: true, value });
const setVisibility = (value: DocumentVisibilityState) =>
  Object.defineProperty(document, "visibilityState", { configurable: true, value });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const goOffline = () => act(() => { setOnLine(false); window.dispatchEvent(new Event("offline")); });

describe("network status", () => {
  const heardOnline = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("fetch", probe);
    probe.mockReset();
    heardOnline.mockReset();
    setOnLine(true);
    isNetworkOnline();
    window.addEventListener("online", heardOnline);
  });

  afterEach(() => {
    window.removeEventListener("online", heardOnline);
    delete host.__HUSHH_NETWORK_ONLINE__;
    delete host.Capacitor;
    Reflect.deleteProperty(navigator, "onLine");
    Reflect.deleteProperty(document, "visibilityState");
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("ignores a false offline signal and tells listeners the connection is fine", async () => {
    reachable();
    render(<NetworkStatusBanner />);
    goOffline();
    expect(isNetworkOnline()).toBe(false);
    expect(banner()).toBeNull();
    await wait(1_500);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe.mock.calls[0]?.[0]).toBe("/manifest.webmanifest");
    expect(banner()).toBeNull();
    expect(isNetworkOnline()).toBe(true);
    expect(heardOnline).toHaveBeenCalledTimes(1);
    await wait(60_000);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("does not probe when the signal comes back within the delay", async () => {
    unreachable();
    render(<NetworkStatusBanner />);
    goOffline();
    await wait(800);
    act(() => { setOnLine(true); window.dispatchEvent(new Event("online")); });
    await wait(60_000);
    expect(probe).not.toHaveBeenCalled();
    expect(banner()).toBeNull();
  });

  it("shows the banner once a check confirms the connection is down", async () => {
    unreachable();
    render(<NetworkStatusBanner />);
    goOffline();
    await wait(1_499);
    expect(banner()).toBeNull();
    await wait(1);
    expect(banner()).not.toBeNull();
    expect(isNetworkOnline()).toBe(false);
  });

  it("treats a check with no answer as down after its time limit", async () => {
    probe.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    render(<NetworkStatusBanner />);
    goOffline();
    await wait(1_500 + 2_499);
    expect(banner()).toBeNull();
    await wait(1);
    expect(banner()).not.toBeNull();
  });

  it("clears the banner at once when real traffic succeeds", async () => {
    unreachable();
    render(<NetworkStatusBanner />);
    goOffline();
    await wait(1_500);
    expect(banner()).not.toBeNull();
    reachable();
    act(() => { reportNetworkReachable(); });
    expect(banner()).toBeNull();
    expect(isNetworkOnline()).toBe(true);
    expect(heardOnline).toHaveBeenCalledTimes(1);
  });

  it("discards a failed probe if the platform recovered without an online event", async () => {
    let fail!: () => void;
    probe.mockImplementationOnce(() => new Promise<Response>((_, reject) => {
      fail = () => reject(new TypeError("Failed to fetch"));
    }));
    render(<NetworkStatusBanner />);
    goOffline();
    await wait(1_500);
    setOnLine(true);
    await act(async () => { fail(); });
    expect(banner()).toBeNull();
    await wait(30_000);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("clears stale offline state on a reply after a missed online event and detects a later drop", async () => {
    unreachable();
    render(<NetworkStatusBanner />);
    goOffline();
    await wait(1_500);
    expect(banner()).not.toBeNull();
    setOnLine(true);
    act(() => { reportNetworkReachable(); });
    expect(banner()).toBeNull();
    await wait(5_000);
    expect(probe).toHaveBeenCalledTimes(1);
    goOffline();
    await wait(1_500);
    expect(banner()).not.toBeNull();
  });

  it("supersedes a pending probe with a real reply but checks again if the signal stays offline", async () => {
    unreachable();
    probe.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    render(<NetworkStatusBanner />);
    goOffline();
    await wait(1_500);
    act(() => { reportNetworkReachable(); });
    expect(probe.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await wait(1_499);
    expect(banner()).toBeNull();
    await wait(1);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(banner()).not.toBeNull();
  });

  it("is not fooled by a reply that lands just as the connection drops", async () => {
    unreachable();
    render(<NetworkStatusBanner />);
    goOffline();
    act(() => { reportNetworkReachable(); });
    expect(banner()).toBeNull();
    await wait(1_500);
    expect(banner()).not.toBeNull();
    expect(isNetworkOnline()).toBe(false);
  });

  it.each([
    ["focus", () => window.dispatchEvent(new Event("focus"))],
    ["pageshow", () => window.dispatchEvent(new Event("pageshow"))],
    ["visibilitychange", () => document.dispatchEvent(new Event("visibilitychange"))],
  ])("recovers on %s after a missed online event", async (_name, wake) => {
    unreachable();
    render(<NetworkStatusBanner />);
    goOffline();
    await wait(1_500);
    expect(banner()).not.toBeNull();
    setOnLine(true);
    act(() => { wake(); });
    expect(banner()).toBeNull();
  });

  it("recovers by itself while the browser stays stuck on offline", async () => {
    unreachable();
    render(<NetworkStatusBanner />);
    goOffline();
    await wait(1_500);
    expect(banner()).not.toBeNull();
    reachable();
    await wait(5_000);
    expect(banner()).toBeNull();
    expect(isNetworkOnline()).toBe(true);
  });

  it("stops checking in the background and resumes when visible", async () => {
    unreachable();
    render(<NetworkStatusBanner />);
    goOffline();
    await wait(1_500);
    setVisibility("hidden");
    await wait(300_000);
    expect(probe).toHaveBeenCalledTimes(1);
    reachable();
    setVisibility("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(banner()).toBeNull();
  });

  it("uses the iOS path over the WebView signal in either direction", async () => {
    unreachable();
    setOnLine(false);
    host.__HUSHH_NETWORK_ONLINE__ = true;
    render(<NetworkStatusBanner />);
    await wait(10_000);
    expect(banner()).toBeNull();
    expect(probe).not.toHaveBeenCalled();
    setOnLine(true);
    host.__HUSHH_NETWORK_ONLINE__ = false;
    act(() => { window.dispatchEvent(new Event("offline")); });
    await wait(1_500);
    expect(banner()).not.toBeNull();
  });

  it("checks the real backend in the native app, never the bundled files", async () => {
    vi.stubEnv("BACKEND_URL", "");
    vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "https://api.example.test/");
    host.Capacitor = { isNativePlatform: () => true };
    reachable();
    render(<NetworkStatusBanner />);
    goOffline();
    await wait(1_500);
    expect(probe.mock.calls.map(([url]) => url)).toEqual(["https://api.example.test/health"]);
  });

  it("stops every timer and listener when the banner unmounts", async () => {
    unreachable();
    const view = render(<NetworkStatusBanner />);
    goOffline();
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
    act(() => { window.dispatchEvent(new Event("offline")); window.dispatchEvent(new Event("focus")); });
    await wait(60_000);
    expect(probe).not.toHaveBeenCalled();
  });
});
