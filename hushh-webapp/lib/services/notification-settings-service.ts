import { HushhLocation } from "@/lib/capacitor";
/** Native settings is reached only from an explicit permission recovery action. */
export const NotificationSettingsService = {
  open: async () => {
    if (typeof HushhLocation.openNotificationSettings === "function") {
      try {
        const res = await HushhLocation.openNotificationSettings();
        if (res?.opened) return res;
      } catch {
        /* Fallback to app details settings when wrapper lacks direct notification settings method. */
      }
    }
    return HushhLocation.openAppSettings();
  },
};
