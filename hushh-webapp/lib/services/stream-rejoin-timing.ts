/** Three missed 15 s pings. Rejoining a turn that was only slow is harmless. */
export const NATIVE_REJOIN_IDLE_MS = 45_000;
/** Waits before each try to rejoin: at once, then backing off for about 25 s. */
export const NATIVE_REJOIN_DELAYS_MS = [0, 1_000, 2_000, 4_000, 8_000, 8_000] as const;

/** Wait before the next try; a returning network ends the wait early. */
export function waitToRejoin(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const online = typeof window === "undefined" ? null : window;
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      online?.removeEventListener("online", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    online?.addEventListener("online", finish, { once: true });
  });
}
