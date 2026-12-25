"use client";

import { useEffect, useRef, useState } from "react";
import { useTheme } from "next-themes";

import {
  easeInOutQuad,
  haversineMeters,
  lerpLatLng,
  shouldSnap,
  type LatLngLiteral,
} from "@/lib/one-location/marker-interpolation";
import {
  locationCoordinateQuery,
  locationLatLng,
} from "@/lib/one-location/maps-urls";
import { LocateFixed, MapPin, RefreshCw } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { useGoogleMaps } from "@/lib/one-location/use-google-maps";
import { createWebAvatarOverlay } from "@/lib/one-location/web-self-avatar-overlay";
import type { PlainLocationPoint } from "@/lib/one-location/types";
import { resolvedAccentHex } from "@/lib/theme/accent";
import { cn } from "@/lib/utils";
import styles from "./live-map.module.css";

// One glide should finish before the next ~5s poll lands.
const MARKER_ANIMATION_MS = 1200;
const DEFAULT_PREVIEW_ZOOM = 16;

// In iframe-fallback mode (Maps JS unavailable — e.g. the iOS App:// WebView)
// every src change reloads the whole embed, a visible flash. So we only recenter
// the embed once the point has moved a meaningful distance: stationary stays put
// (no flashing), and movement recenters occasionally instead of on every fix.
// The interactive JS map path is unaffected — it glides smoothly on every point.
const IFRAME_RECENTER_METERS = 50;

const AVATAR_MARKER_SIZE_PX = 52;
const AVATAR_MARKER_HEIGHT_PX = 62;

/** Initials (or short single-word label like "You") for the fallback avatar marker. */
function initialsOfLabel(name: string | null | undefined): string {
  const trimmed = (name ?? "").trim();
  if (!trimmed) return "";
  if (trimmed.length <= 3 && !/\s/.test(trimmed)) return trimmed;
  const parts = trimmed
    .split(/\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.length) return "";
  if (parts.length === 1) return (parts[0] ?? "").slice(0, 2).toUpperCase();
  return (
    `${parts[0]?.[0] ?? ""}${parts[parts.length - 1]?.[0] ?? ""}`.toUpperCase()
  );
}

/** Minimal XML-attribute escaping for a URL embedded inside the marker's SVG. */
function escapeSvgAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Initials remain visible until the photo loads and when the image is unavailable.
 * An unnamed point uses the existing person silhouette.
 */
function buildAvatarFallbackIcon(
  displayName: string | null | undefined,
): google.maps.Icon {
  const width = AVATAR_MARKER_SIZE_PX;
  const height = AVATAR_MARKER_HEIGHT_PX;
  const cx = width / 2;
  const cy = width / 2;
  const accentColor = escapeSvgAttribute(resolvedAccentHex());
  const initials = escapeSvgAttribute(initialsOfLabel(displayName));
  const fontSize = initials.length >= 3 ? 13 : 16;
  const body =
    initials.length > 0
      ? `<text x="${cx}" y="${cy}" text-anchor="middle" dominant-baseline="central" font-family="system-ui, -apple-system, sans-serif" font-size="${fontSize}" font-weight="700" fill="#ffffff">${initials}</text>`
      : `<circle cx="${cx}" cy="${cy - 5}" r="6" fill="#ffffff" />` +
        `<path d="M ${cx - 10} ${cy + 12} a 10 10 0 0 1 20 0 Z" fill="#ffffff" />`;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<defs><filter id="pinShadow" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="2" stdDeviation="2.5" flood-color="#0f172a" flood-opacity="0.32" /></filter></defs>` +
    `<g filter="url(#pinShadow)">` +
    `<path d="M ${cx - 9} ${cy + 17} L ${cx} ${height - 3} L ${cx + 9} ${cy + 17} Z" fill="#ffffff" />` +
    `<path d="M ${cx - 6} ${cy + 16} L ${cx} ${height - 6} L ${cx + 6} ${cy + 16} Z" fill="${accentColor}" />` +
    `<circle cx="${cx}" cy="${cy}" r="${cx - 1}" fill="${accentColor}" fill-opacity="0.22" />` +
    `<circle cx="${cx}" cy="${cy}" r="${cx - 4}" fill="#ffffff" />` +
    `<circle cx="${cx}" cy="${cy}" r="${cx - 7}" fill="${accentColor}" />` +
    `</g>` +
    body +
    `</svg>`;
  return {
    url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`,
    scaledSize: new google.maps.Size(width, height),
    anchor: new google.maps.Point(cx, height - 3),
  };
}

export interface LiveMapProps {
  point: PlainLocationPoint;
  className?: string;
  /**
   * Bump this only for an explicit user-requested refresh. Background point
   * updates keep the person's chosen zoom, while a manual refresh restores the
   * preview camera to the location marker.
   */
  viewportResetKey?: string | number;
  /**
   * The avatar URL for the person whose point is shown.
   */
  avatarUrl?: string | null;
  /** Used only for the initials fallback. */
  displayName?: string | null;
  /** Suppress the built-in Recenter chip when the parent renders its own control. */
  hideRecenterControl?: boolean;
}

export function LiveMap({
  point,
  className,
  viewportResetKey,
  avatarUrl,
  displayName,
  hideRecenterControl = false,
}: LiveMapProps) {
  const { status, retry } = useGoogleMaps();
  const { resolvedTheme } = useTheme();
  // Follow the APP theme (next-themes class), not the OS scheme, so the map
  // matches the surrounding surfaces when the user overrides light/dark.
  const colorScheme = resolvedTheme === "dark" ? "DARK" : "LIGHT";
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<google.maps.Map | null>(null);
  const markerRef = useRef<google.maps.Marker | null>(null);
  const accuracyCircleRef = useRef<google.maps.Circle | null>(null);
  const frameRef = useRef<number | null>(null);
  const resetPointRef = useRef(point);
  const lastViewportResetKeyRef = useRef(viewportResetKey);
  const userPannedRef = useRef(false);
  const [userPanned, setUserPanned] = useState(false);
  const [mapInitError, setMapInitError] = useState(false);
  const [tilesReady, setTilesReady] = useState(false);
  useEffect(() => {
    resetPointRef.current = point;
  }, [point]);

  const target: LatLngLiteral = locationLatLng(point);

  // The point the iframe embed is currently centered on. Updated lazily so tiny
  // GPS jitter / frequent fixes don't reload the embed on every render.
  const [iframePoint, setIframePoint] = useState(point);
  useEffect(() => {
    setIframePoint((current) =>
      haversineMeters(locationLatLng(current), locationLatLng(point)) >=
      IFRAME_RECENTER_METERS
        ? point
        : current,
    );
  }, [point]);

  // The iframe fallback cannot expose a camera API. A user-requested reset
  // therefore recenters its source point and remounts the iframe below. This is
  // deliberately separate from background GPS updates so stationary previews
  // do not flash every few seconds.
  useEffect(() => {
    setIframePoint(resetPointRef.current);
  }, [viewportResetKey]);

  // Create the map + marker once the API is ready and the container exists.
  // Google Maps applies colorScheme only at construction, so a theme flip
  // recreates the map (the container div is keyed by scheme below, giving a
  // fresh node; position is restored from the current target).
  useEffect(() => {
    if (status !== "ready" || !containerRef.current || mapRef.current) return;
    if (
      typeof google === "undefined" ||
      typeof google?.maps?.Map !== "function" ||
      typeof google?.maps?.Marker !== "function"
    ) {
      setMapInitError(true);
      return;
    }
    setMapInitError(false);
    let map: google.maps.Map;
    let marker: google.maps.Marker;
    try {
      map = new google.maps.Map(containerRef.current, {
        center: target,
        zoom: DEFAULT_PREVIEW_ZOOM,
        disableDefaultUI: true,
        keyboardShortcuts: false,
        // Google Maps attribution, map-data credits, and Terms are provider-owned
        // legal UI. They must remain visible and must never be hidden or cropped.
        clickableIcons: false,
        colorScheme,
      });
      marker = new google.maps.Marker({
        map,
        position: target,
        icon: buildAvatarFallbackIcon(displayName),
      });
    } catch {
      setMapInitError(true);
      return;
    }
    mapRef.current = map;
    markerRef.current = marker;
    userPannedRef.current = false;
    setUserPanned(false);
    // Respect manual pan/drag gestures: stop 5s auto-panning so the user can
    // inspect surrounding streets without the camera snapping back on every fix.
    const dragListener =
      typeof map.addListener === "function"
        ? map.addListener("dragstart", () => {
            userPannedRef.current = true;
            setUserPanned(true);
          })
        : null;
    // Keep a calm tinted loading pill over the viewport until the first map tiles
    // or idle paint lands so the card never flashes a blank white rectangle.
    let tilesFallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const markTilesReady = () => {
      if (tilesFallbackTimer !== null) {
        clearTimeout(tilesFallbackTimer);
        tilesFallbackTimer = null;
      }
      setTilesReady(true);
    };
    const tilesListener =
      typeof map.addListener === "function"
        ? map.addListener("tilesloaded", markTilesReady)
        : null;
    const idleListener =
      typeof map.addListener === "function"
        ? map.addListener("idle", markTilesReady)
        : null;
    if (typeof map.addListener === "function") {
      setTilesReady(false);
      tilesFallbackTimer = setTimeout(markTilesReady, 3_500);
    } else {
      setTilesReady(true);
    }
    // Captured while the API is known to be present. Cleanup runs during
    // unmount, and reaching for the global there would make teardown depend on
    // a script that may already be gone — a throw in a cleanup function aborts
    // React's unmount for the whole tree.
    const mapsEvent = google.maps.event;
    // Created once per scheme; movement handled by the glide effect below.
    return () => {
      dragListener?.remove?.();
      tilesListener?.remove?.();
      idleListener?.remove?.();
      if (tilesFallbackTimer !== null) {
        clearTimeout(tilesFallbackTimer);
        tilesFallbackTimer = null;
      }
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
      // Dropping the refs is not disposal. A Maps instance keeps its own
      // listeners, tile requests and resize handlers alive, so an orphaned map
      // goes on doing work — and on a theme flip the container div is re-keyed,
      // which builds a second one on top of the first. Detach explicitly.
      if (markerRef.current) {
        markerRef.current.setMap(null);
        mapsEvent?.clearInstanceListeners(markerRef.current);
      }
      if (accuracyCircleRef.current) {
        accuracyCircleRef.current.setMap(null);
        accuracyCircleRef.current = null;
      }
      mapsEvent?.clearInstanceListeners(map);
      mapRef.current = null;
      markerRef.current = null;
      setTilesReady(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, colorScheme]);

  useEffect(() => {
    const marker = markerRef.current;
    if (status !== "ready" || !marker) return;
    marker.setIcon(buildAvatarFallbackIcon(displayName));
  }, [displayName, status, colorScheme]);

  useEffect(() => {
    const map = mapRef.current;
    const marker = markerRef.current;
    const url = avatarUrl?.trim();
    if (status !== "ready" || !map || !marker || !url) return;

    // An HTML image lets the provider avatar load at its original URL.
    const overlay = createWebAvatarOverlay(map, "markerLayer");
    const photo = document.createElement("img");
    photo.alt = "";
    photo.draggable = false;
    photo.setAttribute("referrerpolicy", "no-referrer");
    photo.className = styles.avatar ?? "";
    photo.hidden = true;
    const showPhoto = () => {
      photo.hidden = false;
      marker.setVisible(false);
    };
    photo.addEventListener("load", showPhoto);
    overlay.element.appendChild(photo);
    const followMarker = () => {
      const position = marker.getPosition();
      if (position) {
        overlay.setPoint({ latitude: position.lat(), longitude: position.lng() });
      }
    };
    const listener = marker.addListener("position_changed", followMarker);
    followMarker();
    photo.src = url;
    return () => {
      photo.removeEventListener("load", showPhoto);
      photo.removeAttribute("src");
      listener.remove();
      overlay.destroy();
      marker.setVisible(true);
    };
  }, [avatarUrl, colorScheme, status]);

  useEffect(() => {
    const map = mapRef.current;
    if (status !== "ready" || !map || typeof google.maps.Circle !== "function") return;
    const radius =
      typeof point.accuracyM === "number" && Number.isFinite(point.accuracyM) && point.accuracyM > 0
        ? Math.min(point.accuracyM, 1_500)
        : 0;
    if (radius <= 0) {
      accuracyCircleRef.current?.setMap(null);
      accuracyCircleRef.current = null;
      return;
    }
    const center = { lat: target.lat, lng: target.lng };
    const accent = resolvedAccentHex();
    if (!accuracyCircleRef.current) {
      accuracyCircleRef.current = new google.maps.Circle({
        map,
        center,
        radius,
        clickable: false,
        fillColor: accent,
        fillOpacity: 0.14,
        strokeColor: accent,
        strokeOpacity: 0.35,
        strokeWeight: 1,
      });
    } else {
      accuracyCircleRef.current.setCenter(center);
      accuracyCircleRef.current.setRadius(radius);
    }
  }, [point.accuracyM, status, target.lat, target.lng]);

  // Glide the marker to each new point.
  useEffect(() => {
    if (status !== "ready") return;
    const marker = markerRef.current;
    const map = mapRef.current;
    if (!marker || !map) return;

    const current = marker.getPosition();
    const from: LatLngLiteral = current
      ? { lat: current.lat(), lng: current.lng() }
      : target;

    if (shouldSnap(from, target)) {
      marker.setPosition(target);
      if (!userPannedRef.current) {
        map.panTo(target);
      }
      return;
    }

    const start = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / MARKER_ANIMATION_MS);
      marker.setPosition(lerpLatLng(from, target, easeInOutQuad(t)));
      if (t < 1) {
        frameRef.current = requestAnimationFrame(step);
      } else if (!userPannedRef.current) {
        map.panTo(target);
      }
    };
    frameRef.current = requestAnimationFrame(step);

    return () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.lat, target.lng, status]);

  // A fresh reading can have the same coordinates as the previous one. Treat
  // the explicit reset key—not coordinate movement—as the signal to restore
  // the original marker-centered camera after the user has panned or zoomed.
  useEffect(() => {
    if (status !== "ready") return;
    if (Object.is(lastViewportResetKeyRef.current, viewportResetKey)) return;

    const map = mapRef.current;
    const marker = markerRef.current;
    if (!map || !marker) return;

    lastViewportResetKeyRef.current = viewportResetKey;
    userPannedRef.current = false;
    setUserPanned(false);
    const resetTarget = locationLatLng(resetPointRef.current);
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    marker.setPosition(resetTarget);
    map.setZoom(DEFAULT_PREVIEW_ZOOM);
    map.panTo(resetTarget);
  }, [status, viewportResetKey]);

  const handleRecenter = () => {
    const map = mapRef.current;
    const marker = markerRef.current;
    userPannedRef.current = false;
    setUserPanned(false);
    if (!map || !marker) return;
    const currentTarget = locationLatLng(resetPointRef.current);
    marker.setPosition(currentTarget);
    if (typeof map.setZoom === "function") {
      map.setZoom(DEFAULT_PREVIEW_ZOOM);
    }
    map.panTo(currentTarget);
  };

  // While Maps JS initializes, hold a calm native placeholder instead of
  // mounting Google's retired keyless `output=embed` iframe (which browsers
  // and mobile WebViews frequently block or flash during mount).
  if (status === "loading") {
    return (
      <div
        role="status"
        aria-label="Loading map preview"
        data-testid="live-map-loading"
        className={cn(
          "flex h-full w-full items-center justify-center bg-muted/40 text-xs text-muted-foreground [contain:layout_style_paint]",
          className,
        )}
      >
        <div className="flex items-center gap-2 rounded-full border border-border/60 bg-background/85 px-3 py-1.5 shadow-xs">
          <MapPin className="size-3.5 text-[color:var(--app-accent)]" aria-hidden="true" />
          <span>Loading map...</span>
        </div>
      </div>
    );
  }

  if (status === "error" || mapInitError) {
    const coordLabel = locationCoordinateQuery(iframePoint);
    const externalUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(coordLabel)}`;
    const handleRetry = () => {
      setMapInitError(false);
      retry?.();
    };
    return (
      <div
        key={`fallback-${viewportResetKey}`}
        role="region"
        title="Live location map preview"
        data-testid="live-map-fallback"
        data-map-query={coordLabel}
        className={cn(
          "flex h-full w-full flex-col items-center justify-center gap-3 bg-muted/35 p-4 text-center dark:bg-muted/25 [contain:layout_style_paint]",
          className,
        )}
      >
        <div className="flex size-10 items-center justify-center rounded-full bg-[color:var(--app-accent)]/12 text-[color:var(--app-accent)]">
          <MapPin className="size-5" aria-hidden="true" />
        </div>
        <div className="space-y-0.5">
          <p className="text-sm font-medium text-foreground">
            Interactive map unavailable
          </p>
          <p className="text-xs tabular-nums text-muted-foreground">
            {coordLabel}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleRetry}
            className="h-9 rounded-full px-3 text-xs"
          >
            <RefreshCw className="mr-1.5 size-3.5" aria-hidden="true" />
            Retry
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            asChild
            className="h-9 rounded-full px-3 text-xs"
          >
            <a href={externalUrl} target="_blank" rel="noopener noreferrer">
              Open in Maps
            </a>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className={cn("relative h-full w-full bg-muted/35 dark:bg-muted/25", className)}>
      <div
        key={colorScheme}
        ref={containerRef}
        className={cn("h-full w-full", styles.viewport)}
      />
      {!tilesReady ? (
        <div
          role="status"
          aria-label="Loading map preview"
          data-testid="live-map-tiles-loading"
          className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-muted/40 text-xs text-muted-foreground"
        >
          <div className="flex items-center gap-2 rounded-full border border-border/60 bg-background/85 px-3 py-1.5 shadow-xs">
            <MapPin className="size-3.5 text-[color:var(--app-accent)]" aria-hidden="true" />
            <span>Loading map...</span>
          </div>
        </div>
      ) : null}
      {userPanned && !hideRecenterControl ? (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-testid="live-map-recenter"
          onClick={handleRecenter}
          className="absolute right-3 bottom-3 z-10 h-9 rounded-full border border-border/70 bg-background/92 px-3 text-xs font-medium shadow-md backdrop-blur-md"
        >
          <LocateFixed className="mr-1.5 size-3.5 text-[color:var(--app-accent)]" aria-hidden="true" />
          Recenter
        </Button>
      ) : null}
    </div>
  );
}
