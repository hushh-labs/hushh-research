"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import {
  markPeriodicTaskRan,
  registerPeriodicTask,
} from "@/lib/perf/idle-scheduler";

/**
 * Run `callback` on the shared idle clock every `intervalMs` while `enabled`
 * and the document is visible. The callback is read through a ref, so a new
 * closure each render never re-registers the task.
 */
export function usePeriodicTask(
  id: string,
  intervalMs: number,
  callback: () => void | Promise<void>,
  options: { enabled?: boolean; immediate?: boolean } = {},
): void {
  const { enabled = true, immediate = false } = options;
  const callbackRef = useRef(callback);
  useEffect(() => {
    callbackRef.current = callback;
  }, [callback]);

  useEffect(() => {
    if (!enabled) return;
    return registerPeriodicTask({
      id,
      intervalMs,
      immediate,
      run: () => callbackRef.current(),
    });
  }, [enabled, id, immediate, intervalMs]);
}

type ClockStore = {
  value: number;
  listeners: Set<() => void>;
  unregister: (() => void) | null;
  onVisibilityChange: (() => void) | null;
};

const clocks = new Map<number, ClockStore>();

function clockFor(intervalMs: number): ClockStore {
  let store = clocks.get(intervalMs);
  if (!store) {
    store = {
      value: Date.now(),
      listeners: new Set(),
      unregister: null,
      onVisibilityChange: null,
    };
    clocks.set(intervalMs, store);
  }
  return store;
}

/**
 * Push a fresh timestamp into the shared `intervalMs` clock immediately (for
 * example when a countdown hits zero or a user re-enters a confirm step).
 */
export function syncCoarseClock(intervalMs: number, now = Date.now()): void {
  const store = clocks.get(intervalMs);
  if (!store || store.value === now) return;
  store.value = now;
  for (const notify of store.listeners) notify();
}

function subscribeClock(intervalMs: number, listener: () => void): () => void {
  const store = clockFor(intervalMs);
  const now = Date.now();
  if (store.listeners.size > 0) {
    // Resync already-mounted sibling subscribers alongside a newly enabled
    // consumer so two views sharing an interval stay on the same clock.
    syncCoarseClock(intervalMs, now);
  } else {
    store.value = now;
  }
  store.listeners.add(listener);
  // Register visibilitychange before registerPeriodicTask so this handler runs
  // first and pushes nextAt forward via markPeriodicTaskRan, avoiding a second
  // afterFrame wake from idle-scheduler's own resume listener.
  if (!store.onVisibilityChange && typeof document !== "undefined") {
    store.onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        syncCoarseClock(intervalMs);
        markPeriodicTaskRan(`coarse-clock:${intervalMs}`);
      }
    };
    document.addEventListener("visibilitychange", store.onVisibilityChange);
  }
  if (!store.unregister) {
    store.unregister = registerPeriodicTask({
      id: `coarse-clock:${intervalMs}`,
      intervalMs,
      run: () => {
        store.value = Date.now();
        for (const notify of store.listeners) notify();
      },
    });
  }
  return () => {
    store.listeners.delete(listener);
    if (store.listeners.size === 0) {
      if (store.unregister) {
        store.unregister();
        store.unregister = null;
      }
      if (store.onVisibilityChange && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", store.onVisibilityChange);
        store.onVisibilityChange = null;
      }
    }
  };
}

/**
 * Shared coarse "now" aligned to `intervalMs` on the idle scheduler. Resyncs
 * immediately on `visibilitychange` and when `enabled` turns true.
 */
export function useCoarseClock(
  intervalMs: number,
  options: { enabled?: boolean } = {},
): number {
  const { enabled = true } = options;
  useState(() => {
    if (typeof window !== "undefined" && enabled) {
      const store = clockFor(intervalMs);
      if (!store.listeners.size) store.value = Date.now();
    }
    return null;
  });
  const subscribe = useCallback(
    (listener: () => void) =>
      enabled ? subscribeClock(intervalMs, listener) : () => {},
    [enabled, intervalMs],
  );
  return useSyncExternalStore(
    subscribe,
    () => clockFor(intervalMs).value,
    () => 0,
  );
}
