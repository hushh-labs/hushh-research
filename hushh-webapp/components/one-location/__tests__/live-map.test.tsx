import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { PlainLocationPoint } from "@/lib/one-location/types";

const mockStatus = { current: "loading" as "loading" | "ready" | "error" };
vi.mock("@/lib/one-location/use-google-maps", () => ({
  useGoogleMaps: () => ({ status: mockStatus.current }),
}));

const mockTheme = { current: "light" as "light" | "dark" };
vi.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: mockTheme.current }),
}));

import { LiveMap } from "@/components/one-location/live-map";

const point: PlainLocationPoint = {
  latitude: 12.9716,
  longitude: 77.5946,
  capturedAt: "2026-07-08T00:00:00.000Z",
  sourcePlatform: "web",
};

// `google.maps.event` is real API surface: cleanup detaches the marker and
// clears listeners on both instances, because dropping a ref does not stop a
// Maps instance from running. A mock without it passes only by omission.
const mapsEvent = () => ({ clearInstanceListeners: vi.fn() });
// `google.maps.Size`/`Point` are real API surface too: the self marker always
// builds an avatar-circle icon (photo or initials fallback, never the stock
// pin), so a mock without them fails only by omission.
const mapsSize = () =>
  vi.fn(function (width: number, height: number) {
    return { width, height };
  });
const mapsPoint = () =>
  vi.fn(function (x: number, y: number) {
    return { x, y };
  });

afterEach(() => {
  mockStatus.current = "loading";
  // @ts-expect-error test cleanup
  delete globalThis.google;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("LiveMap", () => {
  it("falls back to the native interactive fallback card when Maps is not ready", () => {
    mockStatus.current = "error";
    render(<LiveMap point={point} />);
    const fallback = screen.getByTitle("Live location map preview");
    expect(fallback).toHaveAttribute("data-testid", "live-map-fallback");
    expect(fallback).toHaveAttribute("data-map-query", "12.971600,77.594600");
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    const externalLink = screen.getByRole("link", { name: "Open in Maps" });
    expect(externalLink.getAttribute("href")).toContain(
      encodeURIComponent("12.971600,77.594600"),
    );
  });

  it("keeps the fallback coordinates centered until the point moves past the recenter threshold", () => {
    mockStatus.current = "error";
    const externalHref = () =>
      screen.getByRole("link", { name: "Open in Maps" }).getAttribute("href") ?? "";

    const { rerender } = render(<LiveMap point={point} />);
    expect(externalHref()).toContain(encodeURIComponent("12.971600,77.594600"));

    // ~11 m north — below the 50 m threshold, fallback coordinates stay put.
    rerender(<LiveMap point={{ ...point, latitude: 12.9717 }} />);
    expect(externalHref()).toContain(encodeURIComponent("12.971600,77.594600"));

    // ~111 m north — past the threshold, fallback recenters.
    rerender(<LiveMap point={{ ...point, latitude: 12.9726 }} />);
    expect(externalHref()).toContain(encodeURIComponent("12.972600,77.594600"));
  });

  it("creates an interactive map + marker when ready", () => {
    // vitest 4.x requires non-arrow implementations for mocks called with `new`.
    const Marker = vi.fn(function () {
      return { getPosition: () => null, setPosition: vi.fn(), setMap: vi.fn(), setIcon: vi.fn() };
    });
    const Map = vi.fn(function () {
      return { panTo: vi.fn() };
    });
    // @ts-expect-error test global
    globalThis.google = {
      maps: { Map, Marker, Size: mapsSize(), Point: mapsPoint(), event: mapsEvent() },
    };
    mockStatus.current = "ready";

    render(<LiveMap point={point} />);

    expect(Map).toHaveBeenCalledTimes(1);
    expect(Marker).toHaveBeenCalledTimes(1);
    expect(screen.queryByTitle("Live location map preview")).toBeNull();
    // No avatarUrl -> the initials-circle fallback, never the stock pin: the
    // self marker is always a face on Your Map and Check-in.
    expect(Marker).toHaveBeenCalledWith(
      expect.objectContaining({ icon: expect.objectContaining({ url: expect.stringContaining("data:image/svg+xml") }) }),
    );
  });

  it("keeps short 3-letter labels like You intact instead of slicing to YO", () => {
    const Marker = vi.fn(function () {
      return { getPosition: () => null, setPosition: vi.fn(), setMap: vi.fn(), setIcon: vi.fn() };
    });
    const Map = vi.fn(function () {
      return { panTo: vi.fn() };
    });
    // @ts-expect-error test global
    globalThis.google = {
      maps: { Map, Marker, Size: mapsSize(), Point: mapsPoint(), event: mapsEvent() },
    };
    mockStatus.current = "ready";

    render(<LiveMap point={point} displayName="You" />);

    expect(Marker).toHaveBeenCalledWith(
      expect.objectContaining({
        icon: expect.objectContaining({
          url: expect.stringContaining(encodeURIComponent(">You</text>")),
        }),
      }),
    );
  });

  it("renders the sender photo at their marker and keeps initials while it loads or fails", () => {
    const markerPane = document.createElement("div");
    const removeListener = vi.fn();
    const marker = {
      getPosition: vi.fn(() => ({ lat: () => point.latitude, lng: () => point.longitude })),
      setPosition: vi.fn(), setMap: vi.fn(), setIcon: vi.fn(), setVisible: vi.fn(),
      addListener: vi.fn((_event: string, _draw: () => void) => ({ remove: removeListener })),
    };
    const Marker = vi.fn(function () { return marker; });
    const Map = vi.fn(function (host: HTMLElement) {
      host.appendChild(markerPane);
      return { panTo: vi.fn() };
    });
    const fromLatLngToDivPixel = vi.fn(() => ({ x: 15, y: 25 }));
    class OverlayView {
      onAdd = () => {};
      onRemove = () => {};
      draw = () => {};
      getPanes = () => ({ markerLayer: markerPane });
      getProjection = () => ({ fromLatLngToDivPixel });
      setMap(map: object | null) { if (map) this.onAdd(); else this.onRemove(); }
    }
    // @ts-expect-error test global
    globalThis.google = {
      maps: { Map, Marker, OverlayView, Size: mapsSize(), Point: mapsPoint(), event: mapsEvent() },
    };
    mockStatus.current = "ready";

    const { unmount } = render(
      <LiveMap point={point} avatarUrl="https://example.com/sender.jpg" displayName="Avery Stone" />,
    );
    expect(Marker).toHaveBeenCalledWith(
      expect.objectContaining({
        icon: expect.objectContaining({
          url: expect.stringContaining(encodeURIComponent(">AS</text>")),
        }),
      }),
    );
    const photo = markerPane.querySelector("img")!;
    expect(photo).toHaveAttribute("src", "https://example.com/sender.jpg");
    expect(photo).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(photo.hidden).toBe(true);
    fireEvent.error(photo);
    expect(marker.setVisible).not.toHaveBeenCalledWith(false);
    expect(fromLatLngToDivPixel).toHaveBeenCalledWith({ lat: point.latitude, lng: point.longitude });

    fireEvent.load(photo);
    expect(photo.hidden).toBe(false);
    expect(marker.setVisible).toHaveBeenLastCalledWith(false);
    marker.getPosition.mockReturnValue({ lat: () => 25, lng: () => 81 });
    marker.addListener.mock.calls[0][1]();
    expect(fromLatLngToDivPixel).toHaveBeenLastCalledWith({ lat: 25, lng: 81 });
    unmount();
    expect(markerPane.querySelector("img")).toBeNull();
    expect(removeListener).toHaveBeenCalledOnce();
  });

  it("constructs a quiet preview map with the app theme's color scheme", () => {
    const Marker = vi.fn(function () {
      return { getPosition: () => null, setPosition: vi.fn(), setMap: vi.fn(), setIcon: vi.fn() };
    });
    const Map = vi.fn(function () {
      return { panTo: vi.fn() };
    });
    // @ts-expect-error test global
    globalThis.google = {
      maps: { Map, Marker, Size: mapsSize(), Point: mapsPoint(), event: mapsEvent() },
    };
    mockStatus.current = "ready";
    mockTheme.current = "dark";

    render(<LiveMap point={point} />);

    expect(Map).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        colorScheme: "DARK",
        disableDefaultUI: true,
        keyboardShortcuts: false,
      }),
    );
    mockTheme.current = "light";
  });

  it("uses dark-mode surface styling on the fallback card so it cannot glow white", () => {
    mockStatus.current = "error";
    render(<LiveMap point={point} />);
    const fallback = screen.getByTitle("Live location map preview");
    expect(fallback.className).toContain("dark:bg-muted/");
  });

  describe("marker animation", () => {
    // Shared mutable state for the stateful Marker mock.
    let markerInternalPos: { lat: number; lng: number } | null;
    let mapPanToSpy: ReturnType<typeof vi.fn>;

    const nearby = { ...point, latitude: 12.9717, longitude: 77.5947 };
    const destination = { lat: nearby.latitude, lng: nearby.longitude };
    const frames = new Map<number, FrameRequestCallback>();
    let now = 0;
    let frameId = 0;
    let dragStart: () => void;
    const setZoom = vi.fn();

    // Drive the real spring at explicit times. A cancelled frame must never run.
    function advance(ms: number) {
      now += ms;
      const callbacks = [...frames.values()];
      frames.clear();
      act(() => {
        for (const callback of callbacks) callback(now);
      });
    }

    beforeEach(() => {
      markerInternalPos = null;
      mapPanToSpy = vi.fn();

      // Stateful Marker: stores position from constructor opts and from setPosition().
      // vitest 4.x requires non-arrow function expressions for mocks called with `new`.
      const Marker = vi.fn(function (opts: {
        map: unknown;
        position: { lat: number; lng: number };
      }) {
        markerInternalPos = opts.position ?? null;
        return {
          getPosition: () =>
            markerInternalPos !== null
              ? {
                  lat: () => markerInternalPos!.lat,
                  lng: () => markerInternalPos!.lng,
                }
              : null,
          setPosition(pos: { lat: number; lng: number }) {
            markerInternalPos = pos;
          },
          setMap: vi.fn(),
          setIcon: vi.fn(),
        };
      });

      const Map = vi.fn(function () {
        return {
          panTo: mapPanToSpy,
          setZoom,
          addListener(event: string, callback: () => void) {
            if (event === "dragstart") dragStart = callback;
            return { remove: vi.fn() };
          },
        };
      });

      // @ts-expect-error test global
      globalThis.google = {
        maps: { Map, Marker, Size: mapsSize(), Point: mapsPoint(), event: mapsEvent() },
      };
      mockStatus.current = "ready";
      now = 0;
      frames.clear();
      vi.stubGlobal("performance", { now: () => now });
      vi.stubGlobal("matchMedia", () => ({ matches: false }));
      vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
        frames.set(++frameId, callback);
        return frameId;
      });
      vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    });

    it("retargets from the moving marker and follows only the final fix on the same map", () => {
      const { rerender, unmount } = render(<LiveMap point={point} />);
      expect(frames.size).toBe(0);
      rerender(<LiveMap point={nearby} />);
      advance(50);
      const midway = markerInternalPos!;
      expect(midway.lat).toBeGreaterThan(point.latitude);
      expect(midway.lat).toBeLessThan(nearby.latitude);
      expect(midway.lng).toBeGreaterThan(point.longitude);
      expect(midway.lng).toBeLessThan(nearby.longitude);
      const next = { ...nearby, latitude: 12.972 };
      rerender(<LiveMap point={next} />);
      expect(frames.size).toBe(1);
      advance(0);
      expect(markerInternalPos).toEqual(midway);
      // Still travelling after half a second: a control-speed spring would have jumped there.
      advance(500);
      expect(markerInternalPos).not.toEqual({ lat: next.latitude, lng: next.longitude });
      expect(mapPanToSpy).not.toHaveBeenCalled();
      advance(1300);
      const end = { lat: next.latitude, lng: next.longitude };
      expect(markerInternalPos).toEqual(end);
      expect(mapPanToSpy).toHaveBeenCalledExactlyOnceWith(end);
      expect(google.maps.Map).toHaveBeenCalledOnce();
      expect(google.maps.Marker).toHaveBeenCalledOnce();
      rerender(<LiveMap point={point} />);
      expect(frames.size).toBe(1);
      unmount();
      expect(frames.size).toBe(0);
    });

    it("snaps immediately on a large jump (> 2 km), cancelling any nearby glide", () => {
      const { rerender } = render(<LiveMap point={point} />);
      rerender(<LiveMap point={nearby} />);
      expect(frames.size).toBe(1);
      const far = { ...point, latitude: 35.6762, longitude: 139.6503 };
      rerender(<LiveMap point={far} />);
      expect(frames.size).toBe(0);
      expect(markerInternalPos).toEqual({ lat: far.latitude, lng: far.longitude });
      expect(mapPanToSpy).toHaveBeenCalledExactlyOnceWith(markerInternalPos);
    });

    it("settles a nearby fix synchronously under reduced motion", () => {
      vi.stubGlobal("matchMedia", () => ({ matches: true }));
      const { rerender } = render(<LiveMap point={point} />);
      rerender(<LiveMap point={nearby} />);
      expect(frames.size).toBe(0);
      expect(markerInternalPos).toEqual(destination);
      expect(mapPanToSpy).toHaveBeenCalledExactlyOnceWith(destination);
    });

    it.each(["refresh", "Recenter"])("respects drag and stops a glide on %s", (action) => {
      const { rerender } = render(<LiveMap point={point} viewportResetKey={0} />);
      act(() => dragStart());
      expect(screen.getByTestId("live-map-recenter")).toBeInTheDocument();
      rerender(<LiveMap point={{ ...point, latitude: 12.9718 }} viewportResetKey={0} />);
      advance(1300);
      expect(markerInternalPos).toEqual({ lat: 12.9718, lng: point.longitude });
      expect(mapPanToSpy).not.toHaveBeenCalled();
      rerender(<LiveMap point={nearby} viewportResetKey={0} />);
      advance(50);
      expect(frames.size).toBe(1);
      if (action === "refresh") {
        rerender(<LiveMap point={nearby} viewportResetKey={1} />);
      } else {
        fireEvent.click(screen.getByTestId("live-map-recenter"));
      }
      expect(frames.size).toBe(0);
      expect(markerInternalPos).toEqual(destination);
      expect(setZoom).toHaveBeenCalledWith(16);
      expect(mapPanToSpy).toHaveBeenCalledExactlyOnceWith(destination);
      expect(screen.queryByTestId("live-map-recenter")).toBeNull();
      // Keep the reset key unchanged so only the next fix can resume following.
      rerender(<LiveMap point={point} viewportResetKey={action === "refresh" ? 1 : 0} />);
      expect(frames.size).toBe(1);
      expect(mapPanToSpy).toHaveBeenCalledOnce();
      advance(1300);
      expect(mapPanToSpy).toHaveBeenCalledTimes(2);
      expect(mapPanToSpy).toHaveBeenLastCalledWith({ lat: point.latitude, lng: point.longitude });
    });

    it("holds a calm loading overlay until Google Maps tilesloaded fires", () => {
      let tilesLoadedHandler: (() => void) | null = null;
      const MapWithTiles = vi.fn(function () {
        return {
          panTo: mapPanToSpy,
          addListener: vi.fn((event: string, cb: () => void) => {
            if (event === "tilesloaded") tilesLoadedHandler = cb;
            return { remove: vi.fn() };
          }),
        };
      });
      // @ts-expect-error test global
      globalThis.google.maps.Map = MapWithTiles;

      render(<LiveMap point={point} />);
      expect(screen.getByTestId("live-map-tiles-loading")).toBeInTheDocument();
      expect(tilesLoadedHandler).toBeTypeOf("function");

      act(() => {
        tilesLoadedHandler!();
      });
      expect(screen.queryByTestId("live-map-tiles-loading")).toBeNull();
    });

    it("falls back to the native unavailable card if Maps construction throws", () => {
      const BrokenMap = vi.fn(function () {
        throw new Error("maps constructor failed");
      });
      // @ts-expect-error test global
      globalThis.google.maps.Map = BrokenMap;

      render(<LiveMap point={point} />);
      expect(screen.getByTestId("live-map-fallback")).toBeInTheDocument();
      expect(screen.getByText("Interactive map unavailable")).toBeInTheDocument();
    });
  });
});
