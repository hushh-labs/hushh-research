import { WebPlugin } from "@capacitor/core";
import type {
  BackgroundShareSession,
  HushhLocationPermissionState,
  HushhLocationPlugin,
} from "@/lib/capacitor";
import type { LocationAccess } from "@/lib/desktop/location";

function geolocationAvailable(): boolean {
  return typeof navigator !== "undefined" && "geolocation" in navigator;
}

/** The desktop app knows more than the browser's permission query, which can't tell "not asked yet". */
function desktopLocation() {
  return typeof window === "undefined" ? undefined : window.__HUSHH_DESKTOP__?.location;
}

function desktopPermission(state: LocationAccess): HushhLocationPermissionState {
  return {
    state,
    precise: null,
    background: state === "unavailable" ? "unavailable" : "foreground-only",
    locationServicesEnabled: null,
  };
}

async function changeDesktopAccess(): Promise<{ opened: boolean; sourcePlatform: "web" }> {
  const access = await desktopLocation()?.change();
  return { opened: access !== undefined && access !== "unavailable", sourcePlatform: "web" };
}

export class HushhLocationWeb extends WebPlugin implements HushhLocationPlugin {
  async getPermissionState(): Promise<HushhLocationPermissionState> {
    if (!geolocationAvailable()) {
      return {
        state: "unavailable",
        precise: false,
        background: "unavailable",
        locationServicesEnabled: false,
      };
    }
    const desktop = desktopLocation();
    if (desktop) return desktopPermission(await desktop.access());
    // "We could not read the permission" must resolve to `prompt`, never to a
    // denial. WebKit does not support the `geolocation` name in the Permissions
    // API, so on every iPhone this query REJECTS — and an unguarded await here
    // used to surface as `unavailable` upstream, which blocked sharing and
    // pinned the toggle off on a device whose location worked perfectly.
    //
    // `prompt` is the honest answer to not knowing: it means "ask the device".
    // Geolocation itself exists (checked above); only our ability to introspect
    // it is missing.
    const unknownButAskable: HushhLocationPermissionState = {
      state: "prompt",
      precise: null,
      background: "foreground-only",
      locationServicesEnabled: null,
    };
    if (!navigator.permissions?.query) {
      return unknownButAskable;
    }
    try {
      const result = await navigator.permissions.query({
        name: "geolocation" as PermissionName,
      });
      return {
        state: result.state,
        precise: null,
        background: "foreground-only",
        locationServicesEnabled: null,
      };
    } catch {
      return unknownButAskable;
    }
  }

  async requestLocationPermission(): Promise<HushhLocationPermissionState> {
    if (!geolocationAvailable()) {
      return {
        state: "unavailable",
        precise: false,
        background: "unavailable",
        locationServicesEnabled: false,
      };
    }

    await this.getCurrentPosition({
      enableHighAccuracy: true,
      timeoutMs: 15_000,
    });
    const permission = await this.getPermissionState();
    // A successful geolocation call proves permission even on WebKit, where
    // the Permissions API cannot introspect the geolocation permission name.
    return { ...permission, state: "granted" };
  }

  async requestAlwaysAuthorization(): Promise<HushhLocationPermissionState> {
    // Browsers have no "always" location tier.
    return this.getPermissionState();
  }

  async openAppSettings(): Promise<{
    opened: boolean;
    sourcePlatform: "web";
  }> {
    return changeDesktopAccess();
  }

  async openNotificationSettings(): Promise<{
    opened: boolean;
    sourcePlatform: "web";
  }> {
    return { opened: false, sourcePlatform: "web" };
  }

  async openLocationSettings(): Promise<{
    opened: boolean;
    sourcePlatform: "web";
  }> {
    return changeDesktopAccess();
  }

  async getCurrentPosition(options?: {
    enableHighAccuracy?: boolean;
    timeoutMs?: number;
    fastNetworkFallback?: boolean;
    knownGranted?: boolean;
  }): Promise<{
    latitude: number;
    longitude: number;
    accuracyM: number | null;
    capturedAt: string;
    sourcePlatform: "web";
  }> {
    if (!geolocationAvailable()) {
      throw new Error("Location is unavailable in this browser.");
    }

    const timeoutMs = options?.timeoutMs ?? 15_000;

    // Headroom added to `timeoutMs` to bound the WHOLE acquisition — every
    // stage below shares this one deadline.
    //
    // The W3C `timeout` option does not start counting until the permission
    // prompt has been resolved. A prompt the user never answers, or one the
    // browser suppresses without telling the page, therefore leaves
    // `getCurrentPosition` with neither callback fired and its promise pending
    // forever. Every caller awaits that promise, so the CTA spins with no
    // result, no error and no way back — which is exactly how "Share outside
    // your Circle" presented. Nothing below may outlive this deadline.
    const OVERALL_GRACE_MS = 8_000;

    // Time held back from the earlier stages so the last-resort cached read
    // always gets a window. It answers from a fix the browser already holds, so
    // it needs very little — but reaching it with zero budget would drop the
    // one path that recovers a device whose provider cannot produce a NEW fix.
    const LAST_RESORT_RESERVE_MS = 4_000;

    let overallDeadlineAt = Date.now() + timeoutMs + OVERALL_GRACE_MS;
    const remainingMs = () => Math.max(0, overallDeadlineAt - Date.now());

    // Always an Error (never a bare `{ code: 3 }` literal): downstream
    // `instanceof Error` checks in locationServicesErrorMessage and
    // LocationBus.isDeniedError silently degrade every message otherwise.
    const timeoutError = () => {
      const error = new Error(
        "Could not get your location. Turn on Location for your device/browser and try again.",
      );
      error.name = "LocationTimeoutError";
      (error as Error & { code?: number }).code = 3;
      return error;
    };

    type WebFix = {
      latitude: number;
      longitude: number;
      accuracyM: number | null;
      capturedAt: string;
      sourcePlatform: "web";
    };

    // Accuracy (meters) at which we stop sampling early — a confident fix.
    const TARGET_ACCURACY_M = 35;

    // How long to keep refining AFTER the first usable fix lands. The sampling
    // budget below is the ceiling for finding ANY fix at all; once one is in
    // hand, holding the caller for the rest of it buys accuracy nobody is
    // waiting for. It cost the most on the devices that could least afford it:
    // a laptop with no GPS produces one coarse fix and no better one is ever
    // coming, so every capture sat out the entire budget before returning a
    // result it already had within a few hundred milliseconds.
    const REFINE_AFTER_FIRST_FIX_MS = 1_200;
    const EARLY_NETWORK_READ_DELAY_MS = 1_000;
    const EARLY_NETWORK_ACCURACY_M = 500;

    // Clamp OS Wi-Fi cache timestamp lag or minor future clock skew on a freshly
    // returned browser geolocation callback so desktop/laptop Location Services
    // returning a valid stationary fix with an older cached `position.timestamp`
    // doesn't trip downstream 55s-90s measurement freshness gates.
    const resolveFreshCapturedAt = (rawTimestamp: number | undefined | null): string => {
      const nowMs = Date.now();
      if (typeof rawTimestamp !== "number" || !Number.isFinite(rawTimestamp) || rawTimestamp <= 0) {
        return new Date(nowMs).toISOString();
      }
      const ageMs = nowMs - rawTimestamp;
      if (ageMs < 0 || ageMs > LAST_RESORT_MAX_AGE_MS) {
        return new Date(nowMs).toISOString();
      }
      return new Date(rawTimestamp).toISOString();
    };

    const toFix = (position: GeolocationPosition): WebFix => ({
      latitude: position.coords.latitude,
      longitude: position.coords.longitude,
      accuracyM: Number.isFinite(position.coords.accuracy)
        ? position.coords.accuracy
        : null,
      capturedAt: resolveFreshCapturedAt(position.timestamp),
      sourcePlatform: "web",
    });

    const isBetter = (candidate: WebFix, current: WebFix | null): boolean => {
      if (!current) return true;
      // Prefer a fix that reports accuracy over one that does not.
      if (candidate.accuracyM == null) return false;
      if (current.accuracyM == null) return true;
      return candidate.accuracyM < current.accuracyM;
    };

    // How old a cached fix may be before the last-resort reader refuses it.
    // Deliberately far below the 60s the backend allows between capture and
    // confirmation, so a fix accepted here still passes the server's freshness
    // check and still describes where the user actually is.
    const LAST_RESORT_MAX_AGE_MS = 30_000;

    // Single-shot reader (used for the low-accuracy desktop fallback). Defaults
    // to a FRESH fix (maximumAge: 0) so a stale cached position from a previous
    // place is never returned as "current location".
    // `reserveMs` is time this call must leave on the overall deadline for the
    // stages after it.
    const readOnce = (
      enableHighAccuracy: boolean,
      maximumAge = 0,
      reserveMs = 0,
      maxBudgetMs?: number,
    ) =>
      new Promise<WebFix>((resolve, reject) => {
        const rawBudget = Math.min(timeoutMs, remainingMs() - reserveMs);
        const budgetMs =
          typeof maxBudgetMs === "number" ? Math.min(rawBudget, maxBudgetMs) : rawBudget;
        if (budgetMs <= 0) {
          reject(timeoutError());
          return;
        }

        let settled = false;
        // The load-bearing line: `options.timeout` cannot be relied on to fire
        // while a permission prompt is outstanding, so we time out ourselves.
        const deadline = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(timeoutError());
        }, budgetMs);
        const settle = (run: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(deadline);
          run();
        };

        navigator.geolocation.getCurrentPosition(
          (position) => settle(() => resolve(toFix(position))),
          (error) => settle(() => reject(error)),
          { enableHighAccuracy, timeout: budgetMs, maximumAge },
        );
      });

    // Best-of-samples reader: collect fresh fixes via watchPosition for a short
    // budget and return the most accurate one. This prevents the occasional
    // wildly-off first reading (coarse network/IP fix or a stale cache) from
    // being shown as the user's current location. Resolves early once a fix is
    // accurate enough; otherwise returns the best sample seen when the budget
    // elapses.
    let earlyCoarseRead: Promise<WebFix> | null = null;
    let speculativeNetworkRead = false;
    const readFreshNetwork = () =>
      readOnce(false, 0, LAST_RESORT_RESERVE_MS, options?.fastNetworkFallback ? 5_000 : undefined);
    const sampleBest = (enableHighAccuracy: boolean, budgetMs: number) =>
      new Promise<WebFix>((resolve, reject) => {
        let best: WebFix | null = null;
        let settled = false;
        let watchId: number | null = null;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let refineTimer: ReturnType<typeof setTimeout> | null = null;
        let networkTimer: ReturnType<typeof setTimeout> | null = null;
        let acceptedProviderFailure = false;

        const cleanup = () => {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          if (refineTimer !== null) {
            clearTimeout(refineTimer);
            refineTimer = null;
          }
          if (networkTimer !== null) {
            clearTimeout(networkTimer);
            networkTimer = null;
          }
          if (watchId !== null) {
            navigator.geolocation.clearWatch(watchId);
            watchId = null;
          }
        };
        const finish = (value: WebFix | null, error?: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (value) resolve(value);
          else reject(error);
        };
        const acceptSample = (fix: WebFix) => {
          if (settled) return;
          if (isBetter(fix, best)) best = fix;
          if (best?.accuracyM != null && best.accuracyM <= TARGET_ACCURACY_M) {
            finish(best);
          } else if (refineTimer === null) {
            refineTimer = setTimeout(() => finish(best), REFINE_AFTER_FIRST_FIX_MS);
          }
        };

        const startNetworkRead = (afterProviderFailure: boolean) => {
          if (settled || best) return;
          if (!earlyCoarseRead) {
            speculativeNetworkRead = !afterProviderFailure;
            earlyCoarseRead = readFreshNetwork();
          }
          void earlyCoarseRead.then((fix) => {
            const age = Date.now() - Date.parse(fix.capturedAt);
            // Start a fresh network read early on the emergency path. Only a
            // usable recent fix can shorten the high-accuracy sampling window.
            if (afterProviderFailure || (age >= 0 && age <= LAST_RESORT_MAX_AGE_MS &&
                fix.accuracyM != null && fix.accuracyM <= EARLY_NETWORK_ACCURACY_M)) {
              acceptSample(fix);
            }
          }, (error) => {
            if (!settled && (error as GeolocationPositionError)?.code === 1) finish(null, error);
          });
        };

        try {
          watchId = navigator.geolocation.watchPosition(
            (position) => {
              acceptSample(toFix(position));
            },
            (error) => {
              const code = (error as GeolocationPositionError)?.code;
              // A laptop can allow Location without having a GPS provider.
              // Try its network provider immediately instead of waiting the
              // entire high-accuracy window after an explicit no-fix result.
              // Preserve a usable sample when only its refinement failed.
              if (code === 1) {
                finish(null, error);
              } else if (!settled && !best && !acceptedProviderFailure && (code === 2 || code === 3)) {
                acceptedProviderFailure = true;
                // Keep sampling while the network request runs.
                startNetworkRead(true);
              }
            },
            { enableHighAccuracy, timeout: budgetMs, maximumAge: 0 },
          );
        } catch (error) {
          finish(null, error);
          return;
        }

        if (settled) {
          cleanup();
          return;
        }

        if (options?.fastNetworkFallback && budgetMs > EARLY_NETWORK_READ_DELAY_MS) {
          networkTimer = setTimeout(() => {
            void this.getPermissionState().then(({ state }) => {
              const canSpeculate =
                state === "granted" || (Boolean(options?.knownGranted) && state === "prompt");
              if (canSpeculate && !earlyCoarseRead) startNetworkRead(false);
            });
          }, EARLY_NETWORK_READ_DELAY_MS);
        }

        timer = setTimeout(() => {
          if (best) finish(best);
          else finish(null, timeoutError());
        }, budgetMs);

        // If a real browser Permissions API confirms the geolocation prompt is
        // currently awaiting user approval ("prompt"), extend the deadline so
        // reading and clicking "Allow" never fails attempt 1 prematurely.
        if (
          !options?.knownGranted &&
          typeof navigator !== "undefined" &&
          "permissions" in navigator &&
          typeof navigator.permissions?.query === "function"
        ) {
          void navigator.permissions
            .query({ name: "geolocation" as PermissionName })
            .then((status) => {
              if (status.state === "prompt" && !settled && !best && timer !== null) {
                clearTimeout(timer);
                overallDeadlineAt = Math.max(overallDeadlineAt, Date.now() + 26_000);
                timer = setTimeout(() => {
                  if (best) finish(best);
                  else finish(null, timeoutError());
                }, Math.max(budgetMs, 20_000));
              }
            })
            .catch(() => {
              // Permissions API unavailable or unsupported; keep standard budget.
            });
        }
      });

    const attempt = (enableHighAccuracy: boolean) => {
      if (!enableHighAccuracy) {
        if (!earlyCoarseRead) return readFreshNetwork();
        if (!speculativeNetworkRead) return earlyCoarseRead;
        // Network location may recover while the GPS provider is still silent.
        // Retain the normal fresh retry if the speculative read failed.
        return earlyCoarseRead.catch((error) => {
          if ((error as GeolocationPositionError)?.code === 1) throw error;
          return readFreshNetwork();
        });
      }
      // Sample within a bounded window (cap at 9s) so the picker stays snappy
      // while still rejecting a single jumpy reading — and never past the
      // overall deadline, minus the last-resort reserve.
      const budgetMs = Math.min(
        Math.max(timeoutMs, 1_000),
        9_000,
        remainingMs() - LAST_RESORT_RESERVE_MS,
      );
      if (budgetMs <= 0) return Promise.reject(timeoutError());
      return sampleBest(true, budgetMs);
    };


    // Last resort before telling a user with working Location that we could not
    // find them. Both fresh readers demand `maximumAge: 0`, so a browser whose
    // provider is momentarily unable to produce a NEW fix fails even though it
    // is holding a perfectly good one from seconds ago — the exact shape of the
    // "location is on but sharing says it is off" reports. Accept that cached
    // fix when it is recent enough to still be true, and only then give up.
    const EXTENDED_CACHED_FALLBACK_MAX_AGE_MS = 2 * 60_000;
    const lastResortCachedFix = async (): Promise<WebFix> => {
      try {
        // Bound the 30s cached read under fastNetworkFallback so the 2-minute
        // extended cached fallback always retains enough budget to recover.
        const firstCachedBudgetMs = options?.fastNetworkFallback
          ? Math.min(2_000, Math.max(500, Math.floor(remainingMs() / 2)))
          : undefined;
        return await readOnce(false, LAST_RESORT_MAX_AGE_MS, 0, firstCachedBudgetMs);
      } catch (cachedRaw) {
        const cachedError = cachedRaw as
          | Partial<GeolocationPositionError>
          | undefined;
        if (cachedError?.code === 1) {
          const denied = new Error(
            "Location permission is blocked for this site. Allow location access in your browser's site settings, then try again.",
          );
          denied.name = "LocationPermissionDeniedError";
          throw denied;
        }
        if (options?.fastNetworkFallback && remainingMs() > 500) {
          try {
            return await readOnce(false, EXTENDED_CACHED_FALLBACK_MAX_AGE_MS);
          } catch (extendedRaw) {
            const extendedError = extendedRaw as
              | Partial<GeolocationPositionError>
              | undefined;
            if (extendedError?.code === 1) {
              const denied = new Error(
                "Location permission is blocked for this site. Allow location access in your browser's site settings, then try again.",
              );
              denied.name = "LocationPermissionDeniedError";
              throw denied;
            }
          }
        }
        throw new Error(
          "Could not get your location. Turn on Location for your device/browser and try again.",
        );
      }
    };

    // The browser GeolocationPositionError codes: 1 = PERMISSION_DENIED,
    // 2 = POSITION_UNAVAILABLE, 3 = TIMEOUT. Many desktops have no GPS, so a
    // high-accuracy request can fail with POSITION_UNAVAILABLE/TIMEOUT even when
    // the site permission is granted — that previously surfaced as a misleading
    // "User denied Geolocation". We therefore (a) only treat code 1 as a real
    // permission denial, and (b) automatically retry once at low accuracy for
    // unavailable/timeout so it "just works" on desktops without GPS.
    const wantsHighAccuracy = options?.enableHighAccuracy ?? true;
    try {
      return await attempt(wantsHighAccuracy);
    } catch (rawError) {
      const error = rawError as Partial<GeolocationPositionError> | undefined;
      const code = typeof error?.code === "number" ? error.code : undefined;

      if (code === 1) {
        // PERMISSION_DENIED — surface a clear, actionable permission message.
        const denied = new Error(
          "Location permission is blocked for this site. Allow location access in your browser's site settings, then try again.",
        );
        denied.name = "LocationPermissionDeniedError";
        throw denied;
      }

      // POSITION_UNAVAILABLE (2) or TIMEOUT (3): retry once at low accuracy,
      // which succeeds on desktops/laptops that only have coarse network
      // location.
      if (code === 2 || code === 3 || code === undefined) {
        if (wantsHighAccuracy) {
          try {
            return await attempt(false);
          } catch (retryRaw) {
            const retryError = retryRaw as
              | Partial<GeolocationPositionError>
              | undefined;
            if (retryError?.code === 1) {
              const denied = new Error(
                "Location permission is blocked for this site. Allow location access in your browser's site settings, then try again.",
              );
              denied.name = "LocationPermissionDeniedError";
              throw denied;
            }
            return await lastResortCachedFix();
          }
        }
        return await lastResortCachedFix();
      }

      throw new Error(
        (error as Error | undefined)?.message ||
          "Could not get your location. Try again.",
      );
    }
  }

  // Continuous, movement-driven tracking via the browser Geolocation watch API.
  // Each new fix the device reports (as the user moves) invokes the callback, so
  // recipients see live movement rather than only a 20s poll. Foreground-only.
  async watchPosition(
    options: {
      enableHighAccuracy?: boolean;
      timeoutMs?: number;
    },
    callback: (
      point: {
        latitude: number;
        longitude: number;
        accuracyM: number | null;
        capturedAt: string;
        sourcePlatform: "web" | "ios" | "android" | "native";
      } | null,
      error?: { message: string; code?: number } | null,
    ) => void,
  ): Promise<string> {

    if (!geolocationAvailable()) {
      callback(null, {
        message: "Location is unavailable in this browser.",
      });
      return "";
    }

    const enableHighAccuracy = options?.enableHighAccuracy ?? true;
    const timeoutMs = options?.timeoutMs ?? 20_000;

    const watchId = navigator.geolocation.watchPosition(
      (position) => {
        const nowMs = Date.now();
        const rawTs = position.timestamp;
        const clampedMs =
          typeof rawTs === "number" &&
          Number.isFinite(rawTs) &&
          rawTs > 0 &&
          nowMs - rawTs >= 0 &&
          nowMs - rawTs <= 30_000
            ? rawTs
            : nowMs;
        callback(
          {
            latitude: position.coords.latitude,
            longitude: position.coords.longitude,
            accuracyM: Number.isFinite(position.coords.accuracy)
              ? position.coords.accuracy
              : null,
            capturedAt: new Date(clampedMs).toISOString(),
            sourcePlatform: "web",
          },
          null,
        );
      },
      (error) => {
        // Code 1 = PERMISSION_DENIED, 2 = POSITION_UNAVAILABLE, 3 = TIMEOUT.
        // Surface the error but keep the watch alive so a transient
        // unavailable/timeout can recover on the next fix.
        callback(null, {
          message:
            error?.code === 1
              ? "Location permission is blocked for this site. Allow location access in your browser's site settings, then try again."
              : "Could not get your location. Turn on Location for your device/browser and try again.",
          code: error?.code,
        });
      },
      {
        enableHighAccuracy,
        timeout: timeoutMs,
        maximumAge: 0,
      },
    );

    return String(watchId);
  }

  async clearWatch(options: { id: string }): Promise<void> {
    if (!geolocationAvailable()) return;
    const watchId = Number(options?.id);
    if (Number.isFinite(watchId)) {
      navigator.geolocation.clearWatch(watchId);
    }
  }

  async startBackgroundShare(
    _session: BackgroundShareSession,
  ): Promise<{ started: boolean; reason?: string }> {
    // Web tabs cannot run location updates in the background (timers freeze when
    // hidden; no GPS in service workers). Always report unsupported.
    return { started: false, reason: "unsupported-on-web" };
  }

  async stopBackgroundShare(): Promise<void> {
    // No-op on web; nothing was started.
  }
}
