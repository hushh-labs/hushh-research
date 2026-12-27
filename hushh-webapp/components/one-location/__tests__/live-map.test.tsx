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

  it("restores the marker-centered zoom when an explicit refresh is requested", () => {
    const markerSetPosition = vi.fn();
    const mapPanTo = vi.fn();
    const mapSetZoom = vi.fn();
    const cancelAnimationFrame = vi.fn();
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn(() => 42),
    );
    vi.stubGlobal("cancelAnimationFrame", cancelAnimationFrame);
    const Marker = vi.fn(function () {
      return {
        getPosition: () => ({
          lat: () => point.latitude,
          lng: () => point.longitude,
        }),
        setPosition: markerSetPosition,
        setMap: vi.fn(),
        setIcon: vi.fn(),
      };
    });
    const Map = vi.fn(function () {
      return { panTo: mapPanTo, setZoom: mapSetZoom };
    });
    // @ts-expect-error test global
    globalThis.google = {
      maps: { Map, Marker, Size: mapsSize(), Point: mapsPoint(), event: mapsEvent() },
    };
    mockStatus.current = "ready";

    const { rerender } = render(
      <LiveMap point={point} viewportResetKey={0} />,
    );
    markerSetPosition.mockClear();
    mapPanTo.mockClear();
    mapSetZoom.mockClear();
    cancelAnimationFrame.mockClear();

    rerender(<LiveMap point={point} viewportResetKey={1} />);

    expect(cancelAnimationFrame).toHaveBeenCalledWith(42);
    expect(markerSetPosition).toHaveBeenCalledWith({
      lat: point.latitude,
      lng: point.longitude,
    });
    expect(mapSetZoom).toHaveBeenCalledWith(16);
    expect(mapPanTo).toHaveBeenCalledWith({
      lat: point.latitude,
      lng: point.longitude,
    });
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
    let markerSetPositionSpy: ReturnType<typeof vi.fn>;
    let mapPanToSpy: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      markerInternalPos = null;
      mapPanToSpy = vi.fn();
      markerSetPositionSpy = vi.fn(
        (pos: { lat: number; lng: number }) => {
          markerInternalPos = pos;
        },
      );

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
          setPosition: markerSetPositionSpy,
          setMap: vi.fn(),
          setIcon: vi.fn(),
        };
      });

      const Map = vi.fn(function () {
        return { panTo: mapPanToSpy };
      });

      // @ts-expect-error test global
      globalThis.google = {
        maps: { Map, Marker, Size: mapsSize(), Point: mapsPoint(), event: mapsEvent() },
      };
      mockStatus.current = "ready";

      // Fix performance.now() so `start` is always 0 for deterministic t calculation.
      vi.stubGlobal("performance", { now: () => 0 });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("glides the marker to a nearby point (small movement < 2 km)", () => {
      // Drive the animation synchronously: rAF immediately fires the callback at
      // time=1200ms so that t = (1200 - 0) / 1200 = 1 and the animation completes
      // in one step.
      const rafStub = vi.fn((cb: (time: number) => void) => {
        cb(1200);
        return 1;
      });
      vi.stubGlobal("requestAnimationFrame", rafStub);

      const pointA: PlainLocationPoint = {
        latitude: 12.9716,
        longitude: 77.5946,
        capturedAt: "2026-07-08T00:00:00.000Z",
        sourcePlatform: "web",
      };
      // ~15 m from A — well below the 2 km snap threshold.
      const pointB: PlainLocationPoint = {
        latitude: 12.9717,
        longitude: 77.5947,
        capturedAt: "2026-07-08T00:01:00.000Z",
        sourcePlatform: "web",
      };

      const { rerender } = render(<LiveMap point={pointA} />);

      // Clear call history from the initial A→A glide; markerInternalPos stays = A.
      markerSetPositionSpy.mockClear();
      mapPanToSpy.mockClear();
      rafStub.mockClear();

      rerender(<LiveMap point={pointB} />);
      expect(rafStub).toHaveBeenCalled();

      // lerpLatLng(A, B, easeInOutQuad(1)) = lerpLatLng(A, B, 1) = B.
      const calls = markerSetPositionSpy.mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      const lastSetPos = calls.at(-1)![0] as { lat: number; lng: number };
      expect(lastSetPos.lat).toBeCloseTo(pointB.latitude, 5);
      expect(lastSetPos.lng).toBeCloseTo(pointB.longitude, 5);

      // panTo(target) is called when the animation step reaches t = 1.
      expect(mapPanToSpy).toHaveBeenCalledWith(
        expect.objectContaining({ lat: pointB.latitude, lng: pointB.longitude }),
      );
    });

    it("snaps the marker immediately on a large jump (> 2 km), no rAF", () => {
      const rafStub = vi.fn((cb: (time: number) => void) => {
        cb(1200);
        return 1;
      });
      vi.stubGlobal("requestAnimationFrame", rafStub);

      const pointA: PlainLocationPoint = {
        latitude: 12.9716,
        longitude: 77.5946,
        capturedAt: "2026-07-08T00:00:00.000Z",
        sourcePlatform: "web",
      };
      // Tokyo — ~6 500 km from Bangalore, far beyond the 2 km snap threshold.
      const pointFar: PlainLocationPoint = {
        latitude: 35.6762,
        longitude: 139.6503,
        capturedAt: "2026-07-08T00:01:00.000Z",
        sourcePlatform: "web",
      };

      const { rerender } = render(<LiveMap point={pointA} />);

      // Reset call history; markerInternalPos stays = A so the snap distance is real.
      markerSetPositionSpy.mockClear();
      mapPanToSpy.mockClear();
      rafStub.mockClear();

      rerender(<LiveMap point={pointFar} />);

      // Snap path: setPosition called immediately with the far point.
      expect(markerSetPositionSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          lat: pointFar.latitude,
          lng: pointFar.longitude,
        }),
      );
      // panTo called immediately with the far point.
      expect(mapPanToSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          lat: pointFar.latitude,
          lng: pointFar.longitude,
        }),
      );
      // No animation frame scheduled — the snap path returns early.
      expect(rafStub).not.toHaveBeenCalled();
    });

    it("stops auto-panning after the user drags the map and restores following on Recenter", () => {
      let dragStartHandler: (() => void) | null = null;
      const mapSetZoomSpy = vi.fn();
      const MapWithDrag = vi.fn(function () {
        return {
          panTo: mapPanToSpy,
          setZoom: mapSetZoomSpy,
          addListener: vi.fn((event: string, cb: () => void) => {
            if (event === "dragstart") dragStartHandler = cb;
            return { remove: vi.fn() };
          }),
        };
      });
      // @ts-expect-error test global
      globalThis.google.maps.Map = MapWithDrag;
      const rafStub = vi.fn((cb: (time: number) => void) => {
        cb(1200);
        return 1;
      });
      vi.stubGlobal("requestAnimationFrame", rafStub);

      const pointA: PlainLocationPoint = {
        latitude: 12.9716,
        longitude: 77.5946,
        capturedAt: "2026-07-08T00:00:00.000Z",
        sourcePlatform: "web",
      };
      const pointB: PlainLocationPoint = {
        latitude: 12.9717,
        longitude: 77.5947,
        capturedAt: "2026-07-08T00:00:05.000Z",
        sourcePlatform: "web",
      };

      const { rerender } = render(<LiveMap point={pointA} />);
      expect(dragStartHandler).toBeTypeOf("function");
      mapPanToSpy.mockClear();

      // User manually drags the map to explore nearby streets.
      act(() => {
        dragStartHandler!();
      });
      expect(screen.getByTestId("live-map-recenter")).toBeInTheDocument();

      // Next 5s GPS fix glides the marker without hijacking the camera.
      rerender(<LiveMap point={pointB} />);
      expect(markerSetPositionSpy).toHaveBeenCalled();
      expect(mapPanToSpy).not.toHaveBeenCalled();

      // Clicking Recenter snaps back to the live marker and hides the pill.
      fireEvent.click(screen.getByTestId("live-map-recenter"));
      expect(mapSetZoomSpy).toHaveBeenCalledWith(16);
      expect(mapPanToSpy).toHaveBeenCalledWith({
        lat: pointB.latitude,
        lng: pointB.longitude,
      });
      expect(screen.queryByTestId("live-map-recenter")).toBeNull();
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
