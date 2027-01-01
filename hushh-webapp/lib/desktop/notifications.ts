// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** A push in the shape One's push worker posts it to a page. */
export interface DesktopPush {
  type: "hushh:fcm_push_received" | "hushh:fcm_notification_clicked";
  title?: string;
  body?: string;
  data: Record<string, string>;
}

export interface DesktopCall {
  type: "ringing" | "answer" | "decline";
  callId: string;
}

/** How far a chat was read. */
export interface DesktopChatRead {
  threadId: string;
  keyId: string;
  sequence?: number;
  before?: number;
  messageId?: string;
  badgeCount?: number;
  badgeVersion?: number;
}

/** What the app asks the page. The page answers with the same id. */
export interface DesktopPageQuestions {
  push: { id: number; message: DesktopPush };
  call: { id: number; message: DesktopCall };
}

/**
 * Web push does not work in the desktop app, so the app reads One's notifications itself, also
 * while its window is hidden. It keeps the credential and the preview key, and gives the page
 * only their public halves.
 */
export interface DesktopNotifications {
  prepare(input: {
    userId: string;
    deviceId: string;
  }): Promise<{ deviceId: string; keyId: string; publicKey: string; token: string }>;
  start(input: { userId: string }): Promise<void>;
  clear(input: { userId: string }): Promise<void>;
  clearRead(read: DesktopChatRead): Promise<void>;
  /** A listener returns true once the page itself has shown the message. */
  onPush(listener: (message: DesktopPush) => boolean): () => void;
  onCall(listener: (message: DesktopCall) => boolean): () => void;
}

/** The desktop app's notifications, or null in a browser and on phones. */
export function desktopNotifications(): DesktopNotifications | null {
  if (typeof window === "undefined") return null;
  return window.__HUSHH_DESKTOP__?.notifications ?? null;
}
