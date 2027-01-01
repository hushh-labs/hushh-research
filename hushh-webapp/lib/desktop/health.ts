// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { trackEvent } from "@/lib/observability/client";
import {
  DESKTOP_TIME_ACTIONS,
  type DesktopHealthEvent,
  type EventResult,
} from "@/lib/observability/events";

import type { LocalModel, LocalModelsStatus, LocalModelVision } from "./models";

type TimeRange = (typeof DESKTOP_TIME_ACTIONS)[number];

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const RANGES: readonly [number, TimeRange][] = [
  [SECOND, "under_1s"],
  [3 * SECOND, "under_3s"],
  [10 * SECOND, "under_10s"],
  [30 * SECOND, "under_30s"],
  [2 * MINUTE, "under_2m"],
  [10 * MINUTE, "under_10m"],
  [60 * MINUTE, "under_1h"],
];

function report(event: DesktopHealthEvent, ms: number, result: EventResult) {
  const action = RANGES.find(([limit]) => ms < limit)?.[1] ?? "over_1h";
  trackEvent(event, { action, result });
}

function downloadResult({ state, error }: LocalModel | LocalModelVision): EventResult | null {
  if (state === "ready") return "success";
  // Without an error the person stopped it.
  if (!error) return null;
  return error === "offline" || error === "no_disk_space" ? "expected_error" : "error";
}

/**
 * Times four things the app already tells the page. `trackEvent` sends a result and a time range to
 * One's own server, and only while someone is signed in. Nothing is kept for later.
 */
export function watchDesktopHealth(): (() => void) | undefined {
  const app = typeof window === "undefined" ? undefined : window.__HUSHH_DESKTOP__;
  if (!app) return undefined;

  /** When each thing that runs now began, or null if that was before this page looked. */
  const began = new Map<string, number | null>();
  let looked = false;

  const follow = (event: DesktopHealthEvent, key: string, running: boolean, result: EventResult | null) => {
    if (running) {
      if (!began.has(key)) began.set(key, looked ? performance.now() : null);
      return;
    }
    const start = began.get(key);
    began.delete(key);
    if (typeof start === "number" && result) report(event, performance.now() - start, result);
  };

  const hearModels = ({ engine, models }: LocalModelsStatus) => {
    follow("desktop_engine_start", "engine", engine.state === "starting",
      engine.state === "ready" ? "success" : engine.state === "failed" ? "error" : null);
    for (const model of models) {
      for (const [key, download] of [[model.id, model], [`${model.id} vision`, model.vision]] as const) {
        if (!download) continue;
        const running = download.state === "downloading" || download.state === "checking";
        follow("desktop_download", key, running, downloadResult(download));
      }
    }
    looked = true;
  };

  const openedAt = Date.now();
  const answered = new Set<string>();
  const stops = [
    app.models?.onStatus(hearModels),
    app.agent?.onMessage(({ id, role, status, createdAt, timing, text, thinking, errorCode }) => {
      // A reply is told again when a card changes, also one of an earlier day.
      const began = Date.parse(createdAt);
      if (role !== "assistant" || status === "running" || began < openedAt || answered.has(id)) return;
      answered.add(id);
      if (timing) report("desktop_first_word", timing.firstTokenMs, "success");
      else if (status === "failed" && !text && !thinking) {
        // Nothing broke: there is no model yet, or it can't see pictures.
        const expected = errorCode === "no_model" || errorCode === "no_vision";
        report("desktop_first_word", Date.now() - began, expected ? "expected_error" : "error");
      }
    }),
    app.onUpdate?.(({ ms, result }) => report("desktop_update", ms, result)),
  ];
  app.models?.getStatus().then((status) => looked || hearModels(status), () => undefined);
  return () => stops.forEach((stop) => stop?.());
}
