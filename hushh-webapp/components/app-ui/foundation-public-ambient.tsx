"use client";

/**
 * A single fixed Foundation canvas behind every application surface. Android draws a native map under
 * the whole page, so while one is showing this canvas goes: it is opaque and would cover the map.
 */
export function FoundationPublicAmbient() {
  return (
    <div
      aria-hidden
      data-foundation-canvas="true"
      data-testid="foundation-canvas"
      className="foundation-public-ambient pointer-events-none fixed inset-0 z-0 overflow-hidden [.one-location-map-native_&]:hidden"
    />
  );
}
