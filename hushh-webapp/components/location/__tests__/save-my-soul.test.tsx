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
vi.mock("@/lib/morphy-ux/morphy", () => ({ morphyToast: toast }));
vi.mock("@/lib/kai/actions/voice-surface-metadata", () => ({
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

  it("stops SOS via the server-side emergency-stop endpoint even without localStorage incident state", async () => {
    service.getState.mockResolvedValue(
      stateWith({
        ownerGrants: [
          {
            id: "grant-server-only",
            ownerUserId: "user-1",
            recipientUserId: "user-2",
            recipientKeyId: "key-2",
            status: "active",
            consentScope: "location",
            capabilityScopes: [],
            durationHours: 8,
            shareKind: "sos",
            reason: "sos_panic",
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          },
        ],
      }),
    );
    service.stopEmergencySos.mockResolvedValueOnce({
      status: "sos_stopped",
      revokedCount: 1,
      revokedGrantIds: ["grant-server-only"],
      notifiedRecipients: 1,
    });

    render(<SaveMySoul />);
    const stopBtn = await screen.findByTestId("sos-stop");
    expect(loadSosIncident("user-1")).toBeNull();

    fireEvent.click(stopBtn);
    await waitFor(() =>
      expect(service.stopEmergencySos).toHaveBeenCalledWith("owner-token"),
    );
    expect(service.revokeGrant).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith("Save My Soul stopped.");
  });

  it("keeps the stored incident intact if server-side emergency-stop fails", async () => {
    saveSosIncident({
      grantIds: ["grant-live"],
      startedAt: new Date().toISOString(),
      ownerUserId: "user-1",
    });
    service.getState.mockResolvedValue(
      stateWith({
        ownerGrants: [
          {
            id: "grant-live",
            ownerUserId: "user-1",
            recipientUserId: "user-2",
            recipientKeyId: "key-2",
            status: "active",
            consentScope: "location",
            capabilityScopes: [],
            durationHours: 8,
            shareKind: "sos",
            reason: "sos_panic",
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          },
        ],
      }),
    );
    service.stopEmergencySos.mockRejectedValueOnce(new Error("Network error"));

    render(<SaveMySoul />);
    const stopBtn = await screen.findByTestId("sos-stop");
    fireEvent.click(stopBtn);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Network error"));
    expect(loadSosIncident("user-1")?.grantIds).toEqual(["grant-live"]);
  });

  it("preserves a newer alert in storage when a late emergency-stop response finishes", async () => {
    saveSosIncident({
      grantIds: ["grant-alice"],
      startedAt: new Date().toISOString(),
      ownerUserId: "user-1",
    });
    const aliceGrant = {
      id: "grant-alice",
      ownerUserId: "user-1",
      recipientUserId: "user-2",
      recipientKeyId: "key-2",
      status: "active" as const,
      consentScope: "location",
      capabilityScopes: [],
      durationHours: 8,
      shareKind: "sos",
      reason: "sos_panic",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };
    const bobGrant = { ...aliceGrant, id: "grant-bob", recipientUserId: "user-3" };
    let finishStop!: (value: {
      status: string;
      revokedCount: number;
      revokedGrantIds: string[];
      notifiedRecipients: number;
    }) => void;
    service.getState.mockResolvedValueOnce(stateWith({ ownerGrants: [aliceGrant] }));
    service.getState.mockResolvedValue(stateWith({ ownerGrants: [bobGrant] }));
    service.stopEmergencySos.mockReturnValueOnce(
      new Promise((resolve) => {
        finishStop = resolve;
      }),
    );

    render(<SaveMySoul />);
    fireEvent.click(await screen.findByTestId("sos-stop"));
    // A newer alert arrives while the stop response is still in flight.
    saveSosIncident({
      grantIds: ["grant-alice", "grant-bob"],
      startedAt: new Date(Date.now() + 5_000).toISOString(),
      ownerUserId: "user-1",
    });
    finishStop({
      status: "sos_stopped",
      revokedCount: 1,
      revokedGrantIds: ["grant-alice"],
      notifiedRecipients: 1,
    });

    await waitFor(() =>
      expect(loadSosIncident("user-1")?.grantIds).toEqual(["grant-bob"]),
    );
    expect(screen.getByTestId("sos-stop")).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith(
      "Stopped selected Save My Soul shares. Another emergency alert is still active.",
    );
    expect(toast.success).not.toHaveBeenCalledWith(
      expect.stringContaining("no longer shared"),
    );
  });

  it("handles zero-match, partial-stop refresh reconciliation, refresh failures, and active ordinary shares", async () => {
    const sosGrantA = {
      id: "grant-a",
      ownerUserId: "user-1",
      recipientUserId: "user-2",
      recipientKeyId: "key-2",
      status: "active" as const,
      consentScope: "location",
      capabilityScopes: [],
      durationHours: 8,
      shareKind: "sos",
      reason: "sos_panic",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };
    const sosGrantB = { ...sosGrantA, id: "grant-b", recipientUserId: "user-3" };
    const ordinaryGrant = {
      ...sosGrantA,
      id: "grant-ordinary",
      shareKind: "share",
      reason: "owner_approved",
    };

    // 1. Partial server return where grant-b is still active after refresh -> stays unresolved.
    saveSosIncident({
      grantIds: ["grant-a", "grant-b"],
      startedAt: new Date().toISOString(),
      ownerUserId: "user-1",
    });
    service.getState.mockResolvedValueOnce(
      stateWith({ ownerGrants: [sosGrantA, sosGrantB, ordinaryGrant] }),
    );
    service.getState.mockResolvedValueOnce(
      stateWith({ ownerGrants: [sosGrantB, ordinaryGrant] }),
    );
    service.stopEmergencySos.mockResolvedValueOnce({
      status: "sos_stopped",
      revokedCount: 1,
      revokedGrantIds: ["grant-a"],
      notifiedRecipients: 1,
    });

    const first = render(<SaveMySoul />);
    fireEvent.click(await screen.findByTestId("sos-stop"));
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith(
        "1 Save My Soul share could not be confirmed stopped. Try again.",
      ),
    );
    expect(loadSosIncident("user-1")?.grantIds).toEqual(["grant-b"]);
    expect(resource.write).toHaveBeenCalledWith(
      "user-1",
      expect.objectContaining({ ownerGrants: [sosGrantB, ordinaryGrant] }),
    );
    first.unmount();

    // 2. Zero matches when refresh fails -> keeps unmatched id pending without claiming stop.
    vi.clearAllMocks();
    saveSosIncident({
      grantIds: ["grant-b"],
      startedAt: new Date().toISOString(),
      ownerUserId: "user-1",
    });
    service.getState.mockResolvedValueOnce(stateWith({ ownerGrants: [sosGrantB] }));
    service.getState.mockRejectedValueOnce(new Error("Offline"));
    service.stopEmergencySos.mockResolvedValueOnce({
      status: "sos_stopped",
      revokedCount: 0,
      revokedGrantIds: [],
      notifiedRecipients: 0,
    });
    const second = render(<SaveMySoul />);
    fireEvent.click(await screen.findByTestId("sos-stop"));
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith(
        "1 Save My Soul share could not be confirmed stopped. Try again.",
      ),
    );
    expect(loadSosIncident("user-1")?.grantIds).toEqual(["grant-b"]);
    second.unmount();

    // 3. Confirmed stop while an ordinary share stays active -> honest copy, zero matches -> honest empty copy.
    vi.clearAllMocks();
    saveSosIncident({
      grantIds: ["grant-b"],
      startedAt: new Date().toISOString(),
      ownerUserId: "user-1",
    });
    service.getState.mockResolvedValueOnce(
      stateWith({ ownerGrants: [sosGrantB, ordinaryGrant] }),
    );
    service.getState.mockResolvedValue(stateWith({ ownerGrants: [ordinaryGrant] }));
    service.stopEmergencySos.mockResolvedValueOnce({
      status: "sos_stopped",
      revokedCount: 1,
      revokedGrantIds: ["grant-b"],
      notifiedRecipients: 1,
    });
    const third = render(<SaveMySoul />);
    fireEvent.click(await screen.findByTestId("sos-stop"));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Save My Soul stopped."));
    expect(loadSosIncident("user-1")).toBeNull();
    third.unmount();
  });

  it("ignores late state refreshes after switching accounts", async () => {
    let resolveAccountA!: (value: ReturnType<typeof stateWith>) => void;
    let resolveAccountB!: (value: ReturnType<typeof stateWith>) => void;
    service.getState
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAccountA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAccountB = resolve;
          }),
      );

    const view = render(<SaveMySoul />);
    await waitFor(() => expect(resolveAccountA).toBeTypeOf("function"));

    auth.userId = "user-2";
    auth.vaultOwnerToken = "owner-token-2";
    view.rerender(<SaveMySoul />);
    await waitFor(() => expect(resolveAccountB).toBeTypeOf("function"));

    const bobContact = {
      ...PRIYA,
      userId: "bob-contact",
      displayName: "Bob Contact",
    };
    await act(async () => {
      resolveAccountB(
        stateWith({
          recipients: [bobContact],
          smsContactUserIds: ["bob-contact"],
        }),
      );
    });
    expect(await screen.findByText("Bob Contact")).toBeInTheDocument();

    // Late Account A response must not overwrite Account B's rendered contacts.
    await act(async () => {
      resolveAccountA(
        stateWith({
          recipients: [RAHUL],
          smsContactUserIds: [RAHUL.userId],
        }),
      );
    });
    expect(screen.getByText("Bob Contact")).toBeInTheDocument();
    expect(screen.queryByText("Rahul Mehta")).not.toBeInTheDocument();

    view.unmount();
  });

  it("drops pending send results, contacts, and toasts after an account switch", async () => {
    let resolveEmail!: (value: {
      emailed: number;
      withoutEmail: string[];
      skippedNotReady: string[];
    }) => void;
    const bobContact = {
      ...PRIYA,
      userId: "bob-contact",
      displayName: "Bob Contact",
    };
    service.getState
      .mockResolvedValueOnce(
        stateWith({
          recipients: [PRIYA, RAHUL],
          smsContactUserIds: [PRIYA.userId, RAHUL.userId],
        }),
      )
      .mockResolvedValue(
        stateWith({
          recipients: [bobContact],
          smsContactUserIds: [bobContact.userId],
        }),
      );
    service.sendSosEmails.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveEmail = resolve;
        }),
    );

    const view = render(<SaveMySoul />);
    const sendButton = await screen.findByTestId("sos-send");
    fireEvent.click(sendButton);
    await waitFor(() => expect(resolveEmail).toBeTypeOf("function"));

    // Switch to Account B while Account A's SOS send is still finishing.
    auth.userId = "user-2";
    auth.vaultOwnerToken = "owner-token-2";
    view.rerender(<SaveMySoul />);
    expect(await screen.findByText("Bob Contact")).toBeInTheDocument();

    await act(async () => {
      resolveEmail({ emailed: 2, withoutEmail: [], skippedNotReady: [] });
    });

    expect(screen.getByText("Bob Contact")).toBeInTheDocument();
    expect(screen.queryByText("Priya Nair")).not.toBeInTheDocument();
    expect(screen.queryByText("Rahul Mehta")).not.toBeInTheDocument();
    expect(screen.queryByTestId("sos-delivery")).not.toBeInTheDocument();
    expect(screen.queryByTestId("sos-stop")).not.toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();

    view.unmount();
  });

  it("cancels a pending send if the user switches away and back before capture resolves", async () => {
    let resolvePoint!: (value: {
      latitude: number;
      longitude: number;
      accuracyM: number;
      capturedAt: string;
      sourcePlatform: "web";
    }) => void;
    service.captureCurrentPosition.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePoint = resolve;
        }),
    );

    const view = render(<SaveMySoul />);
    fireEvent.click(await screen.findByTestId("sos-send"));
    await waitFor(() => expect(resolvePoint).toBeTypeOf("function"));

    // Switch A -> B -> A before location capture completes.
    auth.userId = "user-2";
    auth.vaultOwnerToken = "owner-token-2";
    view.rerender(<SaveMySoul />);

    auth.userId = "user-1";
    auth.vaultOwnerToken = "owner-token";
    view.rerender(<SaveMySoul />);

    await act(async () => {
      resolvePoint({
        latitude: 12.97194,
        longitude: 77.59456,
        accuracyM: 8,
        capturedAt: new Date().toISOString(),
        sourcePlatform: "web",
      });
    });

    expect(service.createGrant).not.toHaveBeenCalled();
    expect(service.sendSosEmails).not.toHaveBeenCalled();
    expect(screen.queryByTestId("sos-delivery")).not.toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();

    view.unmount();
  });

  it("keeps the Location header contract", () => {
    expect(SOURCE).toContain('eyebrow="Location"');
    expect(SOURCE).toContain('title="Save My Soul"');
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
