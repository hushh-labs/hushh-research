import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  registerPushToken: vi.fn(),
  navigate: vi.fn(),
}));
vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => false, getPlatform: () => "web" } }));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: { registerPushToken: mocks.registerPushToken, apiFetch: vi.fn(async () => new Response()) },
}));
vi.mock("@/lib/utils/browser-navigation", () => ({ assignWindowLocation: vi.fn(), requestInternalAppNavigation: mocks.navigate }));
vi.mock("@/lib/feed/feed-events", () => ({ dispatchFeedStateChanged: vi.fn() }));

import type { DesktopPushMessage } from "@/lib/desktop/notifications";
import { ChatSystemNotifications } from "@/lib/notifications/chat-system-notifications";
import { FCM_MESSAGE_EVENT, initializeFCM, prepareFCMListeners } from "@/lib/notifications/fcm-service";
import { activeNotificationKeyId, clearNotificationDevice, prepareNotificationDevice } from "@/lib/notifications/preview-keys";

let push: (message: DesktopPushMessage) => boolean;
const desktop = {
  prepare: vi.fn(async ({ deviceId }: { deviceId: string }) => ({ deviceId, keyId: "key", publicKey: "public", token: "desktop:token" })),
  start: vi.fn(async () => undefined),
  clear: vi.fn(async () => undefined),
  clearRead: vi.fn(async () => undefined),
  onPush: vi.fn((listener: typeof push) => { push = listener; return () => undefined; }),
  onCall: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(window, { __HUSHH_DESKTOP__: { notifications: desktop } });
  mocks.registerPushToken.mockResolvedValue(new Response(JSON.stringify({ registered: true })));
});
afterEach(() => { Reflect.deleteProperty(window, "__HUSHH_DESKTOP__"); });

describe("notifications in the desktop app", () => {
  it("registers the app's own token and starts reading only once One accepted it", async () => {
    expect(await initializeFCM("alice", "id-token")).toEqual({ status: "push_active" });
    expect(mocks.registerPushToken).toHaveBeenCalledWith("alice", "desktop:token", "desktop", "id-token", expect.any(Function));
    expect(desktop.start).toHaveBeenCalledWith({ userId: "alice" });

    desktop.start.mockClear();
    mocks.registerPushToken.mockResolvedValue(new Response("", { status: 503 }));
    expect(await initializeFCM("alice", "id-token")).toEqual({ status: "push_failed", detail: "backend_register_503" });
    expect(desktop.start).not.toHaveBeenCalled();
  });

  it("claims a push only when the page showed it, and routes a tap from its data", async () => {
    await prepareFCMListeners();
    const accept = (event: Event) => { (event as CustomEvent<{ accepted: boolean }>).detail.accepted = true; };
    const message: DesktopPushMessage = { type: "hushh:fcm_push_received", title: "One", body: "Hi", data: { type: "consent_request" } };
    expect(push(message)).toBe(false);
    window.addEventListener(FCM_MESSAGE_EVENT, accept);
    expect(push(message)).toBe(true);
    window.removeEventListener(FCM_MESSAGE_EVENT, accept);

    expect(push({ type: "hushh:fcm_notification_clicked", data: { type: "consent_request", request_id: "r1" } })).toBe(true);
    expect(mocks.navigate).toHaveBeenCalledWith({ href: "/one/feed?notificationRequestId=r1", scroll: false });
  });

  it("leaves the preview key in the app and clears it on sign out", async () => {
    await prepareNotificationDevice("bob");
    expect(activeNotificationKeyId("bob")).toBe("key");
    const boundary = { keyId: "key", threadId: "thread", sequence: 3 };
    await ChatSystemNotifications.clearRead(boundary);
    expect(desktop.clearRead).toHaveBeenCalledWith(boundary);
    await clearNotificationDevice("bob");
    expect(desktop.clear).toHaveBeenCalledWith({ userId: "bob" });
    expect(activeNotificationKeyId()).toBeNull();
  });
});
