"use client";

import { Preferences } from "@capacitor/preferences";

const KEY_PREFIX = "ria_onboarding_status_v1:";

export class RiaOnboardingStatusLocalService {
  static async clear(userId?: string): Promise<void> {
    try {
      const keys = userId === undefined
        ? (await Preferences.keys()).keys.filter((key) => key.startsWith(KEY_PREFIX))
        : [KEY_PREFIX + userId];
      await Promise.all(keys.map((key) => Preferences.remove({ key })));
    } catch {
      // Storage may be unavailable. Never read the retired hint.
    }
  }
}

if (typeof window !== "undefined") void RiaOnboardingStatusLocalService.clear();
