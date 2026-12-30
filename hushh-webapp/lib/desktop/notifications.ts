import type { ChatReadBoundary } from "@/lib/notifications/chat-system-notifications";
import type { PushDeviceRegistration } from "@/lib/notifications/preview-keys";

/** The app's own copy of a push, in the shape the web push worker posts to the page. */
export type DesktopPushMessage = {
  type: "hushh:fcm_push_received" | "hushh:fcm_notification_clicked";
  title?: string;
  body?: string;
  data?: Record<string, string>;
};
export type DesktopCallMessage = { type: "ringing" | "answer" | "decline"; callId: string };

/**
 * Web push does not work in the desktop app, so the app reads One's
 * notifications itself, also while its window is hidden. It keeps the
 * credential and the preview key: the page only ever sees their public halves.
 */
export type DesktopNotifications = {
  prepare(input: { userId: string; deviceId: string }): Promise<PushDeviceRegistration & { token: string }>;
  start(input: { userId: string }): Promise<void>;
  clear(input: { userId: string }): Promise<void>;
  clearRead(boundary: ChatReadBoundary): Promise<void>;
  /** A listener returns true once the page itself has shown the message. */
  onPush(listener: (message: DesktopPushMessage) => boolean): () => void;
  onCall(listener: (message: DesktopCallMessage) => boolean): () => void;
};

/** The desktop app's notifications, or null in a browser and on phones. */
export function desktopNotifications(): DesktopNotifications | null {
  if (typeof window === "undefined") return null;
  return (window as Window & { oneDesktop?: { notifications?: DesktopNotifications } }).oneDesktop?.notifications ?? null;
}
