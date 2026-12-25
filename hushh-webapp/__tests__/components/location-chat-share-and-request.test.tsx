import { resetCalendarChatFixture } from "./calendar-chat-workspace-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import frames from "../fixtures/location-share-and-request-from-server.json";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { executeMainLocationPlan, prepareMainLocationPlan, type MainLocationPlan } from "@/lib/agent/main-chat-location";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { OneLocationService } from "@/lib/one-location/service";
import { ApiService } from "@/lib/services/api-service";
import { ConnectionsService } from "@/lib/services/connections-service";

// Read once when the chat module loads.
vi.hoisted(() => { process.env.NEXT_PUBLIC_ONE_MAIN_CHAT_LOCATION_ENABLED = "true"; });

// Only the final send is replaced. The chat, the card and the people lookup are the real ones.
vi.mock("@/lib/agent/main-chat-location", async (original) => ({
  ...await original<object>(),
  restoreMainLocationPlans: vi.fn(async () => []),
  prepareMainLocationPlan: vi.fn(),
  executeMainLocationPlan: vi.fn(),
}));
vi.mock("@/lib/location/account-settings", async (original) => ({
  ...await original<object>(),
  getLocationAccountSettings: vi.fn(async () => ({ sharing_state: "on", precision: "precise" })),
}));

const SHAH = { userId: "ankit-shah", displayName: "Ankit Shah" };
const RAO = { userId: "ankit-rao", displayName: "Ankit Rao" };
const PRIYA = { userId: "priya", displayName: "Priya N" };
let connections: { userId: string; displayName: string }[] = [];

beforeEach(async () => {
  resetCalendarChatFixture();
  vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", "1");
  vi.spyOn(ApiService, "getFirebaseIdToken").mockResolvedValue("test-id-token");
  vi.spyOn(ConnectionsService, "searchDirectory").mockResolvedValue({ items: [], page: 1, hasMore: false, totalCount: 0 } as never);
  vi.spyOn(OneLocationService, "listCircles").mockResolvedValue([]);
  vi.spyOn(OneLocationService, "listRecipientsPage").mockImplementation(async ({ query }) => ({
    items: connections.filter(({ displayName }) => !query || displayName.toLowerCase().includes(query.toLowerCase())),
    page: 1, hasMore: false,
  }) as never);
  vi.spyOn(OneLocationService, "getState").mockResolvedValue({ ownerGrants: [], receivedGrants: [], requests: [] } as never);
  vi.spyOn(OneLocationService, "getPermissionState").mockResolvedValue({ state: "granted", precise: true } as never);
  vi.spyOn(OneLocationService, "captureCurrentPosition").mockImplementation(async () =>
    ({ latitude: 1, longitude: 1, capturedAt: new Date().toISOString(), sourcePlatform: "web" }) as never);
  const { publicKey } = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
  const publicKeyJwk = await crypto.subtle.exportKey("jwk", publicKey);
  vi.mocked(prepareMainLocationPlan).mockReset().mockImplementation(async (_token, draft, target) => ({
    planId: `${draft.action} ${target.personUserId}`, action: draft.action, status: "pending",
    personUserId: target.personUserId, personDisplayLabel: target.label, durationHours: draft.durationHours, durationMode: "timed",
    expiresAt: new Date(Date.now() + 600_000).toISOString(), recipientKey: { keyId: "key", publicKeyJwk },
  }) as MainLocationPlan);
  vi.mocked(executeMainLocationPlan).mockReset().mockImplementation(async (_token, planId) => {
    const [action, personUserId] = planId.split(" ");
    const personDisplayLabel = connections.find(({ userId }) => userId === personUserId)?.displayName;
    return { planId, action, personUserId, personDisplayLabel, durationHours: 1, status: "executed", receipt: {} } as MainLocationPlan;
  });
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.restoreAllMocks(); publishValidatedAuthSessionPrincipal(null); });

/** Opens the real chat and lets the private Pod answer with the server's own frames. */
async function send(text: string, cards: string) {
  vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (path, init) => {
    if (path === "agent-chat/capabilities") return Response.json({ nativeAdkChatVersion: 1,
      nativeLocationChatReview: true, nativeLocationChatConversation: true });
    if (path !== "agent-chat") return Response.json({});
    const { threadId } = JSON.parse(String(init?.body));
    return new Response([
      `event: start\ndata: ${JSON.stringify({ sessionId: threadId, turnId: crypto.randomUUID() })}\n\n`, cards, "event: done\ndata: {}\n\n",
    ].join(""), { headers: { "Content-Type": "text/event-stream" } });
  });
  render(<AgentDockProvider><AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary><AgentChatWorkspace /></AgentDockProvider>);
  await type(text);
}
async function type(text: string) {
  const composer = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Message One" });
  fireEvent.change(composer, { target: { value: text } });
  await act(async () => { composer.form!.requestSubmit(); });
}
const tap = async (name: string | RegExp) => fireEvent.click(await screen.findByRole("button", { name }));
/** What was really sent, with the hours each plan carried. */
const sent = () => vi.mocked(executeMainLocationPlan).mock.calls.map(([, planId]) => planId);
const hours = () => vi.mocked(prepareMainLocationPlan).mock.calls.map(([, draft]) => draft.durationHours);

it("asks the same person the owner picked when two people share a name", async () => {
  connections = [RAO, SHAH];
  await send("share my location with Ankit and request theirs for an hour as well", frames.both);
  await tap(/Ankit Shah/);
  await screen.findByRole("button", { name: "Share & request" });
  expect(sent()).toEqual([]);
  await tap("Share & request");
  await waitFor(() => expect(sent()).toEqual(["share_live ankit-shah", "ask ankit-shah"]));
}, 30_000);

it("keeps the request when the owner picks someone else for a name nobody has", async () => {
  connections = [PRIYA];
  await send("share my location with Ankit and request theirs for an hour as well", frames.both);
  await tap("Pick from my connections");
  await tap(/Priya N/);
  await tap("Share & request");
  await waitFor(() => expect(sent()).toEqual(["share_live priya", "ask priya"]));
}, 30_000);

it("uses the hour said once for both halves, and still waits for the tap", async () => {
  connections = [SHAH];
  await send("share my location with Ankit and request theirs for an hour as well", frames.hourOnRequestOnly);
  await screen.findByRole("button", { name: "Share & request" });
  // Nothing starts by itself, and a typed yes only points at the button.
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 300)));
  expect(sent()).toEqual([]);
  await type("yes");
  await screen.findByText("Tap Share & request to confirm.");
  expect(sent()).toEqual([]);
  await tap("Share & request");
  await waitFor(() => expect(sent()).toEqual(["share_live ankit-shah", "ask ankit-shah"]));
  expect(hours()).toEqual([1, 1]);
}, 30_000);

it("asks which person before requesting from someone else with a shared name", async () => {
  connections = [PRIYA, RAO, SHAH];
  await send("share my location with Priya for an hour and request Ankit's", frames.otherPerson);
  await tap("Share live location");
  await waitFor(() => expect(sent()).toEqual(["share_live priya"]));
  // The request was not guessed and not lost: it opens next and asks who.
  await tap(/Ankit Shah/);
  await tap("Send location request");
  await waitFor(() => expect(sent()).toEqual(["share_live priya", "ask ankit-shah"]));
}, 30_000);
