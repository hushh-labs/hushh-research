import { act, fireEvent, render, renderHook, screen, waitFor, within, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { navigateTopShellBack } from "@/lib/navigation/top-shell-back";
import { PkmNaturalPanel } from "@/components/profile/pkm-natural-panel";
import { usePkmNaturalModel } from "@/components/profile/use-pkm-natural-model";
import { PkmSavedSharing, usePkmSharingExpansion } from "@/components/profile/pkm-saved-sharing";
import { ConsentCenterService } from "@/lib/services/consent-center-service";
import { describePkmCaptureSection } from "@/lib/pkm/pkm-capture-sections";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import { PkmExportService } from "@/lib/services/pkm-export-service";
import { ApiService } from "@/lib/services/api-service";
import { publishValidatedAuthSessionOwner, publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { AgentPkmContextStore } from "@/lib/agent/agent-pkm-context-store";
import { buildLocationMemoryPresentation } from "@/lib/profile/location-memory-presentation";
import { financialManifest } from "../fixtures/materialized-financial-manifest";
import { ScopeCommerceService } from "@/lib/services/scope-commerce-service";

const { addToPKM, clearAgentPkmContext, previewAgentPkmMemory, trackEvent } = vi.hoisted(() => ({
  addToPKM: vi.fn(),
  clearAgentPkmContext: vi.fn(),
  previewAgentPkmMemory: vi.fn(),
  trackEvent: vi.fn(),
}));

vi.mock("@/lib/agent/agent-pkm-memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agent/agent-pkm-memory")>();
  return {
    addToPKM,
    clearAgentPkmContext,
    // Real: the review row must name the place the save path would write to,
    // in the same words the chat review panel uses.
    describeAgentPkmCardDestination: actual.describeAgentPkmCardDestination,
    formatAgentPkmCardDestination: actual.formatAgentPkmCardDestination,
    getIgnoredPkmCards: () => [],
    previewAgentPkmMemory,
  };
});

vi.mock("@/lib/observability/client", () => ({ trackEvent }));

vi.mock("@/components/profile/use-soul-memory-model", () => ({ useSoulMemoryModel: () => ({}) }));
const openRuntime = vi.hoisted(() => vi.fn());
vi.mock("@/lib/agent/chat-memory-owner", () => ({ ownerChatMemory: openRuntime }));
const projection = vi.hoisted(() => ({ status: "idle", revision: 0 }));
vi.mock("@/lib/pkm/wiki-projection-status", () => ({
  useWikiProjectionStatus: () => projection.status,
  useWikiProjectionRevision: () => projection.revision,
}));

// Tab navigation has its own suite. Render the Sharing pane directly here.
vi.mock("@/components/profile/memory-files-home", () => ({
  MemoryFilesHome: ({ sharing }: { sharing: import("react").ReactNode }) => <>{sharing}</>,
}));

const push = vi.fn();
const replace = vi.fn();
const getIdToken = vi.fn().mockResolvedValue("id-token");
const user = { uid: "reviewer", getIdToken };
const otherUser = { uid: "other-reviewer", getIdToken };
const authState = { user, userId: undefined as string | null | undefined, loading: false, sessionVerificationRequired: false };
const vaultState = {
  isVaultUnlocked: true, vaultKey: "memory-only-key",
  getVaultOwnerToken: (): string | null => vaultState.vaultOwnerToken,
  vaultOwnerToken: "memory-only-owner-token", tokenExpiresAt: Date.now() + 60_000,
};

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace }),
  usePathname: () => "/one/pkm",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ ...authState, userId: authState.userId === undefined ? authState.user.uid : authState.userId }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => vaultState,
}));

const NOW = new Date().toISOString();
const WEEK_AGO = new Date(Date.now() - 8 * 86_400_000).toISOString();

it("retains the sharing expansion state through a renderer handoff with one Back owner", () => {
  function RetainedSharing({ show }: { show: boolean }) {
    const owner = usePkmSharingExpansion("reviewer", true);
    return <>
      <button onClick={() => owner.setSection("sharing")}>Open sharing</button>
      <output data-testid="sharing-state">{owner.section || "closed"}</output>
      {show && <PkmSavedSharing domains={[]} sharingManifests={{}} sharingManifestsLoading={false}
        retrySharing={() => {}} isVaultUnlocked exportBusy={false} exportStatus={null} exportError={null}
        handleExportMemory={async () => {}} />}
    </>;
  }
  const view = render(<RetainedSharing show={false} />);
  fireEvent.click(screen.getByRole("button", { name: "Open sharing" }));
  view.rerender(<RetainedSharing show />);
  expect(screen.getByTestId("sharing-state").textContent).toBe("sharing");
  expect(screen.queryByRole("button", { name: "Sharing settings" })).toBeNull();
  const navigate = vi.fn();
  act(() => { navigateTopShellBack({ pathname: "/one/pkm", navigate }); });
  expect(screen.getByTestId("sharing-state").textContent).toBe("closed");
  expect(navigate).not.toHaveBeenCalled();
  view.unmount();
});

it("ignores a prior owner's delayed sharing expansion callback", () => {
  const view = renderHook(({ userId }) => usePkmSharingExpansion(userId, true), { initialProps: { userId: "owner-a" } });
  const oldOwnerSetSection = view.result.current.setSection;
  view.rerender({ userId: "owner-b" });
  act(() => view.result.current.setSection("sharing"));
  act(() => oldOwnerSetSection(""));
  expect(view.result.current.section).toBe("sharing");
  view.unmount();
});

it("does not revive sharing expansion when an owner returns", () => {
  const view = renderHook(({ userId }) => usePkmSharingExpansion(userId, true), { initialProps: { userId: "owner-a" } });
  act(() => view.result.current.setSection("sharing"));
  view.rerender({ userId: "owner-b" });
  view.rerender({ userId: "owner-a" });
  expect(view.result.current.section).toBe("");
  view.unmount();
});

it("clears sharing expansion and fences old callbacks when the vault session changes", () => {
  const first = Symbol("first-unlock");
  const locked = Symbol("locked");
  const next = Symbol("next-unlock");
  const view = renderHook(({ session }) => usePkmSharingExpansion("owner-a", true, session), { initialProps: { session: first } });
  const oldSetSection = view.result.current.setSection;
  act(() => oldSetSection("sharing"));
  view.rerender({ session: locked });
  expect(view.result.current.section).toBe("");
  view.rerender({ session: next });
  act(() => oldSetSection("sharing"));
  expect(view.result.current.section).toBe("");
  view.unmount();
});
function activityReports(actionId: string) {
  return vi.mocked(ApiService.apiFetch).mock.calls
    .filter(([url, options]) => url === "/api/one/plg/activity" && options?.method === "POST")
    .map(([, options]) => JSON.parse(String(options?.body)))
    .filter((body) => body.actionId === actionId);
}

async function expectMemoryAttempt(actionId: string, terminal: string) {
  await waitFor(() => expect(activityReports(actionId)).toHaveLength(2));
  const [started, settled] = activityReports(actionId);
  expect(started).toEqual({ actionId, phase: "started", generation: "synthetic-capture-generation", operationId: expect.stringMatching(/^[\da-f-]{36}$/i) });
  expect(settled).toEqual({ ...started, phase: terminal });
}

function baseMetadata() {
  return {
    modelVersion: 6,
    contractVersion: 6,
    readableProjectionVersion: 2,
    domains: [
      {
        key: "financial",
        displayName: "Financial",
        icon: "wallet",
        color: "neutral",
        attributeCount: 0,
        summary: {},
        availableScopes: [],
        lastUpdated: NOW,
        readableUpdatedAt: NOW,
        readableSourceLabel: "finance setup",
      },
      {
        key: "preferences",
        displayName: "Preferences",
        icon: "star",
        color: "neutral",
        attributeCount: 0,
        summary: {},
        availableScopes: [],
        lastUpdated: WEEK_AGO,
        readableUpdatedAt: WEEK_AGO,
        readableSourceLabel: "a conversation",
      },
      {
        key: "work",
        displayName: "Work",
        icon: "briefcase",
        color: "neutral",
        attributeCount: 0,
        summary: {},
        availableScopes: [],
        lastUpdated: null,
        readableSourceLabel: null,
      },
      {
        key: "runtime_secrets",
        displayName: "Runtime Secrets",
        icon: "lock",
        color: "neutral",
        attributeCount: 0,
        summary: {},
        availableScopes: [],
        lastUpdated: NOW,
        readableSourceLabel: null,
      },
    ],
    totalAttributes: 3,
    lastUpdated: NOW,
    upgradableDomains: [],
    needsUpgrade: false,
  };
}


const FULL_BLOB = {
  financial: {
    profile: { risk_profile: "balanced" },
    accounts: { primary_bank: "Chase" },
  },
  preferences: { travel: { seat_choice: "aisle seat" } },
  runtime_secrets: { provider_key: "sk-must-not-render" },
};

describe("PkmNaturalPanel — Memory redesign", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    projection.status = "idle";
    projection.revision = 0;
    previewAgentPkmMemory.mockReset();
    addToPKM.mockReset();
    authState.user = user;
    authState.userId = undefined;
    authState.loading = false;
    authState.sessionVerificationRequired = false;
    vaultState.tokenExpiresAt = Date.now() + 60_000;
    vaultState.vaultOwnerToken = "memory-only-owner-token";
    publishValidatedAuthSessionOwner(null);
    publishValidatedAuthSessionOwner("reviewer");
    vi.spyOn(ApiService, "getFirebaseIdTokenForOwner").mockResolvedValue("synthetic-firebase-token");
    vi.spyOn(ApiService, "apiFetch").mockImplementation(async (url, options) => {
      if (url !== "/api/one/plg/activity") throw new Error("Unexpected test transport");
      return new Response(JSON.stringify(options?.method === "POST"
        ? { recorded: true } : { enabled: true, generation: "synthetic-capture-generation" }));
    });
    vi.spyOn(PersonalKnowledgeModelService, "getMetadata").mockResolvedValue(
      baseMetadata() as never,
    );
    vi.spyOn(ConsentCenterService, "getCenter").mockResolvedValue({
      pending_requests: [],
      active_grants: [],
      recent_activity: [],
    } as never);
    vi.spyOn(PersonalKnowledgeModelService, "getDomainManifest").mockResolvedValue(null);
    vi.spyOn(PersonalKnowledgeModelService, "getAvailableScopes").mockResolvedValue({ userId: "reviewer", availableDomains: [], allScopes: [], wildcardScopes: [], scopeEntries: [] });
    vi.spyOn(ScopeCommerceService, "account").mockRejectedValue(new Error("Payments unavailable"));
    vi.spyOn(ScopeCommerceService, "tariff").mockResolvedValue(null);
    vi.spyOn(ScopeCommerceService, "readiness").mockRejectedValue(new Error("Payments unavailable"));
    vi.spyOn(PersonalKnowledgeModelService, "loadDomainData").mockImplementation(
      async ({ domain }) => (FULL_BLOB[domain as keyof typeof FULL_BLOB] ?? {}) as never,
    );
    vi.spyOn(PkmDomainResourceService, "getManyStaleFirst").mockImplementation(async (params) => {
      const snapshots = Object.fromEntries(
        params.domains
          .filter((domain) => domain in FULL_BLOB)
          .map((domain) => [domain, { data: FULL_BLOB[domain as keyof typeof FULL_BLOB] }]),
      );
      for (const [domain, snapshot] of Object.entries(snapshots)) {
        params.onProgress?.({ domain, snapshot: snapshot as never, failed: false });
      }
      return { snapshots: snapshots as never, failedDomains: [] };
    });
    vi.spyOn(PersonalKnowledgeModelService, "getMutationSharingImpact").mockImplementation(
      async ({ domain, scopePath }) => ({
        activeRecipientCount: domain === "financial" && scopePath === "profile" ? 1 : 0,
        recipientLabels: domain === "financial" && scopePath === "profile" ? ["Planner Pro"] : [],
        entersNextExportRevision: false,
        summary: "ok",
        affectedGrantIds: [],
        affectedExportIds: [],
      }),
    );
    previewAgentPkmMemory.mockResolvedValue({
      cards: [
        { card_id: "memory-card-1", write_mode: "confirm_first", sharing_impact: { active_recipient_count: 0 } },
      ],
    });
    addToPKM.mockResolvedValue({ attempted: 1, saved: 1, failed: 0, domains: ["financial"], results: [] });
  });

  afterEach(() => {
    cleanup();
    vaultState.isVaultUnlocked = true;
    vaultState.vaultOwnerToken = "memory-only-owner-token";
    vaultState.tokenExpiresAt = Date.now() + 60_000;
    authState.user = user;
    authState.userId = undefined;
    authState.loading = false;
    authState.sessionVerificationRequired = false;
  });

  function setupLocation(data: Record<string, unknown>) {
    const metadata = baseMetadata();
    metadata.domains = [{ ...metadata.domains[0]!, key: "location", displayName: "Location", attributeCount: 3 }];
    vi.mocked(PersonalKnowledgeModelService.getMetadata).mockResolvedValue(metadata as never);
    vi.mocked(PersonalKnowledgeModelService.loadDomainData).mockResolvedValue(data);
    return metadata;
  }

  it("uses application ownership for replacement-account Memory and preserves the Firebase token getter", async () => {
    const ownerId = "acct_" + "a".repeat(32);
    authState.userId = ownerId;
    publishValidatedAuthSessionPrincipal({ firebaseUid: user.uid, ownerId, accountGeneration: 1 });
    render(<PkmNaturalPanel />);
    await waitFor(() => expect(PersonalKnowledgeModelService.getMetadata).toHaveBeenCalledWith(ownerId, expect.anything(), vaultState.vaultOwnerToken));
    expect(PersonalKnowledgeModelService.getMetadata).not.toHaveBeenCalledWith(user.uid, expect.anything(), expect.anything());
    await waitFor(() => expect(ConsentCenterService.getCenter).toHaveBeenCalledWith(expect.objectContaining({ userId: ownerId, idToken: "id-token" })));
  });

  it("opens Location through one route and shows all sub-details immediately without loading other domains", async () => {
    const address = "Synthetic full address ".repeat(20);
    const data = { saved_places: { schema_version: 2, locations: [{ id: "home-a", label: "Home", address, addressDetails: { houseOrFlat: "12", landmark: "Library" }, latitude: 10, longitude: 20 }] }, visit_notes: { visits: [{ placeId: "cafe-a", label: "Cafe", note: "Synthetic visit note", rating: 4 }] } };
    setupLocation(data);
    vi.mocked(PkmDomainResourceService.getManyStaleFirst).mockImplementation(async (params) => {
      const snapshot = { data };
      params.onProgress?.({ domain: "location", snapshot: snapshot as never, failed: false });
      return { snapshots: { location: snapshot } as never, failedDomains: [] };
    });
    const home = render(<PkmNaturalPanel />);
    fireEvent.click(within(await screen.findByTestId("memory-category-location")).getByRole("button"));
    expect(push).toHaveBeenLastCalledWith("/one/pkm/location");
    home.unmount();
    vi.mocked(PkmDomainResourceService.getManyStaleFirst).mockClear();
    render(<PkmNaturalPanel view="location" />);
    expect(await screen.findByText(address.trim())).toBeVisible();
    expect(screen.getByText("12")).toBeVisible();
    expect(screen.getByText("Library")).toBeVisible();
    expect(screen.getByText("Synthetic visit note")).toBeVisible();
    expect(screen.queryByText("Locations")).toBeNull();
    expect(screen.queryByText("Schema Version")).toBeNull();
    expect(PkmDomainResourceService.getManyStaleFirst).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Home: Address/ }));
    expect(push).toHaveBeenLastCalledWith(expect.stringMatching(/^\/one\/pkm\/location\/detail\?memory=[a-f0-9]{16}$/));
  });

  it("refreshes routed sharing authority on owner changes and ignores an old late response", async () => {
    const data = { saved_places: { locations: [{ id: "home-a", label: "Home", address: "Synthetic old address" }] } };
    setupLocation(data);
    const selector = buildLocationMemoryPresentation({ data }).sections[0]!.fields[0]!.selector;
    let finishOld!: (value: never) => void;
    vi.mocked(PersonalKnowledgeModelService.getMutationSharingImpact).mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
    const rendered = render(<PkmNaturalPanel view="location-detail" locationMemoryId={selector} />);
    await screen.findByText("Synthetic old address");
    await waitFor(() => expect(finishOld).toBeDefined());
    authState.user = otherUser;
    vi.mocked(PersonalKnowledgeModelService.loadDomainData).mockResolvedValue({ saved_places: { locations: [{ id: "home-a", label: "Home", address: "Synthetic new address" }] } });
    rendered.rerender(<PkmNaturalPanel view="location-detail" locationMemoryId={selector} />);
    expect(screen.queryByText("Synthetic old address")).toBeNull();
    await screen.findByText("Synthetic new address");
    await screen.findByText("Private");
    await act(async () => finishOld({ activeRecipientCount: 1, recipientLabels: ["Old recipient"], affectedGrantIds: [], affectedExportIds: [], entersNextExportRevision: false, summary: "ok" } as never));
    expect(screen.getByText("Private")).toBeVisible();
    expect(screen.queryByText("Shared")).toBeNull();
  });

  it("edits the same routed entity after array reordering using the fresh coordinator data", async () => {
    const a = { entity_id: "a", note: "Same note" };
    const b = { entity_id: "b", note: "Same note" };
    const data = { agent_memory: { places: [a, b] }, saved_places: { schema_version: 2, locations: [{ id: "home", label: "Home", address: "Unchanged address" }] } };
    setupLocation(data);
    const selector = buildLocationMemoryPresentation({ data }).sections.find((section) => section.key === "agent_memory")!.fields[0]!.selector;
    let updated: Record<string, unknown> | null = null;
    vi.spyOn(PkmWriteCoordinator, "saveMergedDomain").mockImplementation(async (params) => {
      updated = (await params.build({ currentDomainData: { ...data, agent_memory: { places: [b, a] } } } as never)).domainData;
      return { success: true } as never;
    });
    render(<PkmNaturalPanel view="location-detail" locationMemoryId={selector} />);
    const edit = await screen.findByRole("button", { name: "Edit" });
    await waitFor(() => expect(edit).toBeEnabled());
    fireEvent.click(edit);
    fireEvent.change(screen.getByRole("textbox", { name: /New value for/ }), { target: { value: "Corrected note" } });
    fireEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/one/pkm/location"));
    expect(updated).toEqual({ ...data, agent_memory: { places: [b, { ...a, note: "Corrected note" }] } });
  });

  it("rejects a stale routed mutation before changing any current memory", async () => {
    const data = { agent_memory: { note: "Original note" } };
    setupLocation(data);
    const selector = buildLocationMemoryPresentation({ data }).sections[0]!.fields[0]!.selector;
    const fresh = { agent_memory: { note: "Changed elsewhere" }, saved_places: { locations: [] } };
    const original = structuredClone(fresh);
    vi.spyOn(PkmWriteCoordinator, "saveMergedDomain").mockImplementation(async (params) => {
      await params.build({ currentDomainData: fresh } as never);
      return { success: true } as never;
    });
    render(<PkmNaturalPanel view="location-detail" locationMemoryId={selector} />);
    const edit = await screen.findByRole("button", { name: "Edit" });
    await waitFor(() => expect(edit).toBeEnabled());
    fireEvent.click(edit);
    fireEvent.change(screen.getByRole("textbox", { name: /New value for/ }), { target: { value: "Replacement note" } });
    fireEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
    await waitFor(() => expect(screen.getAllByText(/This detail has changed/).length).toBeGreaterThan(0));
    expect(fresh).toEqual(original);
    expect(replace).not.toHaveBeenCalled();
  });

  it("opens a represented place label via openMemory and navigates to location category from home", async () => {
    const data = { saved_places: { locations: [{ id: "home", label: "Home", category: "home", address: "Synthetic street", addressBase: "Synthetic street" }] } };
    setupLocation(data);
    vi.mocked(PkmDomainResourceService.getManyStaleFirst).mockImplementation(async (params) => {
      const snapshot = { data };
      params.onProgress?.({ domain: "location", snapshot: snapshot as never, failed: false });
      return { snapshots: { location: snapshot } as never, failedDomains: [] };
    });
    const homeRendered = render(<PkmNaturalPanel view="home" />);
    fireEvent.click(within(await screen.findByTestId("memory-category-location")).getByRole("button"));
    expect(push).toHaveBeenLastCalledWith("/one/pkm/location");
    homeRendered.unmount();

    const modelHook = renderHook(() => usePkmNaturalModel());
    await waitFor(() =>
      expect(modelHook.result.current.memoryCards.some((card) => card.domain === "location")).toBe(true),
    );
    const labelCard = modelHook.result.current.memoryCards.find(
      (card) => card.domain === "location" && card.title.includes("Label"),
    )!;
    act(() => modelHook.result.current.openMemory(labelCard));
    const href = push.mock.lastCall![0] as string;
    expect(href).toMatch(/^\/one\/pkm\/location\/detail\?memory=[a-f0-9]{16}$/);
    modelHook.unmount();
    render(<PkmNaturalPanel view="location-detail" locationMemoryId={new URL(href, "https://example.test").searchParams.get("memory")} />);
    await screen.findByRole("heading", { name: "Label" });
    expect(screen.getAllByText("Home").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Open in Location" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Edit", exact: true })).toBeNull();
  });

  it("recovers an unavailable Location domain, and keeps an invalid detail link fail closed", async () => {
    setupLocation({});
    vi.mocked(PersonalKnowledgeModelService.loadDomainData).mockRejectedValueOnce(new Error("Synthetic unavailable"));
    const rendered = render(<PkmNaturalPanel view="location" />);
    await screen.findByText("Location memory couldn’t be opened.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("No location details saved yet.");
    rendered.rerender(<PkmNaturalPanel view="location-detail" locationMemoryId="invalid-private-text" />);
    await screen.findByText("This detail is no longer available.");
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open Location memory" }));
    expect(replace).toHaveBeenCalledWith("/one/pkm/location");
  });

  it("removes routed plaintext immediately when the vault locks", async () => {
    setupLocation({ agent_memory: { note: "Synthetic private note" } });
    const rendered = render(<PkmNaturalPanel view="location" />);
    await screen.findByText("Synthetic private note");
    vaultState.isVaultUnlocked = false;
    rendered.rerender(<PkmNaturalPanel view="location" />);
    expect(screen.queryByText("Synthetic private note")).toBeNull();
    expect(screen.getByText("Unlock your vault to open Memory")).toBeVisible();
    vaultState.isVaultUnlocked = true;
  });

  it("requires current-owner visible metadata before loading any routed Location information", async () => {
    const metadata = setupLocation({ agent_memory: { note: "Owner A note" } });
    const rendered = render(<PkmNaturalPanel view="location" />);
    await screen.findByText("Owner A note");
    let finishMetadata!: (value: never) => void;
    vi.mocked(PersonalKnowledgeModelService.getMetadata).mockImplementationOnce(() => new Promise((resolve) => { finishMetadata = resolve; }));
    vi.mocked(PersonalKnowledgeModelService.loadDomainData).mockClear().mockResolvedValue({ agent_memory: { note: "Owner B hidden note" } });
    authState.user = otherUser;
    rendered.rerender(<PkmNaturalPanel view="location" />);
    expect(screen.queryByText("Owner A note")).toBeNull();
    await waitFor(() => expect(finishMetadata).toBeDefined());
    expect(PersonalKnowledgeModelService.loadDomainData).not.toHaveBeenCalled();
    await act(async () => finishMetadata({ ...metadata, domains: metadata.domains.map((domain) => ({ ...domain, summary: { consumer_visible: false } })) } as never));
    await screen.findByText("No location details saved yet.");
    expect(PersonalKnowledgeModelService.loadDomainData).not.toHaveBeenCalled();
    expect(screen.queryByText("Owner B hidden note")).toBeNull();
  });

  // Home shows the consolidated Wiki/Core files hub + Scopes categories directly.
  async function openMainScreen() {
    render(<PkmNaturalPanel view="home" />);
    return screen.findByTestId("memory-categories");
  }

  async function openCategoryLeaf(categoryTitle: string, sectionButtonName: string, leafButtonName: string) {
    const rendered = render(<PkmNaturalPanel view="home" />);
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^Open category: ${categoryTitle}`) }));
    fireEvent.click(await screen.findByRole("button", { name: sectionButtonName }));
    fireEvent.click(await screen.findByRole("button", { name: leafButtonName }));
    return rendered;
  }

  it("renders the Sharing list without a second wiki link or the legacy Saved/Add tabs or Live memory", () => {
    render(<PkmNaturalPanel />);
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.queryByText("Recently learned")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Live memory" })).toBeNull();
    expect(screen.queryByText("Personal wiki")).toBeNull();
  });

  it("does not announce an empty Memory while metadata is still loading", async () => {
    let finish!: (value: ReturnType<typeof baseMetadata>) => void;
    vi.mocked(PersonalKnowledgeModelService.getMetadata).mockImplementationOnce(
      () => new Promise(resolve => { finish = resolve; }),
    );
    render(<PkmNaturalPanel view="home" />);
    await screen.findByText("Opening Memory");
    expect(screen.queryByText("One hasn’t saved anything yet.")).toBeNull();
    await act(async () => finish(baseMetadata()));
    await screen.findByTestId("memory-categories");
    expect(screen.queryByText("One hasn’t saved anything yet.")).toBeNull();
  });

  it("keeps known scopes usable while their saved details are still loading", async () => {
    vi.mocked(PkmDomainResourceService.getManyStaleFirst).mockImplementationOnce(
      () => new Promise(() => {}),
    );
    render(<PkmNaturalPanel view="home" />);
    expect(await screen.findByTestId("memory-category-financial")).toBeEnabled();
    expect(screen.queryByText("Opening Memory")).toBeNull();
  });

  it("shows Scopes categories without home search or Recently learned rows", async () => {
    await openMainScreen();

    expect(screen.queryByRole("searchbox", { name: "Search Memory" })).toBeNull();
    expect(screen.queryByTestId("memory-recently-learned-row")).toBeNull();
    expect(screen.queryByTestId("memory-recent-list")).toBeNull();
    expect(screen.queryByRole("button", { name: "Open memory: Risk Profile" })).toBeNull();
    expect(screen.getByText("Categories")).toBeTruthy();
    expect(screen.getByTestId("memory-category-financial")).toBeTruthy();
  });

  it("renders Scopes sharing status, retries unavailable manifests in place, and opens category controls", async () => {
    vi.spyOn(ConsentCenterService, "getCenter").mockRejectedValueOnce(new Error("consent unavailable"));
    vi.mocked(PersonalKnowledgeModelService.getDomainManifest).mockRejectedValue(new Error("manifest unavailable"));
    vi.mocked(ScopeCommerceService.tariff).mockResolvedValue({ scope_handle: "financial.profile", machine_scope: "attr.financial.profile.*", price_cents: 1, base_duration_seconds: 3600, tariff_revision: 1 });
    await openMainScreen();
    expect(await screen.findByText("Some sharing settings could not be checked. Try again before changing access.")).toBeVisible();
    expect(screen.queryByText("Nothing to share yet.")).toBeNull();
    expect(screen.getByTestId("memory-category-financial")).toBeTruthy();
    expect(screen.queryByText(/no active access/i)).toBeNull();
    expect(screen.queryByText(/shared/i)).toBeNull();
    vi.mocked(PersonalKnowledgeModelService.getDomainManifest).mockImplementation(async (_owner, domain) => domain === "financial" ? financialManifest("consent_required") as never : { domain, scope_registry: [] } as never);
    fireEvent.click(screen.getByRole("button", { name: "Retry sharing settings" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Retry sharing settings" })).toBeNull());
    expect(push).not.toHaveBeenCalled();
    // Sharing settings is consolidated directly into Scopes (no duplicate accordion below)
    expect(screen.queryByRole("button", { name: "Sharing settings" })).toBeNull();
    await waitFor(() =>
      expect(screen.getByTestId("memory-category-financial")).toHaveTextContent("2 memories · Ask first"),
    );
    expect(screen.getByRole("link", { name: /^Earnings.*View payments and earnings$/ })).toHaveAttribute("href", "/one?profile_pane=1&profile_panel=payouts");
    expect(screen.getByRole("button", { name: /^Export my memory/ })).toBeTruthy();
    expect(screen.getByText("Readable file. Keep it private.")).toBeTruthy();
    expect(screen.getAllByText("Export my memory")).toHaveLength(1);
    expect(screen.queryByText("Your copy")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Open category: Financial/ }));
    await screen.findByRole("button", { name: "Set sharing price for Financial · Profile" });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Set sharing price for Financial · Profile" }),
      ).toHaveTextContent("1 Hussh coin ($0.01) / 1 hour"),
    );
    expect(ScopeCommerceService.tariff).toHaveBeenCalledWith("id-token", "financial.profile", "attr.financial.profile.*");
    expect(screen.getByRole("switch", { name: "Make private Profile" })).toBeTruthy();
    expect(await screen.findByRole("region", { name: "Sharing and price for Financial" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Set sharing price for Financial · Profile" })).toBeVisible();
    expect(screen.queryByText("Whole bundle price")).toBeNull();
  });

  it("lists every category once, A to Z, with who can read it now, then Earnings and Export", async () => {
    const metadata = baseMetadata();
    metadata.domains.reverse();
    vi.mocked(PersonalKnowledgeModelService.getMetadata).mockResolvedValue(metadata as never);
    // Work has nothing saved but already has sharing choices, so it stays listed.
    vi.mocked(PersonalKnowledgeModelService.getDomainManifest).mockImplementation(async (_id, domain) => {
      const manifest = financialManifest(domain === "financial" ? "consent_required" : "private");
      return (domain === "preferences" ? { domain, scope_registry: [] } : { ...manifest, domain }) as never;
    });
    const grant = (id: string, scope: string, counterpart_type: string, counterpart_id: string) =>
      ({ id, kind: "active_grant", status: "active", action: "CONSENT_GRANTED", scope, counterpart_type, counterpart_id, counterpart_label: counterpart_id });
    let finishGrants!: (value: unknown) => void;
    vi.mocked(ConsentCenterService.getCenter).mockImplementationOnce(() => new Promise((resolve) => { finishGrants = resolve as never; }));
    render(<PkmNaturalPanel />);
    const list = await screen.findByTestId("memory-categories");
    await screen.findByTestId("memory-category-work");
    expect(within(list).getAllByRole("button").map((row) => row.getAttribute("aria-label"))).toEqual([
      "Open category: Financial", "Open category: Preferences", "Open category: Work",
    ]);
    // Grants are not known yet: no row may claim to be private.
    expect(within(list).queryByText("Private")).toBeNull();

    await act(async () => finishGrants({ active_grants: [
      grant("a", "attr.financial.profile.*", "investor", "person-a"),
      grant("b", "attr.financial.accounts.*", "investor", "person-a"),
      grant("c", "attr.financial.*", "person", "person-b"),
      grant("d", "attr.preferences.*", "developer", "app-a"),
      grant("e", "attr.work.*", "self", "owner"),
    ] }));
    expect(within(list).getAllByRole("button").map((row) => row.getAttribute("aria-label"))).toEqual([
      "Open category: Financial, 2 people", "Open category: Preferences, 1 app", "Open category: Work, Private",
    ]);
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getAllByText("Financial")).toHaveLength(1);
    const end = screen.getByTestId("memory-export-group");
    expect(list.compareDocumentPosition(end) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(end).toHaveTextContent(/^Earnings.*Export my memory/);
  });

  it("keeps the state empty and offers a retry when grants cannot be checked", async () => {
    vi.mocked(PersonalKnowledgeModelService.getDomainManifest).mockImplementation(async (_id, domain) => ({ domain, scope_registry: [] }) as never);
    vi.mocked(ConsentCenterService.getCenter).mockRejectedValueOnce(new Error("consent unavailable"));
    const list = await openMainScreen();
    const retry = await screen.findByRole("button", { name: "Retry sharing settings" });
    expect(within(list).queryByText("Private")).toBeNull();
    fireEvent.click(retry);
    expect((await within(list).findAllByText("Private")).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Retry sharing settings" })).toBeNull();
  });

  it("opens Location's sharing choices together with its details, with their retry", async () => {
    setupLocation({ saved_places: { locations: [{ id: "home-a", label: "Home", address: "Synthetic address" }] } });
    render(<PkmNaturalPanel view="location" />);
    expect(await screen.findByText("Synthetic address")).toBeVisible();
    const retry = await screen.findByRole("button", { name: "Retry sharing settings" });
    vi.mocked(PersonalKnowledgeModelService.getDomainManifest).mockResolvedValue({ ...financialManifest("private"), domain: "location" } as never);
    fireEvent.click(retry);
    expect(await screen.findByRole("switch", { name: "Ask before sharing Profile" })).toBeVisible();
    expect(screen.getByText("Synthetic address")).toBeVisible();
  });

  it("starts the owner runtime on unlock and reads live tokens across page changes", async () => {
    vaultState.isVaultUnlocked = false;
    const view = render(<PkmNaturalPanel />);
    expect(openRuntime).not.toHaveBeenCalled();
    vaultState.isVaultUnlocked = true;
    view.rerender(<PkmNaturalPanel />);
    await waitFor(() => expect(openRuntime).toHaveBeenCalledWith(expect.objectContaining({
      userId: "reviewer", token: vaultState.vaultOwnerToken, vaultEpoch: expect.any(Number),
    })));
    view.unmount();
    vaultState.vaultOwnerToken = "rotated-owner-token";
    expect(openRuntime.mock.calls[0]![0].readToken()).toBe("rotated-owner-token");
  });

  it("keeps scopes without an affirmative exposure setting private", async () => {
    const manifest = financialManifest("private");
    const scope = { ...manifest.scope_registry[0], visibility_posture: undefined, exposure_enabled: undefined };
    vi.mocked(PersonalKnowledgeModelService.getDomainManifest).mockImplementation(async (_id, domain) =>
      domain === "financial" ? { ...manifest, scope_registry: [scope] } as never : null);
    await openMainScreen();
    fireEvent.click(screen.getByRole("button", { name: /^Open category: Financial/ }));
    expect(await screen.findByRole("switch", { name: "Ask before sharing Profile" })).toHaveAttribute("aria-checked", "false");
  });

  it("refreshes an empty owner's choices after compilation and opens the exact section", async () => {
    projection.status = "compiling";
    const metadata = vi.mocked(PersonalKnowledgeModelService.getMetadata)
      .mockResolvedValue({ ...baseMetadata(), domains: [] } as never);
    const view = render(<PkmNaturalPanel />);
    expect(await screen.findByText(/Preparing sharing choices/)).toBeVisible();
    await waitFor(() => expect(metadata).toHaveBeenCalled());
    expect(screen.queryByText("No categories saved yet.")).toBeNull();

    metadata.mockResolvedValue(baseMetadata() as never);
    vi.mocked(PersonalKnowledgeModelService.getDomainManifest).mockImplementation(async (_id, domain) =>
      domain === "financial" ? financialManifest("private") as never : null);
    projection.status = "idle";
    projection.revision++;
    view.rerender(<PkmNaturalPanel />);
    fireEvent.click(await screen.findByRole("button", { name: /^Open category: Financial/ }));
    const section = await screen.findByRole("button", { name: "Open Profile" });
    expect(metadata).toHaveBeenCalledWith("reviewer", true, "memory-only-owner-token");
    expect(screen.getByTestId("memory-group-profile")).toHaveTextContent("1 item · Private");
    expect(screen.getByRole("button", { name: "Set sharing price for Financial · Profile" })).toBeVisible();
    fireEvent.click(section);
    expect(await screen.findByRole("button", { name: "Open memory: Risk Profile" })).toBeVisible();
    expect(replace).toHaveBeenLastCalledWith("/one/pkm?tab=sharing&category=financial", { scroll: false });
    expect(screen.queryByText(/Preparing sharing choices/)).toBeNull();
  });

  it("changes exact section and bundle handles from Sharing, never including internal data", async () => {
    const manifest = financialManifest("private");
    const profile = manifest.scope_registry[0]!;
    manifest.scope_registry.push({
      ...profile,
      scope_handle: "financial.accounts",
      scope_label: "Accounts",
      summary_projection: { ...profile.summary_projection, top_level_scope_path: "accounts" },
    }, {
      ...profile,
      scope_handle: "financial.internal",
      scope_label: "Internal",
      summary_projection: { ...profile.summary_projection, top_level_scope_path: "internal", internal_only: true },
    });
    vi.mocked(PersonalKnowledgeModelService.getDomainManifest).mockImplementation(async (_id, domain) =>
      domain === "financial" ? manifest as never : null);
    const update = vi.spyOn(PersonalKnowledgeModelService, "updateScopeExposure").mockImplementation(async params => {
      for (const change of params.changes) {
        const scope = manifest.scope_registry.find(entry => entry.scope_handle === change.scopeHandle)!;
        scope.visibility_posture = change.visibilityPosture!;
        scope.exposure_enabled = change.visibilityPosture === "consent_required";
      }
      return { success: true, manifest: { ...manifest } } as never;
    });
    await openMainScreen();
    expect(screen.queryByRole("switch")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Open category: Financial/ }));
    // The saved details have opened too, so the rows have their final shape.
    await screen.findByTestId("memory-group-profile");
    replace.mockClear();
    // The write publishes a result and then revalidates all manifests.
    const toggle = async (name: string) => {
      const control = await screen.findByRole("switch", { name });
      await act(async () => { fireEvent.click(control); });
    };
    await toggle("Ask before sharing Profile");
    await screen.findByRole("switch", { name: "Make private Profile" });
    expect(update).toHaveBeenNthCalledWith(1, expect.objectContaining({
      userId: "reviewer", domain: "financial", expectedManifestVersion: 7,
      changes: [{ scopeHandle: "financial.profile", visibilityPosture: "consent_required" }],
    }));
    expect(screen.queryByText("Internal")).toBeNull();
    expect(await screen.findByTestId("memory-group-profile")).toHaveTextContent("Available to request · Ask first");
    await toggle("Make Financial bundle available to request");
    await screen.findByRole("switch", { name: "Make private Accounts" });
    expect(update).toHaveBeenNthCalledWith(2, expect.objectContaining({
      changes: [
        { scopeHandle: "financial.accounts", visibilityPosture: "consent_required" },
        { scopeHandle: "financial.profile", visibilityPosture: "consent_required" },
      ],
    }));
    await toggle("Make private Profile");
    await waitFor(() => expect(update).toHaveBeenNthCalledWith(3, expect.objectContaining({
      changes: [{ scopeHandle: "financial.profile", visibilityPosture: "private" }],
    })));
    expect(replace).not.toHaveBeenCalled();
  });

  it("rejects mismatched owner and category manifests without exposing their scope controls", async () => {
    vi.mocked(PersonalKnowledgeModelService.getDomainManifest).mockImplementation(async (_id, domain) =>
      ({ ...financialManifest("private"), user_id: domain === "financial" ? "other-reviewer" : "reviewer" }) as never);
    await openMainScreen();
    await screen.findByRole("button", { name: "Retry sharing settings" });
    expect(screen.queryByRole("switch", { name: "Ask before sharing Profile" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open Profile" })).toBeNull();
    expect(screen.getByRole("button", { name: /^Export my memory/ })).toBeEnabled();
  });

  it("lists only consumer-visible, non-empty categories with correct counts", async () => {
    await openMainScreen();

    const categories = screen.getByTestId("memory-categories");
    expect(within(categories).getByTestId("memory-category-financial")).toHaveTextContent(
      "2 memories",
    );
    expect(within(categories).getByTestId("memory-category-preferences")).toHaveTextContent(
      "1 memory",
    );
    // Empty domain and reserved internal domain never appear.
    expect(screen.queryByTestId("memory-category-work")).toBeNull();
    expect(screen.queryByTestId("memory-category-runtime_secrets")).toBeNull();
    expect(screen.queryByText(/sk-must-not-render/)).toBeNull();
  });

  it("keeps available memories visible when another domain cannot be opened", async () => {
    vi.spyOn(PkmDomainResourceService, "getManyStaleFirst").mockImplementation(async (params) => {
      const snapshot = { data: FULL_BLOB.financial };
      params.onProgress?.({ domain: "financial", snapshot: snapshot as never, failed: false });
      return {
        snapshots: { financial: snapshot } as never,
        failedDomains: ["preferences"],
      };
    });

    await openMainScreen();

    expect(screen.getByTestId("memory-category-financial")).toHaveTextContent("2 memories");
    expect(
      await screen.findByText(
        "Some saved details couldn’t be refreshed. Your available details are still here.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("One hasn’t saved anything yet.")).toBeNull();
  });

  it("opens a category into nested levels and Back walks up one level", async () => {
    await openMainScreen();
    fireEvent.click(screen.getByRole("button", { name: /^Open category: Financial/ }));

    expect(await screen.findByRole("heading", { name: "Financial" })).toBeTruthy();
    // Immediate children only — groups with a chevron, not flattened leaves.
    expect(await screen.findByTestId("memory-group-profile")).toHaveTextContent("Profile");
    expect(screen.getByTestId("memory-group-accounts")).toHaveTextContent("Accounts");
    expect(screen.queryByRole("button", { name: "Open memory: Primary Bank" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Open Accounts" }));
    expect(await screen.findByRole("heading", { name: "Accounts" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open memory: Primary Bank" })).toBeTruthy();

    const navigate = vi.fn();
    fireEvent.click(screen.getByRole("button", { name: "Open memory: Primary Bank" }));
    expect(await screen.findByRole("heading", { name: "Primary Bank" })).toBeTruthy();
    act(() => { navigateTopShellBack({ pathname: "/one/pkm", navigate }); });
    expect(await screen.findByRole("heading", { name: "Accounts" })).toBeTruthy();
    act(() => { navigateTopShellBack({ pathname: "/one/pkm", navigate }); });
    expect(await screen.findByRole("heading", { name: "Financial" })).toBeTruthy();
    expect(screen.getByTestId("memory-group-accounts")).toBeTruthy();
    expect(navigate).not.toHaveBeenCalled();
    act(() => { navigateTopShellBack({ pathname: "/one/pkm", navigate }); });
    expect(await screen.findByRole("button", { name: /^Open category: Financial/ })).toBeTruthy();
    expect(navigate).not.toHaveBeenCalled();
    act(() => { navigateTopShellBack({ pathname: "/one/pkm", navigate }); });
    expect(navigate).toHaveBeenCalledWith({ href: "/one", mode: "push", transitionMode: "full" });
  });

  it("formats readable paths for deep search matches in usePkmNaturalModel", async () => {
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.memoryCards.length).toBeGreaterThan(0));
    act(() => view.result.current.setHomeSearchQuery("balanced"));
    await waitFor(() => expect(view.result.current.searchResults).toHaveLength(1));
    const hit = view.result.current.searchResults[0]!;
    expect(hit.title).toContain("Risk Profile");
    expect(hit.domainTitle).toBe("Financial");
    expect(hit.path).toBe("profile.risk_profile");
  });

  it("filters searchResults in usePkmNaturalModel cleanly for unmatched queries", async () => {
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.memoryCards.length).toBeGreaterThan(0));
    act(() => view.result.current.setHomeSearchQuery("balanced"));
    await waitFor(() =>
      expect(
        view.result.current.searchResults.some((c) => c.title.includes("Risk Profile")),
      ).toBe(true),
    );
    act(() => view.result.current.setHomeSearchQuery("zzz-nothing"));
    await waitFor(() => expect(view.result.current.searchResults).toEqual([]));
  });

  it("shows value and per-scope sharing only — never a guessed source or timestamp", async () => {
    await openCategoryLeaf("Financial", "Open Profile", "Open memory: Risk Profile");

    expect(await screen.findByRole("heading", { name: "Risk Profile" })).toBeTruthy();
    expect(screen.getByText("balanced")).toBeTruthy();
    // Finance owns financial.profile: read-only here, opened in Finance.
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Forget Memory" })).toBeNull();
    expect(screen.getByRole("button", { name: "Open in Finance" })).toBeTruthy();
    // Domain-level provenance must not be dressed up as this memory's own.
    expect(screen.queryByText("Learned from")).toBeNull();
    expect(screen.queryByText("Last updated")).toBeNull();

    const meta = screen.getByTestId("memory-detail-meta");
    expect(meta).toHaveTextContent("Sharing");
    // profile scope is shared for financial in this fixture.
    await waitFor(() => expect(meta).toHaveTextContent("Shared"));

    cleanup();
    await openMainScreen();
    fireEvent.click(screen.getByRole("button", { name: /^Open category: Financial/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Open Accounts" }));
    fireEvent.click(await screen.findByRole("button", { name: "Open memory: Primary Bank" }));
    const meta2 = await screen.findByTestId("memory-detail-meta");
    // accounts scope is NOT shared even though another scope in the same domain is.
    await waitFor(() => expect(meta2).toHaveTextContent("Private"));
    expect(meta2).not.toHaveTextContent("Shared");
  });

  it("hides a selected Saved record immediately when its owner is replaced", async () => {
    const view = await openCategoryLeaf("Financial", "Open Profile", "Open memory: Risk Profile");
    expect(await screen.findByText("balanced")).toBeVisible();
    // Renewal is not owner replacement: keep the selected record in place.
    vaultState.vaultOwnerToken = "renewed-memory-only-token";
    view.rerender(<PkmNaturalPanel view="home" />);
    expect(screen.getByText("balanced")).toBeVisible();
    let finish!: (metadata: ReturnType<typeof baseMetadata>) => void;
    vi.mocked(PersonalKnowledgeModelService.getMetadata).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    authState.user = otherUser;
    publishValidatedAuthSessionOwner(otherUser.uid);
    view.rerender(<PkmNaturalPanel view="home" />);
    try {
      expect(screen.queryByText("balanced")).toBeNull();
      expect(screen.queryByRole("heading", { name: "Risk Profile" })).toBeNull();
    } finally {
      view.unmount();
      await act(async () => { finish({ ...baseMetadata(), domains: [] }); });
    }
  });

  it("retires private model values and writers synchronously when the owner changes", async () => {
    const observations: { owner: string; note: string; data: unknown }[] = [];
    const scopeWrite = vi.spyOn(PersonalKnowledgeModelService, "updateScopeExposure").mockResolvedValue({ success: true } as never);
    const save = vi.spyOn(PkmWriteCoordinator, "saveMergedDomain").mockResolvedValue({ success: false } as never);
    const view = renderHook(() => {
      const model = usePkmNaturalModel();
      observations.push({ owner: authState.user.uid, note: model.captureText, data: model.domainDetail.data });
      return model;
    });
    await waitFor(() => expect(view.result.current.memoryCards.length).toBeGreaterThan(0));
    act(() => view.result.current.setSelectedDomainKey("financial"));
    await waitFor(() => expect(view.result.current.domainDetail.data).toEqual(FULL_BLOB.financial));
    const card = view.result.current.memoryCards.find(value => value.value === "balanced")!;
    act(() => { view.result.current.openMemory(card); view.result.current.changeCaptureText("Owner A note"); });
    await waitFor(() => expect(view.result.current.sharingImpacts["financial::profile"]).toBeDefined());
    const retired = view.result.current;
    authState.user = otherUser;
    publishValidatedAuthSessionOwner(otherUser.uid);
    view.rerender();
    expect(observations.filter(value => value.owner === otherUser.uid).every(value => value.note === "" && value.data === null)).toBe(true);
    await act(async () => {
      retired.changeCaptureText("Late owner A text");
      retired.setCaptureMessage("Late owner A message");
      retired.setCaptureSharingImpactAcknowledged(true);
      await retired.persistMemoryCardChange({ card, action: "edited", nextValue: "changed" });
      await retired.updateSharingBundles({ domain: "financial", manifest: financialManifest("private") as never, scopeHandles: ["financial.profile"], enabled: true });
      await retired.updateMemoryScopeSharing(card, "private");
    });
    expect(save).not.toHaveBeenCalled();
    expect(scopeWrite).not.toHaveBeenCalled();
    expect(view.result.current.captureText).toBe("");
    expect(view.result.current.captureMessage).toBeNull();
    expect(view.result.current.captureSharingImpactAcknowledged).toBe(false);
  });

  it("does not follow a settled Saved write with reads or feedback after verification is lost", async () => {
    let finish!: (value: never) => void;
    const writer = vi.spyOn(PkmWriteCoordinator, "saveMergedDomain").mockImplementationOnce(async params => {
      await params.beforeEffect?.();
      await params.build({ currentDomainData: FULL_BLOB.preferences } as never);
      return new Promise(resolve => { finish = resolve; });
    });
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.memoryCards.length).toBeGreaterThan(0));
    const card = view.result.current.memoryCards.find(value => value.value === "aisle seat")!;
    act(() => view.result.current.openMemory(card));
    await waitFor(() => expect(view.result.current.sharingImpacts["preferences::travel"]).toBeDefined());
    let operation!: Promise<void>;
    act(() => { operation = view.result.current.persistMemoryCardChange({ card, action: "edited", nextValue: "window seat" }); });
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    const reads = vi.mocked(PersonalKnowledgeModelService.getMetadata).mock.calls.length;
    authState.sessionVerificationRequired = true;
    view.rerender();
    await act(async () => { finish({ success: true } as never); await operation; });
    expect(PersonalKnowledgeModelService.getMetadata).toHaveBeenCalledTimes(reads);
    expect(trackEvent).not.toHaveBeenCalledWith("one_memory_action", expect.objectContaining({ action: "detail_edited" }));
    expect(clearAgentPkmContext).not.toHaveBeenCalled();
    expect(view.result.current.memoryActionId).toBeNull();
    expect(writer).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(activityReports("pkm.edit_memory")).toHaveLength(1));
    expect(activityReports("pkm.edit_memory")[0].phase).toBe("started");
  });

  it("releases an export lock after verification recovery without publishing stale feedback", async () => {
    let finish!: (value: { saved: boolean; filename: string; empty: boolean }) => void;
    const download = vi.spyOn(PkmExportService, "downloadMemoryExport").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = render(<PkmNaturalPanel />);
    fireEvent.click(await screen.findByRole("button", { name: /^Export my memory/ }));
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    authState.sessionVerificationRequired = true;
    view.rerender(<PkmNaturalPanel />);
    await act(async () => finish({ saved: true, filename: "synthetic-export.md", empty: false }));
    expect(screen.queryByText(/Saved synthetic-export/)).toBeNull();
    expect(trackEvent).not.toHaveBeenCalledWith("one_memory_action", expect.objectContaining({ action: "export_saved" }));
    await waitFor(() => expect(activityReports("pkm.export_memory")).toHaveLength(1));
    expect(activityReports("pkm.export_memory")[0].phase).toBe("started");
    authState.sessionVerificationRequired = false;
    view.rerender(<PkmNaturalPanel />);
    const retry = screen.getByRole("button", { name: /^Export my memory/ });
    expect(retry).toBeEnabled();
    download.mockResolvedValueOnce({ saved: true, filename: "current-export.md", empty: false });
    fireEvent.click(retry);
    await screen.findByText(/Saved current-export.md/);
    expect(download).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(activityReports("pkm.export_memory")).toHaveLength(3));
    const [retired, started, settled] = activityReports("pkm.export_memory");
    expect(started.operationId).not.toBe(retired.operationId);
    expect(settled).toEqual({ ...started, phase: "returned" });
  });

  it.each([true, false])("pairs a Memory export with its confirmed saved=%s handoff without exposing file metadata", async (saved) => {
    vi.spyOn(PkmExportService, "downloadMemoryExport").mockResolvedValueOnce({ saved, filename: "PRIVATE_FILENAME.md", empty: false });
    const view = renderHook(() => usePkmNaturalModel());
    await act(async () => view.result.current.handleExportMemory());
    if (saved) await expectMemoryAttempt("pkm.export_memory", "returned");
    else {
      await waitFor(() => expect(activityReports("pkm.export_memory")).toHaveLength(1));
      expect(activityReports("pkm.export_memory")[0].phase).toBe("started");
    }
    expect(JSON.stringify(activityReports("pkm.export_memory"))).not.toMatch(/PRIVATE|filename|vault|token/);
  });

  it.each(["AbortError", "TimeoutError", "Error"])("keeps export %s distinct from a known failure", async (name) => {
    vi.spyOn(PkmExportService, "downloadMemoryExport").mockRejectedValueOnce(Object.assign(new Error("PRIVATE_FAILURE"), { name }));
    const view = renderHook(() => usePkmNaturalModel());
    await act(async () => view.result.current.handleExportMemory());
    if (name === "Error") await expectMemoryAttempt("pkm.export_memory", "failed");
    else {
      await waitFor(() => expect(activityReports("pkm.export_memory")).toHaveLength(1));
      expect(activityReports("pkm.export_memory")[0].phase).toBe("started");
    }
    expect(JSON.stringify(activityReports("pkm.export_memory"))).not.toContain("PRIVATE_FAILURE");
  });

  // Edit and forget run on a memory Memory owns. Finance owns every financial
  // branch except agent_memory (contracts/pkm/reserved-branches.v1.json), so
  // these use the Preferences seat choice, outside every reserved branch.
  it("edits a memory through the existing write coordinator on the exact path", async () => {
    let writtenDomain: Record<string, unknown> | null = null;
    vi.spyOn(PkmWriteCoordinator, "saveMergedDomain").mockImplementationOnce(async (params) => {
      const plan = await params.build({
        currentDomainData: { travel: { seat_choice: "aisle seat" }, dining: { cuisine: "Thai" } },
        currentManifest: null,
        currentEncryptedDomain: null,
        baseFullBlob: {},
        attempt: 1,
        upgradedInSession: false,
      });
      writtenDomain = plan.domainData;
      expect(plan.operation).toBe("update");
      expect(plan.scopePath).toBe("travel");
      return { saveState: "saved", success: true, fullBlob: { preferences: plan.domainData } };
    });

    await openCategoryLeaf("Preferences", "Open Travel", "Open memory: Seat Choice");
    await screen.findByRole("heading", { name: "Seat Choice" });
    await waitFor(() =>
      expect(PersonalKnowledgeModelService.getMutationSharingImpact).toHaveBeenCalled(),
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const input = await screen.findByRole("textbox", { name: "New value for Seat Choice" });
    fireEvent.change(input, { target: { value: "window seat" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(PkmWriteCoordinator.saveMergedDomain).toHaveBeenCalledTimes(1));
    expect(writtenDomain).toEqual({
      travel: { seat_choice: "window seat" },
      dining: { cuisine: "Thai" },
    });
    expect(clearAgentPkmContext).toHaveBeenCalledWith("reviewer");
    await expectMemoryAttempt("pkm.edit_memory", "returned");
    // Returns to the list after a successful edit.
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Seat Choice" })).toBeNull(),
    );
  });

  it("keeps a confirmed memory write successful when only metadata refresh fails", async () => {
    vi.spyOn(PkmWriteCoordinator, "saveMergedDomain").mockImplementationOnce(async (params) => {
      const plan = await params.build({
        currentDomainData: FULL_BLOB.preferences,
        currentManifest: null,
        currentEncryptedDomain: null,
        baseFullBlob: FULL_BLOB,
        attempt: 1,
        upgradedInSession: false,
      });
      return { saveState: "saved", success: true, fullBlob: { preferences: plan.domainData } };
    });

    await openCategoryLeaf("Preferences", "Open Travel", "Open memory: Seat Choice");
    await screen.findByRole("heading", { name: "Seat Choice" });
    await waitFor(() =>
      expect(PersonalKnowledgeModelService.getMutationSharingImpact).toHaveBeenCalled(),
    );
    vi.mocked(PersonalKnowledgeModelService.getMetadata).mockRejectedValueOnce(
      new Error("refresh unavailable"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(
      await screen.findByRole("textbox", { name: "New value for Seat Choice" }),
      { target: { value: "window seat" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(trackEvent).toHaveBeenCalledWith("one_memory_action", {
        route_id: "pkm",
        action: "detail_edited",
        result: "success",
      }),
    );
    expect(trackEvent).not.toHaveBeenCalledWith(
      "one_memory_action",
      expect.objectContaining({ action: "detail_edited", result: "error" }),
    );
    expect((await screen.findAllByText(/latest summary could not refresh/i)).length).toBeGreaterThan(0);
    expect(screen.getByRole("heading", { name: "Seat Choice" })).toBeTruthy();
    await expectMemoryAttempt("pkm.edit_memory", "returned");
  });

  it("requires confirmation before forgetting and deletes the exact path", async () => {
    vi.spyOn(PkmWriteCoordinator, "saveMergedDomain").mockImplementationOnce(async (params) => {
      const plan = await params.build({
        currentDomainData: { travel: { seat_choice: "aisle seat" }, dining: { cuisine: "Thai" } },
        currentManifest: null,
        currentEncryptedDomain: null,
        baseFullBlob: {},
        attempt: 0,
        upgradedInSession: false,
      });
      expect(plan.operation).toBe("delete");
      expect(plan.domainData).toEqual({ travel: {}, dining: { cuisine: "Thai" } });
      return { saveState: "saved", success: true, fullBlob: { preferences: plan.domainData } };
    });

    await openCategoryLeaf("Preferences", "Open Travel", "Open memory: Seat Choice");
    await screen.findByRole("heading", { name: "Seat Choice" });
    await waitFor(() =>
      expect(PersonalKnowledgeModelService.getMutationSharingImpact).toHaveBeenCalled(),
    );

    // The action row does not delete on its own — a confirm dialog is required.
    fireEvent.click(screen.getByRole("button", { name: "Forget Memory" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(PkmWriteCoordinator.saveMergedDomain).not.toHaveBeenCalled();
    expect(activityReports("pkm.delete_memory")).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Forget Memory" }));

    await waitFor(() => expect(PkmWriteCoordinator.saveMergedDomain).toHaveBeenCalledTimes(1));
    await expectMemoryAttempt("pkm.delete_memory", "returned");
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Seat Choice" })).toBeNull(),
    );
  });

  it("fails closed: no verified sharing impact disables edit and delete", async () => {
    vi.spyOn(PersonalKnowledgeModelService, "getMutationSharingImpact").mockRejectedValue(
      new Error("impact unavailable"),
    );

    await openCategoryLeaf("Preferences", "Open Travel", "Open memory: Seat Choice");
    await screen.findByRole("heading", { name: "Seat Choice" });

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Edit" })).toBeDisabled(),
    );
    expect(screen.getByRole("button", { name: "Forget Memory" })).toBeDisabled();
    expect(screen.getByTestId("memory-detail-meta")).toHaveTextContent("Not available");
  });

  it("does not expose a confirmation or off switch for automatic chat memory", async () => {
    render(<PkmNaturalPanel />);
    const savedPanel = document.querySelector('[data-pkm-saved-panel="true"]') as HTMLElement;
    expect(within(savedPanel).queryByRole("switch")).toBeNull();
    expect(within(savedPanel).queryByTestId("memory-auto-save-row")).toBeNull();
    expect(screen.queryByRole("switch", { name: /automatic memory saving/i })).toBeNull();
  });

  it("keeps the review-first Add flow intact in usePkmNaturalModel", async () => {
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.captureSessionCurrent()).toBe(true));
    act(() => view.result.current.changeCaptureText("I prefer morning flights whenever possible."));
    await act(async () => view.result.current.previewMemoryCapture());

    expect(previewAgentPkmMemory).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "reviewer" }),
    );
    await act(async () => view.result.current.saveMemoryCapture());
    expect(addToPKM).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "memory_workspace",
        confirmation: expect.objectContaining({ confirmedByUser: true }),
      }),
    );
    await expectMemoryAttempt("pkm.prepare_capture", "returned");
    await expectMemoryAttempt("pkm.save_capture", "returned");
    expect(activityReports("pkm.save_capture")[0].operationId).not.toBe(activityReports("pkm.prepare_capture")[0].operationId);
  });

  it("binds identifier model permission to the reviewed note", async () => {
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.captureSessionCurrent()).toBe(true));
    act(() => view.result.current.changeCaptureText("Synthetic employee SSN 123-45-6789"));
    act(() => view.result.current.setIdentifierProcessingApproval(true));
    await act(async () => view.result.current.previewMemoryCapture());
    expect(previewAgentPkmMemory).toHaveBeenLastCalledWith(
      expect.objectContaining({ allowIdentifierProcessing: true }),
    );
    act(() => view.result.current.changeCaptureText("Another synthetic employee detail"));
    expect(view.result.current.identifierProcessingApproved()).toBe(false);
    await act(async () => view.result.current.previewMemoryCapture());
    expect(previewAgentPkmMemory).toHaveBeenLastCalledWith(
      expect.objectContaining({ allowIdentifierProcessing: false }),
    );
  });

  it("records an exact local duplicate as an expected preparation outcome", async () => {
    vi.spyOn(AgentPkmContextStore, "findLocalDuplicate").mockReturnValueOnce({
      kind: "exact", domain: "preferences", path: ["travel", "seat_choice"],
    });
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.captureSessionCurrent()).toBe(true));
    act(() => view.result.current.changeCaptureText("I prefer morning flights whenever possible."));
    await act(async () => view.result.current.previewMemoryCapture());
    expect(view.result.current.captureMessage).toMatch(/exact detail is already saved/i);
    expect(previewAgentPkmMemory).not.toHaveBeenCalled();
    expect(trackEvent).toHaveBeenCalledWith("one_memory_action", {
      route_id: "pkm", action: "capture_prepared", result: "expected_error",
    });
    await expectMemoryAttempt("pkm.prepare_capture", "blocked");
  });

  it("does not count a review-blocked Memory preparation as success", async () => {
    previewAgentPkmMemory.mockResolvedValueOnce({
      cards: [
        {
          card_id: "review-blocked-card",
          write_mode: "confirm_first",
          sharing_impact: { active_recipient_count: 0 },
        },
      ],
      used_fallback: true,
    });
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.captureSessionCurrent()).toBe(true));
    act(() => view.result.current.changeCaptureText("I prefer morning flights whenever possible."));
    await act(async () => view.result.current.previewMemoryCapture());

    expect(view.result.current.captureMessage).toMatch(/still needs another pass/i);
    expect(trackEvent).toHaveBeenCalledWith("one_memory_action", {
      route_id: "pkm",
      action: "capture_prepared",
      result: "expected_error",
    });
    expect(trackEvent).not.toHaveBeenCalledWith(
      "one_memory_action",
      expect.objectContaining({ action: "capture_prepared", result: "success" }),
    );
  });

  it("requires sharing-impact acknowledgment before saving a shared detail", async () => {
    previewAgentPkmMemory.mockResolvedValueOnce({
      cards: [{
        card_id: "shared-memory-card",
        source_text: "I prefer asynchronous written updates for work.",
        write_mode: "confirm_first",
        target_domain: "professional",
        target_entity_scope: "work_preferences",
        candidate_payload: { communication: { preference: "written" } },
        merge_decision: { merge_mode: "create_entity" },
        structure_decision: { target_domain: "professional" },
        sharing_impact: {
          active_recipient_count: 2,
          recipient_labels: ["Reviewer A", "Reviewer B"],
          enters_next_export_revision: true,
          summary: "This detail is already shared with the current recipients.",
          affected_grant_ids: [],
          affected_export_ids: [],
        },
      }],
    });

    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.captureSessionCurrent()).toBe(true));
    act(() => view.result.current.changeCaptureText("I prefer asynchronous written updates for work."));
    await act(async () => view.result.current.previewMemoryCapture());

    expect(view.result.current.captureHasSharedRecipients).toBe(true);
    expect(view.result.current.captureSharingImpactAcknowledged).toBe(false);
    await act(async () => view.result.current.saveMemoryCapture());
    expect(addToPKM).not.toHaveBeenCalled();

    act(() => view.result.current.setCaptureSharingImpactAcknowledged(true));
    await act(async () => view.result.current.saveMemoryCapture());
    await waitFor(() =>
      expect(addToPKM).toHaveBeenCalledWith(
        expect.objectContaining({
          confirmation: expect.objectContaining({
            confirmedByUser: true,
            sharingImpactAcknowledged: true,
          }),
        }),
      ),
    );
  });

  it("keeps a failed review retryable without asking the owner to relock the vault", async () => {
    previewAgentPkmMemory.mockRejectedValueOnce(new Error("proposal unavailable"));
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.captureSessionCurrent()).toBe(true));
    act(() => view.result.current.changeCaptureText("Synthetic review note"));
    await act(async () => view.result.current.previewMemoryCapture());
    expect(view.result.current.captureMessage).toBe("That note couldn’t be prepared. Nothing was saved. Please try again.");
    expect(view.result.current.captureText).toBe("Synthetic review note");
    expect(view.result.current.captureSaveableCards).toHaveLength(0);
    expect(addToPKM).not.toHaveBeenCalled();
  });

  // Founder report 2026-09-27: one unprepared section blocked every ready detail.
  it("saves the ready details while a section that could not be prepared stays listed", async () => {
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.captureSessionCurrent()).toBe(true));
    const source = "# Historical project\n" + "A qualified synthetic detail. ".repeat(240) +
      "\n# Separate preference\nI prefer morning flights.";
    act(() => view.result.current.changeCaptureText(source));
    await act(async () => view.result.current.previewMemoryCapture());
    expect(view.result.current.captureMessage).toMatch(/1 section of this note still needs another pass\. You can save the details that are ready now/);
    expect(
      describePkmCaptureSection(
        view.result.current.captureSourceSnapshot,
        view.result.current.captureUnresolvedSections[0]!,
      ).label,
    ).toContain("Historical project");
    expect(view.result.current.captureSaveableCards).toHaveLength(1);

    await act(async () => view.result.current.saveMemoryCapture());
    expect(addToPKM).toHaveBeenCalledTimes(1);
    expect(addToPKM.mock.calls[0]![0].cards).toHaveLength(1);
    expect(view.result.current.captureMessage).toMatch(/1 reviewed detail saved\. 1 section still needs another pass; nothing from it was saved/);
    expect(view.result.current.captureText).toBe(source);
    expect(view.result.current.captureUnresolvedSections).toHaveLength(1);
  });

  it("retries one section on its own and adds what it prepares", async () => {
    const sections = Array.from({ length: 7 }, (_, i) => `${i + 1}. Section ${i + 1}\nFact number ${i + 1} about me.`);
    previewAgentPkmMemory
      .mockResolvedValueOnce({ cards: [{ card_id: "first", source_text: "Fact number 1 about me.", write_mode: "confirm_first" }], preview_summary: { total_segments_detected: 1 } })
      .mockRejectedValueOnce(new Error("Memory preparation failed (http_503). Please try again."))
      .mockResolvedValueOnce({ cards: [{ card_id: "retried", source_text: "Fact number 7 about me.", write_mode: "confirm_first" }], preview_summary: { total_segments_detected: 1 } });
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.captureSessionCurrent()).toBe(true));
    act(() => view.result.current.changeCaptureText(sections.join("\n\n")));
    await act(async () => view.result.current.previewMemoryCapture());
    const unresolved = view.result.current.captureUnresolvedSections[0]!;
    expect(
      describePkmCaptureSection(
        view.result.current.captureSourceSnapshot,
        unresolved,
      ).label,
    ).toContain("Section 7");
    expect(view.result.current.captureSaveableCards.length).toBeGreaterThan(0);

    await act(async () => view.result.current.retryCaptureSection(unresolved));
    expect(previewAgentPkmMemory).toHaveBeenCalledTimes(3);
    expect(previewAgentPkmMemory).toHaveBeenLastCalledWith(expect.objectContaining({
      message: "7. Section 7\nFact number 7 about me.",
    }));
    expect(view.result.current.captureCards.some((card) => card.source_text === "Fact number 7 about me.")).toBe(true);
    expect(view.result.current.captureUnresolvedSections).toHaveLength(0);
    expect(view.result.current.captureMessage).toMatch(/Every section is prepared/);
    expect(addToPKM).not.toHaveBeenCalled();
    await expectMemoryAttempt("pkm.retry_capture_section", "returned");
  });

  it("shows the proposed source detail and invalidates it when the note changes", async () => {
    previewAgentPkmMemory.mockResolvedValueOnce({ cards: [{
      card_id: "synthetic-review", source_text: "My test role is Synthetic Reviewer.",
      write_mode: "confirm_first", target_domain: "financial",
      primary_json_path: "investments.holdings",
    }] });
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.captureSessionCurrent()).toBe(true));
    act(() => view.result.current.changeCaptureText("My test role is Synthetic Reviewer."));
    await act(async () => view.result.current.previewMemoryCapture());
    expect(view.result.current.captureCards[0]?.source_text).toBe("My test role is Synthetic Reviewer.");
    act(() => view.result.current.changeCaptureText("A different note"));
    expect(view.result.current.captureCards).toHaveLength(0);
    expect(addToPKM).not.toHaveBeenCalled();
  });

  it("keeps the input revision stable while a review runs, but advances it on edits", async () => {
    let finish!: (value: unknown) => void;
    previewAgentPkmMemory.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.captureSessionCurrent()).toBe(true));
    act(() => view.result.current.changeCaptureText("First synthetic note"));
    await waitFor(() => expect(view.result.current.captureText).toBe("First synthetic note"));
    const revision = view.result.current.captureInputRevision();
    let review!: Promise<void>;
    act(() => { review = view.result.current.previewMemoryCapture(); });
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    expect(view.result.current.captureInputRevision()).toBe(revision);
    act(() => view.result.current.changeCaptureText("Second synthetic note"));
    expect(view.result.current.captureInputRevision()).toBeGreaterThan(revision);
    await act(async () => { finish({ cards: [] }); await review; });
    view.unmount();
  });

  it("invalidates the native draft when a reviewed note is saved", async () => {
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.captureSessionCurrent()).toBe(true));
    act(() => view.result.current.changeCaptureText("A synthetic preference"));
    await act(async () => { await view.result.current.previewMemoryCapture(); });
    const revision = view.result.current.captureInputRevision();
    await act(async () => { await view.result.current.saveMemoryCapture(); });
    expect(addToPKM).toHaveBeenCalledTimes(1);
    expect(view.result.current.captureText).toBe("");
    expect(view.result.current.captureInputRevision()).toBeGreaterThan(revision);
    view.unmount();
  });

  it("starts only one review for simultaneous taps on the same draft", async () => {
    let finish!: (value: unknown) => void;
    previewAgentPkmMemory.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.captureSessionCurrent()).toBe(true));
    act(() => view.result.current.changeCaptureText("A synthetic note"));
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = view.result.current.previewMemoryCapture();
      p2 = view.result.current.previewMemoryCapture();
    });
    await waitFor(() => expect(previewAgentPkmMemory).toHaveBeenCalledTimes(1));
    await act(async () => { finish({ cards: [] }); await Promise.all([p1, p2]); });
  });

  it("ignores an old review response after the draft is edited", async () => {
    let finish!: (value: unknown) => void;
    previewAgentPkmMemory.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.captureSessionCurrent()).toBe(true));
    act(() => view.result.current.changeCaptureText("First synthetic note"));
    let pending!: Promise<void>;
    act(() => { pending = view.result.current.previewMemoryCapture(); });
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    act(() => view.result.current.changeCaptureText("Second synthetic note"));
    await act(async () => { finish({ cards: [{ card_id: "stale", source_text: "Stale preview" }] }); await pending; });
    expect(view.result.current.captureText).toBe("Second synthetic note");
    expect(view.result.current.captureCards).toHaveLength(0);
  });

  it.each(["verification", "loading", "expiry"])("rejects an in-flight preview after %s readiness is lost", async (reason) => {
    let finish!: (value: unknown) => void;
    previewAgentPkmMemory.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.captureSessionCurrent()).toBe(true));
    act(() => view.result.current.changeCaptureText("Synthetic preference"));
    let pending!: Promise<void>;
    act(() => { pending = view.result.current.previewMemoryCapture(); });
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    const current = previewAgentPkmMemory.mock.calls.at(-1)?.[0].isEffectCurrent;
    expect(current()).toBe(true);
    if (reason === "verification") authState.sessionVerificationRequired = true;
    if (reason === "loading") authState.loading = true;
    if (reason === "expiry") vaultState.tokenExpiresAt = Date.now() - 1;
    view.rerender();
    expect(current()).toBe(false);
    await act(async () => { finish({ cards: [{ card_id: "stale", source_text: "Stale preview" }] }); await pending; });
    authState.loading = false;
    authState.sessionVerificationRequired = false;
    view.rerender();
    expect(view.result.current.captureCards).toHaveLength(0);
    expect(addToPKM).not.toHaveBeenCalled();
  });

  it.each(["verification", "loading", "expiry"])("stops save dispatch/publication after %s readiness is lost", async (reason) => {
    let finish!: (value: unknown) => void;
    addToPKM.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.captureSessionCurrent()).toBe(true));
    act(() => view.result.current.changeCaptureText("Synthetic preference"));
    await act(async () => view.result.current.previewMemoryCapture());
    let saving!: Promise<void>;
    act(() => { saving = view.result.current.saveMemoryCapture(); });
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    const options = addToPKM.mock.calls.at(-1)?.[0];
    expect(options.mayPublish()).toBe(true);
    if (reason === "verification") authState.sessionVerificationRequired = true;
    if (reason === "loading") authState.loading = true;
    if (reason === "expiry") vaultState.tokenExpiresAt = Date.now() - 1;
    view.rerender();
    await expect(options.beforeEffect()).rejects.toMatchObject({ name: "AbortError" });
    expect(options.mayPublish()).toBe(false);
    await act(async () => { finish({ attempted: 1, saved: 0, failed: 1, results: [], domains: [] }); await saving; });
    expect(clearAgentPkmContext).not.toHaveBeenCalled();
    await waitFor(() => expect(activityReports("pkm.save_capture")).toHaveLength(1));
    expect(activityReports("pkm.save_capture")[0].phase).toBe("started");
  });

  it("holds an interrupted save until settlement and retires its cards before another review", async () => {
    let finish!: (value: unknown) => void;
    addToPKM.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.captureSessionCurrent()).toBe(true));
    act(() => view.result.current.changeCaptureText("Synthetic preference"));
    await act(async () => view.result.current.previewMemoryCapture());
    let saving!: Promise<void>;
    act(() => { saving = view.result.current.saveMemoryCapture(); });
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    authState.sessionVerificationRequired = true;
    view.rerender();
    authState.sessionVerificationRequired = false;
    view.rerender();
    expect(view.result.current.captureSaving).toBe(true);
    expect(view.result.current.captureSaveableCards).toHaveLength(0);
    await act(async () => view.result.current.previewMemoryCapture());
    expect(addToPKM).toHaveBeenCalledTimes(1);
    expect(previewAgentPkmMemory).toHaveBeenCalledTimes(1);
    await act(async () => { finish({ attempted: 1, saved: 1, failed: 0, domains: ["preferences"], results: [{ cardId: "memory-card-1", success: true }] }); await saving; });
    expect(view.result.current.captureSaving).toBe(false);
    expect(view.result.current.captureText).toBe("Synthetic preference");
    expect(view.result.current.captureMessage).toMatch(/1 reviewed detail saved. Check Memory/);
    expect(clearAgentPkmContext).not.toHaveBeenCalled();
    expect(trackEvent).toHaveBeenCalledWith("one_memory_action", {
      route_id: "pkm",
      action: "capture_saved",
      result: "success",
    });
  });

  it("does not let a late owner-A settlement unlock owner-B's pending save", async () => {
    let finishA!: (value: unknown) => void;
    let finishB!: (value: unknown) => void;
    addToPKM
      .mockImplementationOnce(() => new Promise(resolve => { finishA = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishB = resolve; }));

    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.captureSessionCurrent()).toBe(true));
    act(() => view.result.current.changeCaptureText("Owner A synthetic detail"));
    await act(async () => view.result.current.previewMemoryCapture());
    let saveA!: Promise<void>;
    act(() => { saveA = view.result.current.saveMemoryCapture(); });
    await waitFor(() => expect(finishA).toBeTypeOf("function"));

    authState.user = otherUser;
    publishValidatedAuthSessionOwner(otherUser.uid);
    view.rerender();
    await waitFor(() => expect(view.result.current.ownerId).toBe(otherUser.uid));
    act(() => view.result.current.changeCaptureText("Owner B synthetic detail"));
    await act(async () => view.result.current.previewMemoryCapture());
    let saveB!: Promise<void>;
    act(() => { saveB = view.result.current.saveMemoryCapture(); });
    await waitFor(() => expect(finishB).toBeTypeOf("function"));

    await act(async () => { finishA({ attempted: 1, saved: 1, failed: 0, domains: ["preferences"], results: [] }); await saveA; });
    expect(view.result.current.captureSaving).toBe(true);
    expect(
      trackEvent.mock.calls.filter(
        ([event, fields]) =>
          event === "one_memory_action" &&
          fields?.action === "capture_saved",
      ),
    ).toHaveLength(0);
    await act(async () => { finishB({ attempted: 1, saved: 1, failed: 0, domains: ["preferences"], results: [] }); await saveB; });
    expect(view.result.current.captureSaving).toBe(false);
    expect(
      trackEvent.mock.calls.filter(
        ([event, fields]) =>
          event === "one_memory_action" &&
          fields?.action === "capture_saved" &&
          fields?.result === "success",
      ),
    ).toHaveLength(1);
  });

  it.each([
    { label: "unacknowledged", result: undefined, phase: null },
    { label: "conflict rejected", result: { saveState: "failed", httpStatus: 409 }, phase: "blocked" },
    { label: "request timed out", result: { saveState: "failed", httpStatus: 408 }, phase: null },
    { label: "upgrade blocked", result: { saveState: "blocked_pending_upgrade" }, phase: "blocked" },
  ])("keeps a $label Memory write honest while preserving its existing UI error", async ({ result, phase }) => {
    addToPKM.mockResolvedValueOnce({
      attempted: 1,
      saved: 0,
      failed: 1,
      domains: [],
      results: [
        {
          cardId: "memory-card-1",
          success: false,
          message: "Encrypted write failed.",
          result,
        },
      ],
    });
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.captureSessionCurrent()).toBe(true));
    act(() => view.result.current.changeCaptureText("Synthetic preference"));
    await act(async () => view.result.current.previewMemoryCapture());
    await act(async () => view.result.current.saveMemoryCapture());

    expect(trackEvent).toHaveBeenCalledWith("one_memory_action", {
      route_id: "pkm",
      action: "capture_saved",
      result: "error",
    });
    await expectMemoryAttempt("pkm.prepare_capture", "returned");
    if (phase) await expectMemoryAttempt("pkm.save_capture", phase);
    else {
      await waitFor(() => expect(activityReports("pkm.save_capture")).toHaveLength(1));
      expect(activityReports("pkm.save_capture")[0].phase).toBe("started");
    }
  });

  it("does not turn a partially saved review into a full success or failure", async () => {
    addToPKM.mockResolvedValueOnce({ attempted: 2, saved: 1, failed: 1, domains: ["preferences"], results: [{ cardId: "memory-card-1", success: true }] });
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.captureSessionCurrent()).toBe(true));
    act(() => view.result.current.changeCaptureText("PRIVATE_PARTIAL_NOTE"));
    await act(async () => view.result.current.previewMemoryCapture());
    await act(async () => view.result.current.saveMemoryCapture());
    expect(view.result.current.captureMessage).toMatch(/1 reviewed detail saved/);
    await waitFor(() => expect(activityReports("pkm.save_capture")).toHaveLength(1));
    expect(activityReports("pkm.save_capture")[0].phase).toBe("started");
    expect(JSON.stringify(activityReports("pkm.save_capture"))).not.toContain("PRIVATE_PARTIAL_NOTE");
  });

  it("reconciles a save acknowledged during verification recovery with a fresh read", async () => {
    let finish!: (value: unknown) => void;
    addToPKM.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(view.result.current.captureSessionCurrent()).toBe(true));
    act(() => view.result.current.changeCaptureText("Recovered synthetic detail"));
    await act(async () => view.result.current.previewMemoryCapture());
    let saving!: Promise<void>;
    act(() => { saving = view.result.current.saveMemoryCapture(); });
    await waitFor(() => expect(finish).toBeTypeOf("function"));

    authState.sessionVerificationRequired = true;
    view.rerender();
    await act(async () => { finish({ attempted: 1, saved: 1, failed: 0, domains: ["preferences"], results: [] }); await saving; });
    const metadataCallsBeforeRecovery = vi.mocked(PersonalKnowledgeModelService.getMetadata).mock.calls.length;
    authState.sessionVerificationRequired = false;
    view.rerender();

    await waitFor(() => expect(
      vi.mocked(PersonalKnowledgeModelService.getMetadata).mock.calls.slice(metadataCallsBeforeRecovery)
        .some(([userId, force]) => userId === "reviewer" && force === true),
    ).toBe(true));
  });

  it("keeps a pending save locked across a route remount", async () => {
    let finish!: (value: unknown) => void;
    addToPKM.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = renderHook(() => usePkmNaturalModel());
    await waitFor(() => expect(first.result.current.captureSessionCurrent()).toBe(true));
    act(() => first.result.current.changeCaptureText("Remount synthetic detail"));
    await act(async () => first.result.current.previewMemoryCapture());
    let saving!: Promise<void>;
    act(() => { saving = first.result.current.saveMemoryCapture(); });
    await waitFor(() => expect(finish).toBeTypeOf("function"));

    first.unmount();
    const second = renderHook(() => usePkmNaturalModel());
    expect(second.result.current.captureSaving).toBe(true);
    await act(async () => { finish({ attempted: 1, saved: 1, failed: 0, domains: ["preferences"], results: [] }); await saving; });
  });

  // ── Issue #6307: item sharing acts in place, never opens the Consent Center ──
  describe("memory item sharing — in place, no Consent Center redirect", () => {
    async function openRiskProfileSharing() {
      await openCategoryLeaf("Financial", "Open Profile", "Open memory: Risk Profile");
      await screen.findByRole("heading", { name: "Risk Profile" });
      fireEvent.click(screen.getByRole("button", { name: "Open sharing settings" }));
      return screen.findByRole("switch", { name: "Make this memory private" });
    }

    it("opens sharing on the same memory screen and never routes to /consents", async () => {
      vi.spyOn(PersonalKnowledgeModelService, "getDomainManifest").mockResolvedValue(
        financialManifest("consent_required") as never,
      );

      const toggle = await openRiskProfileSharing();

      // The control is right here, and the memory screen is still mounted.
      expect(toggle).toBeTruthy();
      expect(screen.getByRole("heading", { name: "Risk Profile" })).toBeTruthy();
      // No navigation at all — specifically not to the Consent Center.
      expect(push).not.toHaveBeenCalled();
      expect(push).not.toHaveBeenCalledWith(expect.stringContaining("/consent"));
      const tariff = vi.spyOn(ScopeCommerceService, "tariff").mockResolvedValue(null);
      vi.spyOn(ScopeCommerceService, "readiness").mockRejectedValue(new Error("Payments paused"));
      fireEvent.click(screen.getByRole("button", { name: "Set sharing price for Profile" }));
      await screen.findByRole("heading", { name: "Price for Profile" });
      await waitFor(() => expect(tariff).toHaveBeenCalledWith("id-token", "financial.profile", "attr.financial.profile.*"));
      expect(push).not.toHaveBeenCalled();
    });

    it("changes this memory's own scope through the PKM scope-exposure contract", async () => {
      vi.spyOn(PersonalKnowledgeModelService, "getDomainManifest").mockResolvedValue(
        financialManifest("consent_required") as never,
      );
      const updateScopeExposure = vi
        .spyOn(PersonalKnowledgeModelService, "updateScopeExposure")
        .mockResolvedValue({
          success: true,
          manifest: financialManifest("private") as never,
          revokedGrantCount: 1,
          revokedGrantIds: ["grant_1"],
        } as never);

      const toggle = await openRiskProfileSharing();
      fireEvent.click(toggle);

      await waitFor(() => expect(updateScopeExposure).toHaveBeenCalledTimes(1));
      expect(updateScopeExposure).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: "reviewer",
          domain: "financial",
          expectedManifestVersion: 7,
          changes: [{ scopeHandle: "financial.profile", visibilityPosture: "private" }],
        }),
      );
      // Grant revocation is left to the backend default — never opted out of here.
      expect(updateScopeExposure.mock.calls[0][0]).not.toHaveProperty(
        "revokeMatchingActiveGrants",
      );
      expect(push).not.toHaveBeenCalled();
    });

    it("surfaces a redacted error and stays on the memory when the change fails", async () => {
      vi.spyOn(PersonalKnowledgeModelService, "getDomainManifest").mockResolvedValue(
        financialManifest("consent_required") as never,
      );
      vi.spyOn(PersonalKnowledgeModelService, "updateScopeExposure").mockRejectedValue(
        new Error("scope_exposure server stack trace"),
      );

      const toggle = await openRiskProfileSharing();
      fireEvent.click(toggle);

      expect(
        await screen.findByText("Sharing choices couldn’t be updated. Refresh and try again."),
      ).toBeTruthy();
      // No server detail leaked, no crash, no redirect.
      expect(screen.queryByText(/server stack trace/)).toBeNull();
      expect(screen.getByRole("heading", { name: "Risk Profile" })).toBeTruthy();
      expect(push).not.toHaveBeenCalled();
    });

    it("re-verifies recipients after revoking sharing so the row drops 'Shared'", async () => {
      let financialProfileShared = true;
      vi.spyOn(PersonalKnowledgeModelService, "getMutationSharingImpact").mockImplementation(
        async ({ domain, scopePath }) => {
          const shared =
            domain === "financial" && scopePath === "profile" && financialProfileShared;
          return {
            activeRecipientCount: shared ? 1 : 0,
            recipientLabels: shared ? ["Planner Pro"] : [],
            entersNextExportRevision: false,
            summary: "ok",
            affectedGrantIds: [],
            affectedExportIds: [],
          };
        },
      );
      vi.spyOn(PersonalKnowledgeModelService, "getDomainManifest").mockResolvedValue(
        financialManifest("consent_required") as never,
      );
      vi.spyOn(PersonalKnowledgeModelService, "updateScopeExposure").mockImplementation(
        async () => {
          // Backend revokes the matching grant; the next impact check must see it.
          financialProfileShared = false;
          return {
            success: true,
            manifest: financialManifest("private") as never,
            revokedGrantCount: 1,
            revokedGrantIds: ["grant_1"],
          } as never;
        },
      );

      await openCategoryLeaf("Financial", "Open Profile", "Open memory: Risk Profile");
      await screen.findByRole("heading", { name: "Risk Profile" });
      const meta = screen.getByTestId("memory-detail-meta");
      await waitFor(() => expect(meta).toHaveTextContent("Shared"));

      fireEvent.click(screen.getByRole("button", { name: "Open sharing settings" }));
      fireEvent.click(await screen.findByRole("switch", { name: "Make this memory private" }));

      await waitFor(() =>
        expect(PersonalKnowledgeModelService.updateScopeExposure).toHaveBeenCalled(),
      );
      await waitFor(() => expect(meta).toHaveTextContent("Private"));
      expect(meta).not.toHaveTextContent("Shared");
      expect(push).not.toHaveBeenCalled();
    });

    it("fails closed when the scope has no materialized share bundle", async () => {
      vi.spyOn(PersonalKnowledgeModelService, "getDomainManifest").mockResolvedValue(null);
      const updateScopeExposure = vi.spyOn(
        PersonalKnowledgeModelService,
        "updateScopeExposure",
      );

      await openCategoryLeaf("Financial", "Open Profile", "Open memory: Risk Profile");
      await screen.findByRole("heading", { name: "Risk Profile" });
      fireEvent.click(screen.getByRole("button", { name: "Open sharing settings" }));

      expect(
        await screen.findByText(/Sharing controls for this memory aren’t available right now/),
      ).toBeTruthy();
      expect(screen.queryByRole("switch")).toBeNull();
      expect(screen.queryByRole("button", { name: /Set sharing price/ })).toBeNull();
      expect(updateScopeExposure).not.toHaveBeenCalled();
      expect(push).not.toHaveBeenCalled();
    });
  });

  it("opens an identity item on Mail's KYC tab from Open in Mail", async () => {
    const metadata = baseMetadata();
    metadata.domains.push({
      key: "identity",
      displayName: "Identity",
      icon: "user",
      color: "neutral",
      attributeCount: 0,
      summary: {},
      availableScopes: [],
      lastUpdated: NOW,
      readableUpdatedAt: NOW,
      readableSourceLabel: "Mail KYC",
    } as (typeof metadata.domains)[number]);
    vi.spyOn(PersonalKnowledgeModelService, "getMetadata").mockResolvedValue(metadata as never);
    const blob = { ...FULL_BLOB, identity: { identity_profile: { legal_name: "Ada Lovelace" } } };
    vi.spyOn(PkmDomainResourceService, "getManyStaleFirst").mockImplementation(async (params) => {
      const snapshots = Object.fromEntries(
        params.domains
          .filter((domain) => domain in blob)
          .map((domain) => [domain, { data: blob[domain as keyof typeof blob] }]),
      );
      for (const [domain, snapshot] of Object.entries(snapshots)) {
        params.onProgress?.({ domain, snapshot: snapshot as never, failed: false });
      }
      return { snapshots: snapshots as never, failedDomains: [] };
    });

    vi.spyOn(PersonalKnowledgeModelService, "loadDomainData").mockImplementation(
      async ({ domain }) => (blob[domain as keyof typeof blob] ?? {}) as never,
    );

    await openCategoryLeaf("Identity", "Open Identity Profile", "Open memory: Legal Name");
    expect(await screen.findByRole("heading", { name: "Legal Name" })).toBeTruthy();
    // Mail's KYC tab owns it: read-only here, opened there.
    expect(screen.queryByText("Edit")).toBeNull();
    expect(screen.getByTestId("memory-detail-reserved-note")).toHaveTextContent(
      "Mail manages this. Edit or remove it there.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Open in Mail" }));
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith("/one/gmail?workspace=kyc");
    // The link names the tab only, never the fact.
    expect(JSON.stringify(push.mock.calls)).not.toMatch(/Lovelace|Ada|legal/i);
  });
});
