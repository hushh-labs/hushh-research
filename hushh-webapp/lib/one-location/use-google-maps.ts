"use client";

import { useEffect, useState } from "react";
import { Loader } from "@googlemaps/js-api-loader";

import { getBrowserMapsApiKey } from "@/lib/one-location/maps-config";

export type MapsLoadStatus = "loading" | "ready" | "error";

declare global {
  interface Window {
    gm_authFailure?: () => void;
  }
}

// Module-level singleton so the Maps script is requested at most once per page,
// no matter how many <LiveMap> instances mount.
let loadPromise: Promise<void> | null = null;

// Google Maps JS calls window.gm_authFailure when the key is rejected AFTER the
// script has already loaded (e.g. RefererNotAllowedMapError inside the iOS
// `App://` WebView, billing disabled, invalid key). The script load itself
// succeeds, so this is the ONLY signal for that failure class. We flip a module
// flag and notify hooks so every <LiveMap> degrades to the iframe fallback
// instead of showing Google's gray error overlay.
let authFailed = false;
let authHandlerInstalled = false;
const authListeners = new Set<() => void>();

function installAuthFailureHandler(): void {
  if (typeof window === "undefined" || authHandlerInstalled) return;
  authHandlerInstalled = true;
  const previous = window.gm_authFailure;
  window.gm_authFailure = () => {
    authFailed = true;
    authListeners.forEach((listener) => listener());
    previous?.();
  };
}

function loadGoogleMaps(): Promise<void> {
  if (loadPromise) return loadPromise;
  const apiKey = getBrowserMapsApiKey();
  if (!apiKey) {
    loadPromise = Promise.reject(new Error("maps-not-configured"));
    return loadPromise;
  }
  installAuthFailureHandler();
  const loader = new Loader({ apiKey, version: "weekly" });
  // Resolve as soon as core "maps" is ready so <LiveMap> renders immediately;
  // warm "marker" and "places" non-blockingly in the background.
  loadPromise = loader
    .importLibrary("maps")
    .then(() => {
      void loader.importLibrary("marker").catch(() => undefined);
      void loader.importLibrary("places").catch(() => undefined);
    })
    .catch((error) => {
      // Let the next picker mount retry a transient script/network failure.
      loadPromise = null;
      throw error;
    });
  return loadPromise;
}

export function preloadGoogleMaps(): void {
  if (typeof window === "undefined" || authFailed) return;
  void loadGoogleMaps().catch(() => undefined);
}

export function retryGoogleMapsLoad(): void {
  loadPromise = null;
  authFailed = false;
  authListeners.forEach((listener) => listener());
}

export function useGoogleMaps({ enabled = true }: { enabled?: boolean } = {}): {
  status: MapsLoadStatus;
  retry: () => void;
} {
  const [status, setStatus] = useState<MapsLoadStatus>("loading");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;

    if (!enabled) return;

    // A prior map instance may have already tripped auth failure.
    if (authFailed) {
      setStatus("error");
      return;
    }

    setStatus("loading");
    const onAuthFailure = () => {
      if (!cancelled) {
        if (authFailed) setStatus("error");
        else setAttempt((value) => value + 1);
      }
    };
    authListeners.add(onAuthFailure);

    loadGoogleMaps()
      .then(() => {
        if (!cancelled && !authFailed) setStatus("ready");
      })
      .catch(() => {
        if (!cancelled) setStatus("error");
      });

    return () => {
      cancelled = true;
      authListeners.delete(onAuthFailure);
    };
  }, [enabled, attempt]);

  const retry = () => {
    retryGoogleMapsLoad();
    setStatus("loading");
    setAttempt((value) => value + 1);
  };

  return { status, retry };
}

/** Test-only: clears the module singleton + auth state so each case starts fresh. */
export function __resetGoogleMapsLoaderForTests(): void {
  loadPromise = null;
  authFailed = false;
  authHandlerInstalled = false;
  authListeners.clear();
  if (typeof window !== "undefined") {
    delete window.gm_authFailure;
  }
}
