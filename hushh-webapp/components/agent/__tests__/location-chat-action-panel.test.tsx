import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { MouseEvent, ReactNode } from "react";
import { expect, test, vi } from "vitest";
import { executeMainLocationPlan, expandMainLocationTarget, inspectMainLocationPlan, prepareMainLocationPlan, resolveMainLocationChoices, restoreMainLocationPlans } from "@/lib/agent/main-chat-location";
import { getLocationAccountSettings, LocationAccountSettingsResource, pauseLocationUpdates, resumeLocationUpdates, updateLocationAccountSettings } from "@/lib/location/account-settings";
import { LOCATION_SHARING_CONSENT_VERSION } from "@/lib/location/setup-progress";
import { parseMainLocationProposal } from "@/lib/agent/main-chat-location-contract";
import { directLocationShareTerms, locationPlanGroups, locationPlanSentence, locationReviewText, type LocationConversationReply } from "@/lib/agent/main-chat-location-conversation";
import { loadChatSosReview, sendChatSos } from "@/lib/one-location/chat-sos";
import { OneLocationService } from "@/lib/one-location/service";
import { forgetOneLocationControlPreference, readOneLocationControlState, updateOneLocationControlState } from "@/lib/one-location/location-control-state";
import { ApiError, apiJson } from "@/lib/services/api-client";
import { settleMainLocationBatch } from "@/lib/agent/main-chat-location-batch";
import type { OneLocationGrant } from "@/lib/one-location/types";
import { LocationChatActionPanel } from "../location-chat-action-panel";

const location = vi.hoisted(() => ({
  expiry: "2090-01-01T11:00:00.000Z",
  change: null as null | ((detail: { userId: string }) => void),
  trusted: true,
  stateLoads: 0,
  receivedGrants: [] as OneLocationGrant[],
}));

vi.mock("@/lib/services/api-client", async (original) => ({
  ...await original<typeof import("@/lib/services/api-client")>(), apiJson: vi.fn(),
}));

vi.mock("@/lib/agent/main-chat-location", () => ({
  inspectMainLocationPlan: vi.fn(),
  restoreMainLocationPlans: vi.fn(async () => [{
    planId: "plan-1", action: "share_live", status: "executed", personDisplayLabel: "Priya",
    receipt: { grantId: "grant-1" }, nextExpiresAt: "2090-01-01T11:00:00.000Z",
  }]),
  resolveMainLocationChoices: vi.fn(),
  prepareMainLocationPlan: vi.fn(),
  executeMainLocationPlan: vi.fn(),
  expandMainLocationTarget: vi.fn(async (_token, _owner, target) => [target]),
}));
vi.mock("@/lib/location/account-settings", () => ({
  getLocationAccountSettings: vi.fn(), updateLocationAccountSettings: vi.fn(),
  pauseLocationUpdates: vi.fn(), resumeLocationUpdates: vi.fn(),
  LocationAccountSettingsResource: { write: vi.fn(), peek: vi.fn(() => ({ status: "idle", settings: null, error: null })) },
}));
vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: { viewEnvelope: vi.fn(async () => ({})), getPermissionState: vi.fn(async () => ({ state: "granted" })),
    requestLocationPermission: vi.fn(),
    reverseGeocode: vi.fn(async () => ({ name: null, formattedAddress: null, countryCode: null })),
    getState: vi.fn(async () => ({ recipients: [], ownerGrants: [], receivedGrants: [], requests: [], referrals: [], publicInvites: [], publicInviteSubmissions: [], capabilityScopes: [] })),
    listRecipients: vi.fn(async () => []), removeSmsContact: vi.fn(), addSmsContact: vi.fn(),
    listCircles: vi.fn(async () => [{ id: "family", name: "Family" }]),
    listRecipientsPage: vi.fn(async () => ({ items: [], page: 1, hasMore: false })),
    revokeAllOwnerGrants: vi.fn(async () => ({ revokedCount: 2, revokedGrantIds: ["g1", "g2"], revokedLinkIds: [] })),
    startEmergencyOverride: vi.fn(async () => ({ status: "active", durationHours: 1, recipientCount: 1, grants: [] })),
    stopEmergencySos: vi.fn(async () => ({ status: "sos_stopped", revokedCount: 1, revokedGrantIds: ["sos-1"], notifiedRecipients: 1 })),
    testEmergencySos: vi.fn(async () => ({ status: "test_passed", dryRun: true, locationSent: false, contactsAlerted: false, recipientCount: 1, orderedContacts: ["Alka"], sharingEnabled: true, osPermissionReported: "granted", priorityConfigured: true, summary: "SOS test done: no location sent, contacts not alerted. 1 verified contact ready." })),
    revokePublicInvite: vi.fn(async () => ({ id: "pub-1", ownerUserId: "owner", status: "revoked" })),
    referRecipient: vi.fn(async () => ({ referral: { id: "ref-1" }, request: { id: "req-1" } })),
    createNamedCircle: vi.fn(async () => ({ id: "circle-new", name: "Pune Weekend", kind: "other", role: "owner", memberCount: 1, memberLimit: null })),
    addNamedCircleMembers: vi.fn(async () => ({ added: ["ankit"], invited: [], skipped: [], skippedReasons: {} })),
    updateNamedCircle: vi.fn(async () => ({ id: "family", name: "Core Team" })),
    createGeofence: vi.fn(), listGeofences: vi.fn(async () => ({ rules: [] })),
    getNearbyPresence: vi.fn(async () => ({ presence: null, attendees: [] })),
    nearbyPlaces: vi.fn(async () => [{ placeId: "place-airport", name: "Pune Airport", text: "Pune Airport", address: "Lohegaon, Pune", distanceMeters: 40 }]),
    checkInNearby: vi.fn(async () => ({ active: true })),
    captureCurrentPosition: vi.fn(async () => ({ latitude: 1, longitude: 1, capturedAt: new Date().toISOString(), sourcePlatform: "web" })) },
}));
vi.mock("@/lib/one-location/chat-sos", () => ({
  loadChatSosReview: vi.fn(), sendChatSos: vi.fn(), stopChatSos: vi.fn(), loadChatSosActiveReview: vi.fn(),
}));
vi.mock("@/components/one-location/redesign/sos-panel", () => ({
  SosPanel: ({ onTrigger, sendBlocked, active }: { onTrigger: () => void; sendBlocked: boolean; active: boolean }) => active
    ? <p>Active alert controls</p> : <button disabled={sendBlocked} onClick={onTrigger}>Send reviewed SOS</button>,
}));
vi.mock("@/components/one-location/redesign/sms-contacts-flow", () => ({ SmsContactsFlow: () => null }));
vi.mock("@/components/agent/location-chat-action/location-chat-workspace", () => ({
  LocationChatWorkspace: ({ mode }: { mode: string }) => <p>Inline workspace {mode}</p>,
}));
vi.mock("@/components/location/setup/location-setup-flow", () => ({
  LocationSetupFlow: ({ onSetupSkip }: { onSetupSkip: () => void }) => <section aria-label="Inline Location setup">
    <button onClick={onSetupSkip}>Cancel setup</button>
  </section>,
}));
vi.mock("@/lib/one-location/one-location-state-resource", () => ({
  OneLocationStateResource: { invalidate: vi.fn(), load: vi.fn(async () => {
    location.stateLoads += 1;
    return { ownerGrants: [{ id: "grant-1", ownerUserId: "owner", recipientUserId: "priya", status: "active", expiresAt: location.expiry }], receivedGrants: location.receivedGrants, requests: [] };
  }) },
}));
vi.mock("@/lib/one-location/one-location-state-events", () => ({
  dispatchOneLocationStateChanged: vi.fn(),
  subscribeToOneLocationStateChanges: vi.fn((callback) => { location.change = callback; return () => { location.change = null; }; }),
}));
vi.mock("@/components/one-location/live-map", () => ({ LiveMap: () => null }));
vi.mock("@/components/agent/location-chat-action/location-chat-action-card", () => ({
  LocationChatActionCard: ({ model, onRecover, onConfirm, onDismiss, map }: { model: { title: string; endAt?: string; status?: string; confirmLabel?: string; description?: string; facts?: { label: string; value: string }[]; actions?: { id: string; label: string }[] };
    onDismiss?: (event: MouseEvent<HTMLButtonElement>) => void;
    onConfirm?: (input: object, event: MouseEvent<HTMLButtonElement>) => void;
    onRecover?: (action: string, event: MouseEvent<HTMLButtonElement>) => void; map?: ReactNode }) =>
    <div data-testid="location-card">
      <span>{model.title}</span>{model.status}<time dateTime={model.endAt}>{model.endAt}</time>{map}
      {model.description && <p>{model.description}</p>}
      {model.confirmLabel && <button onClick={(event) => onConfirm?.({}, { currentTarget: event.currentTarget, nativeEvent: { isTrusted: location.trusted } } as MouseEvent<HTMLButtonElement>)}>{model.confirmLabel}</button>}
      {model.confirmLabel && onDismiss && <button onClick={(event) => onDismiss({ currentTarget: event.currentTarget, nativeEvent: { isTrusted: location.trusted } } as MouseEvent<HTMLButtonElement>)}>Not now</button>}
      {model.facts?.map((item) => <p key={item.label}>{item.label} {item.value}</p>)}
      {model.actions?.map((action) => <button key={action.id} onClick={(event) => onRecover?.(action.id, {
        currentTarget: event.currentTarget, nativeEvent: { isTrusted: location.trusted },
      } as MouseEvent<HTMLButtonElement>)}>{action.label}</button>)}
    </div>,
}));

/** A typed yes must change nothing here: it only names the button, which is then tapped. */
function expectTapOnly(answer: ReturnType<LocationConversationReply>) {
  const button = screen.getByTestId("location-chat-confirm");
  expect(answer).toEqual({ tap: button.textContent });
  fireEvent.click(button);
}

test("a restored chat card follows the workspace’s new expiry for the same grant", async () => {
  render(<LocationChatActionPanel proposal={{ id: "proposal-1", action: "share_live" }} ownerId="owner" token="owner-token" allowReview onUnlock={() => {}} />);
  await screen.findByText("2090-01-01T11:00:00.000Z");
  await waitFor(() => expect(location.change).toBeTypeOf("function"));

  location.expiry = "2090-01-01T11:30:00.000Z";
  act(() => location.change?.({ userId: "another-owner" }));
  expect(location.stateLoads).toBe(1);
  act(() => location.change?.({ userId: "owner" }));
  await screen.findByText("2090-01-01T11:30:00.000Z");
  expect(screen.queryByText("2090-01-01T11:00:00.000Z")).not.toBeInTheDocument();
});

test("asking a person whose location is already available opens the exact grant without creating a request", async () => {
  const grant = { id: "incoming-grant", ownerUserId: "priya", recipientUserId: "owner", status: "active", expiresAt: "2090-01-01T12:00:00Z" } as OneLocationGrant;
  location.receivedGrants = [grant];
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
  vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([{ label: "Priya", targets: [{ label: "Priya", personUserId: "priya" }] }]);
  vi.mocked(prepareMainLocationPlan).mockResolvedValueOnce({ planId: "view-plan", action: "view", grantId: grant.id, status: "pending" });
  vi.mocked(executeMainLocationPlan).mockResolvedValueOnce({ planId: "view-plan", action: "view", status: "executed", receipt: { grantId: grant.id } });

  render(<LocationChatActionPanel proposal={{ id: "ask-proposal", action: "ask", people: ["Priya"] }} ownerId="owner" token="owner-token" allowReview onUnlock={() => {}} />);
  await screen.findByRole("button", { name: "View location" });
  expect(prepareMainLocationPlan).toHaveBeenCalledTimes(1);
  expect(prepareMainLocationPlan).toHaveBeenCalledWith("owner-token", expect.objectContaining({ action: "view" }), expect.objectContaining({ grantId: grant.id }));
  expect(executeMainLocationPlan).toHaveBeenCalledWith("owner-token", "view-plan");
});

test("a legacy first-time share offers a setup entry point and prepares no grants", async () => {
  vi.clearAllMocks();
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
  vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([{ label: "Priya", targets: [{ label: "Priya", personUserId: "priya" }] }]);
  vi.mocked(getLocationAccountSettings).mockResolvedValueOnce({ sharing_state: "unset" } as Awaited<ReturnType<typeof getLocationAccountSettings>>);

  render(<LocationChatActionPanel proposal={{ id: "live-proposal", action: "share_live", people: ["Priya"], durationHours: 1 }} ownerId="owner" token="owner-token" allowReview onUnlock={() => {}} />);
  await screen.findByText("Set up Location");
  expect(screen.queryByRole("region", { name: "Inline Location setup" })).toBeNull();
  await waitFor(() => expect(prepareMainLocationPlan).not.toHaveBeenCalled());
});

test.each(["pin", "check_in"])("a fixed incoming %s does not satisfy a fresh live location request", async shareKind => {
  vi.clearAllMocks();
  location.receivedGrants = [{ id: "fixed", ownerUserId: "priya", recipientUserId: "owner", shareKind,
    status: "active", expiresAt: "2090-01-01T12:00:00Z" } as OneLocationGrant];
  const target = { label: "Priya", personUserId: "priya" };
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
  vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([{ label: "Priya", targets: [target] }]);
  vi.mocked(prepareMainLocationPlan).mockResolvedValueOnce({ planId: "ask", action: "ask", status: "pending" });
  render(<LocationChatActionPanel proposal={{ id: "ask", action: "ask", people: ["Priya"], durationHours: 1 }}
    ownerId="owner" token="token" allowReview onUnlock={() => {}} />);
  await screen.findByRole("button", { name: "Ask for location" });
  expect(prepareMainLocationPlan).toHaveBeenCalledExactlyOnceWith("token", expect.objectContaining({ action: "ask" }), target);
  expect(executeMainLocationPlan).not.toHaveBeenCalled();
  location.receivedGrants = [];
});

test("retrying a denied live share keeps its recipient, time and prepared plan", async () => {
  vi.clearAllMocks();
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
  const key = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const target = { label: "Kushal", personUserId: "kushal" };
  const plan = { planId: "private-share", action: "share_live" as const, status: "pending" as const,
    durationHours: 1, recipientKey: { keyId: "kushal-key", publicKeyJwk: key } };
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
  vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([{ label: "Kushal", targets: [target] }]);
  vi.mocked(getLocationAccountSettings).mockResolvedValue({ sharing_state: "on", precision: "precise" } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
  vi.mocked(prepareMainLocationPlan).mockResolvedValueOnce(plan);
  vi.mocked(executeMainLocationPlan).mockResolvedValueOnce({ ...plan, status: "executed" });
  vi.mocked(OneLocationService.captureCurrentPosition).mockRejectedValueOnce(Object.assign(new Error("Denied"), { name: "LocationPermissionDeniedError" }));
  render(<LocationChatActionPanel proposal={{ id: "share", action: "share_live", people: ["Kushal"], durationHours: 1 }}
    ownerId="owner" token="owner-token" allowReview onUnlock={() => {}} />);
  const confirm = await screen.findByRole("button", { name: "Share live location" });
  expect(OneLocationService.captureCurrentPosition).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  await screen.findByText("Location permission was denied.");
  expect(executeMainLocationPlan).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  await waitFor(() => expect(executeMainLocationPlan).toHaveBeenCalledExactlyOnceWith("owner-token", plan.planId,
    expect.objectContaining({ recipientKeyId: "kushal-key", ciphertext: expect.any(String) })));
  expect(prepareMainLocationPlan).toHaveBeenCalledExactlyOnceWith("owner-token",
    expect.objectContaining({ action: "share_live", durationHours: 1 }), target);
});

test.each(["paused after review", "revoked after encryption", "reduced after encryption", "account off after encryption",
  "account approximate after encryption", "already delivered", "pending but paused", "pending but denied", "pending and approximate",
  "pending and fresh", "expired measurement", "unreadable web permission", "expired plan"] as const)(
  "a staged share validates publication and reconciles its exact attempted plan: %s", async scenario => {
    vi.clearAllMocks();
    const ownerId = "staged-owner";
    forgetOneLocationControlPreference(ownerId);
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
    const publicKeyJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const target = { label: "Maya", personUserId: "maya" };
    const plan = { planId: "staged-plan", action: "share_live" as const, status: "pending" as const,
      personDisplayLabel: "Maya", personUserId: "maya", durationHours: 1, durationMode: "timed" as const,
      expiresAt: new Date(Date.now() + 600_000).toISOString(), recipientKey: { keyId: "maya-key", publicKeyJwk } };
    const receipt = { ...plan, status: "executed" as const, receipt: { grantId: "grant" } };
    const settings = { sharing_state: "on", precision: "precise" } as Awaited<ReturnType<typeof getLocationAccountSettings>>;
    const granted = { state: "granted", precise: true } as Awaited<ReturnType<typeof OneLocationService.getPermissionState>>;
    const permission = vi.mocked(OneLocationService.getPermissionState);
    permission.mockResolvedValue(granted);
    vi.mocked(getLocationAccountSettings).mockResolvedValue(settings);
    vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
    vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([{ label: "Maya", targets: [target] }]);
    vi.mocked(prepareMainLocationPlan).mockResolvedValueOnce(plan);
    const execute = vi.mocked(executeMainLocationPlan);
    execute.mockReset();
    const text = vi.fn();
    let reply: LocationConversationReply | null = null;
    render(<LocationChatActionPanel proposal={{ id: "origin", action: "share_live", people: ["Maya"], durationHours: 1 }}
      ownerId={ownerId} token="token" allowReview onUnlock={() => {}} onConversationText={text}
      onConversationReply={(_id, handler) => { reply = handler; }} />);
    try {
      await waitFor(() => expect(text.mock.lastCall?.[1]).toContain("Tap Share live location to confirm"));
      if (scenario === "paused after review" || scenario.endsWith("after encryption")) {
        if (scenario === "paused after review") updateOneLocationControlState(ownerId, current => ({ ...current, paused: true }));
        else if (scenario.startsWith("account")) vi.mocked(getLocationAccountSettings)
          .mockResolvedValueOnce(settings).mockResolvedValueOnce(settings).mockResolvedValueOnce(
            scenario === "account off after encryption" ? { ...settings, sharing_state: "off" } : { ...settings, precision: "approximate" });
        else permission.mockResolvedValueOnce(granted).mockResolvedValueOnce(granted).mockResolvedValueOnce(
          scenario === "revoked after encryption" ? { ...granted, state: "denied" } : { ...granted, precise: false });
        expectTapOnly(reply!("yes"));
        await waitFor(() => expect(text.mock.lastCall?.[1]).toMatch(/paused|sharing is off|permission was (denied|not granted)|accuracy or measurement changed/i));
        expect(execute).not.toHaveBeenCalled();
        act(() => { expect(reply!("cancel")).toBe(true); });
        await waitFor(() => expect(text.mock.lastCall?.[1]).toBe("Cancelled."));
        return;
      }
      execute.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(receipt);
      expectTapOnly(reply!("yes"));
      await waitFor(() => expect(text.mock.lastCall?.[1]).toContain("I couldn’t confirm delivery."));
      const firstEnvelope = execute.mock.calls[0]![2];
      const gps = vi.mocked(OneLocationService.captureCurrentPosition);
      gps.mockClear();
      permission.mockClear();
      vi.mocked(getLocationAccountSettings).mockClear();
      vi.mocked(inspectMainLocationPlan).mockResolvedValueOnce(scenario === "already delivered" ? receipt
        : scenario === "expired plan" ? { ...plan, expiresAt: new Date(0).toISOString() } : plan);
      if (scenario === "already delivered" || scenario === "pending but paused")
        updateOneLocationControlState(ownerId, current => ({ ...current, paused: true }));
      if (scenario === "already delivered" || scenario === "pending but denied") permission.mockResolvedValue({ ...granted, state: "denied" });
      if (scenario === "pending and approximate") permission.mockResolvedValue({ ...granted, precise: false });
      if (scenario === "unreadable web permission") permission.mockResolvedValue({ ...granted, state: "prompt", precise: null });
      if (scenario === "expired measurement") firstEnvelope!.capturedAt = new Date(Date.now() - 60_000).toISOString();
      expectTapOnly(reply!("yes"));
      await waitFor(() => expect(text.mock.lastCall?.[1]).toMatch(/shared your live location|paused|permission was denied|no longer available/i));
      expect(inspectMainLocationPlan).toHaveBeenCalledExactlyOnceWith("token", plan.planId);
      if (["pending and approximate", "pending and fresh", "expired measurement", "unreadable web permission"].includes(scenario)) {
        expect(execute).toHaveBeenCalledTimes(2);
        if (scenario === "pending and fresh") { expect(execute.mock.calls[1]![2]).toBe(firstEnvelope); expect(gps).not.toHaveBeenCalled(); }
        else {
          expect(execute.mock.calls[1]![2]?.metadata?.precision).toBe(scenario === "pending and approximate" ? "approximate" : "precise");
          expect(execute.mock.calls[1]![2]?.ciphertext).not.toBe(firstEnvelope?.ciphertext);
          expect(gps).toHaveBeenCalledOnce();
        }
      } else {
        expect(execute).toHaveBeenCalledOnce();
        expect(gps).not.toHaveBeenCalled();
        if (scenario === "already delivered" || scenario === "expired plan") {
          expect(permission).not.toHaveBeenCalled();
          expect(getLocationAccountSettings).not.toHaveBeenCalled();
        }
      }
    } finally {
      forgetOneLocationControlPreference(ownerId);
      permission.mockResolvedValue(granted);
      execute.mockReset();
    }
  });

test.each(["never", "off without consent", "off", "on", "device denied"] as const)("only a never-onboarded private share opens the Location subagent (%s)", async posture => {
  vi.clearAllMocks();
  const onFirstUse = vi.fn(async () => true);
  const text = vi.fn();
  const proposal = { id: "setup-origin", action: "share_live" as const, conversation: true as const };
  vi.mocked(getLocationAccountSettings).mockResolvedValue({
    sharing_state: posture === "never" ? "unset" : posture.startsWith("off") ? "off" : "on",
    sharing_consent_accepted_at: posture === "never" || posture === "off without consent" ? null : "2026-01-01T00:00:00Z",
    os_permission_reported: posture === "device denied" ? "denied" : "unknown",
  } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
  const needsSetup = posture === "never" || posture === "off without consent";
  if (!needsSetup) vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
  render(<LocationChatActionPanel proposal={proposal} ownerId="owner" token="token" allowReview onUnlock={() => {}}
    onFirstUse={onFirstUse} onConversationText={text} />);
  if (needsSetup) {
    const setupButton = await screen.findByRole("button", { name: "Open Location setup" });
    expect(onFirstUse).not.toHaveBeenCalled();
    fireEvent.click(setupButton);
    await waitFor(() => expect(onFirstUse).toHaveBeenCalledExactlyOnceWith(proposal));
    expect(restoreMainLocationPlans).not.toHaveBeenCalled();
  } else {
    await waitFor(() => expect(text.mock.lastCall?.[1]).toContain("Which person or circle"));
    expect(onFirstUse).not.toHaveBeenCalled();
  }
  expect(OneLocationService.captureCurrentPosition).not.toHaveBeenCalled();
  expect(executeMainLocationPlan).not.toHaveBeenCalled();
});

test("returning from setup resolves the audience again and requires new consent", async () => {
  vi.clearAllMocks();
  vi.mocked(getLocationAccountSettings).mockResolvedValue({ sharing_state: "on", precision: "precise" } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
  const target = { label: "Maya", personUserId: "maya" };
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([{ planId: "stale", action: "share_live",
    status: "pending", personUserId: "unintended", personDisplayLabel: "Old match", durationHours: 1 }]);
  vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([{ label: "Maya", targets: [target] }]);
  vi.mocked(prepareMainLocationPlan).mockResolvedValueOnce({ planId: "fresh", action: "share_live", status: "pending",
    personUserId: "maya", personDisplayLabel: "Maya", durationHours: 1 });
  const claim = vi.fn();
  const text = vi.fn();
  let reply: LocationConversationReply | null = null;
  render(<LocationChatActionPanel proposal={{ id: "setup-origin", action: "share_live", conversation: true, people: ["Maya"], durationHours: 1 }}
    ownerId="owner" token="token" allowReview afterSetup onUnlock={() => {}} claimDirectShare={claim}
    onConversationText={text} onConversationReply={(_id, handle) => { reply = handle; }} />);
  await waitFor(() => expect(text.mock.lastCall?.[1]).toContain("Share your live location with Maya for 1 hour?"));
  expect(prepareMainLocationPlan).toHaveBeenCalledWith("token", expect.objectContaining({ durationHours: 1 }), target);
  expect(claim).not.toHaveBeenCalled();
  act(() => { expect(reply!("cancel")).toBe(true); });
  await waitFor(() => expect(text.mock.lastCall?.[1]).toBe("Cancelled."));
  expect(OneLocationService.captureCurrentPosition).not.toHaveBeenCalled();
  expect(executeMainLocationPlan).not.toHaveBeenCalled();
});

test.each(["sos_review", "check_in", "nearby_check_in"] as const)("first-use %s enters Location before loading the action", async action => {
  vi.clearAllMocks();
  vi.mocked(getLocationAccountSettings).mockResolvedValue({ sharing_state: "unset" } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
  const onFirstUse = vi.fn(async () => true);
  const nearby = vi.fn();
  const proposal = { id: "first-use", action, conversation: true as const };
  render(<LocationChatActionPanel proposal={proposal} ownerId="owner" token="token" allowReview onUnlock={() => {}}
    onFirstUse={onFirstUse} onNearbyReady={nearby} />);
  const setupButton = await screen.findByRole("button", { name: "Open Location setup" });
  expect(onFirstUse).not.toHaveBeenCalled();
  fireEvent.click(setupButton);
  await waitFor(() => expect(onFirstUse).toHaveBeenCalledExactlyOnceWith(proposal));
  expect(nearby).not.toHaveBeenCalled();
  expect(loadChatSosReview).not.toHaveBeenCalled();
  expect(sendChatSos).not.toHaveBeenCalled();
  expect(OneLocationService.captureCurrentPosition).not.toHaveBeenCalled();
});

test("requesting someone else's location works without enabling sharing or capturing a device position", async () => {
  vi.clearAllMocks();
  location.receivedGrants = [];
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
  vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([{ label: "Kushal", targets: [{ label: "Kushal", personUserId: "kushal" }] }]);
  const plan = { planId: "request", action: "ask" as const, status: "pending" as const };
  vi.mocked(prepareMainLocationPlan).mockResolvedValueOnce(plan);
  vi.mocked(executeMainLocationPlan).mockResolvedValueOnce({ ...plan, status: "executed" });
  const onFirstUse = vi.fn(async () => true);
  render(<LocationChatActionPanel proposal={{ id: "ask", action: "ask", people: ["Kushal"], durationHours: 1 }}
    ownerId="owner" token="owner-token" allowReview onUnlock={() => {}} onFirstUse={onFirstUse} />);
  fireEvent.click(await screen.findByRole("button", { name: "Ask for location" }));
  await waitFor(() => expect(executeMainLocationPlan).toHaveBeenCalledExactlyOnceWith("owner-token", "request", undefined));
  expect(getLocationAccountSettings).not.toHaveBeenCalled();
  expect(onFirstUse).not.toHaveBeenCalled();
  expect(OneLocationService.getPermissionState).not.toHaveBeenCalled();
  expect(OneLocationService.captureCurrentPosition).not.toHaveBeenCalled();
});

test("the pending visibility choice is exposed as a follow-up hint and cleared on unmount", async () => {
  vi.clearAllMocks();
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
  const onContinuationChange = vi.fn();
  const view = render(<LocationChatActionPanel
    proposal={{ id: "share-proposal", action: "share_options" }}
    ownerId="owner" token="owner-token" allowReview onUnlock={() => {}}
    onContinuationChange={onContinuationChange} onFirstUse={vi.fn()}
  />);
  await screen.findByText("Share your location");
  expect(getLocationAccountSettings).not.toHaveBeenCalled();
  await waitFor(() => expect(onContinuationChange).toHaveBeenLastCalledWith("share-proposal", expect.objectContaining({
    step: "visibility", action: "share_options", people: [], circles: [],
  })));
  view.unmount();
  expect(onContinuationChange).toHaveBeenLastCalledWith("share-proposal", null);
});

test("an owner who explicitly turns sharing back on is sent to Location when the server requires new consent", async () => {
  vi.clearAllMocks();
  vi.mocked(getLocationAccountSettings).mockResolvedValue({ sharing_state: "off" } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
  vi.mocked(updateLocationAccountSettings).mockRejectedValueOnce(new ApiError("Consent required", 409, { detail: { code: "LOCATION_SHARING_CONSENT_REQUIRED" } }));
  const openLocation = vi.fn();
  render(<LocationChatActionPanel proposal={{ id: "enable", action: "enable_location" }} ownerId="owner" token="owner-token" allowReview onUnlock={() => {}} onOpenLocation={openLocation} />);
  expect(updateLocationAccountSettings).not.toHaveBeenCalled();
  expect(openLocation).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", { name: "Turn on sharing" }));
  await waitFor(() => expect(openLocation).toHaveBeenCalledOnce());
  expect(screen.queryByRole("region", { name: "Inline Location setup" })).toBeNull();
  expect(updateLocationAccountSettings).toHaveBeenCalledTimes(1);
  expect(prepareMainLocationPlan).not.toHaveBeenCalled();
  expect(executeMainLocationPlan).not.toHaveBeenCalled();
  expect(OneLocationService.captureCurrentPosition).not.toHaveBeenCalled();
});

test("Save My Soul reviews the authoritative audience and separates partial in-app delivery from email", async () => {
  vi.clearAllMocks();
  const recipients = [
    { userId: "priya", displayName: "Priya", phoneVerified: true, keyAlgorithm: "ECDH-P256-AES256-GCM", canReceiveLocation: true, keyId: "priya-key", publicKeyJwk: { kty: "EC" } },
    { userId: "sam", displayName: "Sam", phoneVerified: true, keyAlgorithm: "ECDH-P256-AES256-GCM", canReceiveLocation: true, keyId: "sam-key", publicKeyJwk: { kty: "EC" } },
  ];
  const review = { ownerId: "owner", generation: 0, contactUserIds: ["priya", "sam"], recipients, activeGrants: [], incident: null };
  vi.mocked(loadChatSosReview).mockResolvedValue(review);
  vi.mocked(sendChatSos).mockResolvedValueOnce({
    incident: { grantIds: ["active-grant"], startedAt: new Date().toISOString(), ownerUserId: "owner" },
    delivery: [{ userId: "priya", displayName: "Priya", alerted: true }, { userId: "sam", displayName: "Sam", alerted: null }],
    emailed: 1, withoutEmail: [], skippedNotReady: [], unavailableContactCount: 0,
  });
  const proposal = parseMainLocationProposal({ type: "location.chat_action", action: "sos_review", id: "00000000-0000-4000-8000-000000000000" });
  expect(proposal).not.toBeNull();
  render(<LocationChatActionPanel proposal={proposal!} ownerId="owner" token="owner-token" allowReview onUnlock={() => {}} />);
  expect(await screen.findByText("Live location and optional message Priya, Sam", {}, { timeout: 4_000 })).toBeVisible();
  expect(screen.getByRole("button", { name: "Send reviewed SOS" })).toBeDisabled();
  expect(sendChatSos).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Check device location" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Send reviewed SOS" })).toBeEnabled());
  expect(sendChatSos).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Send reviewed SOS" }));
  expect(await screen.findByText("Active alert controls")).toBeVisible();
  expect(screen.getByText("SMS alerts sent Priya")).toBeVisible();
  expect(screen.getByText("SMS delivery unknown Sam")).toBeVisible();
  expect(screen.queryByText(/email/i)).toBeNull();
});

test("Circle review opens its inline workspace without restoring or preparing a person-level share plan", async () => {
  vi.clearAllMocks();
  render(<LocationChatActionPanel proposal={{ id: "circles", action: "manage_circles", circles: ["Family"] }}
    ownerId="owner" token="owner-token" vaultKey="fixture-key" allowReview onUnlock={() => {}} />);
  expect(await screen.findByText("Inline workspace circles")).toBeVisible();
  expect(restoreMainLocationPlans).not.toHaveBeenCalled();
  expect(prepareMainLocationPlan).not.toHaveBeenCalled();
});

test("typing an emergency contact edit requires its own confirmation and never starts an alert", async () => {
  vi.clearAllMocks();
  vi.mocked(loadChatSosReview).mockResolvedValue({
    ownerId: "owner", generation: 0, contactUserIds: ["priya"], activeGrants: [], incident: null,
    recipients: [{ userId: "priya", displayName: "Priya", maskedPhone: "••12", phoneVerified: true, keyAlgorithm: "ECDH-P256-AES256-GCM", canReceiveLocation: false }],
  });
  vi.mocked(OneLocationService.removeSmsContact).mockResolvedValueOnce([]);
  const router: { reply?: LocationConversationReply | null } = {};
  const transcript = vi.fn();
  render(<LocationChatActionPanel proposal={{ id: "contacts", action: "sms_contacts", conversation: true }}
    ownerId="owner" token="token" allowReview onUnlock={() => {}} onConversationText={transcript}
    onConversationReply={(_, handle) => { router.reply = handle; }} />);
  await waitFor(() => expect(transcript).toHaveBeenLastCalledWith("contacts", expect.stringContaining("Your emergency contacts are Priya")));
  const rosterQuestion = transcript.mock.lastCall?.[1];
  await act(async () => { router.reply?.("remove Priya", rosterQuestion); });
  await waitFor(() => expect(transcript).toHaveBeenLastCalledWith("contacts", expect.stringContaining("Remove Priya from your emergency contacts?")));
  expect(router.reply?.("yes", rosterQuestion)).toBe(false);
  expect(OneLocationService.removeSmsContact).not.toHaveBeenCalled();
  const answer = router.reply!("yes", transcript.mock.lastCall?.[1]);
  expect(OneLocationService.removeSmsContact).not.toHaveBeenCalled();
  await act(async () => { expectTapOnly(answer); });
  expect(OneLocationService.removeSmsContact).toHaveBeenCalledExactlyOnceWith({ vaultOwnerToken: "token", recipientUserId: "priya" });
  expect(sendChatSos).not.toHaveBeenCalled();
});

test("a typed SOS confirmation uses the reviewed roster and reports the actual delivery outcome in Chat", async () => {
  vi.clearAllMocks();
  const review = {
    ownerId: "owner", generation: 0, contactUserIds: ["priya"], activeGrants: [], incident: null,
    recipients: [{ userId: "priya", displayName: "Priya", phoneVerified: true, keyAlgorithm: "ECDH-P256-AES256-GCM", canReceiveLocation: true, keyId: "key", publicKeyJwk: { kty: "EC" } }],
  };
  vi.mocked(loadChatSosReview).mockResolvedValue(review);
  vi.mocked(sendChatSos).mockResolvedValueOnce({
    incident: { grantIds: ["grant"], startedAt: new Date().toISOString(), ownerUserId: "owner" },
    delivery: [{ userId: "priya", displayName: "Priya", alerted: null }], emailed: 0, withoutEmail: [],
    skippedNotReady: [], unavailableContactCount: 0,
  });
  const router: { reply?: LocationConversationReply | null } = {};
  const transcript = vi.fn();
  render(<LocationChatActionPanel proposal={{ id: "review", action: "sos_review" }} ownerId="owner" token="owner-token"
    allowReview onUnlock={() => {}} onConversationText={transcript} onConversationReply={(_, handle) => { router.reply = handle; }} />);
  await waitFor(() => expect(transcript).toHaveBeenLastCalledWith("review", expect.stringContaining("live location with Priya?")));
  expect(screen.queryByRole("button", { name: "Send reviewed SOS" })).toBeNull();
  expect(router.reply?.("yes", "Resume location updates?")).toBe(false);
  expect(router.reply?.("yes, but don't send an alert", transcript.mock.lastCall?.[1])).toBe(false);
  const withoutNote = transcript.mock.lastCall?.[1];
  await act(async () => { router.reply?.('"note" I am not safe', withoutNote); });
  expect(transcript.mock.lastCall?.[1]).toContain("I am not safe");
  const withFirstNote = transcript.mock.lastCall?.[1];
  await act(async () => { router.reply?.("note Meet at the entrance", withFirstNote); });
  expect(transcript.mock.lastCall?.[1]).toContain("Meet at the entrance");
  expect(router.reply?.("yes", withoutNote)).toBe(false);
  expect(sendChatSos).not.toHaveBeenCalled();
  const noteInput = screen.getByRole("textbox", { name: "SMS alert note" });
  expect(noteInput).toHaveValue("Meet at the entrance");
  fireEvent.click(screen.getByRole("button", { name: "Send Save My Soul alert" }));
  await waitFor(() => expect(sendChatSos).toHaveBeenCalledTimes(1));
  expect(sendChatSos).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ownerId: "owner", review, note: "Meet at the entrance" }));
  await waitFor(() => expect(transcript).toHaveBeenLastCalledWith("review", expect.stringContaining("delivery unknown: Priya")));
});

test("a standalone current location preview leaves account sharing off and makes no capture until a gesture", async () => {
  vi.clearAllMocks();
  render(<LocationChatActionPanel proposal={{ id: "self", action: "view_self" }}
    ownerId="owner" token="owner-token" allowReview onUnlock={() => {}} />);
  expect(await screen.findByRole("button", { name: "Show current location" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(await screen.findByText("Cancelled", { exact: false })).toBeVisible();
  expect(OneLocationService.captureCurrentPosition).not.toHaveBeenCalled();
  expect(updateLocationAccountSettings).not.toHaveBeenCalled();
  expect(restoreMainLocationPlans).not.toHaveBeenCalled();
});

test("untargeted requests open the searchable paged audience picker in Chat without preparing a share", async () => {
  vi.clearAllMocks();
  vi.mocked(restoreMainLocationPlans).mockResolvedValue([]);
  render(<LocationChatActionPanel proposal={{ id: "ask-picker", action: "ask" }}
    ownerId="owner" token="owner-token" allowReview onUnlock={() => {}} />);
  expect(await screen.findByRole("region", { name: "Choose whose location to request" })).toBeVisible();
  expect(await screen.findByRole("button", { name: "Family" })).toBeEnabled();
  expect(screen.getByRole("searchbox", { name: "Search connections and Circles" })).toBeVisible();
  expect(prepareMainLocationPlan).not.toHaveBeenCalled();
  expect(OneLocationService.captureCurrentPosition).not.toHaveBeenCalled();
});

test("large Circle batches bound server work and keep every success and retry in recipient order", async () => {
  let active = 0;
  let peak = 0;
  const audience = Array.from({ length: 198 }, (_, index) => index);
  const results = await settleMainLocationBatch(audience, async (recipient) => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 0));
    active -= 1;
    if (recipient === 100) throw new Error("Retry this recipient");
    return recipient;
  });
  expect(peak).toBeLessThanOrEqual(4);
  expect(results).toHaveLength(audience.length);
  expect(results[100]).toMatchObject({ status: "rejected" });
  expect(results.filter((result) => result.status === "fulfilled").map((result) => result.value))
    .toEqual(audience.filter((recipient) => recipient !== 100));
});

test("restoration reads every page, including an empty key-rotated page, and refuses cursor loops", async () => {
  const actual = await vi.importActual<typeof import("@/lib/agent/main-chat-location")>("@/lib/agent/main-chat-location");
  vi.mocked(apiJson).mockResolvedValueOnce({ plans: [{ planId: "one" }], nextCursor: "page-two" })
    .mockResolvedValueOnce({ plans: [], nextCursor: "page-three" })
    .mockResolvedValueOnce({ plans: [{ planId: "two" }], nextCursor: null });
  expect(await actual.restoreMainLocationPlans("token", "origin")).toEqual([{ planId: "one" }, { planId: "two" }]);
  expect(apiJson).toHaveBeenLastCalledWith("/api/one/location/chat-plans/origin/origin?cursor=page-three", expect.anything());
  vi.mocked(apiJson).mockResolvedValue({ plans: [], nextCursor: "repeated" });
  await expect(actual.restoreMainLocationPlans("token", "origin")).rejects.toThrow("fully restored");
});

test("a typed choice and duration bind an encrypted share to the reviewed recipient; restoration never repeats it", async () => {
  vi.clearAllMocks();
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
  const publicKeyJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const targets = [{ label: "Maya", detail: "Connection, 1234", personUserId: "first" },
    { label: "Maya", detail: "Connection, 5678", personUserId: "second" },
    ...Array.from({ length: 5 }, (_, i) => ({ label: "Maya", detail: `Connection, 900${i}`, personUserId: `other-${i}` }))];
  const plan = { planId: "exact-share", action: "share_live" as const, status: "pending" as const,
    personDisplayLabel: "Maya", personUserId: "second", durationHours: 0.5,
    recipientKey: { keyId: "second-key", publicKeyJwk } };
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
  vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([{ label: "Maya", targets, requiresSelection: true }]);
  vi.mocked(getLocationAccountSettings).mockResolvedValue({ sharing_state: "on", precision: "precise" } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
  vi.mocked(prepareMainLocationPlan).mockResolvedValueOnce(plan);
  vi.mocked(executeMainLocationPlan).mockResolvedValueOnce({ ...plan, status: "executed" });
  let reply: LocationConversationReply | null = null;
  const text = vi.fn();
  const props = { proposal: { id: "proposal", action: "share_live" as const, people: ["Maya"] },
    ownerId: "owner", token: "owner-token", onUnlock: () => {}, allowReview: true, onConversationText: text,
    onConversationReply: (_id: string, handle: LocationConversationReply | null) => { reply = handle; } };
  const view = render(<LocationChatActionPanel {...props} />);
  await waitFor(() => expect(text).toHaveBeenLastCalledWith("proposal", expect.stringContaining("2. Maya (Connection, 5678)")));
  expect(screen.queryByTestId("location-card")).toBeNull();
  expect(reply!("Maya")).toBe(false);
  expect(reply!("yes")).toBe(false);
  expect(text.mock.lastCall![1]).not.toContain("6. Maya");
  expect(reply!("6")).toBe(false);
  act(() => { expect(reply!("more")).toBe(true); });
  await waitFor(() => expect(text).toHaveBeenLastCalledWith("proposal", expect.stringContaining("7. Maya")));
  expect(text.mock.lastCall![1]).not.toContain("2. Maya");
  expect(reply!("2")).toBe(false);
  act(() => { expect(reply!("previous")).toBe(true); });
  await waitFor(() => expect(text).toHaveBeenLastCalledWith("proposal", expect.stringContaining("2. Maya")));
  act(() => { expect(reply!("2")).toBe(true); });
  await waitFor(() => expect(text).toHaveBeenLastCalledWith("proposal", expect.stringContaining("How long")));
  act(() => { expect(reply!("30 minutes")).toBe(true); });
  await waitFor(() => expect(text).toHaveBeenLastCalledWith("proposal", expect.stringContaining("30 min? Tap Share live location to confirm")));
  expect(prepareMainLocationPlan).toHaveBeenCalledExactlyOnceWith("owner-token", expect.objectContaining({ durationHours: 0.5 }), targets[1]);
  expect(reply!("yes, but send it to someone else")).toBe(false);
  const answer = reply!("yes");
  expect(executeMainLocationPlan).not.toHaveBeenCalled();
  expectTapOnly(answer);
  await waitFor(() => expect(text).toHaveBeenLastCalledWith("proposal", "Shared your live location with Maya for 30 min."));
  expect(executeMainLocationPlan).toHaveBeenCalledExactlyOnceWith("owner-token", plan.planId,
    expect.objectContaining({ recipientKeyId: "second-key", ciphertext: expect.any(String) }));
  view.unmount();
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([{ ...plan, status: "executed" }]);
  render(<LocationChatActionPanel {...props} />);
  await waitFor(() => expect(restoreMainLocationPlans).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(reply!("yes")).toBe(false));
  expect(executeMainLocationPlan).toHaveBeenCalledTimes(1);
});

test("asking to turn on Location, or typing yes, never enables sharing without a tap", async () => {
  vi.clearAllMocks();
  const off = { sharing_state: "off" } as Awaited<ReturnType<typeof getLocationAccountSettings>>;
  const on = { ...off, sharing_state: "on" as const };
  vi.mocked(getLocationAccountSettings).mockResolvedValue(off);
  vi.mocked(updateLocationAccountSettings).mockResolvedValueOnce({ settings: on } as Awaited<ReturnType<typeof updateLocationAccountSettings>>);
  const permission = { state: "prompt", precise: null, background: "foreground-only" } as const;
  vi.mocked(OneLocationService.getPermissionState).mockResolvedValueOnce(permission);
  vi.mocked(OneLocationService.requestLocationPermission).mockResolvedValueOnce({ ...permission, state: "granted" });
  const text = vi.fn();
  let reply: LocationConversationReply | null = null;
  render(<LocationChatActionPanel proposal={{ id: "enable", action: "enable_location", autoExecute: true }}
    ownerId="owner" token="owner-token" allowReview onUnlock={() => {}} onConversationText={text}
    onConversationReply={(_id, handler) => { reply = handler; }} />);
  await screen.findByTestId("location-chat-confirm");
  const answer = reply!("yes");
  expect(updateLocationAccountSettings).not.toHaveBeenCalled();
  expect(OneLocationService.requestLocationPermission).not.toHaveBeenCalled();
  expectTapOnly(answer);
  await waitFor(() => expect(text).toHaveBeenLastCalledWith("enable", "Location is on for this device and your account."));
  expect(updateLocationAccountSettings).toHaveBeenCalledOnce();
});

test.each(["exact", "exact suffixed", "changed roster", "changed scope", "sharing turned off", "wrong prepared duration"] as const)(
  "a complete direct Circle command sends only the original exact timed audience (%s)", async scenario => {
    vi.clearAllMocks();
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
    const publicKeyJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const proposal = { id: "direct", action: "share_live" as const, conversation: true as const, circles: ["NM"], durationHours: 1 };
    const terms = directLocationShareTerms("Share my location with NM circle for 1 hour.", proposal);
    expect(terms).not.toBeNull();
    for (const text of ["NM circle", "1 hour", "yes", "Do not share my location with NM circle for 1 hour",
      "Share my location with NM circle for 1 hour?", "Share my location with NM circle and Maya for 1 hour",
      "Share my location with NM circle for 2 hours", "Share my current location with NM circle for 1 hour"]) {
      expect(directLocationShareTerms(text, proposal)).toBeNull();
    }
    const circle = { label: scenario === "exact suffixed" ? "NM Circle" : "NM", circleId: "circle-nm" };
    const target = { label: "Maya", personUserId: "maya", circleId: circle.circleId };
    const plan = { planId: "plan-nm-maya", action: "share_live" as const, personUserId: target.personUserId,
      personDisplayLabel: target.label, circleId: circle.circleId, durationMode: "timed" as const,
      durationHours: scenario === "wrong prepared duration" ? 2 : 1, status: "pending" as const,
      expiresAt: new Date(Date.now() + 600_000).toISOString(), nextExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      recipientKey: { keyId: "maya-key", publicKeyJwk } };
    vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
    vi.mocked(resolveMainLocationChoices).mockResolvedValue([{ label: "NM", targets: [circle], exactMatch: true, requiresSelection: false }]);
    let current = true;
    vi.mocked(expandMainLocationTarget).mockResolvedValueOnce([target]).mockImplementationOnce(async () => {
      if (scenario === "changed scope") current = false;
      return scenario === "changed roster" ? [{ ...target, personUserId: "another" }] : [target];
    });
    vi.mocked(getLocationAccountSettings).mockResolvedValue({ sharing_state: "on", precision: "precise" } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
    if (scenario === "sharing turned off") {
      const on = { sharing_state: "on", precision: "precise" } as Awaited<ReturnType<typeof getLocationAccountSettings>>;
      vi.mocked(getLocationAccountSettings).mockResolvedValueOnce(on).mockResolvedValueOnce(on).mockResolvedValueOnce({ ...on, sharing_state: "off" });
    }
    vi.mocked(prepareMainLocationPlan).mockResolvedValueOnce(plan);
    vi.mocked(executeMainLocationPlan).mockResolvedValueOnce({ ...plan, status: "executed" });
    const text = vi.fn();
    const claim = vi.fn(() => ({ ...terms!, current: () => current }));
    render(<LocationChatActionPanel proposal={proposal} ownerId="owner" token="token" allowReview
      claimDirectShare={claim} onUnlock={() => {}} onConversationText={text} />);
    if (scenario !== "wrong prepared duration") {
      const button = await screen.findByRole("button", { name: "Share live location" });
      expect(executeMainLocationPlan).not.toHaveBeenCalled();
      fireEvent.click(button);
    }
    if (scenario === "exact" || scenario === "exact suffixed") {
      const expectedCircle = scenario === "exact suffixed" ? "NM Circle" : "the NM circle";
      await waitFor(() =>
        expect(text).toHaveBeenLastCalledWith(
          "direct",
          expect.stringMatching(
            new RegExp(
              `^Shared your live location with Maya \\(${expectedCircle}\\) for 1 hour \\(until .+\\)\\.$`,
            ),
          ),
        ),
      );
      expect(executeMainLocationPlan).toHaveBeenCalledExactlyOnceWith("token", plan.planId, expect.objectContaining({ recipientKeyId: "maya-key" }));
      expect(resolveMainLocationChoices).toHaveBeenCalledWith(expect.objectContaining({ proposal: expect.objectContaining({ circles: ["nm circle"] }) }));
    } else {
      // A superseded command (changed scope) stops quietly; the others explain the change.
      if (scenario === "changed scope") {
        await waitFor(() => expect(expandMainLocationTarget).toHaveBeenCalledTimes(2));
        expect(text).not.toHaveBeenCalledWith("direct", expect.stringMatching(/Try again|fresh review/));
      } else await waitFor(() => expect(text).toHaveBeenCalledWith("direct", expect.stringMatching(/Tap Try again|fresh review/)));
      expect(executeMainLocationPlan).not.toHaveBeenCalled();
    }
    expect(claim).toHaveBeenCalledTimes(1);
    vi.mocked(expandMainLocationTarget).mockReset().mockImplementation(async (_token, _owner, item) => [item]);
    vi.mocked(executeMainLocationPlan).mockReset();
  },
);

test("a fresh retired pin proposal does not execute or substitute a live share", async () => {
  vi.clearAllMocks();
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
  const text = vi.fn();
  render(<LocationChatActionPanel proposal={{ id: "retired", action: "share_pin", people: ["Maya"] }} ownerId="owner"
    token="token" allowReview onUnlock={() => {}} onConversationText={text}/>);
  await waitFor(() => expect(text).toHaveBeenCalledWith("retired", expect.stringContaining("Location sharing is live.")));
  expect(resolveMainLocationChoices).not.toHaveBeenCalled();
  expect(prepareMainLocationPlan).not.toHaveBeenCalled();
  expect(executeMainLocationPlan).not.toHaveBeenCalled();
});

test.each(["on", "off"] as const)("resuming paused updates needs a fresh scoped yes and current account sharing (%s)", async accountAtConfirmation => {
  vi.clearAllMocks();
  const ownerId = "resume-owner";
  const settings = { sharing_state: "on" } as Awaited<ReturnType<typeof getLocationAccountSettings>>;
  updateOneLocationControlState(ownerId, state => ({ ...state, paused: true }));
  vi.mocked(getLocationAccountSettings).mockResolvedValueOnce(settings).mockResolvedValue({ ...settings, sharing_state: accountAtConfirmation });
  vi.mocked(OneLocationService.getPermissionState).mockResolvedValue({ state: "granted", precise: true, background: "foreground-only" });
  let reply: LocationConversationReply | null = null;
  const text = vi.fn();
  try {
    render(<LocationChatActionPanel proposal={{ id: "resume", action: "resume_updates" }} ownerId={ownerId} token="owner-token"
      allowReview onUnlock={() => {}} onConversationText={text}
      onConversationReply={(_id, handle) => { reply = handle; }} />);
    await waitFor(() => expect(text).toHaveBeenCalledWith("resume", expect.stringContaining("restart active shares")));
    expect(readOneLocationControlState(ownerId).paused).toBe(true);
    expect(reply!("yes", "An earlier question")).toBe(false);
    expectTapOnly(reply!("yes", text.mock.lastCall![1]));
    await waitFor(() => expect(text).toHaveBeenLastCalledWith("resume",
      accountAtConfirmation === "off" ? expect.stringContaining("sharing is off") : "Location updates are on for this device."));
    expect(readOneLocationControlState(ownerId).paused).toBe(accountAtConfirmation === "off");
    expect(updateLocationAccountSettings).not.toHaveBeenCalled();
    expect(OneLocationService.requestLocationPermission).not.toHaveBeenCalled();
  } finally { forgetOneLocationControlPreference(ownerId); }
});

test("a large reviewed Circle exposes its names in pages and reports only confirmed recipients after a partial send", async () => {
  vi.clearAllMocks();
  location.receivedGrants = [];
  const circle = { circleId: "nm", label: "NM" };
  const members = Array.from({ length: 8 }, (_, index) => ({
    circleId: circle.circleId, personUserId: `member-${index}`, label: `Member ${index + 1}`,
  }));
  const plans = members.map((member, index) => ({
    planId: String(index), action: "ask" as const, status: "pending" as const, circleId: circle.circleId,
    personDisplayLabel: member.label, personUserId: member.personUserId, durationHours: 1, durationMode: "timed" as const,
  }));
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
  vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([{ label: "NM", targets: [circle] }]);
  vi.mocked(expandMainLocationTarget).mockResolvedValueOnce(members);
  vi.mocked(prepareMainLocationPlan).mockImplementation(async (_token, _proposal, target) => plans.find(plan => plan.personUserId === target.personUserId)!);
  vi.mocked(executeMainLocationPlan).mockImplementation(async (_token, id) => {
    if (id === "7") throw new Error("Request to Member 8 failed.");
    return { ...plans[Number(id)]!, status: "executed" };
  });
  const text = vi.fn();
  let reply: LocationConversationReply | null = null;
  const proposal: Parameters<typeof LocationChatActionPanel>[0]["proposal"] = {
    id: "large", action: "ask", circles: ["NM"], durationHours: 1,
  };
  const sendHost = render(<div />).container.firstElementChild as HTMLDivElement;
  const panel = (paused = false) => (
    <LocationChatActionPanel proposal={proposal} ownerId="owner" token="token" allowReview
      paused={paused} sendHost={sendHost} onUnlock={() => {}} onConversationText={text}
      onConversationReply={(_id, handle) => { reply = handle; }} />
  );
  const { rerender } = render(panel());
  await waitFor(() => expect(text.mock.lastCall?.[1]).toContain("Ask 8 members of the NM circle to share their location for 1 hour?"));
  expect(text.mock.lastCall![1]).not.toContain("Member 1");
  act(() => { expect(reply!("names")).toBe(true); });
  await waitFor(() => expect(text.mock.lastCall?.[1]).toContain("Member 5"));
  expect(text.mock.lastCall![1]).not.toContain("Member 8");
  act(() => { expect(reply!("more")).toBe(true); });
  await waitFor(() => expect(text.mock.lastCall?.[1]).toContain("Member 8"));
  const send = () => within(sendHost).queryByRole("button", { name: "Send location request" });
  expect(send()).toBeEnabled();
  rerender(panel(true));
  expect(send()).not.toBeInTheDocument();
  expect(reply).toBeNull();
  expect(executeMainLocationPlan).not.toHaveBeenCalled();

  rerender(panel());
  const resumedSend = within(sendHost).getByRole("button", { name: "Send location request" });
  fireEvent.click(resumedSend);
  await waitFor(() => expect(text.mock.lastCall?.[1]).toContain("Sent your location request to 7 members of the NM circle for 1 hour."));
  expect(text.mock.lastCall![1]).toContain("Request to Member 8 failed.");
  expect(text.mock.lastCall![1].match(/Sent your location request/g)).toHaveLength(1);
  act(() => { expect(reply!("names")).toBe(true); });
  await waitFor(() => expect(text.mock.lastCall?.[1]).toContain("Member 1 · confirmed"));
  act(() => { expect(reply!("more")).toBe(true); });
  await waitFor(() => expect(text.mock.lastCall?.[1]).toContain("Member 8 · unconfirmed"));
  expect(executeMainLocationPlan).toHaveBeenCalledTimes(8);
  expect(locationPlanSentence(plans.slice(0, 2), [circle], true))
    .toBe("Sent your location request to Member 1 and Member 2 (the NM circle) for 1 hour.");
  const differentTerms = [plans[0]!, { ...plans[1]!, durationHours: 2 }];
  expect(locationPlanGroups(differentTerms).map(group => locationPlanSentence(group, [circle], true))).toEqual([
    "Sent your location request to Member 1 (the NM circle) for 1 hour.", "Sent your location request to Member 2 (the NM circle) for 2 hours.",
  ]);
  expect(locationReviewText(differentTerms, [circle])).toContain("Member 2 (the NM circle) to share their location for 2 hours");
});


test("an explicit stop for everyone reviews every active outgoing grant before revocation", async () => {
  vi.clearAllMocks();
  const targets = ["Ankit", "Maya"].map(label => ({ label, grantId: label, personUserId: label }));
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
  vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([{ label: "Outgoing", targets, requiresSelection: true }]);
  for (const target of targets) {
    const plan = { planId: target.grantId, grantId: target.grantId, personUserId: target.personUserId,
      personDisplayLabel: target.label, action: "stop" as const, status: "pending" as const };
    vi.mocked(expandMainLocationTarget).mockResolvedValueOnce([target]);
    vi.mocked(prepareMainLocationPlan).mockResolvedValueOnce(plan);
    vi.mocked(executeMainLocationPlan).mockResolvedValueOnce({ ...plan, status: "executed", receipt: { grantId: target.grantId } });
  }
  let reply: LocationConversationReply | null = null;
  const text = vi.fn();
  render(<LocationChatActionPanel proposal={{ id: "stop-all", action: "stop", direction: "all", conversation: true }}
    ownerId="owner" token="token" allowReview onUnlock={() => {}} onConversationText={text}
    onConversationReply={(_id, handle) => { reply = handle; }} />);
  await waitFor(() => expect(text.mock.lastCall?.[1]).toContain("Stop sharing your location with Ankit and Maya?"));
  expect(executeMainLocationPlan).not.toHaveBeenCalled();
  act(() => { expect(reply!("yes")).toBe(true); });
  await waitFor(() => expect(text.mock.lastCall?.[1]).toContain("Stopped sharing your location with Ankit and Maya."));
  expect(executeMainLocationPlan).toHaveBeenCalledTimes(2);
});

const paused = {
  user_id: "owner",
  sharing_state: "on", sharing_enabled: true, precision: "precise",
  sharing_consent_version: "v1", sharing_consent_accepted_at: null,
  sharing_enabled_at: null, sharing_disabled_at: null,
  os_permission_reported: "granted", os_permission_reported_at: null,
  paused_until: "2090-01-01T12:00:00.000Z", is_paused: true,
  sharingState: "on", sharingEnabled: true, sharingConsentVersion: "v1",
  sharingConsentAcceptedAt: null, osPermissionReported: "granted",
  pausedUntil: "2090-01-01T12:00:00.000Z", isPaused: true,
} as const;

test("stopAll and pause_updates execute inline E2E actions and parse new proposal terms", async () => {
  vi.clearAllMocks();
  const parsed = parseMainLocationProposal({
    id: "11111111-1111-4111-8111-111111111111",
    type: "location.chat_action",
    action: "share_live",
    people: ["Maya"],
    shareMode: "static_pin",
    precision: "city",
  });
  expect(parsed?.shareMode).toBe("static_pin");
  expect(parsed?.precision).toBe("city");

  vi.mocked(OneLocationService.getState).mockResolvedValueOnce({
    recipients: [],
    ownerGrants: [{ id: "g1", ownerUserId: "owner", recipientUserId: "maya", status: "active", expiresAt: location.expiry }],
    receivedGrants: [],
    requests: [],
    referrals: [],
    publicInvites: [],
    publicInviteSubmissions: [],
    capabilityScopes: [],
  } as never);
  render(<LocationChatActionPanel proposal={{ id: "stop-all-e2e", action: "stop", stopAll: true }} ownerId="owner" token="token" allowReview onUnlock={() => {}} />);
  // Safety negative control: stopAll must NOT auto-execute on mount before explicit confirmation.
  expect(OneLocationService.revokeAllOwnerGrants).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", { name: "Stop all shares" }));
  await waitFor(() => expect(OneLocationService.revokeAllOwnerGrants).toHaveBeenCalledWith({
    vaultOwnerToken: "token", includeSos: true, includePublicLinks: true, includeNearbyCheckIn: true,
  }));
  expect(await screen.findByText(/Stopped 2 active shares/)).toBeTruthy();
  expect(screen.getByText("Sharing stopped")).toBeTruthy();
  expect(screen.queryByText("Stop all location sharing")).toBeNull();
  // Safety negative control: emergency_share (SMS / Save My Soul) must NOT auto-execute on mount.
  render(<LocationChatActionPanel proposal={{ id: "sms-emergency-1", action: "emergency_share", durationHours: 1 }} ownerId="owner" token="token" allowReview onUnlock={() => {}} />);
  expect(OneLocationService.startEmergencyOverride).not.toHaveBeenCalled();
  expect(await screen.findByRole("button", { name: "Start SMS alert" })).toBeTruthy();

  const finished = vi.fn();
  vi.mocked(pauseLocationUpdates).mockResolvedValueOnce(paused);
  render(<LocationChatActionPanel onReviewFinished={finished} proposal={{ id: "pause-2h", action: "pause_updates", durationHours: 2 }} ownerId="owner" token="token" allowReview onUnlock={() => {}} />);
  expect(pauseLocationUpdates).not.toHaveBeenCalled();
  expect(screen.getByText(/Pause.*2 hours/)).toBeTruthy();
  fireEvent.click(await screen.findByRole("button", { name: "Pause updates" }));
  await waitFor(() => expect(pauseLocationUpdates).toHaveBeenCalledWith("token", 2));
  const resume = await screen.findByRole("button", { name: "Resume now" });
  expect(finished).toHaveBeenLastCalledWith("pause-2h", true);
  expect(readOneLocationControlState("owner").paused).toBe(true);
  try {
    location.trusted = false;
    fireEvent.click(resume);
    expect(resumeLocationUpdates).not.toHaveBeenCalled();
  } finally {
    location.trusted = true;
  }
  vi.mocked(resumeLocationUpdates).mockResolvedValueOnce({
    ...paused, paused_until: null, pausedUntil: null, is_paused: false, isPaused: false,
  });
  fireEvent.click(resume);
  expect(await screen.findByText(/Location updates resumed/)).toBeTruthy();
  expect(pauseLocationUpdates).toHaveBeenCalledTimes(1);
  expect(resumeLocationUpdates).toHaveBeenCalledTimes(1);
  expect(readOneLocationControlState("owner").paused).toBe(false);
});

test.each([
  ["runs", "stops everything except an SMS alert at once", {}],
  ["asks", "keeps the question while an SMS alert is running", { shareKind: "sos" }],
])("a request to stop all sharing %s: %s", async (outcome, _why, extra) => {
  vi.clearAllMocks();
  vi.mocked(OneLocationService.getState).mockResolvedValueOnce({
    recipients: [], receivedGrants: [], requests: [], referrals: [], publicInvites: [], publicInviteSubmissions: [], capabilityScopes: [],
    ownerGrants: [{ id: "g1", ownerUserId: "owner", recipientUserId: "maya", status: "active", expiresAt: location.expiry, ...extra }],
  } as never);
  render(<LocationChatActionPanel proposal={{ id: `stop-all-${outcome}`, action: "stop", stopAll: true, autoExecute: true }} ownerId="owner" token="token" allowReview onUnlock={() => {}} />);
  if (outcome === "runs") {
    await waitFor(() => expect(OneLocationService.revokeAllOwnerGrants).toHaveBeenCalledWith({
      vaultOwnerToken: "token", includeSos: false, includePublicLinks: true, includeNearbyCheckIn: true,
    }));
    return;
  }
  expect(await screen.findByRole("button", { name: "Stop all shares" })).toBeTruthy();
  expect(OneLocationService.revokeAllOwnerGrants).not.toHaveBeenCalled();
});

test("pausing runs at once when the owner asked for it", async () => {
  vi.clearAllMocks();
  vi.mocked(pauseLocationUpdates).mockResolvedValueOnce(paused);
  render(<LocationChatActionPanel proposal={{ id: "pause-asked", action: "pause_updates", durationHours: 2, autoExecute: true }} ownerId="pause-asked" token="token" allowReview onUnlock={() => {}} />);
  await waitFor(() => expect(pauseLocationUpdates).toHaveBeenCalledExactlyOnceWith("token", 2));
  forgetOneLocationControlPreference("pause-asked");
});

test.each(["existing", "newer"])("resuming a timed pause preserves a separate device pause (%s)", async timing => {
  const ownerId = "independent-pause";
  const setPaused = (value: boolean) => updateOneLocationControlState(ownerId, current => ({ ...current, paused: value }));
  setPaused(timing === "existing");
  try {
    vi.mocked(pauseLocationUpdates).mockResolvedValueOnce({ ...paused, user_id: ownerId });
    vi.mocked(resumeLocationUpdates).mockResolvedValueOnce({
      ...paused, user_id: ownerId, paused_until: null, pausedUntil: null, is_paused: false, isPaused: false,
    });
    render(<LocationChatActionPanel proposal={{ id: "timed", action: "pause_updates" }}
      ownerId={ownerId} token="token" allowReview onUnlock={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Pause updates" }));
    const resume = await screen.findByRole("button", { name: "Resume now" });
    if (timing === "newer") {
      setPaused(false);
      setPaused(true);
    }
    fireEvent.click(resume);
    expect(await screen.findByText(/still paused on this device/)).toBeTruthy();
    expect(readOneLocationControlState(ownerId).paused).toBe(true);
  } finally {
    forgetOneLocationControlPreference(ownerId);
  }
});

test.each([
  ["pause_updates", "Pause updates"],
  ["sos_stop", "Stop SMS alert"],
] as const)("%s requires a current, visible, trusted confirmation", (action, label) => {
  vi.clearAllMocks();
  const show = (allowReview: boolean, paused = false) => (
    <LocationChatActionPanel proposal={{ id: "review", action }} ownerId="owner" token="token"
      allowReview={allowReview} paused={paused} onUnlock={() => {}} />
  );
  const panel = render(show(true));
  const confirm = () => screen.getByRole("button", { name: label });
  try {
    location.trusted = false;
    fireEvent.click(confirm());
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
  } finally {
    location.trusted = true;
  }
  const hidden = confirm();
  panel.rerender(show(true, true));
  fireEvent.click(hidden);
  panel.rerender(show(false));
  expect(screen.queryByRole("button", { name: label })).toBeNull();
  panel.rerender(show(true));
  fireEvent.click(screen.getByRole("button", { name: "Not now" }));
  panel.rerender(show(true));
  expect(screen.queryByRole("button", { name: label })).toBeNull();
  expect(pauseLocationUpdates).not.toHaveBeenCalled();
  expect(OneLocationService.stopEmergencySos).not.toHaveBeenCalled();
});

test.each([
  ["pause", "transport"], ["pause", "invalid"],
  ["resume", "transport"], ["resume", "invalid"],
  ["stop", "transport"], ["stop", "invalid"], ["stop", "contradictory notification count"],
] as const)("retires %s on %s failure, including a delayed replay", async (operation, failure) => {
  vi.clearAllMocks();
  const publish = vi.fn();
  const action = operation === "stop" ? "sos_stop" : "pause_updates";
  const show = (allowReview: boolean) => (
    <LocationChatActionPanel proposal={{ id: "same-review", action }} ownerId="owner" token="token"
      allowReview={allowReview} onConversationText={publish} onUnlock={() => {}} />
  );
  const panel = render(show(true));
  const lost = new Error("lost response");
  if (operation === "resume") {
    vi.mocked(pauseLocationUpdates).mockResolvedValueOnce(paused);
    fireEvent.click(screen.getByRole("button", { name: "Pause updates" }));
    await screen.findByRole("button", { name: "Resume now" });
    publish.mockClear();
  }
  if (operation === "stop") {
    if (failure === "transport") vi.mocked(OneLocationService.stopEmergencySos).mockRejectedValueOnce(lost);
    else vi.mocked(OneLocationService.stopEmergencySos).mockResolvedValueOnce({
      status: "sos_stopped", revokedCount: 1, revokedGrantIds: failure === "invalid" ? [] : ["g1"],
      notifiedRecipients: failure === "invalid" ? 1 : 2,
    });
  } else {
    const mutate = vi.mocked(operation === "resume" ? resumeLocationUpdates : pauseLocationUpdates);
    if (failure === "transport") mutate.mockRejectedValueOnce(lost);
    else mutate.mockResolvedValueOnce({
      ...paused, user_id: undefined, is_paused: false, paused_until: null, pausedUntil: null, isPaused: false,
    });
  }

  const label = { pause: "Pause updates", resume: "Resume now", stop: "Stop SMS alert" }[operation];
  const button = screen.getByRole("button", { name: label });
  await act(async () => {
    fireEvent.click(button);
    await Promise.resolve();
    fireEvent.click(button);
  });
  panel.rerender(show(false));
  panel.rerender(show(true));
  expect(screen.getByText(/Check Location for the current status/)).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
  expect(publish).not.toHaveBeenCalled();
  expect(pauseLocationUpdates).toHaveBeenCalledTimes(operation === "stop" ? 0 : 1);
  expect(resumeLocationUpdates).toHaveBeenCalledTimes(operation === "resume" ? 1 : 0);
  expect(OneLocationService.stopEmergencySos).toHaveBeenCalledTimes(operation === "stop" ? 1 : 0);
});

test("duplicate clicks and late SOS results cannot consume a new review", async () => {
  vi.clearAllMocks();
  const publish = vi.fn();
  let finish!: (value: Awaited<ReturnType<typeof OneLocationService.stopEmergencySos>>) => void;
  vi.mocked(OneLocationService.stopEmergencySos).mockImplementationOnce(() =>
    new Promise(resolve => { finish = resolve; }));
  const show = (token: string) => (
    <LocationChatActionPanel proposal={{ id: "sos", action: "sos_stop" }} ownerId="owner" token={token}
      allowReview onConversationText={publish} onUnlock={() => {}} />
  );
  const panel = render(show("original"));
  const stop = screen.getByRole("button", { name: "Stop SMS alert" });
  fireEvent.click(stop);
  fireEvent.click(stop);
  panel.rerender(show("refreshed"));
  await act(async () => {
    finish({ status: "sos_stopped", revokedCount: 1, revokedGrantIds: ["g1"], notifiedRecipients: 1 });
  });
  expect(OneLocationService.stopEmergencySos).toHaveBeenCalledTimes(1);
  expect(publish).not.toHaveBeenCalled();
  expect(screen.getByText(/Check Location for the current status/)).toBeTruthy();
  expect(screen.queryByText(/Trusted contacts notified/)).toBeNull();
});

test("parses and classifies focused E2E proposals for forget history, default precision, never-share-history, circle member ops, and ETA", () => {
  const forget = parseMainLocationProposal({
    id: "22222222-2222-4222-8222-222222222222",
    type: "location.chat_action",
    action: "forget_location_history",
    historyDays: 7,
  });
  expect(forget?.action).toBe("forget_location_history");
  expect(forget?.historyDays).toBe(7);

  const approxSettings = parseMainLocationProposal({
    id: "33333333-3333-4333-8333-333333333333",
    type: "location.chat_action",
    action: "manage_settings",
    precision: "approximate",
  });
  expect(approxSettings?.precision).toBe("approximate");

  const neverHistory = parseMainLocationProposal({
    id: "44444444-4444-4444-8444-444444444444",
    type: "location.chat_action",
    action: "manage_settings",
    neverShareHistory: true,
  });
  expect(neverHistory?.neverShareHistory).toBe(true);

  const circleAdd = parseMainLocationProposal({
    id: "55555555-5555-4555-8555-555555555555",
    type: "location.chat_action",
    action: "manage_circles",
    circles: ["Family"],
    people: ["Alka"],
    circleMemberOp: "add",
  });
  expect(circleAdd?.circleMemberOp).toBe("add");

  const etaShare = parseMainLocationProposal({
    id: "66666666-6666-4666-8666-666666666666",
    type: "location.chat_action",
    action: "share_live",
    people: ["Ankit"],
    includeEta: true,
    destination: "KPR Hall",
    endsAt: "2026-11-30T21:30:00+05:30",
  });
  expect(etaShare?.includeEta).toBe(true);
  expect(etaShare?.destination).toBe("KPR Hall");
});

test("parses and executes next-44 E2E flows: SOS stop/test, referral, bulk public link revoke, circle create, and conversational check-in", async () => {
  vi.clearAllMocks();
  const parsedSos = parseMainLocationProposal({
    id: "77777777-7777-4777-8777-777777777777",
    type: "location.chat_action",
    action: "emergency_share",
    durationHours: 1,
  });
  expect(parsedSos?.durationHours).toBe(1);
  // Negative control: emergency_share > 2h is rejected
  expect(parseMainLocationProposal({
    id: "77777777-7777-4777-8777-777777777778",
    type: "location.chat_action",
    action: "emergency_share",
    durationHours: 5,
  })).toBeNull();

  const parsedDep = parseMainLocationProposal({
    id: "88888888-8888-4888-8888-888888888888",
    type: "location.chat_action",
    action: "set_geofence",
    geofenceTrigger: "check_in_on_departure",
    geofencePlace: "Office",
    people: ["Alka"],
    checkInMessage: "Left office",
  });
  expect(parsedDep?.geofenceTrigger).toBe("check_in_on_departure");
  expect(parsedDep?.checkInMessage).toBe("Left office");

  // LOC-056: Safe stop SOS (explicit confirmation required when an active SOS grant exists)
  vi.mocked(OneLocationService.getState).mockResolvedValueOnce({
    recipients: [],
    ownerGrants: [{ id: "sos-g1", ownerUserId: "owner", recipientUserId: "u-contact", status: "active", shareKind: "sos", expiresAt: "2090-01-01T12:00:00Z" }],
    receivedGrants: [], requests: [], referrals: [], publicInvites: [], publicInviteSubmissions: [], capabilityScopes: [],
  } as unknown as Awaited<ReturnType<typeof OneLocationService.getState>>);
  render(<LocationChatActionPanel proposal={{ id: "sos-stop-1", action: "sos_stop" }} ownerId="owner" token="token" allowReview onUnlock={() => {}} />);
  expect(OneLocationService.stopEmergencySos).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", { name: "Stop SMS alert" }));
  await waitFor(() => expect(OneLocationService.stopEmergencySos).toHaveBeenCalledWith("token"));
  expect(await screen.findByText(/Your SMS contacts notified you are safe/)).toBeTruthy();

  // LOC-059: Dry-run SMS alert test requires explicit tap and sends no location
  render(<LocationChatActionPanel proposal={{ id: "sos-test-1", action: "sos_test" }} ownerId="owner" token="token" allowReview onUnlock={() => {}} />);
  expect(OneLocationService.testEmergencySos).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", { name: "Run SMS dry-run test" }));
  await waitFor(() => expect(OneLocationService.testEmergencySos).toHaveBeenCalledWith("token"));
  expect(await screen.findByText(/no location sent, contacts not alerted/i)).toBeTruthy();

  // LOC-064: Bulk revoke public links without touching private shares
  vi.mocked(OneLocationService.getState).mockResolvedValueOnce({
    recipients: [], ownerGrants: [], receivedGrants: [], requests: [], referrals: [],
    publicInvites: [{ id: "pub-1", ownerUserId: "owner", status: "active", durationHours: 1, expiresAt: "2090-01-01T12:00:00Z" }],
    publicInviteSubmissions: [], capabilityScopes: [],
  } as unknown as Awaited<ReturnType<typeof OneLocationService.getState>>);
  render(<LocationChatActionPanel proposal={{ id: "revoke-links", action: "manage_links", stopAll: true }} ownerId="owner" token="token" allowReview onUnlock={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "Revoke all public links" }));
  await waitFor(() => expect(OneLocationService.revokePublicInvite).toHaveBeenCalledWith({ vaultOwnerToken: "token", inviteId: "pub-1" }));
  expect(await screen.findByText(/private shares remain active/i)).toBeTruthy();

  // LOC-070: Refer incoming location share using real receivedGrants ID
  vi.mocked(OneLocationService.getState).mockResolvedValueOnce({
    recipients: [{ userId: "ankit", displayName: "Ankit", canReceiveLocation: true }],
    ownerGrants: [],
    receivedGrants: [{ id: "inc-grant-9", ownerUserId: "jhumma", ownerDisplayName: "Jhumma", recipientUserId: "owner", status: "active", expiresAt: "2090-01-01T12:00:00Z" }],
    requests: [], referrals: [], publicInvites: [], publicInviteSubmissions: [], capabilityScopes: [],
  } as unknown as Awaited<ReturnType<typeof OneLocationService.getState>>);
  render(<LocationChatActionPanel proposal={{ id: "refer-1", action: "refer_location_share", sourceOwner: "Jhumma", people: ["Ankit"] }} ownerId="owner" token="token" allowReview onUnlock={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "Send referral" }));
  await waitFor(() => expect(OneLocationService.referRecipient).toHaveBeenCalledWith({ vaultOwnerToken: "token", grantId: "inc-grant-9", referredUserId: "ankit" }));

  // LOC-084: Create Circle invites members (never claims auto-joined)
  vi.mocked(OneLocationService.getState).mockResolvedValueOnce({
    recipients: [{ userId: "ankit", displayName: "Ankit", canReceiveLocation: true }],
    ownerGrants: [], receivedGrants: [], requests: [], referrals: [], publicInvites: [], publicInviteSubmissions: [], capabilityScopes: [],
  } as unknown as Awaited<ReturnType<typeof OneLocationService.getState>>);
  render(<LocationChatActionPanel proposal={{ id: "create-c", action: "manage_circles", circleMemberOp: "create", circles: ["Pune Weekend"], people: ["Ankit"] }} ownerId="owner" token="token" allowReview onUnlock={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "Create Circle" }));
  await waitFor(() => expect(OneLocationService.createNamedCircle).toHaveBeenCalledWith({ vaultOwnerToken: "token", name: "Pune Weekend", kind: "other" }));
  expect(await screen.findByText(/added Ankit/i)).toBeTruthy();

  // LOC-046: Conversational check-in actually renders in Main Chat as GPS-grounded Check in nearby
  updateOneLocationControlState("owner", (current) => ({ ...current, paused: false }));
  vi.mocked(getLocationAccountSettings).mockResolvedValueOnce({ sharing_state: "on", precision: "precise", is_paused: false } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
  render(<LocationChatActionPanel proposal={{ id: "chk-1", action: "nearby_check_in", checkInPlace: "Pune Airport" }} ownerId="owner" token="token" allowReview onUnlock={() => {}} onConversationText={vi.fn()} />);
  // Wait for the real lazy module before checking its controls on a cold runner.
  await act(async () => { await import("../location-chat-action/location-chat-check-in"); });
  expect(await screen.findByRole("button", { name: "Check in here" })).toBeVisible();
});

test("conversational list_shares emits empty share status text via onConversationText", async () => {
  vi.clearAllMocks();
  vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([{ label: "Location", targets: [] }]);
  const text = vi.fn();
  render(
    <LocationChatActionPanel
      proposal={{ id: "list-empty-1", action: "list_shares", direction: "outgoing", conversation: true }}
      ownerId="owner"
      token="token"
      allowReview
      onUnlock={() => {}}
      onConversationText={text}
    />,
  );
  await waitFor(() =>
    expect(text).toHaveBeenCalledWith(
      "list-empty-1",
      "There are no active location shares, temporary links, or check-ins.",
    ),
  );
});

test("conversational incoming list_shares emits incoming-specific empty text without denying check-ins", async () => {
  vi.clearAllMocks();
  vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([{ label: "Location", targets: [] }]);
  const text = vi.fn();
  render(
    <LocationChatActionPanel
      proposal={{ id: "list-empty-incoming-1", action: "list_shares", direction: "incoming", conversation: true }}
      ownerId="owner"
      token="token"
      allowReview
      onUnlock={() => {}}
      onConversationText={text}
    />,
  );
  await waitFor(() =>
    expect(text).toHaveBeenCalledWith(
      "list-empty-incoming-1",
      "No one is currently sharing their location with you.",
    ),
  );
});

test("setup-required first-use proposal clears placeholder conversation text while showing setup card", async () => {
  vi.clearAllMocks();
  vi.mocked(getLocationAccountSettings).mockResolvedValueOnce({
    sharing_state: "unset",
    sharing_consent_accepted_at: null,
  } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
  const text = vi.fn();
  render(
    <LocationChatActionPanel
      proposal={{ id: "setup-text-1", action: "share_private", people: ["Neelesh"], durationHours: 0.25, conversation: true }}
      ownerId="owner"
      token="token"
      allowReview
      onUnlock={() => {}}
      onFirstUse={vi.fn(async () => true)}
      onConversationText={text}
    />,
  );
  expect(await screen.findByText("Set up Location first")).toBeVisible();
  expect(screen.getByRole("button", { name: "Turn on & continue" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Open Location setup" })).toBeVisible();
  await waitFor(() =>
    expect(text).toHaveBeenCalledWith("setup-text-1", "Set up Location before running this action."),
  );
});

test("F31: treats Location as set up when selfPreviewEnabled is active and syncs settings in background", async () => {
  vi.clearAllMocks();
  const ownerId = "f31-owner";
  updateOneLocationControlState(ownerId, (current) => ({ ...current, paused: false, selfPreviewEnabled: true }));
  try {
    vi.mocked(getLocationAccountSettings).mockResolvedValue({
      sharing_state: "unset",
      sharing_consent_accepted_at: null,
      precision: "precise",
    } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
    vi.mocked(updateLocationAccountSettings).mockResolvedValueOnce({
      settings: {
        sharing_state: "on",
        sharing_enabled: true,
        precision: "precise",
        sharing_consent_version: LOCATION_SHARING_CONSENT_VERSION,
        sharing_consent_accepted_at: "2026-01-01T00:00:00Z",
      },
    } as Awaited<ReturnType<typeof updateLocationAccountSettings>>);
    vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
    const target = { label: "Ankit", personUserId: "ankit" };
    vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([{ label: "Ankit", targets: [target] }]);
    vi.mocked(prepareMainLocationPlan).mockResolvedValueOnce({
      planId: "f31-plan",
      action: "share_live",
      status: "pending",
      personUserId: "ankit",
      personDisplayLabel: "Ankit",
      durationHours: 1,
      durationMode: "timed",
    });
    const onFirstUse = vi.fn(async () => true);
    const text = vi.fn();
    render(
      <LocationChatActionPanel
        proposal={{ id: "f31-prop", action: "share_live", people: ["Ankit"], durationHours: 1, conversation: true }}
        ownerId={ownerId}
        token="token"
        allowReview
        onUnlock={() => {}}
        onFirstUse={onFirstUse}
        onConversationText={text}
      />,
    );
    await waitFor(() =>
      expect(text.mock.lastCall?.[1]).toContain("Share your live location with Ankit for 1 hour?"),
    );
    expect(screen.queryByText("Set up Location first")).toBeNull();
    expect(onFirstUse).not.toHaveBeenCalled();
    expect(updateLocationAccountSettings).toHaveBeenCalledWith("token", {
      sharingState: "on",
      consentVersion: LOCATION_SHARING_CONSENT_VERSION,
    });
  } finally {
    forgetOneLocationControlPreference(ownerId);
  }
});

test("F14: Turn on & continue enables sharing inline for a connected person without forcing Location setup", async () => {
  vi.clearAllMocks();
  const ownerId = "f14-owner";
  forgetOneLocationControlPreference(ownerId);
  const onSettings = {
    sharing_state: "on",
    sharing_enabled: true,
    precision: "precise",
    sharing_consent_version: LOCATION_SHARING_CONSENT_VERSION,
    sharing_consent_accepted_at: "2026-01-01T00:00:00Z",
  } as Awaited<ReturnType<typeof getLocationAccountSettings>>;
  vi.mocked(getLocationAccountSettings).mockResolvedValueOnce({
    sharing_state: "unset",
    sharing_consent_accepted_at: null,
    precision: "precise",
  } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
  vi.mocked(updateLocationAccountSettings).mockResolvedValueOnce({
    settings: onSettings,
  } as Awaited<ReturnType<typeof updateLocationAccountSettings>>);
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
  const target = { label: "Neelesh", personUserId: "neelesh" };
  vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([{ label: "Neelesh", targets: [target] }]);
  vi.mocked(prepareMainLocationPlan).mockResolvedValueOnce({
    planId: "f14-plan",
    action: "share_live",
    status: "pending",
    personUserId: "neelesh",
    personDisplayLabel: "Neelesh",
    durationHours: 1,
    durationMode: "timed",
  });
  const onFirstUse = vi.fn(async () => true);
  const text = vi.fn();
  render(
    <LocationChatActionPanel
      proposal={{ id: "f14-prop", action: "share_live", people: ["Neelesh"], durationHours: 1, conversation: true }}
      ownerId={ownerId}
      token="token"
      allowReview
      onUnlock={() => {}}
      onFirstUse={onFirstUse}
      onConversationText={text}
    />,
  );
  const quickBtn = await screen.findByRole("button", { name: "Turn on & continue" });
  fireEvent.click(quickBtn);
  await waitFor(() =>
    expect(text.mock.lastCall?.[1]).toContain("Share your live location with Neelesh for 1 hour?"),
  );
  expect(onFirstUse).not.toHaveBeenCalled();
  expect(updateLocationAccountSettings).toHaveBeenCalledWith("token", {
    sharingState: "on",
    consentVersion: LOCATION_SHARING_CONSENT_VERSION,
  });
});

test("F15 & F16: expired review shows Try again preserving recipient/duration and capture failure matches Try again button", async () => {
  vi.clearAllMocks();
  const ownerId = "f15-owner";
  forgetOneLocationControlPreference(ownerId);
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
  const publicKeyJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const target = { label: "Ankit", personUserId: "ankit" };
  const expiredPlan = {
    planId: "plan-old",
    action: "share_live" as const,
    status: "pending" as const,
    personUserId: "ankit",
    personDisplayLabel: "Ankit",
    durationHours: 2,
    durationMode: "timed" as const,
    expiresAt: new Date(Date.now() - 10_000).toISOString(),
    recipientKey: { keyId: "ankit-key", publicKeyJwk },
  };
  const freshPlan = {
    ...expiredPlan,
    planId: "plan-fresh",
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  };
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
  vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([{ label: "Ankit", targets: [target] }]);
  vi.mocked(getLocationAccountSettings).mockResolvedValue({
    sharing_state: "on",
    precision: "precise",
  } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
  vi.mocked(prepareMainLocationPlan)
    .mockResolvedValueOnce(expiredPlan)
    .mockResolvedValueOnce(freshPlan);
  vi.mocked(OneLocationService.captureCurrentPosition)
    .mockRejectedValueOnce(new Error("Could not get your location."))
    .mockResolvedValue({ latitude: 18.52, longitude: 73.85, capturedAt: new Date().toISOString(), sourcePlatform: "web" });

  const text = vi.fn();
  render(
    <LocationChatActionPanel
      proposal={{ id: "f15-prop", action: "share_live", people: ["Ankit"], durationHours: 2, conversation: true }}
      ownerId={ownerId}
      token="token"
      allowReview
      onUnlock={() => {}}
      onConversationText={text}
    />,
  );
  const shareBtn = await screen.findByRole("button", { name: "Share live location" });
  // F16: first tap hits GPS capture failure -> text matches Try again button
  fireEvent.click(shareBtn);
  await waitFor(() =>
    expect(text.mock.lastCall?.[1]).toBe("Could not get your location. Tap Try again to retry."),
  );
  const retryAfterCaptureBtn = await screen.findByRole("button", { name: "Try again" });
  // F15: second tap captures GPS, hits expired plan -> staleReview shows Try again + Cancel
  fireEvent.click(retryAfterCaptureBtn);
  await waitFor(() =>
    expect(text.mock.lastCall?.[1]).toContain("This Location review expired. Tap Try again for a fresh review."),
  );
  const staleRetryBtn = await screen.findByRole("button", { name: "Try again" });
  expect(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
  fireEvent.click(staleRetryBtn);
  // Re-prepares the EXACT same recipient and duration (2 hours) with a new attemptId!
  await waitFor(() => expect(prepareMainLocationPlan).toHaveBeenCalledTimes(2));
  expect(prepareMainLocationPlan).toHaveBeenNthCalledWith(
    2,
    "token",
    expect.objectContaining({ action: "share_live", durationHours: 2, attemptId: expect.any(String) }),
    expect.objectContaining({ personUserId: "ankit" }),
  );
  expect(await screen.findByRole("button", { name: "Share live location" })).toBeVisible();
});

test("typing yes on an expired review prepares a fresh one and sends nothing", async () => {
  vi.clearAllMocks();
  const ownerId = "typed-yes-owner";
  forgetOneLocationControlPreference(ownerId);
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
  const publicKeyJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const expired = {
    planId: "plan-old", action: "share_live" as const, status: "pending" as const, personUserId: "maya",
    personDisplayLabel: "Maya", durationHours: 2, durationMode: "timed" as const,
    expiresAt: new Date(Date.now() - 10_000).toISOString(), recipientKey: { keyId: "maya-key", publicKeyJwk },
  };
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
  vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([
    { label: "Maya", targets: [{ label: "Maya", personUserId: "maya" }] },
  ]);
  vi.mocked(getLocationAccountSettings).mockResolvedValue({
    sharing_state: "on", precision: "precise",
  } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
  vi.mocked(prepareMainLocationPlan).mockResolvedValueOnce(expired).mockResolvedValueOnce({
    ...expired, planId: "plan-fresh", expiresAt: new Date(Date.now() + 600_000).toISOString(),
  });
  vi.mocked(OneLocationService.captureCurrentPosition).mockResolvedValue({
    latitude: 18.52, longitude: 73.85, capturedAt: new Date().toISOString(), sourcePlatform: "web",
  });
  const text = vi.fn();
  let reply: LocationConversationReply | null = null;
  render(
    <LocationChatActionPanel
      proposal={{ id: "typed-yes", action: "share_live", people: ["Maya"], durationHours: 2, conversation: true }}
      ownerId={ownerId} token="token" allowReview onUnlock={() => {}} onConversationText={text}
      onConversationReply={(_id, handler) => { reply = handler; }}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Share live location" }));
  await waitFor(() => expect(text.mock.lastCall?.[1]).toContain("This Location review expired."));
  act(() => { expect(reply!("yes")).toBe(true); });
  await waitFor(() => expect(prepareMainLocationPlan).toHaveBeenCalledTimes(2));
  expect(await screen.findByRole("button", { name: "Share live location" })).toBeVisible();
  expect(executeMainLocationPlan).not.toHaveBeenCalled();
});

test("F30: self-location card displays resolved place/address in words above the map", async () => {
  vi.clearAllMocks();
  vi.mocked(getLocationAccountSettings).mockResolvedValue({
    sharing_state: "on",
    precision: "precise",
  } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
  vi.mocked(OneLocationService.captureCurrentPosition).mockResolvedValueOnce({
    latitude: 18.5204,
    longitude: 73.8567,
    capturedAt: new Date().toISOString(),
    sourcePlatform: "web",
  });
  vi.mocked(OneLocationService.reverseGeocode).mockResolvedValueOnce({
    name: "Koregaon Park",
    formattedAddress: "Lane 7, Koregaon Park, Pune, Maharashtra",
    countryCode: "IN",
  });
  render(
    <LocationChatActionPanel
      proposal={{ id: "self-geo", action: "view_self" }}
      ownerId="f30-owner"
      token="owner-token"
      allowReview
      onUnlock={() => {}}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Show current location" }));
  expect(
    await screen.findByText("Koregaon Park · Lane 7, Koregaon Park, Pune, Maharashtra"),
  ).toBeVisible();
  expect(OneLocationService.reverseGeocode).toHaveBeenCalledWith({
    vaultOwnerToken: "owner-token",
    lat: 18.5204,
    lng: 73.8567,
  });
});

test("F32: settled stop card title reads Sharing stopped instead of Stop sharing", async () => {
  vi.clearAllMocks();
  vi.mocked(restoreMainLocationPlans).mockReset();
  vi.mocked(restoreMainLocationPlans).mockResolvedValue([]);
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([
    {
      planId: "stop-done-1",
      action: "stop",
      status: "executed",
      personDisplayLabel: "Priya",
      receipt: { grantId: "revoked-grant" },
    },
  ]);
  render(
    <LocationChatActionPanel
      proposal={{ id: "stop-settled", action: "stop", people: ["Priya"] }}
      ownerId="f32-owner"
      token="owner-token"
      allowReview
      onUnlock={() => {}}
    />,
  );
  expect(await screen.findByText("Sharing stopped")).toBeVisible();
  expect(screen.queryByText("Stop sharing")).toBeNull();
});

test("Latency addendum: shows inline Checking Location status while pending and fast-paths cached settings", async () => {
  vi.clearAllMocks();
  const ownerId = "latency-owner";
  forgetOneLocationControlPreference(ownerId);
  let resolveSettings!: (value: Awaited<ReturnType<typeof getLocationAccountSettings>>) => void;
  vi.mocked(getLocationAccountSettings).mockImplementationOnce(
    () => new Promise((resolve) => { resolveSettings = resolve; }),
  );
  const view = render(
    <LocationChatActionPanel
      proposal={{ id: "pending-setup", action: "share_live", people: ["Priya"], durationHours: 1, conversation: true }}
      ownerId={ownerId}
      token="token"
      allowReview
      onUnlock={() => {}}
      onFirstUse={vi.fn(async () => true)}
      onConversationText={vi.fn()}
    />,
  );
  expect(screen.getByRole("status")).toHaveTextContent("Checking Location…");
  resolveSettings({ sharing_state: "unset", sharing_consent_accepted_at: null } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
  await screen.findByText("Set up Location first");
  view.unmount();

  // Cached fast-path: starts immediately without waiting on getLocationAccountSettings!
  vi.mocked(LocationAccountSettingsResource.peek).mockReturnValue({
    status: "ready",
    settings: { sharing_state: "on", sharing_consent_accepted_at: "2026-01-01T00:00:00Z", precision: "precise" } as Awaited<ReturnType<typeof getLocationAccountSettings>>,
    error: null,
  });
  vi.mocked(getLocationAccountSettings).mockImplementationOnce(() => new Promise(() => {}));
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
  vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([
    { label: "Priya", targets: [{ label: "Priya", personUserId: "priya" }] },
  ]);
  vi.mocked(prepareMainLocationPlan).mockResolvedValueOnce({
    planId: "fast-plan",
    action: "share_live",
    status: "pending",
    personUserId: "priya",
    personDisplayLabel: "Priya",
    durationHours: 1,
    durationMode: "timed",
  });
  const fastText = vi.fn();
  render(
    <LocationChatActionPanel
      proposal={{ id: "cached-setup", action: "share_live", people: ["Priya"], durationHours: 1, conversation: true }}
      ownerId={ownerId}
      token="token"
      allowReview
      onUnlock={() => {}}
      onFirstUse={vi.fn(async () => true)}
      onConversationText={fastText}
    />,
  );
  await waitFor(() =>
    expect(fastText.mock.lastCall?.[1]).toContain("Share your live location with Priya for 1 hour?"),
  );
  vi.mocked(LocationAccountSettingsResource.peek).mockReturnValue({
    status: "idle",
    settings: null,
    error: null,
  });
});

test("a review shows masked digits only for people who share a name, and a one-time send says it will not update", () => {
  const plan = (id: string, label = "Maya") => ({ planId: id, action: "share_live" as const, status: "pending" as const,
    personUserId: id, personDisplayLabel: label, durationHours: 0.5, durationMode: "timed" as const });
  const first = { label: "Maya", personUserId: "maya-1", detail: "Connection · ****1234" };
  const second = { label: "Maya", personUserId: "maya-2", detail: "Connection · ****9876" };
  expect(locationReviewText([plan("maya-1")], [first]))
    .toBe("Share your live location with Maya for 30 min? Tap Share live location to confirm, or Cancel.");
  expect(locationReviewText([plan("maya-1")], [first, second])).toContain("Maya (Connection · ****1234) for 30 min");
  expect(locationReviewText([{ ...plan("maya-1"), shareMode: "static_pin" as const }], [first]))
    .toBe("Send your current location once to Maya? It will not update. Tap Send current location to confirm, or Cancel.");
});

test("Try again after a partly delivered share reviews only the person who did not get it", async () => {
  vi.clearAllMocks();
  const ownerId = "partial-owner";
  forgetOneLocationControlPreference(ownerId);
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
  const publicKeyJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const targets = [{ label: "Maya", personUserId: "maya" }, { label: "Noor", personUserId: "noor" }];
  const plan = (id: string, label: string, lifetimeMs: number) => ({ planId: `plan-${id}`, action: "share_live" as const,
    status: "pending" as const, personUserId: id, personDisplayLabel: label, durationHours: 1, durationMode: "timed" as const,
    expiresAt: new Date(Date.now() + lifetimeMs).toISOString(), recipientKey: { keyId: `${id}-key`, publicKeyJwk } });
  const delivered = plan("maya", "Maya", 600_000);
  vi.mocked(OneLocationService.getPermissionState).mockResolvedValue({ state: "granted", precise: true } as Awaited<ReturnType<typeof OneLocationService.getPermissionState>>);
  vi.mocked(OneLocationService.captureCurrentPosition).mockResolvedValue({ latitude: 18.52, longitude: 73.85, capturedAt: new Date().toISOString(), sourcePlatform: "web" });
  vi.mocked(getLocationAccountSettings).mockResolvedValue({ sharing_state: "on", precision: "precise" } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
  vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce(targets.map(target => ({ label: target.label, targets: [target] })));
  vi.mocked(prepareMainLocationPlan).mockResolvedValueOnce(delivered)
    .mockResolvedValueOnce(plan("noor", "Noor", -1_000)).mockResolvedValueOnce(plan("noor", "Noor", 600_000));
  vi.mocked(executeMainLocationPlan).mockResolvedValueOnce({ ...delivered, status: "executed" });
  render(<LocationChatActionPanel proposal={{ id: "partial", action: "share_live", people: ["Maya", "Noor"], durationHours: 1 }}
    ownerId={ownerId} token="token" allowReview onUnlock={() => {}} onConversationText={() => {}} onConversationReply={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "Share live location" }));
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  await screen.findByRole("button", { name: "Share live location" });
  expect(executeMainLocationPlan).toHaveBeenCalledOnce();
  expect(prepareMainLocationPlan).toHaveBeenCalledTimes(3);
  expect(prepareMainLocationPlan).toHaveBeenLastCalledWith("token", expect.anything(), expect.objectContaining({ personUserId: "noor" }));
});

test("Wave 11.2 Rows 48 & 60: cross-recipient compound share + ask names and executes request against explicit ask target", async () => {
  vi.clearAllMocks();
  const ownerId = "w112-compound-owner";
  forgetOneLocationControlPreference(ownerId);
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
  const publicKeyJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const neelesh = { label: "Neelesh Hushh - 1", personUserId: "user-neelesh" };
  const roopmann = { label: "ROOPMANN V", personUserId: "user-roopmann" };
  const sharePlan = {
    planId: "plan-share-neelesh",
    action: "share_live" as const,
    status: "pending" as const,
    personUserId: neelesh.personUserId,
    personDisplayLabel: neelesh.label,
    durationHours: 1,
    durationMode: "timed" as const,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    recipientKey: { keyId: "neelesh-key", publicKeyJwk },
  };
  const askPlan = {
    planId: "plan-ask-roopmann",
    action: "ask" as const,
    status: "pending" as const,
    personUserId: roopmann.personUserId,
    personDisplayLabel: roopmann.label,
    durationHours: 1,
    durationMode: "timed" as const,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  };

  vi.mocked(OneLocationService.getPermissionState).mockResolvedValue({ state: "granted", precise: true } as Awaited<ReturnType<typeof OneLocationService.getPermissionState>>);
  vi.mocked(OneLocationService.captureCurrentPosition).mockResolvedValue({ latitude: 18.52, longitude: 73.85, capturedAt: new Date().toISOString(), sourcePlatform: "web" });
  vi.mocked(getLocationAccountSettings).mockResolvedValue({ sharing_state: "on", precision: "precise" } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
  vi.mocked(resolveMainLocationChoices).mockImplementation(async ({ proposal }) => {
    if (proposal.action === "ask") {
      return [{ label: "ROOPMANN V", targets: [roopmann] }];
    }
    return [{ label: "Neelesh Hushh - 1", targets: [neelesh] }];
  });
  vi.mocked(prepareMainLocationPlan).mockImplementation(async (_token, draft) => {
    if (draft.action === "ask") return askPlan;
    return sharePlan;
  });
  vi.mocked(executeMainLocationPlan).mockImplementation(async (_token, planId) => {
    if (planId === askPlan.planId) {
      return { ...askPlan, status: "executed", receipt: { requestId: "req-roopmann-1" } };
    }
    return { ...sharePlan, status: "executed", receipt: { grantId: "grant-neelesh-1" } };
  });

  const text = vi.fn();
  render(
    <LocationChatActionPanel
      proposal={{ id: "w112-share", action: "share_live", people: ["Neelesh Hushh - 1"], durationHours: 1 }}
      companionProposals={[{ id: "w112-ask", action: "ask", people: ["ROOPMANN V"], durationHours: 1 }]}
      ownerId={ownerId}
      token="token"
      allowReview
      onUnlock={() => {}}
      onConversationText={text}
      onConversationReply={() => {}}
    />,
  );

  await waitFor(() => {
    expect(text.mock.lastCall?.[1]).toContain("ROOPMANN V’s location");
  });
  fireEvent.click(await screen.findByRole("button", { name: "Share & request" }));
  await waitFor(() => {
    expect(prepareMainLocationPlan).toHaveBeenCalledWith(
      "token",
      expect.objectContaining({ action: "ask" }),
      expect.objectContaining({ personUserId: "user-roopmann" }),
    );
  });
  expect(prepareMainLocationPlan).not.toHaveBeenCalledWith(
    "token",
    expect.objectContaining({ action: "ask" }),
    expect.objectContaining({ personUserId: "user-neelesh" }),
  );
  await waitFor(() => {
    expect(text.mock.lastCall?.[1]).toContain("Also sent a location request to ROOPMANN V");
  });
});

test("Wave 11.2 Row 57: cold single-name lookup pre-resolves Find People match before first paint", async () => {
  vi.clearAllMocks();
  const ownerId = "w112-row57-owner";
  forgetOneLocationControlPreference(ownerId);
  window.sessionStorage.clear();
  const { ApiService } = await import("@/lib/services/api-service");
  const { ConnectionsService } = await import("@/lib/services/connections-service");
  const idTokenSpy = vi.spyOn(ApiService, "getFirebaseIdToken").mockResolvedValue("firebase-tok");
  const dirSpy = vi.spyOn(ConnectionsService, "searchDirectory").mockResolvedValue({
    items: [
      {
        userId: "user-girisangar",
        displayName: "Girisangar J",
        email: null,
        photoUrl: null,
        relationship: "none",
      },
    ],
    page: 1,
    hasMore: false,
    totalCount: 1,
  });
  try {
    vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
    vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([{ label: "Girisangar", targets: [] }]);

    const text = vi.fn();
    render(
      <LocationChatActionPanel
        proposal={{ id: "w112-row57", action: "share_live", people: ["Girisangar"], durationHours: 1 }}
        ownerId={ownerId}
        token="token"
        allowReview
        onUnlock={() => {}}
        onConversationText={text}
        onConversationReply={() => {}}
      />,
    );

    const connectBtn = await screen.findByRole("button", { name: "Send connection request to Girisangar J" });
    expect(connectBtn).not.toBeDisabled();
    await waitFor(() => {
      expect(text.mock.lastCall?.[1]).toContain("Girisangar J is on Hussh (not connected yet)");
    });
  } finally {
    idTokenSpy.mockRestore();
    dirSpy.mockRestore();
  }
});

test("Wave 11.2 B5b: mixed-entity prompt renders Copy invite link alongside duration chips at terms stage", async () => {
  vi.clearAllMocks();
  const ownerId = "w112-b5b-owner";
  forgetOneLocationControlPreference(ownerId);
  window.sessionStorage.clear();
  const { ApiService } = await import("@/lib/services/api-service");
  const { ConnectionsService } = await import("@/lib/services/connections-service");
  const idTokenSpy = vi.spyOn(ApiService, "getFirebaseIdToken").mockResolvedValue("firebase-tok");
  const dirSpy = vi.spyOn(ConnectionsService, "searchDirectory").mockResolvedValue({
    items: [],
    page: 1,
    hasMore: false,
    totalCount: 0,
  });
  try {
    vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
    vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([
      { label: "Neelesh Hushh - 1", targets: [{ label: "Neelesh Hushh - 1", personUserId: "user-neelesh" }] },
      { label: "Vyomesh", targets: [] },
    ]);

    render(
      <LocationChatActionPanel
        proposal={{ id: "w112-b5b", action: "share_live", people: ["Neelesh Hushh - 1", "Vyomesh"] }}
        ownerId={ownerId}
        token="token"
        allowReview
        onUnlock={() => {}}
        onConversationText={() => {}}
        onConversationReply={() => {}}
      />,
    );

    expect(await screen.findByRole("button", { name: "1 hour" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Copy invite link for Vyomesh" })).toBeTruthy();
  } finally {
    idTokenSpy.mockRestore();
    dirSpy.mockRestore();
  }
});

test("restored settled nearby_check_in renders read-only result card immediately without GPS or network calls", async () => {
  vi.clearAllMocks();
  const ownerId = "owner-restored-checkin";
  const proposalId = "prop-restored-checkin-1";
  window.sessionStorage.clear();

  render(
    <LocationChatActionPanel
      proposal={{ id: proposalId, action: "nearby_check_in", conversation: true }}
      ownerId={ownerId}
      token="token"
      allowReview={false}
      persistedSettlement={{
        title: "Checked in nearby",
        status: "Checked in at B-21, Sukhdham Enclave for 30 minutes.",
      }}
      onUnlock={() => {}}
    />,
  );

  expect(screen.getByText("Checked in nearby")).toBeInTheDocument();
  expect(
    screen.getByText("Checked in at B-21, Sukhdham Enclave for 30 minutes."),
  ).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /check in/i })).toBeNull();
  expect(getLocationAccountSettings).not.toHaveBeenCalled();
  expect(OneLocationService.captureCurrentPosition).not.toHaveBeenCalled();
  expect(OneLocationService.nearbyPlaces).not.toHaveBeenCalled();
});

test("compound Share + Ask + nearby_check_in surfaces queued nearby check-in preview on review copy", async () => {
  vi.clearAllMocks();
  const ownerId = "owner-compound-nearby-preview";
  forgetOneLocationControlPreference(ownerId);

  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
  const publicKeyJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const neelesh = { personUserId: "user-neelesh", label: "Neelesh Meena" };
  const sharePlan = {
    planId: "plan-share-30",
    action: "share_live" as const,
    status: "pending" as const,
    personUserId: neelesh.personUserId,
    personDisplayLabel: neelesh.label,
    durationHours: 0.5,
    durationMode: "timed" as const,
    expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    recipientKey: { keyId: "neelesh-key", publicKeyJwk },
  };

  vi.mocked(OneLocationService.getPermissionState).mockResolvedValue({
    state: "granted",
    precise: true,
  } as Awaited<ReturnType<typeof OneLocationService.getPermissionState>>);
  vi.mocked(OneLocationService.captureCurrentPosition).mockResolvedValue({
    latitude: 18.52,
    longitude: 73.85,
    capturedAt: new Date().toISOString(),
    sourcePlatform: "web",
  });
  vi.mocked(getLocationAccountSettings).mockResolvedValue({
    sharing_state: "on",
    precision: "precise",
  } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
  vi.mocked(resolveMainLocationChoices).mockResolvedValue([{ label: "Neelesh Meena", targets: [neelesh] }]);
  vi.mocked(prepareMainLocationPlan).mockResolvedValue(sharePlan);

  const text = vi.fn();
  render(
    <LocationChatActionPanel
      proposal={{ id: "comp-share", action: "share_live", people: ["Neelesh"], durationHours: 0.5 }}
      companionProposals={[
        { id: "comp-ask", action: "ask", people: ["Neelesh"], durationHours: 0.5 },
        { id: "comp-nearby", action: "nearby_check_in" },
      ]}
      ownerId={ownerId}
      token="token"
      allowReview
      onUnlock={() => {}}
      onConversationText={text}
      onConversationReply={() => {}}
    />,
  );

  await waitFor(() => {
    expect(text.mock.lastCall?.[1]).toContain("Next up: your nearby check-in.");
  });
  expect(text.mock.lastCall?.[1]).toContain("Tap Share & request to confirm both, or Cancel.");
});

test("mixed compound Share & Request receipt reports unmatched person note once instead of twice", async () => {
  vi.clearAllMocks();
  const ownerId = "owner-compound-dedupe-unmatched";
  forgetOneLocationControlPreference(ownerId);

  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
  const publicKeyJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const neelesh = { personUserId: "user-neelesh", label: "Neelesh Meena" };
  const sharePlan = {
    planId: "plan-share-mixed",
    action: "share_live" as const,
    status: "pending" as const,
    personUserId: neelesh.personUserId,
    personDisplayLabel: neelesh.label,
    durationHours: 0.25,
    durationMode: "timed" as const,
    expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    recipientKey: { keyId: "neelesh-key", publicKeyJwk },
  };
  const askPlan = {
    planId: "plan-ask-mixed",
    action: "ask" as const,
    status: "pending" as const,
    personUserId: neelesh.personUserId,
    personDisplayLabel: neelesh.label,
    durationHours: 0.25,
    durationMode: "timed" as const,
  };

  vi.mocked(OneLocationService.getPermissionState).mockResolvedValue({
    state: "granted",
    precise: true,
  } as Awaited<ReturnType<typeof OneLocationService.getPermissionState>>);
  vi.mocked(OneLocationService.captureCurrentPosition).mockResolvedValue({
    latitude: 25.18,
    longitude: 75.87,
    capturedAt: new Date().toISOString(),
    sourcePlatform: "web",
  });
  vi.mocked(getLocationAccountSettings).mockResolvedValue({
    sharing_state: "on",
    precision: "precise",
  } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
  vi.mocked(resolveMainLocationChoices).mockResolvedValue([
    { label: "Neelesh Meena", targets: [neelesh] },
    { label: "Vyomesh", targets: [] },
  ]);
  vi.mocked(prepareMainLocationPlan).mockImplementation(async (_token, proposal) =>
    proposal.action === "ask" ? askPlan : sharePlan,
  );
  vi.mocked(executeMainLocationPlan).mockImplementation(async (_token, planId) =>
    planId === askPlan.planId
      ? {
          ...askPlan,
          status: "executed" as const,
          requestId: "req-1",
          nextExpiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        }
      : {
          ...sharePlan,
          status: "executed" as const,
          grantId: "grant-1",
        },
  );

  const text = vi.fn();
  render(
    <LocationChatActionPanel
      proposal={{ id: "mixed-share", action: "share_live", people: ["Neelesh Meena", "Vyomesh"], durationHours: 0.25 }}
      companionProposals={[
        { id: "mixed-ask", action: "ask", people: ["Neelesh Meena", "Vyomesh"], durationHours: 0.25 },
      ]}
      ownerId={ownerId}
      token="token"
      allowReview
      onUnlock={() => {}}
      onConversationText={text}
      onConversationReply={() => {}}
    />,
  );

  const confirmBtn = await screen.findByRole("button", { name: "Share & request" });
  fireEvent.click(confirmBtn);

  await waitFor(() => {
    const settledCopy = text.mock.lastCall?.[1] ?? "";
    expect(settledCopy).toContain("Also sent a location request to Neelesh Meena");
    const vyomeshNoteCount = (settledCopy.match(/Note:\s*Vyomesh/gi) ?? []).length;
    expect(vyomeshNoteCount).toBe(1);
  });
});

test("a review restored before the tap still requests from the person it was prepared for", async () => {
  vi.clearAllMocks();
  const ownerId = "owner-restored-pair";
  forgetOneLocationControlPreference(ownerId);
  const share = {
    planId: "plan-share", attemptId: "attempt-1", action: "share_live" as const, status: "pending" as const,
    personUserId: "ankit-shah", personDisplayLabel: "Ankit Shah", durationHours: 1, durationMode: "timed" as const,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  };
  vi.mocked(getLocationAccountSettings).mockResolvedValue({ sharing_state: "on" } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([share]);
  vi.mocked(resolveMainLocationChoices).mockResolvedValue([{ label: "Ankit", requiresSelection: true,
    targets: [{ label: "Ankit Rao", personUserId: "ankit-rao" }, { label: "Ankit Shah", personUserId: "ankit-shah" }] }]);
  const text = vi.fn();
  const view = render(<LocationChatActionPanel proposal={{ id: "restored-share", action: "share_live", people: ["Ankit"], durationHours: 1 }}
    companionProposals={[{ id: "restored-ask", action: "ask", people: ["Ankit"], durationHours: 1 }]}
    ownerId={ownerId} token="token" allowReview onUnlock={() => {}} onConversationText={text} onConversationReply={() => {}} />);
  await screen.findByRole("button", { name: "Share & request" });
  await waitFor(() => {
    expect(text.mock.lastCall?.[1] ?? "").toContain("We’ll also request their location for 1 hour right away.");
  });
  expect(executeMainLocationPlan).not.toHaveBeenCalled();

  // Someone else with a shared name is never folded into this tap.
  view.unmount();
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([{ ...share, personUserId: "priya", personDisplayLabel: "Priya" }]);
  render(<LocationChatActionPanel proposal={{ id: "restored-other", action: "share_live", people: ["Priya"], durationHours: 1 }}
    companionProposals={[{ id: "restored-other-ask", action: "ask", people: ["Ankit"], durationHours: 1 }]}
    ownerId={ownerId} token="token" allowReview onUnlock={() => {}} onConversationText={text} onConversationReply={() => {}} />);
  await screen.findByRole("button", { name: "Share live location" });
  await waitFor(() => {
    expect(text.mock.lastCall?.[1] ?? "").not.toContain("also request");
    expect(text.mock.lastCall?.[1] ?? "").toContain("Next up: Ask for location.");
  });
});

test.each([true, false])("a Circle request uses its own members and reads a shared roster once (share Circle: %s)", async (shareCircle) => {
  vi.clearAllMocks();
  const ownerId = `owner-circle-pair-${shareCircle}`;
  forgetOneLocationControlPreference(ownerId);
  const circle = { circleId: "jordan-circle", label: "Jordan" };
  const person = { personUserId: "jordan-person", label: "Jordan" };
  const member = { ...circle, personUserId: "alex", label: "Alex" };
  vi.mocked(getLocationAccountSettings).mockResolvedValue({ sharing_state: "on" } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
  vi.mocked(restoreMainLocationPlans).mockResolvedValueOnce([]);
  vi.mocked(resolveMainLocationChoices).mockImplementation(async ({ proposal }) => [
    { label: "Jordan", targets: [proposal.circles?.length ? circle : person] },
  ]);
  vi.mocked(expandMainLocationTarget).mockImplementation(async (_token, _owner, target) =>
    target.circleId ? [member] : [target]);
  vi.mocked(prepareMainLocationPlan).mockImplementation(async (_token, _draft, target) => ({
    planId: "plan-jordan", action: "share_live" as const, status: "pending" as const, personUserId: target.personUserId,
    personDisplayLabel: target.label, durationHours: 1, durationMode: "timed" as const,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  }));
  const text = vi.fn();
  render(<LocationChatActionPanel proposal={{ id: "share-jordan", action: "share_live", durationHours: 1,
    ...(shareCircle ? { circles: ["Jordan"] } : { people: ["Jordan"] }) }}
    companionProposals={[{ id: "ask-jordan", action: "ask", circles: ["Jordan"], durationHours: 1 }]}
    ownerId={ownerId} token="token" allowReview onUnlock={() => {}} onConversationText={text} onConversationReply={() => {}} />);
  await screen.findByRole("button", { name: "Share & request" });
  expect(vi.mocked(expandMainLocationTarget).mock.calls.filter(([, , target]) => target.circleId === circle.circleId)).toHaveLength(1);
  await waitFor(() => expect(text.mock.lastCall?.[1]).toContain("Alex’s location"));
  expect(executeMainLocationPlan).not.toHaveBeenCalled();
});
