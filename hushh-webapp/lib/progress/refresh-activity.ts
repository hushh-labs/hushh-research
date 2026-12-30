"use client";

import { CacheService, isDisplayedCopy } from "@/lib/services/cache-service";

/**
 * One quiet signal for "newer data just arrived", for every route.
 *
 * The saved copy is the default, so reading alone is never shown. The signal
 * runs when a read that belongs to a visit replaces a painted copy with
 * something different. The same answer again, a first load, a background poll
 * and a person's own change all stay quiet.
 */
const BEFORE_MS = 400; // A page's own effects start its reads just before the visit is marked.
const VISIT_MS = 1500;
const APPLY_MS = 1000; // An answer is parsed or decrypted before it reaches the screen.
const SHOW_MS = 1500; // One full pass of the line.
const LIMIT_MS = 12_000;

type Read = { at: number; doneAt: number | null };
const reads = new Set<Read>();
const listeners = new Set<() => void>();
let visitAt = Number.NEGATIVE_INFINITY;
let active = false;
let timer: ReturnType<typeof setTimeout> | null = null;

function answersVisit(): boolean {
  const now = Date.now();
  let found = false;
  for (const read of reads) {
    if (now - (read.doneAt ?? read.at) > (read.doneAt === null ? LIMIT_MS : APPLY_MS)) reads.delete(read);
    else if (read.at >= visitAt - BEFORE_MS && read.at <= visitAt + VISIT_MS) found = true;
  }
  return found;
}

function setActive(next: boolean): void {
  if (active === next) return;
  active = next;
  for (const listener of listeners) listener();
}

function showNewData(): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { timer = null; setActive(false); }, SHOW_MS);
  setActive(true);
}

/** For a store outside CacheService: something different just replaced what a person was looking at. */
export function noteNewData(): void {
  if (answersVisit()) showNewData();
}

/** When and how something was read. It says nothing about what is on screen. */
const CLOCK_FIELD = /(?:^|_)(?:generated|fetched|checked|served|retrieved|refreshed|computed|cached|loaded|evaluated)_?at(?:_ms)?$|^(?:as_?of|artwork_expires_at|server_?time|now|cursor|next_?cursor|request_?id|trace_?id|correlation_?id|etag|cache_?(?:status|hit|age.*))$/i;
const toSnake = (field: string) => field.replace(/([a-z])([A-Z])/g, "$1_$2");

/** Same picture for a person. Signed links differ on every read, so only their address counts. */
export function showsTheSame(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left === "string" && typeof right === "string") {
    return left.startsWith("https://") && left.includes("?") && left.split("?", 1)[0] === right.split("?", 1)[0];
  }
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return left == null && right == null;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((item, index) => showsTheSame(item, right[index]));
  }
  if (left instanceof Date || right instanceof Date) {
    return left instanceof Date && right instanceof Date && left.getTime() === right.getTime();
  }
  if (left instanceof Map || right instanceof Map) {
    if (!(left instanceof Map) || !(right instanceof Map) || left.size !== right.size) return false;
    for (const [k, v] of left) {
      if (!right.has(k) || !showsTheSame(v, right.get(k))) return false;
    }
    return true;
  }
  if (left instanceof Set || right instanceof Set) {
    if (!(left instanceof Set) || !(right instanceof Set) || left.size !== right.size) return false;
    let unmatchedRight: unknown[] | null = null;
    for (const item of left) {
      if (right.has(item)) continue;
      if (!unmatchedRight) {
        unmatchedRight = [];
        for (const candidate of right) {
          if (!left.has(candidate)) unmatchedRight.push(candidate);
        }
      }
      const matchIndex = unmatchedRight.findIndex((candidate) => showsTheSame(item, candidate));
      if (matchIndex === -1) return false;
      unmatchedRight.splice(matchIndex, 1);
    }
    return true;
  }
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  for (const field of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!CLOCK_FIELD.test(toSnake(field)) && !showsTheSame(a[field], b[field])) return false;
  }
  return true;
}

function onReplaced(key: string, previous: unknown, next: unknown): void {
  if (isDisplayedCopy(key) && !showsTheSame(previous, next)) noteNewData();
}
let stopWatching: (() => void) | null = null;

/** A person opened a screen, unlocked, or came back to the app. */
export function markVisit(): void {
  visitAt = Date.now();
}

export function trackRead<T>(read: Promise<T>): Promise<T> {
  if (typeof window === "undefined") return read;
  const entry: Read = { at: Date.now(), doneAt: null };
  reads.add(entry);
  const done = () => {
    entry.doneAt = Date.now();
    answersVisit(); // Drops reads nobody waits for any more.
  };
  read.then(done, done);
  return read;
}

export function subscribeRefreshing(listener: () => void): () => void {
  listeners.add(listener);
  stopWatching ??= CacheService.getInstance().subscribeReplaced(onReplaced);
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    stopWatching?.();
    stopWatching = null;
  };
}

export const isRefreshing = (): boolean => active;
