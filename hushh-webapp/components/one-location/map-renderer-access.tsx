"use client";

import { Button } from "@/components/ui/button";

/** An explicit permission action over the live neutral map, without an interstitial. */
export function MapRendererAccess({ onAccept, inline = false }: { onAccept: () => void; inline?: boolean }) {
  return (
    <section
      aria-label="Google Maps access"
      data-testid="one-location-map-renderer-access"
      className={`flex flex-col items-start gap-2 rounded-2xl border border-border/60 bg-background/95 py-2 sm:flex-row sm:items-center sm:gap-3 sm:py-3 ${inline ? "mb-4 px-3" : "absolute inset-x-4 bottom-[calc(1rem+env(safe-area-inset-bottom))] z-20 mx-auto max-w-lg px-4 shadow-lg backdrop-blur-xl"}`}
    >
      <p data-location-type-role="row-description" className="w-full min-w-0 flex-1 text-sm leading-5 text-muted-foreground sm:w-auto">
        Turn on Google Maps to center on your location and show live pins.
      </p>
      <Button data-location-type-role="compact-action" size="compact" className="shrink-0 px-3" onClick={onAccept}>
        Use Google Maps
      </Button>
    </section>
  );
}
