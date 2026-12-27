// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** Well above a normal read (under 1.2 s), well below every proxy deadline. */
export const REPEAT_READ_AFTER_MS = 4_000;

type ReadInit = Omit<RequestInit, "signal"> & { signal: AbortSignal };

/**
 * Fetch a read, and ask once more when the first try has no answer in time.
 *
 * When a backend instance is full, Cloud Run can bind a request to an instance
 * that is still starting. That start takes over a minute, longer than the
 * proxy deadline, while the full instance is free again within a second. A
 * second try reaches the free one. The first try keeps running, so a read that
 * is only slow still wins, and the caller's signal still bounds both.
 *
 * Only for reads that are safe to run twice at the same time.
 */
export async function fetchRepeatableRead(url: string, init: ReadInit): Promise<Response> {
  const tries: AbortController[] = [];
  const send = async (): Promise<{ response: Response; own: AbortController }> => {
    const own = new AbortController();
    tries.push(own);
    const response = await fetch(url, { ...init, signal: AbortSignal.any([init.signal, own.signal]) });
    return { response, own };
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const first = send();
  const waited = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), REPEAT_READ_AFTER_MS);
  });
  try {
    const early = await Promise.race([first, waited]);
    if (early) return early.response;
  } finally {
    clearTimeout(timer);
  }

  try {
    const winner = await Promise.any([first, send()]);
    for (const own of tries) if (own !== winner.own) own.abort();
    return winner.response;
  } catch (error) {
    // Both failed. Report the first failure, as a single try would have.
    throw error instanceof AggregateError ? error.errors[0] : error;
  }
}
