import { Capacitor } from "@capacitor/core";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSettingsPanel } from "@/components/profile/agent-settings-panel";
import { useAgentSettingsController } from "@/components/profile/use-agent-settings-controller";
import { useNativeAgentSettings } from "@/components/profile/use-native-agent-settings";
import { NO_UPDATE } from "@/lib/feed/use-agent-deployment-follow";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";

const mocks = vi.hoisted(() => ({
  follow: vi.fn(),
  push: vi.fn(),
  refresh: vi.fn(),
  getStatus: vi.fn(),
  approve: vi.fn(),
  defer: vi.fn(),
  reconnect: vi.fn(),
  adopt: vi.fn(),
  report: vi.fn(),
  promiseToast: vi.fn(),
  dismissToast: vi.fn(),
  azureUpgrade: vi.fn(),
  setupStatus: vi.fn(),
  assign: vi.fn(),
  azureHosting: vi.fn(),
  browserPlan: vi.fn(),
  inspectHosting: vi.fn(),
  hostedMigrationStatus: vi.fn(),
  migrateToHostedAzure: vi.fn(),
  adoptPooledSandbox: vi.fn(),
  switchHostingMode: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { uid: "owner" } }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultOwnerToken: null }) }));
vi.mock("@/lib/utils/browser-navigation", async (original) => ({
  ...(await original<object>()),
  assignWindowLocation: mocks.assign,
}));
vi.mock("@/lib/feed/use-agent-deployment-follow", async (original) => ({
  ...(await original<object>()),
  useAgentDeploymentFollow: mocks.follow,
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    getPersonalAgentStatus: mocks.getStatus,
    getPersonalAgentCloudRemovalAvailability: vi.fn().mockResolvedValue({ available: false, provider: null }),
    approvePersonalAgentUpdate: mocks.approve,
    deferPersonalAgentUpdate: mocks.defer,
    reconnectOwnerPod: mocks.reconnect,
    adoptOrphanPod: mocks.adopt,
    reportPersonalAgentUpdateFailure: mocks.report,
    beginAzureByocUpgrade: mocks.azureUpgrade,
    getByocSetupStatus: mocks.setupStatus,
    getAzureHosting: mocks.azureHosting,
    getPersonalAgentBrowserPlan: mocks.browserPlan,
    inspectPersonalAgentHosting: mocks.inspectHosting,
    getHostedAzureMigrationStatus: mocks.hostedMigrationStatus,
    migrateToHostedAzure: mocks.migrateToHostedAzure,
    adoptPooledSandbox: mocks.adoptPooledSandbox,
    switchHostingMode: mocks.switchHostingMode,
  },
}));
vi.mock("@hushh/morphy/ui/morphy", async (original) => ({
  ...(await original<object>()),
  morphyToast: { promise: mocks.promiseToast, promiseText: mocks.promiseToast, dismiss: mocks.dismissToast },
}));
vi.mock("@/lib/feed/feed-events", () => ({
  dispatchFeedStateChanged: vi.fn(),
}));

function status(mode: string, extra: object = {}, update = NO_UPDATE) {
  mocks.follow.mockReturnValue({
    status: { hostingMode: mode, ...extra },
    update,
    refresh: mocks.refresh,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  publishValidatedAuthSessionOwner(null);
  publishValidatedAuthSessionOwner("owner");
  mocks.promiseToast.mockImplementation((request: Promise<unknown>) => ({
    unwrap: () => request,
    valueOf: () => 42,
  }));
  mocks.adoptPooledSandbox.mockResolvedValue({
    status: "ready",
    hostingMode: "hussh_pods",
    deploymentTarget: "ace",
    hushhId: "ha1_sandbox",
    podUrl: "https://sandbox-edge.dev.one.hussh.ai/u/ha1_sandbox",
    detachedPriorHost: true,
  });
  mocks.switchHostingMode.mockResolvedValue({
    hostingMode: "unplaced",
    detachedPriorHost: true,
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("owner hosting and software settings", () => {
  it.each(["user_gcp", "user_azure"])("reviews Browser on %s, unwinds Back, and reuses one exact approval after a lost response", async (deploymentTarget) => {
    status("byoc", { deploymentTarget, browserActivationAvailable: true });
    mocks.browserPlan.mockResolvedValue({
      releaseId: "rel_browser", browserPlanDigest: "b".repeat(64), summary: "Public research only.",
      changes: ["Screens are processed by your selected model."], model: "Owner model",
      publicPolicy: { page_urls: ["https://example.com/research"], static_prefixes: [], interactive_origins: ["https://account.example.com"] }, resources: {},
    });
    mocks.approve.mockRejectedValueOnce(new Error("response lost")).mockResolvedValueOnce({ status: "scheduled" });
    render(<AgentSettingsPanel userId="owner" kind="software-updates" />);
    fireEvent.click(screen.getByRole("button", { name: "Review Browser setup" }));
    await screen.findByText("Public research only.");
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(screen.getByText("https://example.com/research")).toBeTruthy();
    expect(screen.getByRole("list", { name: "Interactive websites" }).textContent).toContain("https://account.example.com");
    expect(screen.getByText("You handle sign-in. One asks before sharing information or submitting changes.")).toBeTruthy();
    await act(async () => {});
    act(() => expect(unwindBackLayer(ROUTES.PROFILE_SOFTWARE_UPDATES)).toBe(true));
    await waitFor(() => expect(screen.queryByText("Public research only.")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Review Browser setup" }));
    const approve = await screen.findByRole("button", { name: "Approve Browser setup" });
    fireEvent.click(approve);
    fireEvent.click(approve);
    await waitFor(() => expect((approve as HTMLButtonElement).disabled).toBe(false));
    expect(mocks.approve).toHaveBeenCalledOnce();
    const first = mocks.approve.mock.calls[0][0];
    expect(first).toEqual({ releaseId: "rel_browser", browserPlanDigest: "b".repeat(64), idempotencyKey: expect.any(String) });
    fireEvent.click(approve);
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce());
    expect(mocks.approve.mock.calls[1][0]).toEqual(first);
  });

  it.each([
    ["byoc", "user_azure", false],
    ["byoc", "user_gcp", undefined],
    ["shared", "user_azure", true],
    ["byoc", "unknown", true],
  ])("keeps Browser review unavailable for %s/%s without qualified owner-cloud admission", (mode, deploymentTarget, browserActivationAvailable) => {
    status(mode as string, { deploymentTarget, browserActivationAvailable });
    render(<AgentSettingsPanel userId="owner" kind="software-updates" />);
    expect(screen.queryByRole("button", { name: "Review Browser setup" })).toBeNull();
    expect(mocks.browserPlan).not.toHaveBeenCalled();
  });

  it("discards Browser review when the authenticated owner changes away and back", async () => {
    status("byoc", { deploymentTarget: "user_gcp", browserActivationAvailable: true });
    let resolve!: (value: object) => void;
    mocks.browserPlan.mockReturnValue(new Promise(done => { resolve = done; }));
    render(<AgentSettingsPanel userId="owner" kind="software-updates" />);
    fireEvent.click(screen.getByRole("button", { name: "Review Browser setup" }));
    publishValidatedAuthSessionOwner("other-owner");
    publishValidatedAuthSessionOwner("owner");
    resolve({ releaseId: "stale", summary: "Stale Browser policy" });
    await waitFor(() => expect((screen.getByRole("button", { name: "Review Browser setup" }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByText("Stale Browser policy")).toBeNull();
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  it("tells an Azure owner Microsoft removed the idle hosting space, with one rebuild", async () => {
    status("byoc", { state: "active", deploymentTarget: "user_azure" });
    mocks.azureHosting.mockResolvedValue({ state: "hosting_reclaimed", rebuildable: true, rebuild: null });
    render(<AgentSettingsPanel userId="owner" kind="hosting" />);
    expect(
      await screen.findByText(
        "Microsoft removed your agent’s hosting space after a long idle period. Your memory and keys are safe.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Rebuild it" })).toBeTruthy();
  });

  it("never reads Azure hosting for an agent in another cloud", () => {
    status("byoc", { state: "active", deploymentTarget: "user_gcp" });
    render(<AgentSettingsPanel userId="owner" kind="hosting" />);
    expect(mocks.azureHosting).not.toHaveBeenCalled();
  });

  it.each([
    ["byoc", "hosting"],
    ["byoc", "software-updates"],
    ["hussh_pods", "hosting"],
    ["hussh_pods", "software-updates"],
  ] as const)(
    "repairs a failed %s link from %s without claiming direct readiness",
    async (mode, kind) => {
      status(mode, { state: "failed" });
      let resolve!: (value: { adopted: boolean }) => void;
      mocks.adopt.mockReturnValue(new Promise((done) => { resolve = done; }));
      render(<AgentSettingsPanel userId="owner" kind={kind} />);
      const button = screen.getByRole("button", { name: "Link existing pod" });
      fireEvent.click(button);
      fireEvent.click(button);
      expect(mocks.adopt).toHaveBeenCalledOnce();
      resolve({ adopted: true });
      await waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce());
      expect(mocks.reconnect).not.toHaveBeenCalled();
      expect(mocks.approve).not.toHaveBeenCalled();
      expect(mocks.promiseToast.mock.calls[0][1].success()).toBe(
        "Existing pod linked. Checking its status",
      );
    },
  );

  it.each(["byoc", "hussh_pods"])("discards %s recovery completion after an owner changes away and back", async (mode) => {
    status(mode, { state: "failed" });
    let resolve!: (value: { adopted: boolean }) => void;
    mocks.adopt.mockReturnValue(new Promise((done) => { resolve = done; }));
    render(<AgentSettingsPanel userId="owner" kind="hosting" />);
    fireEvent.click(screen.getByRole("button", { name: "Link existing pod" }));
    publishValidatedAuthSessionOwner("other-owner");
    publishValidatedAuthSessionOwner("owner");
    expect(mocks.adopt.mock.calls[0][0].isEffectCurrent()).toBe(false);
    resolve({ adopted: true });
    await expect(mocks.promiseToast.mock.calls[0][0]).rejects.toThrow("Session changed");
    expect(mocks.promiseToast.mock.calls[0][1].success()).toBeNull();
    expect(mocks.promiseToast.mock.calls[0][1].error()).toBeNull();
    expect(mocks.dismissToast).toHaveBeenCalledWith(42);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("does not evaluate or retain promise outcome notices after owner admission changes", async () => {
    status("byoc");
    let resolve!: (value: { hostingMode: string }) => void;
    mocks.getStatus.mockReturnValue(new Promise(done => { resolve = done; }));
    render(<AgentSettingsPanel userId="owner" kind="software-updates" />);

    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    await waitFor(() => expect(mocks.promiseToast).toHaveBeenCalledOnce());
    const [, copy] = mocks.promiseToast.mock.calls[0];
    publishValidatedAuthSessionOwner("other-owner");
    expect(copy.success({ hostingMode: "byoc" })).toBeNull();
    expect(copy.error(new Error("stale owner"))).toBeNull();
    resolve({ hostingMode: "byoc" });
    await act(async () => {});
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it.each(["byoc", "hussh_pods"])("keeps a refused %s recovery failed without falling through to direct access", async (mode) => {
    status(mode, { state: "failed" });
    mocks.adopt.mockResolvedValue({ adopted: false });
    render(<AgentSettingsPanel userId="owner" kind="software-updates" />);
    fireEvent.click(screen.getByRole("button", { name: "Link existing pod" }));
    await waitFor(() => expect(mocks.promiseToast).toHaveBeenCalledOnce());
    await expect(mocks.promiseToast.mock.calls[0][0]).rejects.toThrow("POD_RECOVERY_UNAVAILABLE");
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.reconnect).not.toHaveBeenCalled();
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  it("keeps a confirmed BYOC pod selected and presents Private Sandbox without Hussh Shared", () => {
    status("byoc", {
      featureEnabled: true,
      cloudProject: "owner-project",
      cloudRegion: "us-central1",
    });
    render(<AgentSettingsPanel userId="owner" kind="hosting" />);

    expect(screen.getByText("Your cloud")).toBeTruthy();
    expect(screen.getByText("owner-project · us-central1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Files and storage/ })).toBeNull();
    expect(screen.queryByText("Hussh Shared")).toBeNull();
    expect(screen.getAllByText("Hussh Private Sandbox").length).toBeGreaterThanOrEqual(1);
    fireEvent.click(
      screen.getByRole("button", { name: /Bring your own cloud/ }),
    );
    expect(mocks.push).toHaveBeenCalledWith("/one/setup/cloud?return_to=%2Fone%2Fprofile%2Fhosting&from=%2Fone%2Fprofile%2Fhosting");
  });

  it.each(["byoc", "hussh_pods"])(
    "offers owner-approved updates for an eligible %s pod",
    async (mode) => {
      mocks.approve.mockResolvedValue({ status: "scheduled" });
      status(
        mode,
        {
          updateOfferable: true,
          installedRelease: { version: "2026.09-dev.1" },
        },
        { ...NO_UPDATE, available: true, releaseId: "rel_exact" },
      );
      render(<AgentSettingsPanel userId="owner" kind="software-updates" />);

      fireEvent.click(screen.getByRole("button", { name: "Update now" }));
      await waitFor(() =>
        expect(mocks.approve).toHaveBeenCalledWith({
          releaseId: "rel_exact",
          idempotencyKey: expect.any(String),
        }),
      );
      await waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce());
      expect(mocks.promiseToast.mock.calls[0][1].loading).toBe(
        "Scheduling your update",
      );
    },
  );

  it("records the exact Azure release, then starts the owner's own Microsoft sign-in", async () => {
    const signIn = "https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize?state=s";
    mocks.approve.mockResolvedValue({ operationId: "op", releaseId: "rel_exact", status: "scheduled" });
    mocks.azureUpgrade.mockResolvedValue({ authorizationUrl: signIn });
    status(
      "byoc",
      {
        deploymentTarget: "user_azure",
        updateOfferable: true,
        installedRelease: { version: "2026.09-dev.1" },
      },
      { ...NO_UPDATE, available: true, releaseId: "rel_exact" },
    );
    // A blocked popup: the sign-in continues in this tab (the popup path has its own tests).
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(<AgentSettingsPanel userId="owner" kind="software-updates" />);

    fireEvent.click(screen.getByRole("button", { name: "Update now" }));
    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith(signIn));
    expect(open).toHaveBeenCalledOnce();
    open.mockRestore();
    expect(mocks.approve).toHaveBeenCalledWith({
      releaseId: "rel_exact",
      idempotencyKey: "azure-update.rel_exact",
    });
    expect(mocks.approve.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.azureUpgrade.mock.invocationCallOrder[0],
    );
    expect(mocks.azureUpgrade).toHaveBeenCalledOnce();
    expect(mocks.promiseToast.mock.calls[0][1].loading).toBe("Opening Microsoft sign-in");
    expect(mocks.promiseToast.mock.calls[0][1].error(new Error("NETWORK"))).toMatch(/keeps its current version/);
  });

  it("lets an owner who closed the Microsoft sign-in continue an approved Azure update", async () => {
    const signIn = "https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize?state=r";
    mocks.azureUpgrade.mockResolvedValue({ authorizationUrl: signIn });
    mocks.setupStatus.mockResolvedValue({ status: "recorded", stale: false });
    status("byoc", { deploymentTarget: "user_azure", installedRelease: { version: "existing" } }, {
      ...NO_UPDATE, available: true, releaseId: "rel_exact", operationId: "op_1",
      presentationState: "scheduled", phase: "scheduled", inProgress: true,
    });
    render(<AgentSettingsPanel userId="owner" kind="software-updates" />);

    expect(await screen.findByText("Approved. Waiting for your Microsoft sign-in")).toBeTruthy();
    expect(screen.queryByRole("status", { name: /Agent update/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
    // A blocked popup: the sign-in continues in this tab (the popup path has its own tests).
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    fireEvent.click(screen.getByRole("button", { name: "Continue to Microsoft sign-in" }));
    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith(signIn));
    expect(open).toHaveBeenCalledOnce();
    open.mockRestore();
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  it("does not ask for a sign-in while the approved Azure update's job is running", async () => {
    mocks.setupStatus.mockResolvedValue({ status: "running", stale: false });
    status("byoc", { deploymentTarget: "user_azure", installedRelease: { version: "existing" } }, {
      ...NO_UPDATE, available: true, releaseId: "rel_exact", operationId: "op_1",
      presentationState: "scheduled", phase: "scheduled", inProgress: true,
    });
    render(<AgentSettingsPanel userId="owner" kind="software-updates" />);

    await waitFor(() => expect(mocks.setupStatus).toHaveBeenCalled());
    expect(screen.getByText("Update scheduled")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Continue to Microsoft sign-in" })).toBeNull();
  });

  it("sends a failed update report only after the owner selects the action", async () => {
    const operationId = `op_${"a".repeat(32)}`;
    status("byoc", { installedRelease: { version: "2026.09-dev.5" } }, {
      ...NO_UPDATE,
      failed: true,
      operationId,
      presentationState: "blocked",
    });
    mocks.report.mockResolvedValue({ reportId: "upr_receipt", status: "received" });
    render(<AgentSettingsPanel userId="owner" kind="software-updates" />);

    expect(mocks.report).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send failure report" }));
    await waitFor(() =>
      expect(mocks.report).toHaveBeenCalledWith({ operationId }),
    );
    expect(mocks.report).toHaveBeenCalledOnce();
  });

  it.each([
    ["scheduled", "Update scheduled"],
    ["updating", "Updating your private agent"],
    ["blocked", "Update needs attention"],
  ] as const)("retains the %s operation without claiming a drain phase", (presentationState, label) => {
    status("byoc", { installedRelease: { version: "existing" } }, {
      ...NO_UPDATE, presentationState, offerable: false, available: true,
    });
    render(<AgentSettingsPanel userId="owner" kind="software-updates" />);
    expect(screen.getByText(label)).toBeTruthy();
    expect(screen.getByText("existing")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
    // Only an Azure agent waits on its owner's sign-in.
    expect(mocks.setupStatus).not.toHaveBeenCalled();
  });

  it("keeps the concise changelog behind one disclosure", () => {
    status(
      "byoc",
      {
        installedReleaseVerified: true,
        installedRelease: {
          version: "2026.09-dev.1",
          sourceRevision: "abcdef1234567890",
        },
        availableRelease: {
          version: "2026.09-dev.2",
          releasedAt: "2026-09-27T12:00:00Z",
          summary: "Improved reconnect behavior.",
          notes: {
            improvements: ["Reconnect after a network change."],
            fixes: [],
            security: [],
          },
        },
      },
      { ...NO_UPDATE, available: true },
    );
    render(<AgentSettingsPanel userId="owner" kind="software-updates" />);

    expect(screen.getByText("Sep 2026 · Dev 1")).toBeTruthy();
    expect(screen.getByText("27.09.26 · Dev 2")).toBeTruthy();
    expect(screen.queryByText("What’s in this update")).toBeNull();
    expect(screen.queryByText("abcdef123456")).toBeNull();

    fireEvent.click(screen.getByTestId("agent-current-version-row").querySelector("button")!);
    expect(screen.getByTestId("update-details-view")).toBeTruthy();
    expect(screen.getByText("What’s in this update")).toBeTruthy();
    expect(screen.getByText("Improved reconnect behavior.")).toBeTruthy();
    expect(screen.queryByText("abcdef123456")).toBeNull();
  });

  it("checks the real status request and shows one loading-to-result toast", async () => {
    const response = {
      hostingMode: "byoc",
      updateOfferable: true,
      availableRelease: { version: "2026.09-dev.2" },
    };
    mocks.getStatus.mockResolvedValue(response);
    status("byoc");
    render(<AgentSettingsPanel userId="owner" kind="software-updates" />);

    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce());
    expect(mocks.getStatus).toHaveBeenCalledOnce();
    const [request, copy] = mocks.promiseToast.mock.calls[0];
    expect(await request).toEqual(response);
    expect(copy.loading).toBe("Checking for updates");
    expect(copy.success(response)).toBe(
      "Sep 2026 · Dev 2 is ready to install.",
    );
  });

  it.each([true, false])("keeps a deferred Settings update actionable only when installable=%s", async (installable) => {
    const response = {
      hostingMode: "byoc",
      updateAvailable: true,
      updateOfferable: false,
      updateInstallable: installable,
      availableRelease: {
        version: "2026.09-dev.2", summary: "Synthetic compatible release",
        notes: { improvements: [], fixes: [], security: [] },
      },
    };
    status("byoc", response, {
      ...NO_UPDATE, available: true, offerable: false,
      presentationState: "deferred", releaseId: "rel_exact",
    });
    mocks.approve.mockResolvedValue(undefined);
    render(<AgentSettingsPanel userId="owner" kind="software-updates" />);
    const button = screen.queryByRole("button", { name: "Update now" });
    if (!installable) {
      expect(button).toBeNull();
      expect(mocks.approve).not.toHaveBeenCalled();
      return;
    }
    fireEvent.click(button!);
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledOnce());
    expect(mocks.approve).toHaveBeenCalledWith({
      releaseId: "rel_exact", idempotencyKey: expect.any(String),
    });
  });

  it("does not label an unavailable placement Shared", async () => {
    mocks.getStatus.mockResolvedValue({ hostingMode: "unknown" });
    status("unknown");
    render(<AgentSettingsPanel userId="owner" kind="hosting" />);

    expect(screen.getByText("Hosting unavailable")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Check hosting" }));
    await waitFor(() => expect(mocks.promiseToast).toHaveBeenCalledOnce());
    expect(mocks.promiseToast.mock.calls[0][1].error()).toBe(
      "Couldn’t verify hosting. Try again.",
    );
    publishValidatedAuthSessionOwner(null);
    publishValidatedAuthSessionOwner("owner");
    expect(mocks.promiseToast.mock.calls[0][1].error()).toBeNull();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
  it("prioritizes an unresolved update over its retained lease and reports attention", async () => {
    const response = {
      hostingMode: "byoc",
      updateFailed: true,
      updateInProgress: true,
      updateOfferable: false,
    };
    mocks.getStatus.mockResolvedValue(response);
    status("byoc", response, {
      ...NO_UPDATE,
      inProgress: true,
      failed: true,
      presentationState: "blocked",
    });
    render(<AgentSettingsPanel userId="owner" kind="software-updates" />);
    expect(screen.getByText("Update needs attention")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce());
    expect(mocks.promiseToast.mock.calls[0][1].success(response)).toBe(
      "Update needs attention. Its outcome has not been verified.",
    );
  });

  it.each([
    ["unverified", "Your cloud could not be verified. Nothing was changed."],
    ["connected", "Your agent’s cloud resources are available."],
    ["absent", "Your cloud reports this agent is missing. Review Hosting recovery before creating another."],
  ] as const)(
    "reports the exact %s cloud inspection verdict in the Check hosting toast and row",
    async (inspectionStatus, expectedSentence) => {
      const response = { hostingMode: "byoc", deploymentTarget: "user_azure", state: "active" };
      mocks.getStatus.mockResolvedValue(response);
      mocks.inspectHosting.mockResolvedValue({
        status: inspectionStatus,
        previousHomes: 0,
        needsPreviousReview: false,
      });
      mocks.azureHosting.mockResolvedValue({ state: "healthy", rebuildable: false, rebuild: null });
      status("byoc", { deploymentTarget: "user_azure", state: "active" });
      render(<AgentSettingsPanel userId="owner" kind="hosting" />);

      fireEvent.click(screen.getByRole("button", { name: /hosting details/i }));
      fireEvent.click(screen.getByRole("button", { name: "Check hosting" }));
      await waitFor(() => expect(mocks.inspectHosting).toHaveBeenCalledOnce());
      const [request, copy] = mocks.promiseToast.mock.calls[0];
      expect(await request).toEqual(response);
      expect(copy.success(response)).toBe(expectedSentence);
      expect(await screen.findByText(expectedSentence)).toBeTruthy();
    },
  );

  it("offers Review cloud hosting when a BYOC pod update is blocked by PREDECESSOR_NOT_QUALIFIED", () => {
    status(
      "byoc",
      {
        deploymentTarget: "user_azure",
        updateAvailable: true,
        updateInstallable: false,
        updateBlockedReason: "PREDECESSOR_NOT_QUALIFIED",
        installedRelease: { version: "2026.10-dev.19" },
        availableRelease: {
          version: "2026.11-dev.38",
          releasedAt: "2026-11-12T00:00:00Z",
          summary: "Current verified build.",
          notes: { improvements: [], fixes: [], security: [] },
        },
      },
      { ...NO_UPDATE, available: true, offerable: false },
    );
    render(<AgentSettingsPanel userId="owner" kind="software-updates" />);

    expect(
      screen.getByText(
        "This version needs a verified upgrade path. Your current agent is kept; retrying will not change compatibility.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review cloud hosting" }));
    expect(mocks.push).toHaveBeenCalledWith(
      "/one/setup/cloud?return_to=%2Fone%2Fprofile%2Fhosting&from=%2Fone%2Fprofile%2Fhosting",
    );
  });

  it("offers Reconnect your pod and Review cloud hosting when INSTALLED_RELEASE_UNVERIFIED blocks a BYOC update", async () => {
    mocks.reconnect.mockResolvedValue({});
    status(
      "byoc",
      {
        deploymentTarget: "user_gcp",
        updateAvailable: true,
        updateInstallable: false,
        updateBlockedReason: "INSTALLED_RELEASE_UNVERIFIED",
        availableRelease: {
          version: "2026.11-dev.38",
          releasedAt: "2026-11-12T00:00:00Z",
          summary: "Current verified build.",
          notes: { improvements: [], fixes: [], security: [] },
        },
      },
      { ...NO_UPDATE, available: true, offerable: false },
    );
    render(<AgentSettingsPanel userId="owner" kind="software-updates" />);

    expect(screen.getByRole("button", { name: "Review cloud hosting" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect your pod" }));
    await waitFor(() => expect(mocks.reconnect).toHaveBeenCalledOnce());
  });

  it.each([
    ["gcp", "Hussh Pods · Google Cloud", "Google Cloud"],
    ["azure", "Hussh Pods · Microsoft Azure", "Microsoft Azure"],
  ] as const)(
    "identifies %s hosting provider cleanly on Profile Hosting and native settings",
    async (deploymentTarget, expectedDisplay, expectedBadge) => {
      vi.stubEnv("NEXT_PUBLIC_APP_ENV", "dev");
      mocks.hostedMigrationStatus.mockResolvedValue({
        job: null,
        deploymentTarget,
        registryStatus: "provisioned",
        cutover: { relayReady: true, directReady: true, ingress: "direct", mode: "direct" },
        cellPool: { environment: "dev", cells: [], totalAzureWarmSlots: 2, azureWarmReady: true },
      });
      status("hussh_pods", { state: "active", deploymentTarget, featureEnabled: true });

      const { unmount } = render(<AgentSettingsPanel userId="owner" kind="hosting" />);
      expect(await screen.findByText(expectedDisplay)).toBeTruthy();
      expect(screen.getByTestId("current-hosting-cloud-badge")).toHaveTextContent(expectedBadge);
      expect(screen.getByTestId("current-hosting-status-signal")).toHaveTextContent("Connected");
      // Detailed cloud card lives inside Hosting details, keeping top-level uniform.
      expect(screen.queryByTestId("hussh-pods-connected")).toBeNull();
      fireEvent.click(screen.getByTestId("current-hosting-row").querySelector("button")!);
      expect(await screen.findByTestId("hussh-pods-connected")).toHaveAttribute(
        "data-provider",
        deploymentTarget,
      );

      const openOwnCloud = vi.fn();
      const { result } = renderHook(() =>
        useNativeAgentSettings(
          useAgentSettingsController({ kind: "hosting", userId: "owner" }),
          true,
          "owner",
          openOwnCloud,
        ),
      );
      const statusRows = result.current.pages[0].sections.find((s) => s.id === "hosting-status-section")!.rows;
      expect(statusRows.find((r) => r.id === "hosting-current")?.detail).toBe(expectedDisplay);
      expect(statusRows.find((r) => r.id === "hosting-move-azure")).toBeUndefined();
      const choiceRows = result.current.pages[0].sections.find((s) => s.id === "hosting-choices-section")!.rows;
      expect(choiceRows.find((r) => r.id === "hosting-shared")).toBeUndefined();
      expect(choiceRows.find((r) => r.id === "hosting-pods")?.trailing).toBe("Switch");
      act(() => { result.current.rows.get("hosting-own-cloud")?.(); });
      expect(openOwnCloud).toHaveBeenCalledOnce();
      expect(mocks.switchHostingMode).not.toHaveBeenCalled();
      unmount();
      vi.unstubAllEnvs();
    },
  );

  it("renders the graphical Azure migration card when explicitly enabled outside Dev and submits only after confirmation", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_POOLED_SANDBOX_SWITCH_ENABLED", "0");
    vi.stubEnv("NEXT_PUBLIC_HOSTED_POD_TIER_MAINTENANCE", "0");
    vi.stubEnv("NEXT_PUBLIC_HOSTED_AZURE_MIGRATION_ENABLED", "1");
    mocks.hostedMigrationStatus.mockResolvedValue({
      job: null,
      deploymentTarget: "gcp",
      registryStatus: "provisioned",
      cutover: { relayReady: true, directReady: true, ingress: "direct", mode: "direct" },
      cellPool: { environment: "uat", cells: [], totalAzureWarmSlots: 2, azureWarmReady: true },
    });
    mocks.migrateToHostedAzure.mockResolvedValue({
      jobId: "mig_1",
      status: "succeeded",
      cellId: "cell-az-eastus2-dev-01",
      slotId: "slot02",
      claimLatencyMs: 18500,
      migrationMode: "lossless_commit_log",
      directPromoted: true,
      cutover: { relayReady: true, directReady: true, ingress: "direct", mode: "direct" },
    });
    status("hussh_pods", { state: "active", deploymentTarget: "gcp", featureEnabled: true });

    render(<AgentSettingsPanel userId="owner" kind="hosting" />);
    expect(await screen.findByTestId("hussh-pods-migration-route")).toBeTruthy();
    expect(screen.getByTestId("hussh-pods-warm-capacity")).toHaveTextContent("2 warm pods ready");

    fireEvent.click(screen.getByTestId("hussh-pods-migrate-trigger"));
    expect(mocks.migrateToHostedAzure).not.toHaveBeenCalled();

    const confirm = await screen.findByTestId("hussh-pods-migrate-confirm");
    fireEvent.click(confirm);
    await waitFor(() => expect(mocks.migrateToHostedAzure).toHaveBeenCalledOnce());
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce());
  });

  it.each([
    { mode: "byoc", deploymentTarget: "user_gcp", cloudProject: "owner-gcp", expectConfirm: true },
    { mode: "byoc", deploymentTarget: "user_azure", cloudProject: "eastus2", expectConfirm: true },
    { mode: "hussh_pods", deploymentTarget: "gcp", cloudProject: undefined, expectConfirm: true },
    { mode: "hussh_pods", deploymentTarget: "azure", cloudProject: undefined, expectConfirm: true },
    { mode: "pending", deploymentTarget: "user_azure", cloudProject: undefined, expectConfirm: false },
  ] as const)(
    "renders Personal Sandbox switch in Dev instead of legacy migration for $mode/$deploymentTarget",
    async ({ mode, deploymentTarget, cloudProject, expectConfirm }) => {
      vi.stubEnv("NEXT_PUBLIC_APP_ENV", "dev");
      status(mode, { state: "active", deploymentTarget, cloudProject, featureEnabled: true });

      render(<AgentSettingsPanel userId="owner" kind="hosting" />);
      const card = await screen.findByTestId("pooled-sandbox-switch-card");
      expect(screen.queryByTestId("hussh-pods-migration-route")).toBeNull();
      expect(card).toHaveTextContent(
        expectConfirm ? "Switch to Hussh Private Sandbox" : "Start in Hussh Private Sandbox",
      );
      expect(card).toHaveTextContent("Hussh operates this environment.");
      expect(card).not.toHaveTextContent(/only you hold/i);

      fireEvent.click(screen.getByTestId("pooled-sandbox-switch-trigger"));
      if (expectConfirm) {
        expect(mocks.adoptPooledSandbox).not.toHaveBeenCalled();
        fireEvent.click(await screen.findByTestId("pooled-sandbox-switch-confirm"));
      }
      await waitFor(() => expect(mocks.adoptPooledSandbox).toHaveBeenCalledOnce());
      await waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce());
    },
  );

  it("shows Google Cloud Private Sandbox identity for ace and hides Hussh Shared on direct cutover", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "dev");
    status("hussh_pods", { state: "active", deploymentTarget: "ace", featureEnabled: true });

    render(<AgentSettingsPanel userId="owner" kind="hosting" />);
    const currentHostingRow = await screen.findByTestId("current-hosting-row");
    expect(currentHostingRow).toHaveTextContent("Hussh Private Sandbox");
    expect(
      currentHostingRow.querySelector('[data-slot="settings-row-title"]'),
    ).not.toHaveClass("truncate");
    expect(
      currentHostingRow.querySelector('[data-slot="settings-row-description"]'),
    ).not.toHaveClass("truncate");
    expect(
      currentHostingRow.querySelector('[data-slot="settings-row-trailing"]'),
    ).toBeNull();
    expect(screen.getByTestId("current-hosting-status-signal")).toHaveTextContent("Connected");
    expect(screen.getByTestId("current-hosting-cloud-badge")).toHaveTextContent("Google Cloud");
    expect(screen.queryByTestId("hosting-choice-shared")).toBeNull();
    expect(screen.queryByTestId("pooled-sandbox-switch-card")).toBeNull();
    expect(screen.queryByTestId("hussh-pods-connected")).toBeNull();

    fireEvent.click(screen.getByTestId("current-hosting-row").querySelector("button")!);
    const card = await screen.findByTestId("hussh-pods-connected");
    expect(card).toHaveAttribute("data-provider", "ace");
    expect(card).toHaveTextContent("Isolated container on Google Cloud, operated by Hussh");
    expect(card).not.toHaveTextContent("Microsoft Azure");
    expect(screen.getByTestId("hussh-pods-active-gcp-cloud")).toBeInTheDocument();
  });

  it.each([
    ["https://api.hussh.si", "Production"],
    ["https://stage.api.hussh.ai", "Production preview"],
    ["https://api.uat.hussh.si", "UAT"],
    ["https://api.dev.hussh.si", "Development"],
    ["https://internal.invalid/path", "Custom"],
    ["", "Not configured"],
  ])("keeps the client version separate from the %s server in both native views", (backend, label) => {
    const platform = vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    vi.stubEnv("BACKEND_URL", "");
    vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", backend);
    vi.stubEnv("NEXT_PUBLIC_CLIENT_VERSION", "26.12.18");
    try {
      status("hussh_pods", { state: "active", deploymentTarget: "ace" });
      const panel = render(<AgentSettingsPanel userId="owner" kind="software-updates" />);
      expect(screen.getByText("App version")).toBeVisible();
      expect(screen.getByText("26.12.18")).toBeVisible();
      expect(screen.getByText("App server")).toBeVisible();
      expect(screen.getByText(label)).toBeVisible();
      expect(panel.container.textContent).not.toContain("internal.invalid");
      panel.unmount();

      const { result } = renderHook(() => useNativeAgentSettings(
        useAgentSettingsController({ kind: "software-updates", userId: "owner" }), true, "owner", vi.fn(),
      ));
      const rows = result.current.pages[0]!.sections[0]!.rows;
      expect(rows).toContainEqual(expect.objectContaining({ label: "App version", detail: "26.12.18" }));
      expect(rows).toContainEqual(expect.objectContaining({ label: "App server", detail: label }));
    } finally {
      platform.mockRestore();
    }
  });

  it("reports Personal Sandbox as Managed automatically and keeps raw build hashes inside Version details", () => {
    const rawSha = "dev-6aa3fb3c5aa664565a2b11a228b9d0086e8f2102";
    status("hussh_pods", {
      state: "active",
      deploymentTarget: "ace",
      installedReleaseVerified: false,
      installedRelease: { version: rawSha },
    });

    render(<AgentSettingsPanel userId="owner" kind="software-updates" />);
    expect(screen.getByText("Managed automatically")).toBeTruthy();
    expect(screen.queryByText("Running version not verified")).toBeNull();
    expect(screen.getByText("Private Sandbox · Latest")).toBeTruthy();
    expect(screen.queryByText(rawSha)).toBeNull();

    fireEvent.click(screen.getByTestId("agent-current-version-row").querySelector("button")!);
    expect(screen.getByTestId("update-details-view")).toBeTruthy();
    expect(screen.getByText(rawSha)).toBeTruthy();
  });

  it("reports Private Sandbox as auto-managed when clicking Check for updates without a BYOC receipt", async () => {
    const response = {
      hostingMode: "hussh_pods",
      deploymentTarget: "ace",
      state: "active",
      installedReleaseVerified: false,
    };
    mocks.getStatus.mockResolvedValue(response);
    status("hussh_pods", response);

    render(<AgentSettingsPanel userId="owner" kind="software-updates" />);
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce());
    expect(mocks.promiseToast.mock.calls[0][1].success(response)).toBe(
      "Private Sandbox updates automatically.",
    );
  });

  it.each([
    ["byoc", "user_gcp"],
    ["hussh_pods", "gcp"],
  ] as const)(
    "keeps unverified Check for updates wording on %s (%s) pods without a verified receipt",
    async (hostingMode, deploymentTarget) => {
      const response = {
        hostingMode,
        deploymentTarget,
        state: "active",
        installedReleaseVerified: false,
      };
      mocks.getStatus.mockResolvedValue(response);
      status(hostingMode, response);

      render(<AgentSettingsPanel userId="owner" kind="software-updates" />);
      fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
      await waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce());
      expect(mocks.promiseToast.mock.calls[0][1].success(response)).toBe(
        "Update status checked. The running version is not yet verified.",
      );
    },
  );

  it("enables non-destructive switching from Personal Sandbox (ace) to Bring your own cloud on Dev without Hussh Shared", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "dev");
    status("hussh_pods", { state: "active", deploymentTarget: "ace", featureEnabled: true });

    render(<AgentSettingsPanel userId="owner" kind="hosting" />);
    expect(screen.getByTestId("current-hosting-row")).toHaveTextContent("Hussh Private Sandbox");
    expect(screen.getByTestId("current-hosting-status-signal")).toHaveTextContent("Connected");
    expect(screen.getByTestId("current-hosting-cloud-badge")).toHaveTextContent("Google Cloud");
    expect(screen.queryByTestId("hosting-choice-pods")).toBeNull();
    expect(screen.queryByTestId("hosting-choice-shared")).toBeNull();

    fireEvent.click(screen.getByTestId("hosting-choice-own-cloud").querySelector("button")!);
    expect(mocks.switchHostingMode).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(mocks.push).toHaveBeenCalledWith(
        "/one/setup/cloud?return_to=%2Fone%2Fprofile%2Fhosting&from=%2Fone%2Fprofile%2Fhosting&intent=own",
      ),
    );
  });

  it("enables switching from unplaced state to Personal Sandbox or Bring your own cloud directly in Profile Hosting", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "dev");
    mocks.reconnect.mockResolvedValue({});
    status("unplaced", { featureEnabled: true });

    render(<AgentSettingsPanel userId="owner" kind="hosting" />);
    expect(screen.queryByTestId("hosting-choice-shared")).toBeNull();
    expect(screen.getByTestId("current-hosting-row")).toHaveTextContent("Not chosen yet");

    fireEvent.click(screen.getByTestId("hosting-choice-own-cloud").querySelector("button")!);
    expect(mocks.push).toHaveBeenCalledWith(
      "/one/setup/cloud?return_to=%2Fone%2Fprofile%2Fhosting&from=%2Fone%2Fprofile%2Fhosting",
    );

    fireEvent.click(screen.getByTestId("hosting-choice-pods").querySelector("button")!);
    expect(mocks.adoptPooledSandbox).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId("hosting-switch-sandbox-confirm"));
    await waitFor(() =>
      expect(mocks.adoptPooledSandbox).toHaveBeenCalledWith({
        allowCleanSlate: true,
        isEffectCurrent: expect.any(Function),
      }),
    );
    await waitFor(() => expect(mocks.reconnect).toHaveBeenCalledOnce());
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce());
  });

  it("marks Bring your own cloud Coming soon on UAT and production while keeping Private Sandbox details active on UAT", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat");
    status("hussh_pods", { state: "active", deploymentTarget: "ace", featureEnabled: true });

    const { unmount } = render(<AgentSettingsPanel userId="owner" kind="hosting" />);
    expect(screen.getByTestId("current-hosting-row")).toHaveTextContent("Hussh Private Sandbox");
    expect(screen.getByTestId("hosting-choice-own-cloud")).toHaveTextContent("Coming soon");
    expect(screen.getByTestId("hosting-choice-own-cloud").querySelector("button")).toBeNull();
    expect(screen.queryByTestId("hosting-choice-shared")).toBeNull();

    fireEvent.click(screen.getByTestId("current-hosting-row").querySelector("button")!);
    expect(await screen.findByTestId("hussh-pods-connected")).toHaveTextContent(
      "Isolated container on Google Cloud, operated by Hussh",
    );
    unmount();

    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
    status("unplaced", { featureEnabled: false });
    render(<AgentSettingsPanel userId="owner" kind="hosting" />);
    expect(screen.getByTestId("hosting-choice-own-cloud")).toHaveTextContent("Coming soon");
  });
});
