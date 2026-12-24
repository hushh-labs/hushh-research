// @vitest-environment jsdom
/**
 * Save My Soul: honest empty state with no contacts; per-contact badges from
 * the server's phone-verification and key facts; "sent"/"alerted" only after
 * real delivery results (tap) or the server's delivery verification (voice);
 * the confirmation card is never confirmed here; SOS is always precise.
 */

import fs from "node:fs";
import path from "node:path";

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const service = vi.hoisted(() => ({
  getState: vi.fn(),
  captureCurrentPosition: vi.fn(),
  createGrant: vi.fn(),
  storeEnvelope: vi.fn(),
  sendSosEmails: vi.fn(),
  revokeGrant: vi.fn(),
  stopEmergencySos: vi.fn(),
}));
const publisher = vi.hoisted(() => ({ publishPointToGrants: vi.fn() }));
const sharing = vi.hoisted(() => ({
  os: "granted",
  osPrecise: true,
  appSharing: true,
  sharingState: "on",
  precision: "approximate" as "precise" | "approximate",
  paused: false,
  effective: "sharing",
  activeShareCount: 0,
  resolving: false,
}));
const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
}));
const auth = vi.hoisted(() => ({
  userId: "user-1",
  vaultOwnerToken: "owner-token",
}));
const resource = vi.hoisted(() => ({
  readPresentation: vi.fn(() => null),
  invalidate: vi.fn(),
  write: vi.fn(),
  load: vi.fn(async (_uid: string, loader: () => Promise<unknown>) => loader()),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/one/location",
  useSearchParams: () => new URLSearchParams("action=sos"),
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    userId: auth.userId,
    user: { uid: auth.userId },
    isAuthenticated: true,
    loading: false,
  }),
}));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ vaultOwnerToken: auth.vaultOwnerToken, vaultKey: "vault-key" }),
}));
vi.mock("@/lib/one-location/service", () => ({ OneLocationService: service }));
vi.mock("@/lib/one-location/one-location-state-resource", () => ({
  OneLocationStateResource: resource,
}));
vi.mock("@/lib/location/publisher", () => publisher);
vi.mock("@/lib/location/sharing-state", () => ({
  useLocationSharingState: () => sharing,
}));
vi.mock("@/lib/one-location/encryption", () => ({
  encryptLocationForRecipient: vi.fn(),
}));
vi.mock("@hushh/morphy/ui/morphy", () => ({ morphyToast: toast }));
vi.mock("@/lib/finance/actions/voice-surface-metadata", () => ({
  usePublishVoiceSurfaceMetadata: vi.fn(),
}));
vi.mock("@/lib/voice/location-voice-actions", () => ({
  deriveLocationVoiceActions: () => [],
}));

import { SaveMySoul } from "@/components/location/sos/save-my-soul";
import {
  clearSosIncident,
  loadSosIncident,
  saveSosIncident,
} from "@/lib/one-location/sos-incident";
import {
  dispatchServerFrame,
  useVoiceSessionStore,
} from "@/lib/one-voice/session-store";

const SOURCE = fs.readFileSync(
  path.resolve(__dirname, "../sos/save-my-soul.tsx"),
  "utf8",
);

const PRIYA = {
  userId: "user-2",
  displayName: "Priya Nair",
  phoneVerified: true,
  keyId: "key-2",
  publicKeyJwk: { kty: "EC", crv: "P-256", x: "x", y: "y" },
  keyAlgorithm: "ECDH-P256",
  canReceiveLocation: true,
};
const RAHUL = {
  userId: "user-3",
  displayName: "Rahul Mehta",
  phoneVerified: true,
  keyId: "key-3",
  publicKeyJwk: { kty: "EC", crv: "P-256", x: "x", y: "y" },
  keyAlgorithm: "ECDH-P256",
  canReceiveLocation: true,
};
const SAM = {
  userId: "user-4",
  displayName: "Sam Lee",
  phoneVerified: false,
  keyId: null,
  publicKeyJwk: null,
  keyAlgorithm: "ECDH-P256",
  canReceiveLocation: false,
};

function stateWith(overrides: Record<string, unknown> = {}) {
  return {
    recipients: [PRIYA, RAHUL, SAM],
    smsContactUserIds: ["user-2", "user-3", "user-4"],
    ownerGrants: [],
    receivedGrants: [],
    requests: [],
    referrals: [],
    publicInvites: [],
    publicInviteSubmissions: [],
    capabilityScopes: [],
    ...overrides,
  };
}

describe("SaveMySoul", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.userId = "user-1";
    auth.vaultOwnerToken = "owner-token";
    clearSosIncident();
    useVoiceSessionStore.getState().reset();
    // The server lists every grant this screen created: a state read after a
    // send carries the SOS shares, as it does in production. A read that did
    // not would tell the screen the alert is over.
    const createdGrants: Array<Record<string, unknown>> = [];
    service.getState.mockImplementation(async () =>
      stateWith({ ownerGrants: [...createdGrants] }),
    );
    service.captureCurrentPosition.mockResolvedValue({
      latitude: 12.97194,
      longitude: 77.59456,
      accuracyM: 8,
      capturedAt: new Date().toISOString(),
      sourcePlatform: "web",
    });
    let grantCount = 0;
    service.createGrant.mockImplementation(
      async ({ recipientUserId }: { recipientUserId: string }) => {
        const grant = {
          id: `grant-${++grantCount}`,
          ownerUserId: "user-1",
          recipientUserId,
          recipientKeyId: "key",
          status: "active",
          consentScope: "location",
          capabilityScopes: [],
          durationHours: 8,
          shareKind: "sos",
        };
        createdGrants.push(grant);
        return grant;
      },
    );
    service.sendSosEmails.mockResolvedValue({
      emailed: 1,
      attempted: 2,
      configured: true,
      withoutEmail: ["Rahul Mehta"],
    });
    publisher.publishPointToGrants.mockImplementation(
      async ({
        grants,
      }: {
        grants: Array<{ id: string; recipientUserId: string }>;
      }) => ({
        published: grants.map((grant) => ({
          grantId: grant.id,
          recipientUserId: grant.recipientUserId,
          precision: "precise",
          capturedAt: "",
          recipientAlerted: grant.recipientUserId === "user-2",
        })),
        failures: [],
        precision: "precise",
        capturedAt: "",
      }),
    );
  });

  it("shows an honest empty state and no Send when there are no emergency contacts", async () => {
    service.getState.mockResolvedValue(stateWith({ smsContactUserIds: [] }));
    render(<SaveMySoul />);
    expect(
      await screen.findByText("No emergency contacts yet"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("sos-send")).toBeDisabled();
    expect(document.body.textContent).not.toMatch(/\bSent to\b/);
    expect(document.body.textContent).not.toMatch(/: alerted/);
    expect(screen.queryByTestId("sos-delivery")).toBeNull();
  });

  it("renders the real contacts with separate phone and key badges, never ids", async () => {
    render(<SaveMySoul />);
    const rows = await screen.findAllByTestId("sos-contact");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent("Priya Nair");
    expect(rows[0]).toHaveTextContent("Phone verified");
    expect(rows[0]).toHaveTextContent("Has key");
    expect(rows[2]).toHaveTextContent("Sam Lee");
    expect(rows[2]).toHaveTextContent("Phone not verified");
    expect(rows[2]).toHaveTextContent("No key yet");
    expect(document.body.textContent).not.toContain("user-2");
    expect(
      screen.getByText(/always sends your precise position/),
    ).toBeInTheDocument();
    expect(screen.getByTestId("sos-send")).toHaveTextContent(
      "Send alert to 2 contacts",
    );
  });

  it("sends through runSosPanic, forces precise, and reports delivery per contact from real results", async () => {
    render(<SaveMySoul />);
    await screen.findAllByTestId("sos-contact");
    expect(screen.queryByTestId("sos-delivery")).toBeNull();

    fireEvent.click(screen.getByTestId("sos-send"));
    await waitFor(() => expect(service.createGrant).toHaveBeenCalledTimes(2));
    expect(service.createGrant).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientUserId: "user-2",
        shareKind: "sos",
        durationHours: 8,
      }),
    );
    expect(service.createGrant).not.toHaveBeenCalledWith(
      expect.objectContaining({ recipientUserId: "user-4" }),
    );
    await waitFor(() =>
      expect(publisher.publishPointToGrants).toHaveBeenCalledTimes(2),
    );
    for (const call of publisher.publishPointToGrants.mock.calls) {
      const params = call[0] as { precision: string; sos?: boolean };
      expect(params.precision).toBe("precise");
      expect(params.sos).toBe(true);
    }

    const delivery = await screen.findByTestId("sos-delivery");
    expect(delivery).toHaveTextContent("Priya Nair: alerted");
    expect(delivery).toHaveTextContent(
      "Rahul Mehta: not alerted (notifications off)",
    );
    expect(delivery).toHaveTextContent("Emailed 1.");
    expect(delivery).toHaveTextContent("No mail on file for Rahul Mehta.");
    expect(delivery).toHaveTextContent("Skipped Sam Lee — not ready.");
    expect(service.sendSosEmails).toHaveBeenCalledWith(
      expect.objectContaining({ grantIds: ["grant-1", "grant-2"] }),
    );
    expect(screen.getByTestId("sos-active")).toBeInTheDocument();
  });

  it("never sends when the device cannot produce a position", async () => {
    service.captureCurrentPosition.mockRejectedValue(new Error("no fix"));
    render(<SaveMySoul />);
    await screen.findAllByTestId("sos-contact");
    fireEvent.click(screen.getByTestId("sos-send"));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Couldn't get your location — alert not sent. Check location permission.",
      ),
    );
    expect(service.createGrant).not.toHaveBeenCalled();
    expect(screen.queryByTestId("sos-delivery")).toBeNull();
  });

  it("says Confirm on the card while the voice trigger waits, and disables its own Send", async () => {
    render(<SaveMySoul />);
    await screen.findAllByTestId("sos-contact");
    act(() => {
      dispatchServerFrame({
        type: "pending_action",
        pending_action_id: "pa-sos",
        tool: "trigger_save_my_soul",
        gateway_action_id: "location.trigger_sos",
        tier: "tap",
        summary: "Send a Save My Soul alert to Priya Nair and Rahul Mehta",
        args: {},
        status: "pending",
        shown_at: null,
        expires_at: null,
        result: null,
        risk_level: "high",
        requires_tap: true,
        entities: [],
      });
    });
    expect(screen.getByTestId("sos-voice-pending")).toHaveTextContent(
      "Confirm on the card to send",
    );
    expect(screen.getByTestId("sos-send")).toBeDisabled();
    expect(document.body.textContent).not.toMatch(/\bSent to\b/);
  });

  it("treats sos_grants_created as armed, and reports sent only from the server's delivery verification", async () => {
    render(<SaveMySoul />);
    await screen.findAllByTestId("sos-contact");

    act(() => {
      useVoiceSessionStore
        .getState()
        .emitPendingResolved("pa-sos", "executed", {
          status: "sos_grants_created",
          grant_ids: ["grant-a", "grant-b"],
          armed: [
            {
              grant_id: "grant-a",
              user_id: "user-2",
              display_name: "Priya Nair",
            },
            {
              grant_id: "grant-b",
              user_id: "user-3",
              display_name: "Rahul Mehta",
            },
          ],
          client_step: {
            kind: "publish_location_envelopes",
            grant_ids: ["grant-a", "grant-b"],
            purpose: "sos",
          },
        });
    });
    const armed = screen.getByTestId("sos-voice-state");
    expect(armed).toHaveAttribute("data-phase", "armed");
    expect(armed).toHaveTextContent("Armed for Priya Nair and Rahul Mehta");
    expect(armed).toHaveTextContent("Not sent yet");
    expect(armed).not.toHaveTextContent("Sent to");

    act(() => {
      useVoiceSessionStore
        .getState()
        .emitToolResult("report_save_my_soul_delivery", {
          status: "sos_partial",
          delivered: ["Priya Nair"],
          not_alerted: ["Rahul Mehta"],
          delivered_grant_ids: ["grant-a"],
          not_alerted_grant_ids: ["grant-b"],
        });
    });
    const reported = screen.getByTestId("sos-voice-state");
    expect(reported).toHaveAttribute("data-phase", "reported");
    expect(reported).toHaveTextContent("Sent to Priya Nair");
    expect(reported).toHaveTextContent("Not alerted: Rahul Mehta.");
  });

  it("renders sos_unverified (and any unknown report) as unconfirmed, never as Not sent or Sent", async () => {
    render(<SaveMySoul />);
    await screen.findAllByTestId("sos-contact");
    act(() => {
      useVoiceSessionStore
        .getState()
        .emitPendingResolved("pa-sos", "executed", {
          status: "sos_grants_created",
          grant_ids: ["grant-a"],
          armed: [
            { grant_id: "grant-a", user_id: "user-2", display_name: "Priya Nair" },
          ],
        });
    });
    act(() => {
      useVoiceSessionStore
        .getState()
        .emitToolResult("report_save_my_soul_delivery", {
          status: "sos_unverified",
          reason_code: "verification_unavailable",
          delivered: [],
          not_alerted: [],
          expected_grant_ids: ["grant-a"],
          alert_active: true,
        });
    });
    const reported = screen.getByTestId("sos-voice-state");
    expect(reported).toHaveAttribute("data-phase", "reported");
    const headline = screen.getByTestId("sos-voice-report-headline");
    expect(headline).toHaveTextContent("Couldn't confirm delivery");
    expect(headline).toHaveAttribute("data-report-status", "sos_unverified");
    expect(reported).not.toHaveTextContent("Not sent");
    expect(reported).not.toHaveTextContent(/\bSent\b/);
    expect(reported).not.toHaveTextContent("Nobody received");
    expect(reported).toHaveTextContent("not a verdict");

    // A report status this build does not know is not a verdict either.
    act(() => {
      useVoiceSessionStore
        .getState()
        .emitToolResult("report_save_my_soul_delivery", {
          status: "sos_report_v2_unknown",
        });
    });
    const unknown = screen.getByTestId("sos-voice-report-headline");
    expect(unknown).toHaveTextContent("Couldn't confirm delivery");
    expect(unknown).toHaveAttribute("data-report-status", "unknown");
    expect(screen.getByTestId("sos-voice-state")).not.toHaveTextContent(
      "Not sent",
    );

    // The verified verdict still reads as one.
    act(() => {
      useVoiceSessionStore
        .getState()
        .emitToolResult("report_save_my_soul_delivery", {
          status: "sos_not_sent",
          delivered: [],
          not_alerted: ["Priya Nair"],
        });
    });
    expect(screen.getByTestId("sos-voice-report-headline")).toHaveTextContent(
      "Not sent",
    );
    expect(screen.getByTestId("sos-voice-state")).not.toHaveTextContent(
      "not a verdict",
    );
  });

  it("persists a voice-armed alert owner-scoped and shows only this owner's record", async () => {
    // Another account's record on a shared device is never this person's alert.
    saveSosIncident({
      grantIds: ["grant-other"],
      startedAt: "2026-09-15T09:00:00.000Z",
      ownerUserId: "user-9",
    });
    render(<SaveMySoul />);
    await screen.findAllByTestId("sos-contact");
    expect(screen.queryByTestId("sos-active")).toBeNull();

    act(() => {
      useVoiceSessionStore
        .getState()
        .emitPendingResolved("pa-sos", "executed", {
          status: "sos_grants_created",
          grant_ids: ["grant-a"],
          armed: [
            { grant_id: "grant-a", user_id: "user-2", display_name: "Priya Nair" },
          ],
        });
    });
    expect(screen.getByTestId("sos-active")).toBeInTheDocument();
    const stored = loadSosIncident("user-1");
    expect(stored?.grantIds).toEqual(["grant-a"]);
    expect(stored?.ownerUserId).toBe("user-1");
    expect(loadSosIncident("user-9")).toBeNull();
  });

  it("clears the active state when the server says sos_stopped", async () => {
    render(<SaveMySoul />);
    await screen.findAllByTestId("sos-contact");
    act(() => {
      useVoiceSessionStore
        .getState()
        .emitPendingResolved("pa-sos", "executed", {
          status: "sos_grants_created",
          grant_ids: ["grant-a"],
          armed: [
            {
              grant_id: "grant-a",
              user_id: "user-2",
              display_name: "Priya Nair",
            },
          ],
        });
    });
    expect(screen.getByTestId("sos-active")).toBeInTheDocument();
    act(() => {
      useVoiceSessionStore
        .getState()
        .emitPendingResolved("pa-stop", "executed", {
          status: "sos_stopped",
          stopped_count: 1,
          ui_refresh: ["location_sos", "location_home"],
        });
    });
    await waitFor(() => expect(screen.queryByTestId("sos-active")).toBeNull());
    expect(screen.queryByTestId("sos-voice-state")).toBeNull();
  });

  const sosGrant = (id: string, shareKind = "sos") => ({
    id,
    recipientUserId: "user-2",
    status: "active",
    shareKind,
  });
  const ORDINARY = sosGrant("grant-ordinary", "share");
  const STOPPED = "SMS alert stopped. Your live location is no longer shared.";
  const UNCONFIRMED = "1 Save My Soul share could not be confirmed stopped. Try again.";

  function recordIncident(...grantIds: string[]) {
    saveSosIncident({
      grantIds,
      startedAt: new Date().toISOString(),
      ownerUserId: "user-1",
    });
  }

  async function renderAndStop() {
    const view = render(<SaveMySoul />);
    fireEvent.click(await screen.findByTestId("sos-stop"));
    return view;
  }

  function switchAccount(view: ReturnType<typeof render>, userId: string) {
    auth.userId = userId;
    auth.vaultOwnerToken = `token-${userId}`;
    view.rerender(<SaveMySoul />);
  }

  it.each([
    {
      name: "a share only the server knows about",
      recorded: [],
      live: [sosGrant("grant-server")],
      revoked: ["grant-server"],
      after: [],
      toasted: ["success", STOPPED],
      left: [],
    },
    {
      name: "an SOS share while an ordinary share stays live",
      recorded: ["grant-b"],
      live: [sosGrant("grant-b"), ORDINARY],
      revoked: ["grant-b"],
      after: [ORDINARY],
      toasted: ["success", STOPPED],
      left: [],
    },
    {
      name: "a share the server did not name but no longer lists",
      recorded: ["grant-a", "grant-b"],
      live: [],
      revoked: ["grant-a"],
      after: [],
      cached: true,
      toasted: ["success", STOPPED],
      left: [],
    },
    {
      name: "one of two shares, keeping the one still live",
      recorded: ["grant-a", "grant-b"],
      live: [sosGrant("grant-a"), sosGrant("grant-b"), ORDINARY],
      revoked: ["grant-a"],
      after: [sosGrant("grant-b"), ORDINARY],
      cached: true,
      toasted: ["warning", UNCONFIRMED],
      left: ["grant-b"],
    },
    {
      name: "nothing it can confirm when the state read fails",
      recorded: ["grant-b"],
      live: [sosGrant("grant-b")],
      revoked: [],
      after: null,
      toasted: ["warning", UNCONFIRMED],
      left: ["grant-b"],
    },
    {
      name: "nothing when the request fails",
      recorded: ["grant-live"],
      live: [sosGrant("grant-live")],
      revoked: null,
      after: [sosGrant("grant-live")],
      toasted: ["error", "Network error"],
      left: ["grant-live"],
    },
  ])("emergency stop ends $name", async ({ recorded, live, revoked, after, cached, toasted, left }) => {
    if (recorded.length) recordIncident(...recorded);
    service.getState.mockResolvedValueOnce(stateWith({ ownerGrants: live }));
    if (after) service.getState.mockResolvedValue(stateWith({ ownerGrants: after }));
    else service.getState.mockRejectedValue(new Error("Offline"));
    if (revoked) service.stopEmergencySos.mockResolvedValueOnce({ revokedGrantIds: revoked });
    else service.stopEmergencySos.mockRejectedValueOnce(new Error("Network error"));

    render(<SaveMySoul />);
    const stop = await screen.findByTestId("sos-stop");
    expect(loadSosIncident("user-1")?.grantIds ?? []).toEqual(recorded);
    fireEvent.click(stop);

    await waitFor(() =>
      expect(
        (["success", "warning", "error"] as const).flatMap((kind) =>
          toast[kind].mock.calls.map(([message]) => [kind, message]),
        ),
      ).toEqual([toasted]),
    );
    expect(service.stopEmergencySos).toHaveBeenCalledExactlyOnceWith("owner-token");
    expect(service.revokeGrant).not.toHaveBeenCalled();
    expect(loadSosIncident("user-1")?.grantIds ?? []).toEqual(left);
    expect(resource.write.mock.calls).toEqual(
      cached ? [["user-1", expect.objectContaining({ ownerGrants: after })]] : [],
    );
  });

  it("preserves a newer alert in storage when a late emergency-stop response finishes", async () => {
    recordIncident("grant-alice");
    const stopping = Promise.withResolvers<{ revokedGrantIds: string[] }>();
    service.getState.mockResolvedValueOnce(stateWith({ ownerGrants: [sosGrant("grant-alice")] }));
    service.getState.mockResolvedValue(stateWith({ ownerGrants: [sosGrant("grant-bob")] }));
    service.stopEmergencySos.mockReturnValueOnce(stopping.promise);

    await renderAndStop();
    recordIncident("grant-alice", "grant-bob");
    stopping.resolve({ revokedGrantIds: ["grant-alice"] });

    await waitFor(() =>
      expect(loadSosIncident("user-1")?.grantIds).toEqual(["grant-bob"]),
    );
    expect(screen.getByTestId("sos-stop")).toBeInTheDocument();
    expect(toast.success.mock.calls).toEqual([
      ["Stopped selected Save My Soul shares. Another emergency alert is still active."],
    ]);
  });

  it("drops a stop result that lands after an A to B to A account switch", async () => {
    recordIncident("grant-1", "grant-2");
    const stopping = Promise.withResolvers<{ revokedGrantIds: string[] }>();
    service.stopEmergencySos.mockReturnValueOnce(stopping.promise);
    const view = await renderAndStop();

    switchAccount(view, "user-2");
    switchAccount(view, "user-1");
    await act(async () => stopping.resolve({ revokedGrantIds: ["grant-1", "grant-2"] }));

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  const BOB = { ...PRIYA, userId: "bob-contact", displayName: "Bob Contact" };
  const contactsState = (...people: Array<typeof PRIYA>) =>
    stateWith({ recipients: people, smsContactUserIds: people.map((person) => person.userId) });

  it("ignores late state refreshes after switching accounts", async () => {
    const accountA = Promise.withResolvers<ReturnType<typeof stateWith>>();
    const accountB = Promise.withResolvers<ReturnType<typeof stateWith>>();
    service.getState
      .mockReturnValueOnce(accountA.promise)
      .mockReturnValueOnce(accountB.promise);

    const view = render(<SaveMySoul />);
    await waitFor(() => expect(service.getState).toHaveBeenCalledTimes(1));
    switchAccount(view, "user-2");
    await waitFor(() => expect(service.getState).toHaveBeenCalledTimes(2));

    await act(async () => accountB.resolve(contactsState(BOB)));
    expect(await screen.findByText("Bob Contact")).toBeInTheDocument();
    await act(async () => accountA.resolve(contactsState(RAHUL)));
    expect(screen.getByText("Bob Contact")).toBeInTheDocument();
    expect(screen.queryByText("Rahul Mehta")).not.toBeInTheDocument();
  });

  it("drops pending send results, contacts, and toasts after an account switch", async () => {
    const mail = Promise.withResolvers<{ emailed: number; withoutEmail: string[] }>();
    service.getState
      .mockResolvedValueOnce(contactsState(PRIYA, RAHUL))
      .mockResolvedValue(contactsState(BOB));
    service.sendSosEmails.mockReturnValueOnce(mail.promise);

    const view = render(<SaveMySoul />);
    fireEvent.click(await screen.findByTestId("sos-send"));
    await waitFor(() => expect(service.sendSosEmails).toHaveBeenCalled());
    switchAccount(view, "user-2");
    expect(await screen.findByText("Bob Contact")).toBeInTheDocument();
    await act(async () => mail.resolve({ emailed: 2, withoutEmail: [] }));

    expect(screen.getByText("Bob Contact")).toBeInTheDocument();
    expect(screen.queryByText("Priya Nair")).not.toBeInTheDocument();
    expect(screen.queryByText("Rahul Mehta")).not.toBeInTheDocument();
    expect(screen.queryByTestId("sos-delivery")).not.toBeInTheDocument();
    expect(screen.queryByTestId("sos-stop")).not.toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("cancels a pending send if the user switches away and back before capture resolves", async () => {
    const capture = Promise.withResolvers<object>();
    const point = await service.captureCurrentPosition();
    service.captureCurrentPosition.mockReset().mockReturnValueOnce(capture.promise);

    const view = render(<SaveMySoul />);
    fireEvent.click(await screen.findByTestId("sos-send"));
    await waitFor(() => expect(service.captureCurrentPosition).toHaveBeenCalled());
    switchAccount(view, "user-2");
    switchAccount(view, "user-1");
    await act(async () => capture.resolve(point));

    expect(service.createGrant).not.toHaveBeenCalled();
    expect(service.sendSosEmails).not.toHaveBeenCalled();
    expect(screen.queryByTestId("sos-delivery")).not.toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("keeps the Location header contract", () => {
    expect(SOURCE).toContain('eyebrow="Location"');
    expect(SOURCE).toContain('title="SMS"');
    expect(SOURCE).not.toContain("fixed inset-0");
    expect(SOURCE).not.toMatch(/\bz-\[\d+\]/);
    expect(SOURCE).not.toContain("100dvh");
    expect(SOURCE).not.toContain("<h1");
    expect(SOURCE).not.toContain("ChevronLeft");
    expect(SOURCE).not.toContain("onBack=");
    expect(SOURCE).not.toContain("text-white");
    expect(SOURCE).not.toContain("bg-black");
    expect(SOURCE).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});
