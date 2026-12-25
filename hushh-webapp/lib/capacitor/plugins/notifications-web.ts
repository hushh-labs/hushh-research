/**
 * HushhNotifications Web Fallback Implementation
 *
 * Web fallback for push token registration.
 * Uses Next.js API routes as the source of truth.
 */

import { WebPlugin } from "@capacitor/core";
import type { HushhNotificationsPlugin } from "../index";

export class HushhNotificationsWeb extends WebPlugin implements HushhNotificationsPlugin {
  async getNotificationSettings(): Promise<{ alertsEnabled: boolean; soundsEnabled: boolean; emergencySoundEnabled: boolean }> {
    throw this.unavailable("Detailed device notification settings are only available on native apps.");
  }
  async playEmergencySmsCue(): Promise<{ played: boolean }> { return { played: false }; }
  async requestEmergencySmsAlarmPermission(): Promise<{ supported: boolean; authorized: boolean }> { return { supported: false, authorized: false }; }
  async getPendingEmergencySmsAlarms(): Promise<{ grantIds: string[]; acknowledgedGrantIds: string[] }> { return { grantIds: [], acknowledgedGrantIds: [] }; }
  async stopEmergencySmsCue(): Promise<void> {}
  async setActiveChat(): Promise<void> {}
  async deletePushToken(): Promise<void> {
    throw this.unavailable("Native push token deletion is unavailable on web.");
  }
  async prepareNotificationKey(options: { userId: string; deviceId: string }) {
    const { prepareNotificationDevice } = await import("@/lib/notifications/preview-keys");
    return prepareNotificationDevice(options.userId);
  }
  async clearNotificationKey(options: { userId: string }): Promise<void> {
    const { clearNotificationDevice } = await import("@/lib/notifications/preview-keys");
    await clearNotificationDevice(options.userId);
  }
  async clearChatNotifications(options: { threadId: string; keyId: string; sequence?: number; before?: number; messageId?: string }): Promise<void> {
    const { ChatSystemNotifications } = await import("@/lib/notifications/chat-system-notifications");
    await ChatSystemNotifications.clearRead(options);
  }
  async setBadgeCount(options: { count: number }): Promise<{ ok: boolean }> {
    try {
      const nav = typeof navigator !== "undefined"
        ? (navigator as Navigator & {
            setAppBadge?: (count?: number) => Promise<void>;
            clearAppBadge?: () => Promise<void>;
          })
        : null;
      if (nav) {
        if (options.count <= 0 && typeof nav.clearAppBadge === "function") {
          await nav.clearAppBadge();
        } else if (typeof nav.setAppBadge === "function") {
          await nav.setAppBadge(Math.max(0, Math.floor(options.count)));
        }
      }
    } catch {
      // App Badging API is optional on web.
    }
    return { ok: true };
  }
  async registerPushToken(options: {
    userId: string;
    token: string;
    deviceId?: string;
    previewKeyId?: string;
    previewPublicKey?: string;
    platform: "web" | "ios" | "android";
    idToken: string;
    timeZone?: string;
  }): Promise<{ success: boolean }> {
    const response = await fetch("/api/notifications/register", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${options.idToken}`,
      },
      body: JSON.stringify({
        user_id: options.userId,
        token: options.token,
        device_id: options.deviceId,
        preview_key_id: options.previewKeyId,
        preview_public_key: options.previewPublicKey,
        platform: options.platform,
        ...(options.timeZone ? { time_zone: options.timeZone } : {}),
      }),
    });

    return { success: response.ok };
  }

  async unregisterPushToken(options: {
    userId: string;
    idToken: string;
    platform?: "web" | "ios" | "android";
    deviceId?: string;
  }): Promise<{ success: boolean }> {
    const response = await fetch("/api/notifications/unregister", {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${options.idToken}`,
      },
      body: JSON.stringify({
        user_id: options.userId,
        device_id: options.deviceId,
        ...(options.platform ? { platform: options.platform } : {}),
      }),
    });

    return { success: response.ok };
  }
}
