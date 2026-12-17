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

  it("keeps Check in immersive so its map controls stay the single header", () => {
    expect(resolveAppRouteLayout(ROUTES.ONE_LOCATION_CHECK_IN)).toMatchObject({
      mode: "hidden",
      persistentChrome: "none",
      interactionLayerPolicy: { allowedFamilies: [] },
    });
    expect(resolveTopShellTabSet(ROUTES.ONE_LOCATION_CHECK_IN)).toBeNull();
  });

  it.each([ROUTES.ONE_LOCATION_MAP, ROUTES.ONE_LOCATION_CHECK_IN])(
    "uses the standard top bar on web for %s",
    (route) => {
      expect(resolveAppRouteLayout(route, "web")).toMatchObject({ mode: "standard", persistentChrome: "top-only", pageTopLocalOffset: "-26px" });
      expect(resolveTopShellRouteProfile(route, "web").model.mode).toBe("bar");
    },
  );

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
