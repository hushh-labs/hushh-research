import { describe, expect, it } from "vitest";

import { resolveAppRouteLayout } from "@/lib/navigation/app-route-layout";
import { resolveTopShellRouteProfile } from "@/components/app-ui/top-shell-metrics";
import { resolveTopShellTabSet } from "@/lib/navigation/top-shell-tabs";
import { ROUTES } from "@/lib/navigation/routes";

describe("Location Your Map route contract", () => {
  it("owns an immersive route without persistent app chrome or Location tabs", () => {
    expect(resolveAppRouteLayout(ROUTES.ONE_LOCATION_MAP)).toMatchObject({
      mode: "hidden",
      persistentChrome: "none",
      interactionLayerPolicy: { allowedFamilies: [] },
    });
    expect(resolveTopShellTabSet(ROUTES.ONE_LOCATION_MAP)).toBeNull();
  });

  it("keeps Check in immersive on both native and web so the full-bleed map and rail stay clean", () => {
    expect(resolveAppRouteLayout(ROUTES.ONE_LOCATION_CHECK_IN)).toMatchObject({
      mode: "hidden",
      persistentChrome: "none",
      interactionLayerPolicy: { allowedFamilies: [] },
    });
    expect(resolveAppRouteLayout(ROUTES.ONE_LOCATION_CHECK_IN, "web")).toMatchObject({
      mode: "hidden",
      persistentChrome: "none",
      interactionLayerPolicy: { allowedFamilies: [] },
    });
    expect(resolveTopShellTabSet(ROUTES.ONE_LOCATION_CHECK_IN)).toBeNull();
  });

  it("keeps Your Map immersive on both native and web so the full-bleed map fills the desktop viewport", () => {
    expect(resolveAppRouteLayout(ROUTES.ONE_LOCATION_MAP, "web")).toMatchObject({
      mode: "hidden",
      persistentChrome: "none",
      interactionLayerPolicy: { allowedFamilies: [] },
    });
    expect(resolveTopShellRouteProfile(ROUTES.ONE_LOCATION_MAP, "web").model.mode).toBe("hidden");
  });

  it("keeps Hotel Check-In hidden until a real eligible stay exists", () => {
    expect(
      resolveAppRouteLayout(ROUTES.ONE_LOCATION_HOTEL_CHECK_IN),
    ).toMatchObject({
      mode: "hidden",
      persistentChrome: "none",
      interactionLayerPolicy: { allowedFamilies: [] },
    });
    expect(resolveTopShellTabSet(ROUTES.ONE_LOCATION_HOTEL_CHECK_IN)).toBeNull();
  });
});
