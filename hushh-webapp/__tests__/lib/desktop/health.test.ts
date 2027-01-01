// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => vi.fn());
vi.mock("@/lib/observability/client", () => ({ trackEvent: sent }));

import { watchDesktopHealth } from "@/lib/desktop/health";

type Listener = (message: unknown) => void;

describe("desktop health", () => {
  const listeners: Record<string, Listener> = {};
  const on = (name: string) => (listener: Listener) => {
    listeners[name] = listener;
    return () => void delete listeners[name];
  };
  const model = { id: "model", state: "not_downloaded", vision: null };
  const status = (engine: string, download: object = {}) => ({
    engine: { state: engine, processor: null },
    models: [{ ...model, ...download }],
  });
  const tell = (name: string, message: unknown) => listeners[name]?.(message);
  let first: unknown;

  async function watch() {
    const stop = watchDesktopHealth();
    await vi.advanceTimersByTimeAsync(0);
    return stop;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    sent.mockClear();
    first = status("off");
    window.__HUSHH_DESKTOP__ = {
      models: { getStatus: async () => first, onStatus: on("models") },
      agent: { onMessage: on("message") },
      onUpdate: on("update"),
    } as never;
  });
  afterEach(() => {
    delete window.__HUSHH_DESKTOP__;
    vi.useRealTimers();
  });

  it("does nothing on the web, and stops listening when asked", async () => {
    const stop = await watch();
    stop?.();
    expect(listeners).toEqual({});
    delete window.__HUSHH_DESKTOP__;
    expect(watchDesktopHealth()).toBeUndefined();
  });

  it("times an engine from starting to ready or failed", async () => {
    await watch();
    tell("models", status("starting"));
    vi.advanceTimersByTime(4000);
    tell("models", status("starting"));
    tell("models", status("ready"));
    tell("models", status("ready"));
    tell("models", status("starting"));
    tell("models", status("failed"));
    expect(sent.mock.calls).toEqual([
      ["desktop_engine_start", { action: "under_10s", result: "success" }],
      ["desktop_engine_start", { action: "under_1s", result: "error" }],
    ]);
  });

  it("times a download through its check, and leaves out one the person stopped", async () => {
    await watch();
    tell("models", status("off", { state: "downloading" }));
    vi.advanceTimersByTime(5 * 60_000);
    tell("models", status("off", { state: "checking" }));
    tell("models", status("off", { state: "ready" }));
    tell("models", status("off", { state: "ready", vision: { state: "downloading" } }));
    tell("models", status("off", { state: "ready", vision: { state: "not_downloaded", error: "offline" } }));
    tell("models", status("off", { state: "downloading" }));
    tell("models", status("off"));
    expect(sent.mock.calls).toEqual([
      ["desktop_download", { action: "under_10m", result: "success" }],
      ["desktop_download", { action: "under_1s", result: "expected_error" }],
    ]);
  });

  it("does not guess the time of work that began before the page looked", async () => {
    first = status("starting", { state: "downloading" });
    await watch();
    tell("models", status("ready", { state: "ready" }));
    expect(sent).not.toHaveBeenCalled();
  });

  it("reports the first word once for each reply, never its words or model", async () => {
    await watch();
    const reply = (id: string, rest: object) => ({
      id, role: "assistant", text: "", createdAt: new Date().toISOString(), model: "private model", ...rest,
    });
    const timing = { firstTokenMs: 1800 };
    const done = reply("1", { status: "done", text: "private words", timing });
    tell("message", { ...done, status: "running", timing: undefined });
    tell("message", done);
    tell("message", { ...done, rating: "up" });
    tell("message", reply("2", { status: "failed", errorCode: "private code" }));
    tell("message", reply("6", { status: "failed", errorCode: "no_model" }));
    tell("message", reply("3", { status: "stopped" }));
    tell("message", reply("4", { status: "failed", text: "It had begun" }));
    tell("message", reply("5", { status: "done", timing, createdAt: "2026-01-01T00:00:00.000Z" }));
    expect(sent.mock.calls).toEqual([
      ["desktop_first_word", { action: "under_3s", result: "success" }],
      ["desktop_first_word", { action: "under_1s", result: "error" }],
      ["desktop_first_word", { action: "under_1s", result: "expected_error" }],
    ]);
  });

  it("reports an update as the app timed it", async () => {
    await watch();
    tell("update", { result: "success", ms: 2 * 60 * 60_000 });
    expect(sent.mock.calls).toEqual([["desktop_update", { action: "over_1h", result: "success" }]]);
  });
});
