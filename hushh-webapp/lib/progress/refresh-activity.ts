"use client";

/**
 * One quiet signal for "this screen is being refreshed", for every route.
 *
 * It listens at the single API door instead of asking each screen to report.
 * Only reads that belong to a visit count: the ones that start when a person
 * opens a screen, unlocks, or comes back to the app. Background polls and
 * streams never show, and nothing shows for a read that answers quickly.
 */
const BEFORE_MS = 400; // A page's own effects start its reads just before the visit is marked.
const VISIT_MS = 1500;
const QUIET_MS = 250;
const LINGER_MS = 350; // Joins reads that follow one another.
const LIMIT_MS = 12_000;

type Read = { at: number };
const reads = new Set<Read>();
const listeners = new Set<() => void>();
let visitAt = Number.NEGATIVE_INFINITY;
let active = false;
let timer: ReturnType<typeof setTimeout> | null = null;

function busy(): boolean {
  const now = Date.now();
  for (const read of reads) {
    if (read.at >= visitAt - BEFORE_MS && read.at <= visitAt + VISIT_MS && now - read.at < LIMIT_MS) return true;
  }
  return false;
}

function settle(): void {
  const next = busy();
  if (next === active) {
    if (timer) clearTimeout(timer);
    // A read that never answers must not leave the line running.
    timer = next ? setTimeout(() => { timer = null; settle(); }, LIMIT_MS) : null;
    return;
  }
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    if (busy() !== next) return settle();
    active = next;
    for (const listener of listeners) listener();
    settle();
  }, next ? QUIET_MS : LINGER_MS);
}

/** A person opened a screen, unlocked, or came back to the app. */
export function markVisit(): void {
  visitAt = Date.now();
  settle();
}

export function trackRead<T>(read: Promise<T>): Promise<T> {
  if (typeof window === "undefined") return read;
  const entry: Read = { at: Date.now() };
  reads.add(entry);
  settle();
  const done = () => { reads.delete(entry); settle(); };
  read.then(done, done);
  return read;
}

export function subscribeRefreshing(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const isRefreshing = (): boolean => active;
