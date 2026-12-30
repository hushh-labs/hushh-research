"use client";

/** Device records of the Location introduction. Flags and a screen name only. */

export const locationIntroSeenKey = (userId: string) => `one_location_onboarding_v2:${userId}`;
const legacyIntroSeenKey = (userId: string) => `one_location_onboarding_v1:${userId}`;
export const locationFirstRunGuideKey = (userId: string) => `one_location_first_run_guide_v1:${userId}`;
export const locationOnboardingProgressKey = (userId: string, mode: "setup" | "workspace") =>
  `one_location_onboarding_progress_v1:${mode}:${userId}`;

export function hasSeenLocationIntro(userId: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    return [locationIntroSeenKey(userId), legacyIntroSeenKey(userId)]
      .some((key) => window.localStorage.getItem(key) === "1");
  } catch {
    // Storage can be blocked; showing the introduction again is harmless.
    return false;
  }
}

/** Reset or deletion only: the next visit to Location is a first visit. */
export function forgetLocationOnboarding(userId: string): void {
  if (!userId || typeof window === "undefined") return;
  try {
    for (const key of [locationIntroSeenKey(userId), legacyIntroSeenKey(userId), locationFirstRunGuideKey(userId)]) {
      window.localStorage.removeItem(key);
    }
    window.sessionStorage.removeItem(locationOnboardingProgressKey(userId, "setup"));
    window.sessionStorage.removeItem(locationOnboardingProgressKey(userId, "workspace"));
  } catch {
    // Nothing private is stored under these keys.
  }
}
