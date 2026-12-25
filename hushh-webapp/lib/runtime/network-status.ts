import { resolveRuntimeBackendUrl } from "@/lib/runtime/settings";

type NetworkWindow = Window & {
  __HUSHH_NETWORK_ONLINE__?: boolean;
  Capacitor?: { isNativePlatform?: () => boolean };
  CapacitorWebFetch?: typeof fetch;
};

const CONFIRM_DELAY_MS = 1_500;
const PROBE_TIMEOUT_MS = 2_500;
const RECHECK_MIN_MS = 5_000;
const RECHECK_MAX_MS = 30_000;

const listeners = new Set<() => void>();
/** A reply arrived while the platform still says offline, so the platform is wrong. */
let provenReachable = false;
let confirmedOffline = false;
let recheckMs = RECHECK_MIN_MS;
let timer: ReturnType<typeof setTimeout> | undefined;
let probe: AbortController | undefined;

/** The iOS path monitor can observe a usable route while WKWebView reports offline. */
function platformReportsOnline(): boolean {
  const native = typeof window === "undefined" ? undefined :
    (window as NetworkWindow).__HUSHH_NETWORK_ONLINE__;
  return native ?? (typeof navigator === "undefined" || navigator.onLine !== false);
}

/**
 * Synchronous hint for callers deciding whether to start work. An offline
 * platform signal counts until a real reply disproves it.
 */
export function isNetworkOnline(): boolean {
  // Proof only answers the current signal; a later one needs its own.
  if (platformReportsOnline()) provenReachable = false;
  return platformReportsOnline() || provenReachable;
}

/** True only after a check confirmed the platform's offline signal. */
export function isNetworkConfirmedOffline(): boolean {
  return confirmedOffline;
}

function setConfirmedOffline(next: boolean): void {
  if (confirmedOffline === next) return;
  confirmedOffline = next;
  listeners.forEach((listener) => listener());
}

function cancelCheck(): void {
  clearTimeout(timer);
  timer = undefined;
  probe?.abort();
  probe = undefined;
}

function scheduleCheck(delayMs: number): void {
  clearTimeout(timer);
  timer = setTimeout(() => {
    timer = undefined;
    // Nothing to correct on a hidden screen. Returning to view checks again.
    if (confirmedOffline && document.visibilityState === "hidden") return;
    void runCheck();
  }, delayMs);
}

/** Any HTTP reply proves the network works, whatever its status. */
async function probeNetwork(signal: AbortSignal): Promise<boolean> {
  const host = window as NetworkWindow;
  let url = "/manifest.webmanifest";
  if (host.Capacitor?.isNativePlatform?.()) {
    // The app serves its own origin from the bundle, which answers without a network.
    const backend = resolveRuntimeBackendUrl();
    if (!backend) return false;
    url = `${backend}/health`;
  }
  try {
    await (host.CapacitorWebFetch ?? fetch)(url, {
      method: "HEAD", mode: "no-cors", cache: "no-store", credentials: "omit", signal,
    });
    return true;
  } catch {
    return false;
  }
}

async function runCheck(): Promise<void> {
  if (probe) return;
  const controller = new AbortController();
  probe = controller;
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  const reachable = await probeNetwork(controller.signal);
  clearTimeout(timeout);
  // The signal recovered or the last subscriber left while this was in flight.
  if (probe !== controller) return;
  probe = undefined;
  if (reachable || platformReportsOnline()) {
    markReachable();
    return;
  }
  provenReachable = false;
  setConfirmedOffline(true);
  // The browser may never announce the recovery, so keep looking.
  scheduleCheck(recheckMs);
  recheckMs = Math.min(recheckMs * 2, RECHECK_MAX_MS);
}

function markReachable(): void {
  recheckMs = RECHECK_MIN_MS;
  const overturned = !isNetworkOnline();
  if (overturned) provenReachable = true;
  setConfirmedOffline(false);
  // Work paused on the offline signal resumes on this event, as after a real one.
  if (overturned) window.dispatchEvent(new Event("online"));
}

/** Call when a server reply arrives. It clears a false offline state at once. */
export function reportNetworkReachable(): void {
  if (typeof window === "undefined") return;
  if (platformReportsOnline()) {
    // The platform can recover without dispatching an online event.
    if (confirmedOffline || timer !== undefined || probe || provenReachable) verifyNetworkReachability();
    return;
  }
  // A real reply supersedes an older probe, but can coincide with a drop.
  // Keep one fresh check while the platform still reports offline.
  if (provenReachable && !probe) return;
  if (probe) cancelCheck();
  markReachable();
  if (listeners.size > 0 && timer === undefined) {
    scheduleCheck(CONFIRM_DELAY_MS);
  }
}

/** Compare the platform signal with reality. Only an offline signal costs a check. */
export function verifyNetworkReachability(): void {
  if (platformReportsOnline()) {
    cancelCheck();
    recheckMs = RECHECK_MIN_MS;
    provenReachable = false;
    setConfirmedOffline(false);
  } else if (confirmedOffline) {
    clearTimeout(timer);
    timer = undefined;
    void runCheck();
  } else if (timer === undefined && !probe) {
    scheduleCheck(CONFIRM_DELAY_MS);
  }
}

function onOfflineSignal(): void {
  provenReachable = false;
  verifyNetworkReachability();
}

function onOnlineSignal(): void {
  // Also fired by markReachable, where the platform signal is still wrong.
  if (!provenReachable || platformReportsOnline()) verifyNetworkReachability();
}

function onWake(): void {
  if (document.visibilityState !== "hidden") verifyNetworkReachability();
}

/** Watches the connection while at least one listener is subscribed. */
export function subscribeNetworkStatus(listener: () => void): () => void {
  if (listeners.size === 0) {
    window.addEventListener("online", onOnlineSignal);
    window.addEventListener("offline", onOfflineSignal);
    window.addEventListener("focus", onWake);
    window.addEventListener("pageshow", onWake);
    document.addEventListener("visibilitychange", onWake);
  }
  listeners.add(listener);
  verifyNetworkReachability();
  return () => {
    if (!listeners.delete(listener) || listeners.size > 0) return;
    window.removeEventListener("online", onOnlineSignal);
    window.removeEventListener("offline", onOfflineSignal);
    window.removeEventListener("focus", onWake);
    window.removeEventListener("pageshow", onWake);
    document.removeEventListener("visibilitychange", onWake);
    cancelCheck();
    confirmedOffline = false;
    recheckMs = RECHECK_MIN_MS;
  };
}
