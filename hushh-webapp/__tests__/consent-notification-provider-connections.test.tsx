import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";

const mocks = vi.hoisted(() => {
  const toast = Object.assign(vi.fn(), { dismiss: vi.fn(), info: vi.fn() });
  const user = {
    uid: "recipient-user",
    getIdToken: vi.fn().mockResolvedValue("firebase-token"),
  };
  return {
    toast,
    user,
    ownerId: undefined as string | undefined,
    auth: { user: user as typeof user | null },
    platform: { value: "web", native: false },
    initializeFCM: vi.fn(),
    prepareFCMListeners: vi.fn(),
    getState: vi.fn(),
    getVaultOwnerToken: vi.fn(),
    onConsentMutated: vi.fn(),
    onConnectionGraphMutated: vi.fn(),
    onOneLocationStateMutated: vi.fn(),
    dispatchConsentStateChanged: vi.fn(),
    dispatchDirectMessagesUpdated: vi.fn(),
    dispatchFeedStateChanged: vi.fn(),
    markPendingConsentOpened: vi.fn(),
    routerPush: vi.fn(),
    routerReplace: vi.fn(),
    navigation: { pathname: "/settings", search: "" },
    vault: { unlocked: true, token: "vault-owner-token" },
  };
});

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.navigation.pathname,
  useRouter: () => ({ push: mocks.routerPush, replace: mocks.routerReplace }),
  useSearchParams: () => new URLSearchParams(mocks.navigation.search),
}));

vi.mock("sonner", () => ({ toast: mocks.toast }));

vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => mocks.platform.native,
      getPlatform: () => mocks.platform.value,
    },
  };
});

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: mocks.auth.user, userId: mocks.ownerId ?? mocks.auth.user?.uid ?? null }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    isVaultUnlocked: mocks.vault.unlocked,
    getVaultOwnerToken: mocks.getVaultOwnerToken,
  }),
}));

vi.mock("@/lib/notifications", () => ({
  initializeFCM: mocks.initializeFCM,
  prepareFCMListeners: mocks.prepareFCMListeners,
  clearDeliveredConsentNotifications: vi.fn(),
  FCM_MESSAGE_EVENT: "fcm-message",
}));

vi.mock("@/lib/notifications/preview-keys", () => ({ activeNotificationKeyId: () => "current-owner-key" }));

vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: { getState: mocks.getState },
}));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    getPendingConsents: vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({ pending: [] }),
    }),
    markPendingConsentOpened: mocks.markPendingConsentOpened,
  },
}));

vi.mock("@/lib/services/app-background-task-service", () => ({
  AppBackgroundTaskService: {
    startTask: vi.fn(),
    completeTask: vi.fn(),
    dismissTask: vi.fn(),
  },
}));

vi.mock("@/lib/cache/cache-sync-service", () => ({
  CacheSyncService: {
    onConsentMutated: mocks.onConsentMutated,
    onConnectionGraphMutated: mocks.onConnectionGraphMutated,
    onOneLocationStateMutated: mocks.onOneLocationStateMutated,
    onConsentReviewed: vi.fn(),
  },
}));

vi.mock("@/lib/consent/consent-events", () => ({
  CONSENT_STATE_CHANGED_EVENT: "consent-state-changed",
  dispatchConsentStateChanged: mocks.dispatchConsentStateChanged,
}));

vi.mock("@/lib/feed/feed-events", () => ({
  dispatchFeedStateChanged: mocks.dispatchFeedStateChanged,
}));

vi.mock("@/lib/direct-messages/direct-message-events", () => ({
  dispatchDirectMessagesUpdated: mocks.dispatchDirectMessagesUpdated,
}));

import {
  ConsentNotificationProvider,
  usePendingConsentCount,
} from "@/components/consent/notification-provider";

const EMPTY_LOCATION_STATE = {
  recipients: [],
  ownerGrants: [],
  receivedGrants: [],
  requests: [],
  referrals: [],
  publicInvites: [],
  networkConnections: [],
  publicInviteSubmissions: [],
  capabilityScopes: [],
};

async function renderProvider() {
  render(
    <ConsentNotificationProvider>
      <div>Settings page</div>
      <PendingCount />
    </ConsentNotificationProvider>,
  );
  await waitFor(() => expect(mocks.initializeFCM).toHaveBeenCalledOnce());
  mocks.toast.mockClear();
  mocks.onConsentMutated.mockClear();
  mocks.onConnectionGraphMutated.mockClear();
  mocks.dispatchConsentStateChanged.mockClear();
  mocks.dispatchDirectMessagesUpdated.mockClear();
  mocks.dispatchFeedStateChanged.mockClear();
}

function PendingCount() {
  return <div data-testid="pending-count">{usePendingConsentCount()}</div>;
}

function dispatchConnectionRequest(data: Record<string, string>) {
  const detail: {
    data: Record<string, string>;
    accepted?: boolean;
  } = { data: { type: "connection_request", ...data } };
  act(() => {
    window.dispatchEvent(
      new CustomEvent("fcm-message", {
        detail,
      }),
    );
  });
  return detail;
}

function dispatchConnectionRequestCancelled(data: Record<string, string>) {
  const detail: {
    data: Record<string, string>;
    accepted?: boolean;
  } = { data: { type: "connection_request_cancelled", ...data } };
  act(() => {
    window.dispatchEvent(
      new CustomEvent("fcm-message", {
        detail,
      }),
    );
  });
  return detail;
}

function dispatchConnectionRequestResolved(data: Record<string, string>) {
  const detail: {
    data: Record<string, string>;
    accepted?: boolean;
  } = { data: { type: "connection_request_resolved", ...data } };
  act(() => {
    window.dispatchEvent(
      new CustomEvent("fcm-message", {
        detail,
      }),
    );
  });
  return detail;
}

function dispatchConnectionRemoved(data: Record<string, string>) {
  const detail: {
    data: Record<string, string>;
    accepted?: boolean;
  } = { data: { type: "connection_removed", ...data } };
  act(() => {
    window.dispatchEvent(new CustomEvent("fcm-message", { detail }));
  });
  return detail;
}

function dispatchDocumentShare(data: Record<string, string>) {
  const detail: {
    data: Record<string, string>;
    accepted?: boolean;
  } = { data };
  act(() => {
    window.dispatchEvent(new CustomEvent("fcm-message", { detail }));
  });
  return detail;
}

function dispatchDirectMessage(data: Record<string, string>) {
  const detail: {
    data: Record<string, string>;
    accepted?: boolean;
  } = { data: { type: "direct_message", ...data } };
  act(() => {
    window.dispatchEvent(new CustomEvent("fcm-message", { detail }));
  });
  return detail;
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.clearAllMocks();
  mocks.auth.user = mocks.user;
  mocks.ownerId = undefined;
  mocks.platform.native = false;
  mocks.platform.value = "web";
  mocks.navigation.pathname = "/settings";
  mocks.navigation.search = "";
  mocks.vault.unlocked = true;
  mocks.vault.token = "vault-owner-token";
  mocks.getVaultOwnerToken.mockImplementation(() => mocks.vault.token);
  mocks.prepareFCMListeners.mockResolvedValue(undefined);
  mocks.initializeFCM.mockResolvedValue({ status: "push_active" });
  mocks.getState.mockResolvedValue(EMPTY_LOCATION_STATE);
  mocks.markPendingConsentOpened.mockResolvedValue(undefined);
});

describe("connection-request Feed-first foreground policy", () => {
  it("registers delivery for the replacement owner using its unchanged Firebase authentication", async () => {
    mocks.ownerId = "acct_" + "a".repeat(32);
    await renderProvider();
    expect(mocks.initializeFCM).toHaveBeenCalledWith(mocks.ownerId, "firebase-token", { requestPermission: false });
    dispatchDirectMessage({ user_id: mocks.ownerId, conversation_id: "11111111-2222-4333-8444-555555555555", message_id: "g1-message" });
    expect(mocks.dispatchDirectMessagesUpdated).toHaveBeenCalledWith(expect.objectContaining({ userId: mocks.ownerId, messageId: "g1-message" }));
  });

  it("refreshes the recipient Feed and inbox for a direct-message doorbell without a popup", async () => {
    await renderProvider();

    const detail = dispatchDirectMessage({
      user_id: "recipient-user",
      conversation_id: "11111111-2222-4333-8444-555555555555",
      message_id: "direct-message:22222222-2222-4333-8444-555555555555",
      content: "hi",
    });

    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.dispatchDirectMessagesUpdated).toHaveBeenCalledWith({
      userId: "recipient-user",
      conversationId: "11111111-2222-4333-8444-555555555555",
      messageId: "direct-message:22222222-2222-4333-8444-555555555555",
      source: "fcm",
    });
    expect(mocks.dispatchFeedStateChanged).toHaveBeenCalledWith("arrived");
    expect(detail.accepted).toBe(false);
  });

  it.each([
    { platform: "web", native: false },
    { platform: "ios", native: true },
    { platform: "android", native: true },
  ])(
    "refreshes Feed without a $platform popup",
    async ({ platform, native }) => {
      mocks.platform.value = platform;
      mocks.platform.native = native;
      await renderProvider();

      const detail = dispatchConnectionRequest({
        user_id: "recipient-user",
        requester_user_id: "requester-user",
        requester_label: "Rohan",
        request_id: "conn-req-1",
      });

      expect(mocks.toast).not.toHaveBeenCalled();
      expect(mocks.dispatchFeedStateChanged).toHaveBeenCalledOnce();
      expect(mocks.onConsentMutated).toHaveBeenCalledWith("recipient-user");
      expect(mocks.dispatchConsentStateChanged).toHaveBeenCalledWith({
        source: "fcm_connection_request",
        reconcile: true,
      });
      expect(detail.accepted).toBe(true);
    },
  );

  it("drops a payload addressed to a different signed-in user", async () => {
    await renderProvider();
    const detail = dispatchConnectionRequest({
      user_id: "someone-else",
      request_id: "conn-req-1",
    });

    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.dispatchFeedStateChanged).not.toHaveBeenCalled();
    expect(mocks.onConsentMutated).not.toHaveBeenCalled();
    expect(detail.accepted).not.toBe(true);
  });

  it("refreshes on a cancelled request without a popup", async () => {
    await renderProvider();

    const detail = dispatchConnectionRequestCancelled({
      user_id: "recipient-user",
      requester_user_id: "requester-user",
      requester_label: "Rohan",
      request_id: "conn-req-1",
    });

    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.dispatchFeedStateChanged).toHaveBeenCalledOnce();
    expect(mocks.onConsentMutated).toHaveBeenCalledWith("recipient-user");
    expect(mocks.dispatchConsentStateChanged).toHaveBeenCalledWith({
      source: "fcm_connection_request_cancelled",
      reconcile: true,
    });
    expect(detail.accepted).toBe(true);
  });

  it("drops a cancelled-request payload addressed to a different signed-in user", async () => {
    await renderProvider();
    const detail = dispatchConnectionRequestCancelled({
      user_id: "someone-else",
      request_id: "conn-req-1",
    });

    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.dispatchFeedStateChanged).not.toHaveBeenCalled();
    expect(mocks.onConsentMutated).not.toHaveBeenCalled();
    expect(detail.accepted).not.toBe(true);
  });

  it("does not accept a foreground push while signed out", () => {
    mocks.auth.user = null;
    render(
      <ConsentNotificationProvider>
        <div>Signed out</div>
      </ConsentNotificationProvider>,
    );

    const detail = dispatchConnectionRequest({
      user_id: "recipient-user",
      request_id: "conn-req-signed-out",
    });

    expect(detail.accepted).not.toBe(true);
    expect(mocks.dispatchFeedStateChanged).not.toHaveBeenCalled();
    expect(mocks.onConsentMutated).not.toHaveBeenCalled();
  });

  it("deduplicates an exact retry but accepts a new notification sequence", async () => {
    await renderProvider();
    const initial = {
      request_id: "conn-req-1",
      notification_sequence: "1",
    };

    dispatchConnectionRequest(initial);
    dispatchConnectionRequest(initial);
    dispatchConnectionRequest({
      ...initial,
      notification_sequence: "2",
    });

    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.dispatchFeedStateChanged).toHaveBeenCalledTimes(2);
    expect(mocks.onConsentMutated).toHaveBeenCalledTimes(2);
  });

  it("keeps a consent request in Feed and the Consent Center without a popup", async () => {
    await renderProvider();
    act(() => {
      window.dispatchEvent(
        new CustomEvent("fcm-message", {
          detail: {
            data: {
              type: "consent_request",
              user_id: "recipient-user",
              request_id: "consent-1",
              requester_label: "Example developer",
              scope: "attr.financial.*",
            },
          },
        }),
      );
    });

    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.dispatchFeedStateChanged).toHaveBeenCalledOnce();
    expect(mocks.onConsentMutated).toHaveBeenCalledWith("recipient-user");
    expect(mocks.dispatchConsentStateChanged).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "fcm_live",
        requestId: "consent-1",
        reconcile: true,
      }),
    );

    const reviewButton = await screen.findByTestId("incoming-consent-review-in-chat");
    expect(reviewButton).toHaveTextContent("Review");
    fireEvent.click(reviewButton);
    expect(mocks.routerPush).toHaveBeenCalledWith(
      "/one/consent?tab=pending&requestId=consent-1&from=%2Fsettings",
    );
  });

  it("routes the in-app incoming request banner directly to the Consent request sheet with bundle context", async () => {
    mocks.navigation.pathname = "/one/location";
    await renderProvider();
    act(() => {
      window.dispatchEvent(
        new CustomEvent("fcm-message", {
          detail: {
            data: {
              type: "consent_request",
              user_id: "recipient-user",
              request_id: "req-bundle-1",
              bundle_id: "bundle-dinner",
              requester_label: "Kushal Trivedi",
              scope: "attr.food.preferences.*",
            },
          },
        }),
      );
    });

    const banner = await screen.findByTestId("incoming-consent-chat-banner");
    expect(banner).toHaveTextContent("Kushal Trivedi wants your Food preferences");
    const reviewButton = screen.getByTestId("incoming-consent-review-in-chat");
    expect(reviewButton).toHaveTextContent("Review");
    expect(reviewButton).not.toHaveTextContent("Review in Chat");

    fireEvent.click(reviewButton);
    expect(mocks.routerPush).toHaveBeenCalledWith(
      "/one/consent?tab=pending&requestId=req-bundle-1&bundleId=bundle-dinner&from=%2Fone%2Flocation",
    );
    expect(screen.queryByTestId("incoming-consent-chat-banner")).toBeNull();
  });

  it("reconciles an allowlisted opaque document-share notification without rendering its details", async () => {
    await renderProvider();
    const detail = dispatchDocumentShare({
      type: "document_share_review_ready",
      user_id: "recipient-user",
      request_id: "11111111-1111-4111-8111-111111111111",
      request_url: "https://example.com/ignored",
      file_name: "bank-statement.pdf",
      recipient_email: "private@example.com",
    });

    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.dispatchFeedStateChanged).toHaveBeenCalledOnce();
    expect(mocks.onConsentMutated).toHaveBeenCalledWith("recipient-user");
    expect(mocks.dispatchConsentStateChanged).toHaveBeenCalledWith({
      source: "fcm_document_share",
      requestId: "document_share_request:11111111-1111-4111-8111-111111111111",
      reconcile: true,
    });
    // Unacknowledged on purpose: the web worker then shows the system
    // notification even while One is open (UAT: open apps saw nothing).
    expect(detail.accepted).not.toBe(true);
  });

  it("opens a Drive question's own card for a question push", async () => {
    await renderProvider();
    const detail = dispatchDocumentShare({
      type: "document_share_question",
      user_id: "recipient-user",
      request_id: "22222222-2222-4222-8222-222222222222",
      question: "private question text",
    });

    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.onConsentMutated).toHaveBeenCalledWith("recipient-user");
    expect(mocks.dispatchConsentStateChanged).toHaveBeenCalledWith({
      source: "fcm_document_share",
      requestId: "drive_query_request:22222222-2222-4222-8222-222222222222",
      reconcile: true,
    });
    expect(detail.accepted).not.toBe(true);
  });

  it("leaves an unreviewed or malformed document-share payload unaccepted", async () => {
    await renderProvider();
    const detail = dispatchDocumentShare({
      type: "document_share_unreviewed_future_event",
      user_id: "recipient-user",
      request_id: "not-a-uuid",
      request_url: "https://example.com/ignored",
    });

    expect(detail.accepted).not.toBe(true);
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.dispatchFeedStateChanged).not.toHaveBeenCalled();
    expect(mocks.onConsentMutated).not.toHaveBeenCalled();
    expect(mocks.dispatchConsentStateChanged).not.toHaveBeenCalled();
  });

  it("leaves a malformed consent payload unacknowledged for system fallback", async () => {
    await renderProvider();
    const detail: {
      source: "service_worker";
      data: Record<string, string>;
      accepted?: boolean;
    } = {
      source: "service_worker",
      data: {
        type: "consent_request",
        user_id: "recipient-user",
        requester_label: "Example developer",
        // request_id is mandatory for an actionable consent.
      },
    };

    act(() => {
      window.dispatchEvent(new CustomEvent("fcm-message", { detail }));
    });

    expect(detail.accepted).not.toBe(true);
    expect(mocks.dispatchFeedStateChanged).not.toHaveBeenCalled();
    expect(mocks.onConsentMutated).not.toHaveBeenCalled();
    expect(mocks.dispatchConsentStateChanged).not.toHaveBeenCalled();
  });

  it("re-ingests a final reminder without double-counting one pending request", async () => {
    await renderProvider();
    const dispatchConsent = (sequence: string) => {
      act(() => {
        window.dispatchEvent(
          new CustomEvent("fcm-message", {
            detail: {
              data: {
                type: "consent_request",
                user_id: "recipient-user",
                request_id: "consent-1",
                notification_sequence: sequence,
                requester_label: "Example developer",
                scope: "attr.financial.*",
              },
            },
          }),
        );
      });
    };

    dispatchConsent("1");
    dispatchConsent("2");

    expect(screen.getByTestId("pending-count")).toHaveTextContent("1");
    expect(mocks.dispatchFeedStateChanged).toHaveBeenCalledTimes(2);
  });

  it("acknowledges a consent notification body tap from Feed", async () => {
    mocks.navigation.pathname = "/one/feed";
    mocks.navigation.search =
      "notificationRequestId=consent-1&notificationBundleId=bundle-1";

    render(
      <ConsentNotificationProvider>
        <div>Feed page</div>
      </ConsentNotificationProvider>,
    );

    await waitFor(() =>
      expect(mocks.markPendingConsentOpened).toHaveBeenCalledWith({
        userId: "recipient-user",
        vaultOwnerToken: "vault-owner-token",
        requestId: "consent-1",
        bundleId: "bundle-1",
        openedVia: "deep_link",
      }),
    );
  });

  it("retries a transient consent notification acknowledgement failure", async () => {
    mocks.navigation.pathname = "/one/feed";
    mocks.navigation.search = "notificationRequestId=consent-retry";
    mocks.markPendingConsentOpened
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    render(
      <ConsentNotificationProvider>
        <div>Feed page</div>
      </ConsentNotificationProvider>,
    );

    await waitFor(
      () => expect(mocks.markPendingConsentOpened).toHaveBeenCalledTimes(2),
      { timeout: 2_500 },
    );
    expect(mocks.markPendingConsentOpened).toHaveBeenLastCalledWith({
      userId: "recipient-user",
      vaultOwnerToken: "vault-owner-token",
      requestId: "consent-retry",
      bundleId: undefined,
      openedVia: "deep_link",
    });
  });

  it("refreshes Feed for an unrecognized future notification family", async () => {
    await renderProvider();
    act(() => {
      window.dispatchEvent(
        new CustomEvent("fcm-message", {
          detail: {
            data: {
              type: "future_notification_type",
              user_id: "recipient-user",
              message_id: "future-1",
            },
          },
        }),
      );
    });

    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.dispatchFeedStateChanged).toHaveBeenCalledOnce();
    expect(mocks.onConsentMutated).not.toHaveBeenCalled();
  });

  describe("connection-request-resolved (#6507)", () => {
    // The requester learning their OWN request was accepted/declined --
    // previously not pushed at all, so this branch did not exist. Same
    // Feed-first shape as the sibling connection_request tests above.
    it.each([
      { accepted: "true", label: "accepted" },
      { accepted: "false", label: "declined" },
    ])(
      "refreshes Feed and invalidates consent cache when $label",
      async ({ accepted }) => {
        await renderProvider();

        const detail = dispatchConnectionRequestResolved({
          user_id: "recipient-user",
          resolver_user_id: "resolver-user",
          resolver_label: "Rohan",
          request_id: "conn-req-1",
          accepted,
        });

        expect(mocks.toast).not.toHaveBeenCalled();
        expect(mocks.dispatchFeedStateChanged).toHaveBeenCalledOnce();
        expect(mocks.onConnectionGraphMutated).toHaveBeenCalledWith(
          "recipient-user",
        );
        expect(mocks.dispatchConsentStateChanged).toHaveBeenCalledWith({
          source: "fcm_connection_request_resolved",
          reconcile: true,
        });
        expect(detail.accepted).toBe(true);
      },
    );

    it("drops a payload addressed to a different signed-in user", async () => {
      await renderProvider();
      const detail = dispatchConnectionRequestResolved({
        user_id: "someone-else",
        request_id: "conn-req-1",
        accepted: "true",
      });

      expect(mocks.toast).not.toHaveBeenCalled();
      expect(mocks.dispatchFeedStateChanged).not.toHaveBeenCalled();
      expect(mocks.onConsentMutated).not.toHaveBeenCalled();
      expect(detail.accepted).not.toBe(true);
    });
  });

  it("reconciles every connection projection after a silent disconnect push", async () => {
    await renderProvider();

    const detail = dispatchConnectionRemoved({
      user_id: "recipient-user",
      connection_id: "conn-42",
      counterpart_user_id: "other-user",
      message_id: "connection-removed:conn-42:recipient-user",
    });

    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.dispatchFeedStateChanged).toHaveBeenCalledOnce();
    expect(mocks.onConnectionGraphMutated).toHaveBeenCalledWith(
      "recipient-user",
    );
    expect(mocks.dispatchConsentStateChanged).toHaveBeenCalledWith({
      source: "fcm_connection_removed",
      action: "connection_removed",
      reconcile: true,
      connectionId: "conn-42",
    });
    expect(detail.accepted).toBe(true);
  });

  it("reconciles a silent graph activation without presenting an alert", async () => {
    await renderProvider();

    act(() => {
      window.dispatchEvent(
        new CustomEvent("fcm-message", {
          detail: {
            data: {
              type: "connection_graph_changed",
              user_id: "recipient-user",
              message_id: "connection-graph-changed:transition-1:recipient-user",
              sync_only: "true",
            },
          },
        }),
      );
    });

    expect(mocks.onConnectionGraphMutated).toHaveBeenCalledWith("recipient-user");
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.dispatchFeedStateChanged).not.toHaveBeenCalled();
    expect(mocks.dispatchConsentStateChanged).not.toHaveBeenCalled();
  });

  it("accepts Circle-removal pushes so mounted Location surfaces can reconcile", async () => {
    await renderProvider();

    act(() => {
      window.dispatchEvent(
        new CustomEvent("fcm-message", {
          detail: {
            data: {
              type: "location_circle_member_removed",
              user_id: "recipient-user",
              circle_id: "circle-1",
              circle_name: "Family",
              notification_tag:
                "location-circle-member-removed:circle-1:recipient-user",
            },
          },
        }),
      );
    });

    expect(mocks.dispatchConsentStateChanged).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "one_location_notification",
        notificationType: "location_circle_member_removed",
      }),
    );
  });

  it("treats a person-request grant push as a requester-only refresh doorbell", async () => {
    await renderProvider();
    const wrongAccount = {
      data: { type: "information_request_updated", user_id: "another-user", bundle_id: "bundle-1", action: "CONSENT_GRANTED" },
      accepted: false,
    };
    act(() => window.dispatchEvent(new CustomEvent("fcm-message", { detail: wrongAccount })));
    expect(wrongAccount.accepted).toBe(false);
    expect(mocks.onConsentMutated).not.toHaveBeenCalled();

    const currentAccount = {
      notification: { data: { type: "information_request_updated", user_id: "recipient-user", bundle_id: "bundle-1", request_id: "request-1", action: "CONSENT_GRANTED", message_id: "event-1" } },
      accepted: false,
    };
    act(() => window.dispatchEvent(new CustomEvent("fcm-message", { detail: currentAccount })));
    expect(currentAccount.accepted).toBe(true);
    expect(mocks.onConsentMutated).toHaveBeenCalledWith("recipient-user");
    expect(mocks.dispatchConsentStateChanged).toHaveBeenCalledWith({
      source: "information_request_updated", bundleId: "bundle-1", requestId: "request-1", action: "CONSENT_GRANTED", messageId: "event-1",
    });
    act(() => window.dispatchEvent(new CustomEvent("fcm-message", { detail: currentAccount })));
    expect(mocks.dispatchConsentStateChanged).toHaveBeenCalledTimes(1);
    expect(mocks.dispatchFeedStateChanged).not.toHaveBeenCalled();
    expect(screen.getByTestId("pending-count")).toHaveTextContent("0");
  });

  it("refreshes Feed when a direct-message notification arrives", async () => {
    await renderProvider();
    const notification = {
      data: {
        type: "direct_message",
        conversation_id: "conversation-1",
        message_id: "message-1",
      },
      accepted: false,
    };

    act(() => window.dispatchEvent(new CustomEvent("fcm-message", { detail: notification })));

    expect(mocks.dispatchFeedStateChanged).toHaveBeenCalledWith("arrived");
  });
  it("does not acknowledge or invalidate chat pushes for a previous preview owner", async () => {
    await renderProvider();
    for (const type of ["direct_message", "location_circle_message"]) {
      const detail = { notification: { data: { type, recipient_key_id: "previous-owner-key", conversation_id: "fixture", circle_id: "11111111-2222-3333-4444-555555555555" } }, accepted: false };
      act(() => window.dispatchEvent(new CustomEvent("fcm-message", { detail })));
      expect(detail.accepted).toBe(false);
    }
    expect(mocks.dispatchDirectMessagesUpdated).not.toHaveBeenCalled();
    expect(mocks.dispatchFeedStateChanged).not.toHaveBeenCalled();
    const detail = { notification: { data: { type: "direct_message", recipient_key_id: "current-owner-key", conversation_id: "fixture" } }, accepted: false };
    act(() => window.dispatchEvent(new CustomEvent("fcm-message", { detail })));
    expect(detail.accepted).toBe(false);
    expect(mocks.dispatchDirectMessagesUpdated).toHaveBeenCalledOnce();
  });

  it.each([
    { status: "push_blocked" },
    { status: "push_active", detail: "native_sound_disabled" },
  ])("revalidates native permission after Settings resume without prompting", async (initial) => {
    mocks.platform.native = true;
    mocks.platform.value = "ios";
    mocks.initializeFCM.mockResolvedValueOnce(initial).mockResolvedValue({ status: "push_active" });
    const startedAt = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(startedAt);
    try {
      await renderProvider();
      act(() => appInteractionCoordinator.handleLifecycle("background"));
      now.mockReturnValue(startedAt + 2_000);
      act(() => appInteractionCoordinator.handleLifecycle("active"));
      await vi.waitFor(() => expect(mocks.initializeFCM).toHaveBeenCalledTimes(2));
      expect(mocks.initializeFCM.mock.calls[1][2]).toEqual({ requestPermission: false, getIdToken: expect.any(Function) });
    } finally { now.mockRestore(); }
  });

  it.each([
    ["review", undefined, "Routine needs approval"],
    ["finished", "failed", "Routine didn't finish"],
    ["finished", "completed", "Your routine finished"],
    ["finished", undefined, "Routine update"],
  ])(
    "renders honest routine toast text for transition=%s outcome=%s",
    async (transition, outcome, expectedTitle) => {
      mocks.platform.native = false;
      mocks.platform.value = "web";
      mocks.toast.info.mockClear();
      await renderProvider();
      const occId = `${transition.slice(0, 1)}${(outcome || "x").slice(0, 1)}`.replace(/[^a-f0-9]/g, "a").padEnd(32, "a");
      const detail = {
        data: {
          type: "scheduled_run_update",
          user_id: "recipient-user",
          message_id: `sched-msg-${occId}`,
          schedule_id: `schedule_${"1".repeat(32)}`,
          occurrence_id: occId,
          transition,
          ...(outcome ? { outcome } : {}),
        },
        accepted: false,
      };
      act(() => window.dispatchEvent(new CustomEvent("fcm-message", { detail })));
      expect(detail.accepted).toBe(true);
      expect(mocks.toast.info).toHaveBeenCalledWith(
        expectedTitle,
        expect.objectContaining({ id: `scheduled-run:${occId}` }),
      );
    },
  );

});
