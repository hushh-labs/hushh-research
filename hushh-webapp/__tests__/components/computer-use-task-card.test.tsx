import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComputerUseCredentials } from "@/components/computer-use/computer-use-credentials";
import { ComputerUseTaskCard } from "@/components/computer-use/computer-use-task-card";
import { type ComputerUseBinding, type ComputerUseSnapshot, type ComputerUseTransport } from "@/lib/computer-use/contracts";
import { ComputerUseTaskController } from "@/lib/computer-use/task-controller";
import { createDirectComputerUseTransport, parseComputerUseSnapshot } from "@/lib/computer-use/direct-transport";
import { computerUsePoint, createComputerUseCanvas, fitComputerUseViewport } from "@/lib/computer-use/preview-canvas";
import { ComputerUsePreview } from "@/components/computer-use/computer-use-preview";
import { BrowserTabManager } from "@/components/computer-use/browser-tab-manager";
import { ComputerUseClient } from "@/lib/services/computer-use-client";
import { ComputerUseOwnerBridge } from "@/components/computer-use/computer-use-owner-bridge";
import {
  BrowserTaskReceipt,
  BrowserTasksFallbackSlot,
  BrowserTasksMessageSlot,
  BrowserTasksTimelineProvider,
  ComputerUseActiveTasks,
} from "@/components/computer-use/computer-use-active-tasks";
import {
  WorkspaceSplitPaneDock,
  WorkspaceSplitPaneProvider,
} from "@/components/computer-use/workspace-split-pane";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import type { NativeSessionPrivacyState } from "@/lib/capacitor/session-privacy";
import { snapshotValidatedAuthSessionOwner, publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { areScheduledTasksAvailable, PodScheduledTasksClient } from "@/lib/services/pod-scheduled-tasks";
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { morphyToast } from "@hushh/morphy/ui/morphy";

const api = vi.hoisted(() => ({ getComputerUseAdmission: vi.fn(), ownerCredentialSealContext: vi.fn(), ownerPodRequest: vi.fn(), apiFetch: vi.fn(), owner: "owner" }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: api }));
vi.mock("@/lib/services/auth-service", () => ({ AuthService: { getCurrentUser: () => ({ uid: api.owner }) } }));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@hushh/morphy/ui/morphy", () => ({
  morphyToast: { promise: (promise: Promise<unknown>) => promise, error: vi.fn(), info: vi.fn() },
}));

const credentials = vi.hoisted(() => ({ list: vi.fn(), snapshot: vi.fn(), seal: vi.fn(), importCsv: vi.fn() }));
vi.mock("@/lib/pkm/secrets-vault-service", () => ({
  SecretsVaultService: {
    listWebsiteLogins: credentials.list,
    websiteLoginSnapshot: credentials.snapshot,
    importCsvWebsiteLogins: credentials.importCsv,
  },
}));
vi.mock("@/lib/pkm/website-credential-lease", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/pkm/website-credential-lease")>(), sealTransientCredentialUse: credentials.seal,
}));
const credentialSession = vi.hoisted(() => ({ key: "synthetic-key" as string | null, token: "synthetic-vault-owner" as string | null,
  privacy: undefined as NativeSessionPrivacyState | undefined, listeners: new Set<() => void>() }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultKey: credentialSession.key, vaultOwnerToken: credentialSession.token,
  getVaultKey: () => credentialSession.key, getVaultOwnerToken: () => credentialSession.token }) }));
vi.mock("@/lib/capacitor/session-privacy", () => ({ nativePrivacyObservation: () => ({ state: credentialSession.privacy }),
  subscribeNativePrivacyObservation: (listener: () => void) => { credentialSession.listeners.add(listener); return () => credentialSession.listeners.delete(listener); } }));

const binding: ComputerUseBinding = {
  ownerId: "owner", podId: "pod", incarnation: "incarnation", taskId: "task", environment: "development",
};
const snapshot = (patch: Partial<ComputerUseSnapshot> = {}): ComputerUseSnapshot => ({
  binding, phase: "running", capability: "ready", controlOwner: "agent",
  controlEpoch: 1, nextSequence: 1, revision: 1, approvedOrigins: ["https://example.com"], ...patch,
});
function transport(): ComputerUseTransport {
  return {
    read: vi.fn().mockResolvedValue(snapshot()),
    control: vi.fn().mockResolvedValue(snapshot({ controlOwner: "owner", controlEpoch: 2, revision: 2 })),
    input: vi.fn().mockResolvedValue(snapshot({ controlOwner: "owner", controlEpoch: 2, nextSequence: 2, revision: 3 })),
    review: vi.fn().mockResolvedValue(snapshot()),
    session: vi.fn().mockResolvedValue({ state: "remembered" }),
    watchFrames: vi.fn((_binding, signal) => new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    })),
  };
}

it("keeps an accepted input's exact review reachable without repeating the input", async () => {
  const api = transport();
  const controller = new ComputerUseTaskController(binding, api);
  const owner = snapshot({ controlOwner: "owner", controlEpoch: 2 });
  const review = { id: "disclosure", purpose: "disclose" as const, origins: [], destination: "https://example.com/sign-in", details: [] };
  vi.mocked(api.read).mockResolvedValue(owner);
  await controller.refresh();
  vi.mocked(api.input).mockResolvedValue({ ...owner, inputPending: true, revision: 2 });
  vi.mocked(api.read).mockResolvedValue({ ...owner, inputPending: true, revision: 3, review });
  const input = controller.input({ operation: "type", x: 1, y: 1, text: "synthetic-private-input", clear_before_typing: false });
  const queued = controller.input({ operation: "click", x: 30, y: 40, button: "left" });
  const rejected = expect(queued).rejects.toThrow("BROWSER_REVIEW_PENDING");
  await waitFor(() => expect(controller.getSnapshot().snapshot?.review?.id).toBe("disclosure"));
  await rejected;
  await expect(controller.input({ operation: "click", x: 30, y: 40, button: "left" })).rejects.toThrow("BROWSER_OWNER_CONTROL_REQUIRED");
  expect(controller.getSnapshot().pending).toBe(false);
  vi.mocked(api.review).mockResolvedValue({ ...owner, inputPending: true, revision: 4 });
  await controller.review("disclosure");
  vi.mocked(api.read).mockResolvedValue({ ...owner, inputPending: false, nextSequence: 2, revision: 5 });
  await input;
  expect(api.input).toHaveBeenCalledOnce();
  expect(api.review).toHaveBeenCalledWith(binding, "disclosure", expect.any(AbortSignal));
  expect(controller.getSnapshot().snapshot?.nextSequence).toBe(2);
  controller.dispose();
});

it("reconciles Stop once when a pending resize advanced the control epoch", async () => {
  const api = transport();
  const controller = new ComputerUseTaskController(binding, api);
  vi.mocked(api.read).mockResolvedValueOnce(snapshot({ controlOwner: "owner", controlEpoch: 2, revision: 2 }));
  await controller.refresh();
  vi.mocked(api.control).mockRejectedValueOnce(new Error("BROWSER_CONTROL_CHANGED"))
    .mockResolvedValueOnce(snapshot({ phase: "cancelled", controlOwner: "stopped", controlEpoch: 4, revision: 4 }));
  vi.mocked(api.read).mockResolvedValueOnce(snapshot({ controlOwner: "owner", controlEpoch: 3, revision: 3 }));
  await controller.control("cancel");
  expect(vi.mocked(api.control).mock.calls.map(call => call[2])).toEqual([2, 3]);
  expect(controller.getSnapshot().snapshot?.phase).toBe("cancelled");
  controller.dispose();
});

it("halts in-place on Stop while running and renders a compact receipt on Close", async () => {
  const api = transport();
  vi.mocked(api.control)
    .mockResolvedValueOnce(snapshot({ phase: "needs_owner", controlOwner: "owner", code: "BROWSER_AGENT_HALTED", controlEpoch: 2, revision: 2 }))
    .mockResolvedValueOnce(snapshot({
      phase: "cancelled",
      controlOwner: "stopped",
      controlEpoch: 3,
      revision: 3,
      activityReceipt: {
        v: 1,
        kind: "browser_task",
        state: "cancelled",
        task_id: "browser_" + "a".repeat(32),
        operation_id: "task_" + "a".repeat(24),
      },
    }));
  const view = render(<ComputerUseTaskCard binding={binding} transport={api} />);
  const stop = await screen.findByRole("button", { name: "Stop" });
  expect(screen.getByRole("button", { name: "Open browser" })).toBeEnabled();
  expect(screen.getByTestId("browser-inline-thumbnail")).toBeVisible();
  fireEvent.click(stop);
  await waitFor(() => expect(api.control).toHaveBeenCalledWith(binding, "halt", 1, expect.any(AbortSignal)));
  const close = await screen.findByRole("button", { name: "Close" });
  expect(screen.getByRole("button", { name: "Give control to One" })).toBeEnabled();
  fireEvent.click(close);
  await waitFor(() => expect(api.control).toHaveBeenCalledWith(binding, "cancel", 2, expect.any(AbortSignal)));
  expect(await screen.findByTestId("browser-compact-receipt")).toHaveTextContent("Browser task closed.");
  view.unmount();
});
it("keeps running and needs_owner Browser work in background mode until explicitly expanded", async () => {
  const api = transport();
  const review = { id: "model-review", purpose: "model_process" as const, model: "Synthetic model", origins: [] };
  const discloseReview = { id: "disclose-review", purpose: "disclose" as const, origins: ["https://example.com"], details: [] };
  vi.mocked(api.read).mockResolvedValue(snapshot({ code: "BROWSER_WAITING_FOR_WORKER", approvedOrigins: [] }));
  vi.mocked(api.review).mockResolvedValue(snapshot({ revision: 3 }));
  const view = render(
    <WorkspaceSplitPaneProvider>
      <ComputerUseTaskCard binding={binding} transport={api} />
      <WorkspaceSplitPaneDock />
    </WorkspaceSplitPaneProvider>,
  );
  expect(await screen.findByText("Waiting for current background work to finish…")).toBeVisible();
  expect(screen.getByRole("button", { name: "Open browser" })).toBeDisabled();
  expect(screen.queryByTestId("workspace-split-pane-dock")).toBeNull();
  expect(api.watchFrames).not.toHaveBeenCalled();
  vi.mocked(api.read).mockResolvedValue(snapshot({
    phase: "needs_owner", approvedOrigins: [], revision: 2, review: { ...review, details: [] },
  }));
  fireEvent(document, new Event("visibilitychange"));
  fireEvent.click(await screen.findByRole("button", { name: "Review request" }));
  expect(screen.queryByTestId("workspace-split-pane-dock")).toBeNull();
  expect(api.watchFrames).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Allow for this task" }));
  await waitFor(() => expect(api.review).toHaveBeenCalledOnce());
  // Running work stays calm in background mode until explicitly expanded.
  expect(screen.queryByTestId("workspace-split-pane-dock")).toBeNull();
  expect(await screen.findByTestId("browser-inline-thumbnail")).toBeVisible();

  // Even needs_owner review stays in background mode without forcibly hijacking the viewport.
  vi.mocked(api.read).mockResolvedValue(snapshot({
    phase: "needs_owner", revision: 4, review: discloseReview,
  }));
  fireEvent(document, new Event("visibilitychange"));
  await waitFor(() => expect(api.read).toHaveBeenCalledTimes(3));
  expect(screen.queryByTestId("workspace-split-pane-dock")).toBeNull();
  expect(screen.getByTestId("browser-background-chip")).toBeVisible();
  expect(screen.getByRole("button", { name: "Review request" })).toBeVisible();

  // Explicit click on Open browser expands cleanly into Split Pane; closing returns to background mode.
  fireEvent.click(screen.getByRole("button", { name: "Open browser" }));
  expect(await screen.findByTestId("workspace-split-pane-dock")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Close browser preview" }));
  expect(screen.queryByTestId("workspace-split-pane-dock")).toBeNull();

  vi.mocked(api.read).mockResolvedValue(snapshot({
    phase: "needs_owner", revision: 5, review: discloseReview,
  }));
  fireEvent(document, new Event("visibilitychange"));
  await waitFor(() => expect(api.read).toHaveBeenCalledTimes(4));
  expect(screen.queryByTestId("workspace-split-pane-dock")).toBeNull();
  expect(api.control).not.toHaveBeenCalled();
  view.unmount();
});
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
beforeEach(() => {
  publishValidatedAuthSessionOwner("owner");
  api.owner = "owner";
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({ clearRect: vi.fn(), drawImage: vi.fn() }) as unknown as CanvasRenderingContext2D);
  api.getComputerUseAdmission.mockReset().mockResolvedValue(null);
  api.ownerPodRequest.mockReset();
  api.apiFetch.mockReset();
  api.ownerCredentialSealContext.mockReset().mockResolvedValue({});
  credentials.list.mockReset(); credentials.seal.mockReset();
  credentials.snapshot.mockReset();
  vi.mocked(morphyToast.error).mockClear();
  credentialSession.key = "synthetic-key"; credentialSession.token = "synthetic-vault-owner"; credentialSession.privacy = undefined;
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("private browser control", () => {
  it.each(["model_process", "credential_fill"] as const)(
    "confirms only metadata at the hub and retries a lost pod reply with the same owner receipt (%s)",
    async (purpose) => {
      const id = "dir_" + "a".repeat(32);
      const receipt = "synthetic-owner-receipt-" + "x".repeat(32);
      const wireBinding = { owner_id: "owner", pod_id: "pod", incarnation: "incarnation",
        task_id: "task", environment: "development", expires_at: Math.floor(Date.now() / 1000) + 600 };
      const coordination = { binding: wireBinding, purpose, commitment: "a".repeat(64),
        pod_key_id: "pod-key", environment: purpose === "credential_fill" ? "development" : "dev", epoch: 1, service_uid: "service",
        extra_private_value: "never-upload-this" };
      const wire = { binding: wireBinding, phase: "needs_owner", control_owner: "agent",
        control_epoch: 1, next_sequence: 1, revision: 1, capability: { available: true },
        review: { review_id: id, purpose, coordination,
          terms: { task_goal: "private synthetic goal", model: "synthetic-model", fields: [], values: {} } } };
      api.getComputerUseAdmission.mockResolvedValue({ ownerId: "owner", podId: "pod", environment: "development" });
      let lost = true;
      api.ownerPodRequest.mockImplementation((path: string) => {
        if (path === "browser/capability") return Promise.resolve(Response.json({
          available: true, owner_id: "owner", pod_id: "pod", incarnation: "incarnation", environment: "development",
        }));
        if (path.endsWith("/review") && lost) {
          lost = false;
          return Promise.reject(new Error("synthetic lost pod reply"));
        }
        return Promise.resolve(Response.json(wire));
      });
      api.apiFetch.mockResolvedValue(Response.json({ status: "confirmed", directive_id: id, receipt }));
      const client = new ComputerUseClient("owner", () => "synthetic-vault-bearer");
      const signal = new AbortController().signal;
      await client.capability(signal);
      await expect(client.transport().review(binding, id, signal)).rejects.toThrow("lost pod reply");
      await client.transport().review(binding, id, signal);
      expect(api.apiFetch).toHaveBeenCalledOnce();
      const [path, request] = api.apiFetch.mock.calls[0];
      expect(path).toBe("/api/one/pod/browser-approval/confirm");
      expect(request.headers.Authorization).toBe("Bearer synthetic-vault-bearer");
      expect(request.body).not.toMatch(/private synthetic|never-upload-this|task_goal/);
      const podReviews = api.ownerPodRequest.mock.calls.filter(([path]) => path.endsWith("/review"));
      expect(podReviews).toHaveLength(2);
      expect(podReviews.map(([, init]) => JSON.parse(init.body))).toEqual([
        { review_id: id, receipt }, { review_id: id, receipt },
      ]);
      expect(JSON.stringify(api.ownerPodRequest.mock.calls)).not.toContain("synthetic-vault-bearer");
      coordination.binding = { ...wireBinding, incarnation: "another" };
      await expect(client.transport().review(binding, id, signal)).rejects.toThrow("BROWSER_REVIEW_CHANGED");
      expect(api.apiFetch).toHaveBeenCalledOnce();
    },
  );

  it("refuses late review confirmation across sign-out and same-owner reauthentication", async () => {
    api.getComputerUseAdmission.mockResolvedValue({ ownerId: "owner", podId: "pod", environment: "development" });
    api.ownerPodRequest.mockResolvedValue(Response.json({
      available: true, owner_id: "owner", pod_id: "pod", incarnation: "incarnation", environment: "development",
    }));
    const client = new ComputerUseClient("owner", () => "synthetic-vault-bearer");
    const signal = new AbortController().signal;
    await client.capability(signal);
    let finish!: (response: Response) => void;
    api.ownerPodRequest.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const attempt = client.transport().review(binding, "dir_" + "a".repeat(32), signal);
    const refused = expect(attempt).rejects.toThrow("BROWSER_OWNER_CHANGED");
    publishValidatedAuthSessionOwner(null);
    publishValidatedAuthSessionOwner("owner");
    finish(Response.json({}));
    await refused;
    expect(api.apiFetch).not.toHaveBeenCalled();
    expect(api.ownerPodRequest.mock.lastCall?.[5]()).toBe(false);
  });

  it("offers discovery retry after an attempted task without submitting another goal", async () => {
    const discover = vi.spyOn(ComputerUseClient.prototype, "tasks")
      .mockRejectedValueOnce(new Error("BROWSER_TASK_DISCOVERY_UNAVAILABLE"))
      .mockResolvedValueOnce([]);
    const start = vi.spyOn(ComputerUseClient.prototype, "start");
    render(<ComputerUseActiveTasks ownerId="owner" refreshKey={1} route="/one" />);
    expect(await screen.findByRole("status")).toHaveTextContent("hasn’t been restarted");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(start).not.toHaveBeenCalled();
  });

  it("shows an unreadable task list on first visit instead of an empty one", async () => {
    const discover = vi.spyOn(ComputerUseClient.prototype, "tasks")
      .mockRejectedValueOnce(new Error("BROWSER_TASK_DISCOVERY_UNAVAILABLE"))
      .mockResolvedValueOnce([]);
    render(<ComputerUseActiveTasks ownerId="owner" refreshKey={0} route="/one" />);
    expect(await screen.findByRole("status")).toHaveTextContent("Couldn’t load your browser tasks");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  });

  it("does not show unusable Browser controls on an ordinary Shared chat visit", async () => {
    const discover = vi.spyOn(ComputerUseClient.prototype, "tasks")
      .mockRejectedValue(new Error("BROWSER_CLOUD_GATE_UNAVAILABLE"));
    const view = render(<ComputerUseActiveTasks ownerId="owner" refreshKey={0} route="/one" />);
    await waitFor(() => expect(discover).toHaveBeenCalledOnce());
    expect(view.container).toBeEmptyDOMElement();
  });
  it("updates review counts from live task phases through approval and Stop without rediscovery", async () => {
    const discover = vi.spyOn(ComputerUseClient.prototype, "tasks")
      .mockResolvedValue([{ binding, phase: "running", current: true }]);
    const direct = transport();
    vi.spyOn(ComputerUseClient.prototype, "transport").mockReturnValue(direct);
    const count = vi.fn();
    const view = render(<ComputerUseActiveTasks ownerId="owner" refreshKey={1} route="/one" onReviewCountChange={count} />);
    await screen.findByRole("button", { name: "Open browser" });
    const review = { id: "safety", purpose: "provider_safety" as const, origins: [], details: [] };
    vi.mocked(direct.read).mockResolvedValue(snapshot({ phase: "needs_owner", revision: 2, review }));
    fireEvent(document, new Event("visibilitychange"));
    await waitFor(() => expect(count).toHaveBeenLastCalledWith(1));
    vi.mocked(direct.review).mockResolvedValue(snapshot({ revision: 3 }));
    fireEvent.click(screen.getByRole("button", { name: "Review request" }));
    fireEvent.click(screen.getByRole("button", { name: "Allow this action" }));
    await waitFor(() => expect(count).toHaveBeenLastCalledWith(0));
    vi.mocked(direct.read).mockResolvedValue(snapshot({ phase: "needs_owner", revision: 4, review }));
    fireEvent(document, new Event("visibilitychange"));
    await waitFor(() => expect(count).toHaveBeenLastCalledWith(1));
    vi.mocked(direct.control).mockResolvedValue(snapshot({ phase: "cancelled", controlOwner: "stopped", controlEpoch: 2, revision: 5 }));
    fireEvent.click(screen.getAllByRole("button", { name: "Stop" })[0]!);
    await waitFor(() => expect(count).toHaveBeenLastCalledWith(0));
    expect(discover).toHaveBeenCalledOnce();
    expect(direct.review).toHaveBeenCalledOnce();
    expect(direct.control).toHaveBeenCalledOnce();
    view.unmount();
  });
  it("rejects late task-count updates across same-owner reauthentication", async () => {
    const discover = vi.spyOn(ComputerUseClient.prototype, "tasks")
      .mockResolvedValueOnce([{ binding, phase: "running", current: true }]).mockResolvedValue([]);
    const direct = transport();
    vi.spyOn(ComputerUseClient.prototype, "transport").mockReturnValue(direct);
    const count = vi.fn();
    const props = { ownerId: "owner", refreshKey: 1, route: "/one", onReviewCountChange: count };
    const view = render(<ComputerUseActiveTasks {...props} />);
    await screen.findByRole("button", { name: "Open browser" });
    let finish!: (value: ComputerUseSnapshot) => void;
    vi.mocked(direct.read).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fireEvent(document, new Event("visibilitychange"));
    await act(async () => {
      publishValidatedAuthSessionOwner(null);
      publishValidatedAuthSessionOwner("owner");
      finish(snapshot({ phase: "needs_owner", revision: 2 }));
    });
    expect(count).not.toHaveBeenCalledWith(1);
    view.rerender(<ComputerUseActiveTasks {...props} />);
    await waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
    expect(count).toHaveBeenLastCalledWith(0);
    expect(screen.queryByLabelText("Browser task")).toBeNull();
    view.unmount();
  });
  it.each(["completed", "unavailable"] as const)("rediscovers a %s owner outcome without restarting or uploading the task", async (phase) => {
    vi.spyOn(ComputerUseClient.prototype, "tasks").mockResolvedValue([{ binding, phase, current: true }]);
    const direct = transport();
    vi.mocked(direct.read).mockResolvedValue(snapshot({ phase, controlOwner: "stopped", code: phase === "unavailable" ? "BROWSER_MODEL_RATE_LIMITED" : undefined, summary: "Found the requested public result. <script>example</script>" }));
    vi.spyOn(ComputerUseClient.prototype, "transport").mockReturnValue(direct);
    const start = vi.spyOn(ComputerUseClient.prototype, "start");
    const view = render(<ComputerUseActiveTasks ownerId="owner" refreshKey={1} route="/one" />);
    expect(await screen.findByText(phase === "completed" ? "Found the requested public result. <script>example</script>" : "Your AI is busy. Try this task again later.")).toBeVisible();
    expect(view.container.querySelector("script")).toBeNull();
    expect(screen.getByTestId("browser-launch-new")).toBeEnabled();
    expect(screen.getByTestId("browser-dismiss-terminal")).toBeEnabled();
    expect(start).not.toHaveBeenCalled();
    expect(api.apiFetch).not.toHaveBeenCalled();
  });
  it("supersedes prior-incarnation interrupted notices once a current task exists and supports dismissing standalone notices", async () => {
    const staleBinding = { ...binding, incarnation: "previous", taskId: "browser_" + "b".repeat(32) };
    const discover = vi.spyOn(ComputerUseClient.prototype, "tasks")
      .mockResolvedValueOnce([{ binding: staleBinding, phase: "outcome_uncertain", current: false }])
      .mockResolvedValueOnce([
        { binding: staleBinding, phase: "outcome_uncertain", current: false },
        { binding, phase: "unavailable", current: true },
      ]);
    const direct = transport();
    vi.mocked(direct.read).mockResolvedValue(
      snapshot({ phase: "unavailable", controlOwner: "stopped", code: "BROWSER_MODEL_RATE_LIMITED" }),
    );
    vi.spyOn(ComputerUseClient.prototype, "transport").mockReturnValue(direct);
    const count = vi.fn();
    const view = render(
      <ComputerUseActiveTasks ownerId="owner" refreshKey={1} route="/one" onReviewCountChange={count} />,
    );
    expect(await screen.findByLabelText("Interrupted browser task")).toBeVisible();
    await waitFor(() => expect(count).toHaveBeenLastCalledWith(1));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByLabelText("Interrupted browser task")).toBeNull());
    await waitFor(() => expect(count).toHaveBeenLastCalledWith(0));

    view.rerender(
      <ComputerUseActiveTasks ownerId="owner" refreshKey={2} route="/one" onReviewCountChange={count} />,
    );
    expect(await screen.findByText("Your AI is busy. Try this task again later.")).toBeVisible();
    expect(screen.queryByLabelText("Interrupted browser task")).toBeNull();
    expect(discover).toHaveBeenCalledTimes(2);
    view.unmount();
  });
  it("Back closes preview before leaving chat without stopping the owner's task", async () => {
    const api = transport();
    const view = render(<ComputerUseTaskCard binding={binding} transport={api} route="/" />);
    fireEvent.click(await screen.findByRole("button", { name: "Open browser" }));
    expect(screen.getByLabelText("Browser preview")).toBeTruthy();
    act(() => { expect(unwindBackLayer("/")).toBe(true); });
    expect(screen.queryByLabelText("Browser preview")).toBeNull();
    expect(api.control).not.toHaveBeenCalled();
    view.unmount();
    expect(unwindBackLayer("/")).toBe(false);
  });

  it("refuses production scheduling before admission or transport", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
    const client = new PodScheduledTasksClient("owner");
    const task = { id: "schedule_" + "a".repeat(32), revision: 1 } as Parameters<typeof client.control>[0];
    for (const result of [client.status(), client.control(task, "pause"),
      client.control(task, "resume"), client.control(task, "cancel"),
      client.organizeFile({ id: "b".repeat(32), name: "test" }, 2000, "request-id")]) {
      await expect(result).rejects.toThrow("SCHEDULE_UNAVAILABLE");
    }
    expect(api.getComputerUseAdmission).not.toHaveBeenCalled();
    expect(api.ownerPodRequest).not.toHaveBeenCalled();
  });

  it.each(["dev", "development", "uat", "staging"])("preserves %s scheduling in optimized builds", async (environment) => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", environment);
    api.getComputerUseAdmission.mockResolvedValue({ ownerId: "owner", podId: "pod" });
    api.ownerPodRequest.mockResolvedValue(Response.json({ available: false, code: "SCHEDULE_AUTHORITY_UNAVAILABLE",
      authorization_limit_at: null, templates: [], tasks: [] }));
    expect(areScheduledTasksAvailable()).toBe(true);
    await expect(new PodScheduledTasksClient("owner").status()).resolves.toMatchObject({ available: false });
    expect(api.ownerPodRequest).toHaveBeenCalledOnce();
  });

  it("keeps only schedule metadata and refuses a changed owner's late result", async () => {
    api.getComputerUseAdmission.mockResolvedValue({ ownerId: "owner", podId: "pod" });
    const row = { id: "schedule_" + "a".repeat(32), title: "Organize test", capability: "agent_files.organize_file.v1",
      revision: 2, state: "scheduled", repeat: "weekly", weekdays: [0, 4], timezone: "UTC", next_run_at: 2000,
      authorization_expires_at: 3000, last_run: null, terms: { private: "must-not-enter-view" } };
    const oneTask = { ...row, id: "schedule_" + "b".repeat(32), title: "Review updates", capability: "agent_one.execute_task.v1" };
    const templates = [row.capability, oneTask.capability];
    api.ownerPodRequest.mockResolvedValue(Response.json({ available: true, code: null, authorization_limit_at: 1000000, templates, tasks: [row, oneTask] }));
    const client = new PodScheduledTasksClient("owner");
    const status = await client.status();
    expect(status.templates).toEqual(templates);
    expect(status.tasks.map(({ capability }) => capability)).toEqual(templates);
    expect(status.tasks[0]?.weekdays).toEqual([0, 4]);
    expect(JSON.stringify(status)).not.toContain("must-not-enter-view");
    api.ownerPodRequest.mockResolvedValueOnce(Response.json({ available: true, code: null,
      authorization_limit_at: 1000000, templates, tasks: [{ ...row, weekdays: [0, 0] }] }));
    await expect(client.status()).rejects.toThrow("SCHEDULE_RESPONSE_REFUSED");
    api.ownerPodRequest.mockImplementation(async () => { api.owner = "other"; publishValidatedAuthSessionOwner("other"); return Response.json(row); });
    await expect(client.organizeFile({ id: "b".repeat(32), name: "test" }, 2000, "request-id")).rejects.toThrow("SCHEDULE_RESPONSE_REFUSED");
  });

  it.each([
    { environment: "dev", deadlineMs: 120_000 },
    { environment: "uat", deadlineMs: 45_000 },
  ])("bounds a stalled $environment scheduler read without retrying admission or the request", async ({ environment, deadlineMs }) => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", environment);
    vi.useFakeTimers();
    try {
      api.getComputerUseAdmission.mockResolvedValue({ ownerId: "owner", podId: "pod" });
      api.ownerPodRequest.mockImplementation(() => new Promise(() => undefined));
      const client = new PodScheduledTasksClient("owner");
      const result = expect(client.status()).rejects.toThrow("SCHEDULE_RESPONSE_UNCONFIRMED");
      await vi.advanceTimersByTimeAsync(deadlineMs - 1);
      const signal = api.ownerPodRequest.mock.calls[0][1].signal;
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(api.getComputerUseAdmission).toHaveBeenCalledOnce();
      expect(api.ownerPodRequest).toHaveBeenCalledOnce();
      expect(signal.aborted).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("refuses to submit a schedule reviewed on a different Pod", async () => {
    api.getComputerUseAdmission.mockResolvedValueOnce({ ownerId: "owner", podId: "pod-first" })
      .mockResolvedValueOnce({ ownerId: "owner", podId: "pod-second" });
    api.ownerPodRequest.mockResolvedValue(Response.json({ available: true, code: null,
      authorization_limit_at: 1000000, templates: ["agent_files.organize_file.v1"], tasks: [] }));
    const client = new PodScheduledTasksClient("owner");
    await client.status();
    await expect(client.organizeFile({ id: "b".repeat(32), name: "test" }, 2000, "request-id"))
      .rejects.toThrow("SCHEDULE_OWNER_POD_CHANGED");
    expect(api.ownerPodRequest).toHaveBeenCalledOnce();
  });

  it("rediscovers current tasks but never admits recovered work from an old incarnation", async () => {
    api.getComputerUseAdmission.mockResolvedValue({ ownerId: "owner", podId: "pod", environment: "development" });
    const wireBinding = { owner_id: "owner", pod_id: "pod", incarnation: "previous", task_id: "browser_" + "a".repeat(32), environment: "development" };
    let phase = "outcome_uncertain";
    api.ownerPodRequest.mockImplementation((path: string) => Promise.resolve(Response.json(path === "browser/capability"
      ? { available: false, code: "BROWSER_DISABLED", owner_id: "owner", pod_id: "pod", incarnation: "current", environment: "development" }
      : [{ binding: wireBinding, phase }])));
    const client = new ComputerUseClient("owner");
    expect(await client.tasks(new AbortController().signal)).toMatchObject([{ current: false, phase: "outcome_uncertain" }]);
    phase = "running";
    await expect(client.tasks(new AbortController().signal)).rejects.toThrow("BROWSER_TASK_RESPONSE_REFUSED");
    wireBinding.owner_id = "another";
    phase = "outcome_uncertain";
    await expect(client.tasks(new AbortController().signal)).rejects.toThrow("BROWSER_TASK_RESPONSE_REFUSED");
  });

  it("requires the takeover acknowledgement and refuses changed-owner responses", async () => {
    const api = transport();
    const controller = new ComputerUseTaskController(binding, api);
    await controller.refresh();
    let acknowledge!: (state: ComputerUseSnapshot) => void;
    vi.mocked(api.control).mockReturnValue(new Promise((resolve) => { acknowledge = resolve; }));
    const takeover = controller.control("takeover");
    await expect(controller.input({ operation: "click", x: 1, y: 1 })).rejects.toThrow("BROWSER_OWNER_CONTROL_REQUIRED");
    expect(api.input).not.toHaveBeenCalled();
    acknowledge(snapshot({ binding: { ...binding, ownerId: "another" }, controlOwner: "owner", controlEpoch: 2, revision: 2 }));
    await expect(takeover).rejects.toThrow("BROWSER_TASK_UNAVAILABLE");
    expect(controller.getSnapshot().verified).toBe(false);
    controller.dispose();
  });

  it("admits owner input only for the current epoch and refuses status rollback", async () => {
    const api = transport();
    const controller = new ComputerUseTaskController(binding, api);
    await controller.refresh();
    await controller.control("takeover");
    await controller.input({ operation: "click", x: 10, y: 20 });
    expect(api.input).toHaveBeenCalledWith(binding, {
      operation: "click", x: 10, y: 20, sequence: 1, control_epoch: 2,
    }, expect.any(AbortSignal));
    vi.mocked(api.read).mockResolvedValue(snapshot());
    await controller.refresh();
    expect(controller.getSnapshot().snapshot).toMatchObject({ controlEpoch: 2, nextSequence: 2, revision: 3 });
    expect(controller.acceptsFrame({ binding, controlEpoch: 2, sequence: 1, width: 1280, height: 720, png })).toBe(true);
    controller.dispose();
  });

  it("bounds a lost response and requires a fresh status before more input", async () => {
    vi.useFakeTimers();
    try {
      const api = transport();
      const controller = new ComputerUseTaskController(binding, api);
      await controller.refresh();
      vi.mocked(api.control).mockImplementation(() => new Promise(() => undefined));
      const result = expect(controller.control("takeover")).rejects.toThrow("BROWSER_TASK_UNAVAILABLE");
      await vi.advanceTimersByTimeAsync(45_000);
      await result;
      expect(controller.getSnapshot()).toMatchObject({ pending: false, verified: false });
      await expect(controller.control("resume")).rejects.toThrow("BROWSER_CONTROL_REFUSED");
      controller.dispose();
    } finally { vi.useRealTimers(); }
  });

  it("refuses changed geometry without a new control epoch", async () => {
    const api = transport();
    const controller = new ComputerUseTaskController(binding, api);
    vi.mocked(api.read).mockResolvedValue(snapshot({ controlOwner: "owner", controlEpoch: 2,
      viewport: { width: 1280, height: 720 } }));
    await controller.refresh();
    vi.mocked(api.read).mockResolvedValue(snapshot({ controlOwner: "owner", controlEpoch: 2,
      revision: 3, viewport: { width: 390, height: 700 } }));
    await expect(controller.refresh()).rejects.toThrow("BROWSER_TASK_UNAVAILABLE");
    await expect(controller.input({ operation: "click", x: 10, y: 20 }))
      .rejects.toThrow("BROWSER_OWNER_CONTROL_REQUIRED");
    expect(api.input).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("fences old coordinates and frames until a viewport change is acknowledged", async () => {
    const api = transport();
    const controller = new ComputerUseTaskController(binding, api);
    vi.mocked(api.read).mockResolvedValue(snapshot({ controlOwner: "owner", controlEpoch: 2,
      viewport: { width: 1280, height: 720 } }));
    await controller.refresh();
    let finish!: (value: ComputerUseSnapshot) => void;
    vi.mocked(api.input).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const resize = controller.input({ operation: "resize", width: 390, height: 700 });
    expect(controller.acceptsFrame({ binding, controlEpoch: 2, sequence: 0, width: 1280, height: 720, png })).toBe(false);
    await expect(controller.input({ operation: "click", x: 10, y: 10 })).rejects.toThrow("OWNER_CONTROL_REQUIRED");
    finish(snapshot({ controlOwner: "owner", controlEpoch: 3, nextSequence: 2, revision: 2,
      viewport: { width: 390, height: 700 } }));
    await resize;
    expect(controller.acceptsFrame({ binding, controlEpoch: 2, sequence: 1, width: 390, height: 700, png })).toBe(false);
    expect(controller.acceptsFrame({ binding, controlEpoch: 3, sequence: 1, width: 1280, height: 720, png })).toBe(false);
    expect(controller.acceptsFrame({ binding, controlEpoch: 3, sequence: 1, width: 390, height: 700, png })).toBe(true);
    expect(api.input).toHaveBeenCalledOnce();
    controller.dispose();
  });

  it.each(["mouse", "touch"])("waits for a painted current frame before mapping scaled %s input", async (pointerType) => {
    const api = transport();
    const controller = new ComputerUseTaskController(binding, api);
    vi.mocked(api.read).mockResolvedValue(snapshot({ controlOwner: "owner", controlEpoch: 2,
      viewport: { width: 390, height: 700 } }));
    await controller.refresh();
    let decode!: (image: ImageBitmap) => void;
    vi.stubGlobal("createImageBitmap", vi.fn(() => new Promise((resolve) => { decode = resolve; })));
    const view = render(<ComputerUsePreview controller={controller} />);
    const canvas = view.container.querySelector("canvas")!;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({ left: 10, top: 20, right: 205, bottom: 370, width: 195, height: 350 } as DOMRect);
    const click = () => {
      for (const type of ["pointerdown", "pointerup"]) {
        const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: 107.5, clientY: 195 });
        Object.defineProperty(event, "pointerType", { value: pointerType });
        fireEvent(canvas, event);
      }
    };
    click();
    expect(api.input).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Next field" })).toBeDisabled();
    const receive = vi.mocked(api.watchFrames).mock.calls[0][2];
    receive({ binding, controlEpoch: 2, sequence: 0, width: 390, height: 700, png });
    expect(screen.getByRole("button", { name: "Next field" })).toBeDisabled();
    await act(async () => { decode({ width: 390, height: 700, close: vi.fn() } as unknown as ImageBitmap); });
    expect(screen.getByRole("button", { name: "Next field" })).toBeEnabled();
    vi.mocked(api.input).mockResolvedValue(snapshot({ controlOwner: "owner", controlEpoch: 2,
      nextSequence: 2, revision: 2, viewport: { width: 390, height: 700 } }));
    click();
    await waitFor(() => expect(api.input).toHaveBeenCalledWith(binding, {
      operation: "click", x: 195, y: 350, sequence: 1, control_epoch: 2,
    }, expect.any(AbortSignal)));
    expect(computerUsePoint(canvas, 107.5, 195)).toEqual({ x: 195, y: 350 });
    expect(computerUsePoint(canvas, 9, 20)).toBeNull();
    expect(fitComputerUseViewport(834, 1194)).toEqual({ width: 834, height: 1080 });
    expect(fitComputerUseViewport(200, 150)).toEqual({ width: 320, height: 240 });
    await waitFor(() => expect(controller.getSnapshot().pending).toBe(false));
    vi.mocked(api.read).mockRejectedValueOnce(new Error("synthetic offline"));
    await act(async () => { await expect(controller.refresh()).rejects.toThrow(); });
    vi.mocked(api.read).mockResolvedValue(snapshot({ controlOwner: "owner", controlEpoch: 2,
      nextSequence: 2, revision: 2, viewport: { width: 390, height: 700 } }));
    await act(async () => { await controller.refresh(); });
    expect(screen.getByRole("button", { name: "Next field" })).toBeDisabled();
    view.unmount(); controller.dispose();
  });

  it("confirms only the review that the owner saw and can stop before browser allocation", async () => {
    const api = transport();
    const controller = new ComputerUseTaskController(binding, api);
    const review = { id: "review-one", purpose: "model_process" as const, model: "Gemini", origins: ["https://example.com"], details: [] };
    vi.mocked(api.read).mockResolvedValue(snapshot({ phase: "needs_owner", review }));
    await controller.refresh();
    vi.mocked(api.read).mockResolvedValue(snapshot({ phase: "needs_owner", revision: 2, review: { ...review, id: "review-two" } }));
    await controller.refresh();
    await expect(controller.review("review-one")).rejects.toThrow("BROWSER_REVIEW_REFUSED");
    expect(api.review).not.toHaveBeenCalled();
    vi.mocked(api.review).mockResolvedValue(snapshot({ revision: 3 }));
    await controller.review("review-two");
    expect(api.review).toHaveBeenCalledWith(binding, "review-two", expect.any(AbortSignal));
    vi.mocked(api.control).mockResolvedValue(snapshot({ phase: "cancelled", controlOwner: "stopped", revision: 4 }));
    await controller.control("cancel");
    expect(controller.getSnapshot().snapshot?.phase).toBe("cancelled");
    controller.dispose();
  });

  it("keeps remembered-session review separate from applying state and rejects an unapproved site", async () => {
    const api = transport();
    const controller = new ComputerUseTaskController(binding, api);
    const owner = snapshot({ controlOwner: "owner", controlEpoch: 2, rememberedSessionsAvailable: true,
      approvedOrigins: ["https://example.com"] });
    vi.mocked(api.read).mockResolvedValue(owner);
    await controller.refresh();
    await expect(controller.session("remember", "https://other.example", "Synthetic")).rejects.toThrow("BROWSER_SESSION_REFUSED");
    expect(api.session).not.toHaveBeenCalled();
    const review = { id: "session-review", purpose: "session_remember" as const, origins: ["https://example.com"], details: [] };
    vi.mocked(api.session).mockResolvedValue({ state: "review_required" });
    vi.mocked(api.read).mockResolvedValue({ ...owner, revision: 2, review });
    await expect(controller.session("remember", "https://example.com", "Synthetic")).resolves.toEqual({ state: "review_required" });
    expect(api.session).toHaveBeenCalledOnce();
    vi.mocked(api.review).mockResolvedValue({ ...owner, revision: 3 });
    await controller.review("session-review");
    expect(api.session).toHaveBeenCalledOnce();
    vi.mocked(api.session).mockResolvedValue({ state: "remembered" });
    vi.mocked(api.read).mockResolvedValue({ ...owner, revision: 4 });
    await expect(controller.session("remember", "https://example.com", "Synthetic")).resolves.toEqual({ state: "remembered" });
    expect(api.session).toHaveBeenCalledTimes(2);
    controller.dispose();
  });

  it("serializes manual input without dropping typing or replaying an old sequence", async () => {
    const api = transport();
    const controller = new ComputerUseTaskController(binding, api);
    await controller.refresh();
    await controller.control("takeover");
    let finish!: (value: ComputerUseSnapshot) => void;
    vi.mocked(api.input).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    vi.mocked(api.input).mockResolvedValueOnce(snapshot({ controlOwner: "owner", controlEpoch: 2, nextSequence: 3, revision: 4 }));
    const first = controller.input({ operation: "type", x: 2, y: 3, text: "a", clear_before_typing: false });
    const second = controller.input({ operation: "type", x: 2, y: 3, text: "b", clear_before_typing: false });
    expect(api.input).toHaveBeenCalledOnce();
    finish(snapshot({ controlOwner: "owner", controlEpoch: 2, nextSequence: 2, revision: 3 }));
    await Promise.all([first, second]);
    expect(api.input).toHaveBeenNthCalledWith(2, binding, {
      operation: "type", x: 2, y: 3, text: "b", clear_before_typing: false, sequence: 2, control_epoch: 2,
    }, expect.any(AbortSignal));
    controller.dispose();
  });

  it("cancellation preempts slow input and clears queued private text", async () => {
    const api = transport();
    const controller = new ComputerUseTaskController(binding, api);
    await controller.refresh();
    await controller.control("takeover");
    vi.mocked(api.input).mockImplementation((_binding, _action, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    const first = expect(controller.input({ operation: "type", x: 2, y: 3, text: "synthetic", clear_before_typing: false })).rejects.toThrow();
    const second = expect(controller.input({ operation: "type", x: 2, y: 3, text: "queued", clear_before_typing: false })).rejects.toThrow();
    vi.mocked(api.control).mockResolvedValue(snapshot({ phase: "cancelled", controlOwner: "stopped", controlEpoch: 3, revision: 4 }));
    await controller.control("cancel");
    await Promise.all([first, second]);
    expect(api.input).toHaveBeenCalledOnce();
    expect(controller.getSnapshot().snapshot?.phase).toBe("cancelled");
    controller.dispose();
  });

  it("refuses mismatched frames and clears a late decode after the preview closes", async () => {
    const controller = new ComputerUseTaskController(binding, transport());
    await controller.refresh();
    const frame = { binding, controlEpoch: 1, sequence: 0, width: 1280, height: 720, png };
    expect(controller.acceptsFrame(frame)).toBe(true);
    expect(controller.acceptsFrame({ ...frame, binding: { ...binding, incarnation: "replaced" } })).toBe(false);
    expect(controller.acceptsFrame({ ...frame, controlEpoch: 2 })).toBe(false);
    expect(controller.acceptsFrame({ ...frame, png: new Uint8Array(8) })).toBe(false);
    const context = { clearRect: vi.fn(), drawImage: vi.fn() };
    const canvas = document.createElement("canvas");
    vi.spyOn(canvas, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
    let finish!: (image: ImageBitmap) => void;
    vi.stubGlobal("createImageBitmap", vi.fn(() => new Promise((resolve) => { finish = resolve; })));
    const renderer = createComputerUseCanvas(canvas, (candidate) => controller.acceptsFrame(candidate));
    const paint = renderer.paint(frame);
    renderer.close();
    const image = { width: 1280, height: 720, close: vi.fn() };
    finish(image as unknown as ImageBitmap);
    await paint;
    expect(context.drawImage).not.toHaveBeenCalled();
    expect(context.clearRect).toHaveBeenCalled();
    expect(image.close).toHaveBeenCalledOnce();
    controller.dispose();
  });

  it("leaves an unqualified browser unavailable and never requests private frames", async () => {
    const api = transport();
    vi.mocked(api.read).mockResolvedValue(snapshot({ phase: "unavailable", capability: "unavailable", controlOwner: "stopped" }));
    render(<ComputerUseTaskCard binding={binding} transport={api} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Open browser" })).toBeDisabled());
    expect(screen.getByText("Browser unavailable on Agent One.")).toBeInTheDocument();
    expect(api.watchFrames).not.toHaveBeenCalled();
  });

  it("offers one handback after takeover and waits for confirmed agent ownership", async () => {
    const wire = transport();
    let confirm!: (receipt: ComputerUseSnapshot) => void;
    wire.releaseControl = vi.fn(() => new Promise<ComputerUseSnapshot>((resolve) => { confirm = resolve; }));
    render(<ComputerUseTaskCard binding={binding} transport={wire} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open browser" }));
    fireEvent.click(await screen.findByRole("button", { name: "Take control" }));
    const release = await screen.findByRole("button", { name: "Give control to One" });
    expect(screen.queryByRole("button", { name: "Resume agent" })).toBeNull();
    expect(screen.getByTestId("browser-control-ownership-badge")).toHaveTextContent("In control");
    fireEvent.click(release);
    expect(release).toBeDisabled();
    expect(wire.releaseControl).toHaveBeenCalledWith(binding, 2, expect.any(AbortSignal));
    expect(screen.getByTestId("browser-control-ownership-badge")).toHaveTextContent("In control");
    await act(async () => confirm(snapshot({ controlEpoch: 3, revision: 3 })));
    expect(screen.getByTestId("browser-control-ownership-badge")).toHaveTextContent("One is browsing");
    expect(screen.getByRole("button", { name: "Take control" })).toBeEnabled();
    expect(wire.control).toHaveBeenCalledOnce();
  });

  it.each(["preview", "card"])("rechecks failed handback from the %s without replaying it", async (surface) => {
    const wire = transport();
    const owner = snapshot({ phase: "needs_owner", controlOwner: "owner", controlEpoch: 2, revision: 2 });
    vi.mocked(wire.read).mockResolvedValueOnce(owner).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(owner);
    vi.mocked(wire.control).mockRejectedValueOnce(new Error("lost receipt"))
      .mockResolvedValueOnce(snapshot({ controlEpoch: 3, revision: 3 }));
    render(<ComputerUseTaskCard binding={binding} transport={wire} />);
    if (surface === "preview") fireEvent.click(await screen.findByRole("button", { name: "Open browser" }));
    fireEvent.click(await screen.findByRole("button", { name: "Give control to One" }));
    const check = await screen.findByRole("button", { name: "Check again" });
    await waitFor(() => expect(check).toBeEnabled());
    expect(morphyToast.error).toHaveBeenCalledWith(expect.stringContaining("confirm handing control back"));
    expect(wire.control).toHaveBeenCalledOnce();
    expect(wire.control).toHaveBeenCalledWith(binding, "resume", 2, expect.any(AbortSignal));
    expect(wire.read).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "Give control to One" })).toBeNull();
    if (surface === "preview") expect(screen.getByTestId("browser-control-ownership-badge")).toHaveTextContent("Unconfirmed");
    fireEvent.click(check);
    fireEvent.click(await screen.findByRole("button", { name: "Give control to One" }));
    expect(await screen.findByRole("button", { name: surface === "preview" ? "Take control" : "Stop" })).toBeEnabled();
    expect(wire.control).toHaveBeenCalledTimes(2);
  });

  it("keeps handback blocked in both views until pending downloads are saved", async () => {
    const wire = transport();
    vi.mocked(wire.read).mockResolvedValue(snapshot({
      phase: "needs_owner",
      controlOwner: "owner",
      downloads: [{ id: "1".repeat(32), name: "report.pdf", size: 12, sha256: "c".repeat(64), mimeType: "application/pdf" }],
    }));
    render(<ComputerUseTaskCard binding={binding} transport={wire} />);
    expect(await screen.findByRole("button", { name: "Give control to One" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Open browser" }));
    expect(screen.getByRole("button", { name: "Give control to One" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Resume agent" })).toBeNull();
    expect(wire.control).not.toHaveBeenCalled();
  });

  it("closing the preview stops observation without silently handing control back", async () => {
    const api = transport();
    const context = { clearRect: vi.fn(), drawImage: vi.fn() };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
    render(<ComputerUseTaskCard binding={binding} transport={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open browser" }));
    await waitFor(() => expect(api.watchFrames).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Take control" }));
    await screen.findByRole("button", { name: "Give control to One" });
    const signal = vi.mocked(api.watchFrames).mock.calls.at(-1)?.[1];
    act(() => fireEvent.click(screen.getByRole("button", { name: "Close browser preview" })));
    expect(signal?.aborted).toBe(true);
    expect(api.control).toHaveBeenCalledOnce();
    expect(api.control).toHaveBeenCalledWith(binding, "takeover", 1, expect.any(AbortSignal));
  });

  it("rejects malformed wire authority instead of displaying a ready browser", () => {
    const wire = {
      binding: { owner_id: "owner", pod_id: "pod", incarnation: "incarnation", task_id: "task", environment: "development" },
      phase: "running", capability: { available: true }, control_owner: "agent", control_epoch: 1, next_sequence: 1, revision: 1,
    };
    expect(parseComputerUseSnapshot(wire, binding)).toEqual(snapshot({ approvedOrigins: undefined }));
    expect(parseComputerUseSnapshot({ ...wire, phase: "completed", summary: "A private task result." }, binding).summary).toBe("A private task result.");
    expect(() => parseComputerUseSnapshot({ ...wire, summary: "x".repeat(2001) }, binding)).toThrow();
    expect(parseComputerUseSnapshot({ ...wire, phase: "completed", summary: "🌍".repeat(2000) }, binding).summary).toBe("🌍".repeat(2000));
    expect(() => parseComputerUseSnapshot({ ...wire, summary: "🌍".repeat(2001) }, binding)).toThrow();
    expect(() => parseComputerUseSnapshot({ ...wire, capability: { available: "true" } }, binding)).toThrow();
    expect(() => parseComputerUseSnapshot({ ...wire, binding: { ...wire.binding, pod_id: "other" } }, binding)).toThrow();
    expect(parseComputerUseSnapshot({ ...wire, capability: { available: true, public_research_only: true } }, binding).publicResearchOnly).toBe(true);
    expect(() => parseComputerUseSnapshot({ ...wire, capability: { available: true, public_research_only: "true" } }, binding)).toThrow();
    const request = { operation_id: "operation_123", handle: "owner_selection", origin: "https://example.com",
      lease_key: { id: "lease_" + "a".repeat(32), public_key: "A".repeat(43), expires_at: 2_000_000_000 } };
    expect(parseComputerUseSnapshot({ ...wire, credential_request: request }, binding).credentialRequest?.leaseKey).toEqual({ id: request.lease_key.id, publicKey: request.lease_key.public_key, expiresAt: request.lease_key.expires_at });
    expect(() => parseComputerUseSnapshot({ ...wire, credential_request: { ...request, lease_key: { ...request.lease_key, id: "standing_pod_key" } } }, binding)).toThrow();
  });

  it("renders only exact selected scalar details and never exposes stored sign-in values", () => {
    const wire = {
      binding: { owner_id: "owner", pod_id: "pod", incarnation: "incarnation", task_id: "task", environment: "development" },
      phase: "needs_owner", capability: { available: true }, control_owner: "agent", control_epoch: 1, next_sequence: 1, revision: 1,
      review: { review_id: "review", purpose: "model_process", terms: {
        model: "Gemini", task_goal: "Prepare a synthetic form", result_storage: "owner_encrypted_log", origins: ["https://example.com"], fields: [{ domain: "profile", path: "name" }],
        values: { "attr.profile.name": { profile: { name: "Synthetic Owner", unrelated: "not selected" } } },
      } },
    };
    expect(parseComputerUseSnapshot(wire, binding).review?.details).toEqual([{ label: "profile · name", value: "Synthetic Owner" }]);
    expect(parseComputerUseSnapshot(wire, binding).review?.resultStorage).toBe("owner_encrypted_log");
    expect(() => parseComputerUseSnapshot({ ...wire, review: { ...wire.review, terms: { ...wire.review.terms, result_storage: "hub_plaintext" } } }, binding)).toThrow();
    expect(() => parseComputerUseSnapshot({ ...wire, review: { ...wire.review,
      terms: { ...wire.review.terms, values: { "attr.profile.name": { profile: { name: { nested: "not scalar" } } } } } } }, binding)).toThrow();
    const remembered = parseComputerUseSnapshot({ ...wire, review: { review_id: "session", purpose: "session_remember",
      terms: { origins: ["https://example.com"], state: { cookies: [{ value: "must not reach the view" }] } } } }, binding);
    expect(remembered.review).toEqual({ id: "session", purpose: "session_remember", origins: ["https://example.com"], details: [] });
  });

  it("never wakes a pod or starts a task merely by mounting One", async () => {
    render(<ComputerUseOwnerBridge ownerId="owner" />);
    expect(api.getComputerUseAdmission).not.toHaveBeenCalled();
    expect(api.ownerPodRequest).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Browser" }));
    expect(await screen.findByText("Browser isn’t available on Agent One yet.")).toBeInTheDocument();
    expect(api.getComputerUseAdmission).toHaveBeenCalledOnce();
    expect(api.ownerPodRequest).not.toHaveBeenCalled();
  });

  it("keeps the exact entered page in reviewed instructions and retry identity", async () => {
    vi.spyOn(ComputerUseClient.prototype, "capability").mockResolvedValue({ available: true, code: "ready" });
    const start = vi.spyOn(ComputerUseClient.prototype, "start")
      .mockRejectedValueOnce(new Error("temporary"))
      .mockRejectedValueOnce(new Error("temporary"))
      .mockResolvedValueOnce(snapshot());
    render(<ComputerUseOwnerBridge ownerId="owner" />);
    fireEvent.click(screen.getByRole("button", { name: "Browser" }));
    const site = await screen.findByLabelText("Website");
    fireEvent.change(site, { target: { value: "https://example.com/first?q=synthetic" } });
    fireEvent.change(screen.getByLabelText("What should One do?"), { target: { value: "Summarize this page" } });
    fireEvent.click(screen.getByRole("button", { name: "Start browser task" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Start browser task" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Start browser task" }));
    await waitFor(() => expect(start).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole("button", { name: "Start browser task" })).toBeEnabled());
    fireEvent.change(site, { target: { value: "https://example.com/second" } });
    fireEvent.click(screen.getByRole("button", { name: "Start browser task" }));
    await waitFor(() => expect(start).toHaveBeenCalledTimes(3));
    expect(start.mock.calls[0][0].goal).toBe("Summarize this page\n\nStart at: https://example.com/first?q=synthetic");
    expect(start.mock.calls[1][0].requestId).toBe(start.mock.calls[0][0].requestId);
    expect(start.mock.calls[2][0].goal).toBe("Summarize this page\n\nStart at: https://example.com/second");
    expect(start.mock.calls[0][0].allowedOrigins).toEqual(["https://example.com"]);
    expect(start.mock.calls[2][0].requestId).not.toBe(start.mock.calls[0][0].requestId);
  });

  it("requires a real dev capability and keeps a changed owner off the admitted pod", async () => {
    const client = new ComputerUseClient("owner");
    api.getComputerUseAdmission.mockResolvedValue({ ownerId: "owner", podId: "pod", environment: "dev" });
    api.ownerPodRequest.mockResolvedValue(new Response(JSON.stringify({ available: "true" }), { status: 200 }));
    expect(await client.capability(new AbortController().signal)).toMatchObject({ available: false });
    await expect(client.start({ requestId: "synthetic", goal: "Public research", allowedOrigins: ["https://example.com"] }, new AbortController().signal)).rejects.toThrow("BROWSER_CLOUD_GATE_UNAVAILABLE");
    api.owner = "other";
    await expect(client.capability(new AbortController().signal)).rejects.toThrow("BROWSER_OWNER_UNAVAILABLE");
    expect(api.ownerPodRequest).toHaveBeenCalledOnce();
  });
});


it("waits for an early first frame but refuses other preview errors", async () => {
  const stop = new AbortController();
  const request = vi.fn().mockResolvedValueOnce(Response.json({ detail: { code: "BROWSER_FRAME_NOT_READY" } }, { status: 409 }))
    .mockResolvedValueOnce(new Response(new Uint8Array([137,80,78,71,13,10,26,10]), { headers: {
      "Content-Type": "image/png", "X-Browser-Pod-Incarnation": binding.incarnation,
      "X-Browser-Task-Id": binding.taskId, "X-Browser-Pod-Id": binding.podId,
      "X-Browser-Control-Epoch": "1", "X-Browser-Sequence": "0", "X-Browser-Revision": "1",
      "X-Browser-Width": "1280", "X-Browser-Height": "720",
    }}));
  const receive = vi.fn(() => stop.abort());
  await createDirectComputerUseTransport(request).watchFrames(binding, stop.signal, receive);
  expect(request).toHaveBeenCalledTimes(2);
  expect(receive).toHaveBeenCalledOnce();
  await expect(createDirectComputerUseTransport(async () => Response.json({ detail: { code: "BROWSER_OWNER_REFUSED" } }, {status: 409}))
    .watchFrames(binding, new AbortController().signal, vi.fn())).rejects.toThrow("FRAME_REFUSED");
});

it("stops background polling and frame streaming while paused in needs_owner", async () => {
  vi.useFakeTimers();
  try {
    const apiTransport = transport();
    vi.mocked(apiTransport.read).mockResolvedValue(
      snapshot({
        phase: "needs_owner",
        controlOwner: "agent",
        approvedOrigins: ["https://example.com"],
      }),
    );
    const view = render(<ComputerUseTaskCard binding={binding} transport={apiTransport} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("browser-protected-entry-card")).toHaveTextContent(
      "Waiting on example.com",
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(apiTransport.read).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Open browser" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(apiTransport.watchFrames).not.toHaveBeenCalled();
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it("streams task snapshots via watchEvents SSE without background setInterval polling", async () => {
  const encoder = new TextEncoder();
  const firstWire = {
    binding: { owner_id: "owner", pod_id: "pod", incarnation: "incarnation", task_id: "task", environment: "development" },
    phase: "running", capability: { available: true }, control_owner: "agent",
    control_epoch: 1, next_sequence: 1, revision: 1, approved_origins: ["https://example.com"],
  };
  const secondWire = {
    ...firstWire,
    phase: "needs_owner",
    revision: 2,
    approved_origins: ["https://docs.example.com", "https://example.com"],
  };
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(encoder.encode(`: keepalive\n\nevent: snapshot\ndata: ${JSON.stringify(firstWire)}\n\n`));
      ctrl.enqueue(encoder.encode(`event: snapshot\ndata: ${JSON.stringify(secondWire)}\n\n`));
      ctrl.close();
    },
  });
  const request = vi.fn().mockResolvedValue(new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  }));
  const direct = createDirectComputerUseTransport(request);
  const snapshots: ComputerUseSnapshot[] = [];
  await direct.watchEvents!(binding, new AbortController().signal, (item) => snapshots.push(item));
  expect(snapshots).toHaveLength(2);
  expect(snapshots[0]?.phase).toBe("running");
  expect(snapshots[1]?.phase).toBe("needs_owner");
  expect(snapshots[1]?.approvedOrigins?.[0]).toBe("https://docs.example.com");
});

it("docks WorkspaceSplitPane and switches across Browser, Activity, and Terminal without idle polling", async () => {
  const apiTransport = transport();
  let controlMode = "agent";
  api.ownerPodRequest.mockImplementation(async (path: string) => {
    if (path === "files/workspaces/control") controlMode = "owner";
    return Response.json({
      control_mode: controlMode,
      control_epoch: 1,
      pressure: { level: "normal" },
      events: [],
    });
  });
  const view = render(
    <WorkspaceSplitPaneProvider>
      <ComputerUseTaskCard binding={binding} transport={apiTransport} />
      <WorkspaceSplitPaneDock />
    </WorkspaceSplitPaneProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Open browser" }));
  const dock = await screen.findByTestId("workspace-split-pane-dock");
  expect(dock).toBeVisible();
  expect(within(dock).queryByRole("tablist", { name: "Browser tabs" })).toBeNull();
  expect(within(dock).getByTestId("browser-nav-back")).toBeInTheDocument();
  expect(within(dock).getByTestId("browser-nav-forward")).toBeInTheDocument();
  expect(within(dock).getByTestId("browser-nav-reload")).toBeInTheDocument();
  expect(within(dock).getByTestId("browser-control-ownership-badge")).toBeVisible();
  expect(api.ownerPodRequest).not.toHaveBeenCalled();

  // Activity (Session details) and Terminal stay tucked cleanly in the Browser overflow menu.
  fireEvent.keyDown(within(dock).getByTestId("browser-overflow-trigger"), { key: "Enter" });
  fireEvent.click(await screen.findByTestId("browser-menu-activity"));
  expect(screen.getByTestId("workspace-activity-panel")).toBeVisible();
  expect(screen.queryByText(/Turn epoch/i)).toBeNull();
  expect(api.ownerPodRequest).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByTestId("browser-menu-activity")).toBeNull());

  fireEvent.keyDown(within(dock).getByTestId("browser-overflow-trigger"), { key: "Enter" });
  fireEvent.click(await screen.findByTestId("browser-menu-terminal"));
  expect(await screen.findByTestId("workspace-terminal-panel")).toBeVisible();
  await waitFor(() =>
    expect(api.ownerPodRequest).toHaveBeenCalledWith(
      "files/workspaces/status?workspace_id=ws_default",
      expect.objectContaining({ method: "GET", cache: "no-store" }),
      false,
      undefined,
      "pod",
    ),
  );
  fireEvent.click(within(screen.getByTestId("workspace-terminal-panel")).getByRole("button", { name: "Take control" }));
  await screen.findByText("You are in control");
  fireEvent.change(screen.getByRole("textbox", { name: "Terminal command" }), { target: { value: "pwd" } });
  fireEvent.click(screen.getByRole("button", { name: "Run" }));
  await waitFor(() => expect(api.ownerPodRequest.mock.calls.some(([path]) => path === "files/workspaces/execute")).toBe(true));
  expect(new Set(api.ownerPodRequest.mock.calls.map(([path]) => path))).toEqual(new Set([
    "files/workspaces/status?workspace_id=ws_default", "files/workspaces/control", "files/workspaces/execute",
  ]));
  expect(api.ownerPodRequest.mock.calls.every(call => call[4] === binding.podId && call[4] !== binding.ownerId)).toBe(true);
  view.unmount();
});

it("accepts matching uat admission while refusing production and cross-environment replies", async () => {
  const prodClient = new ComputerUseClient("owner");
  api.getComputerUseAdmission.mockResolvedValueOnce({
    ownerId: "owner",
    podId: "pod",
    environment: "production",
  });
  expect(await prodClient.capability(new AbortController().signal)).toEqual({
    available: false,
    code: "BROWSER_CLOUD_GATE_UNAVAILABLE",
  });
  expect(api.ownerPodRequest).not.toHaveBeenCalled();

  const mismatchClient = new ComputerUseClient("owner");
  api.getComputerUseAdmission.mockResolvedValueOnce({
    ownerId: "owner",
    podId: "pod",
    environment: "uat",
  });
  api.ownerPodRequest.mockResolvedValueOnce(
    Response.json({
      available: true,
      owner_id: "owner",
      pod_id: "pod",
      incarnation: "incarnation",
      environment: "development",
    }),
  );
  await expect(mismatchClient.capability(new AbortController().signal)).rejects.toThrow(
    "BROWSER_CAPABILITY_REFUSED",
  );

  const uatClient = new ComputerUseClient("owner");
  api.getComputerUseAdmission.mockResolvedValueOnce({
    ownerId: "owner",
    podId: "pod",
    environment: "uat",
  });
  api.ownerPodRequest.mockResolvedValueOnce(
    Response.json({
      available: true,
      code: "BROWSER_QUALIFIED",
      owner_id: "owner",
      pod_id: "pod",
      incarnation: "incarnation",
      environment: "uat",
    }),
  );
  expect(await uatClient.capability(new AbortController().signal)).toEqual({
    available: true,
    code: "BROWSER_QUALIFIED",
    publicResearchOnly: false,
  });
});


it("keeps protected-entry status live while stopping all preview frames", async () => {
  const wire = transport();
  vi.mocked(wire.read).mockResolvedValue(snapshot({ credentialEntryActive: true, inputPending: true }));
  const view = render(<ComputerUseTaskCard binding={binding} transport={wire} />);
  await screen.findByText("Signing in. One pauses while you sign in.");
  expect(wire.watchFrames).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Open browser" })).toBeDisabled();
  vi.mocked(wire.read).mockResolvedValue(snapshot({ revision: 2, credentialEntryActive: false, code: "BROWSER_CREDENTIAL_SUBMITTED" }));
  fireEvent(document, new Event("visibilitychange"));
  await waitFor(() => expect(screen.getByRole("button", { name: "Open browser" })).toBeEnabled());
  view.unmount();
});


const loginSelection = { operationId: "credential_operation", handle: "owner_selection" as const, origin: "https://example.com",
  leaseKey: { id: "lease_" + "a".repeat(32), publicKey: "A".repeat(43), expiresAt: 2_000_000_000 } };
const loginSummary = { id: "sec_" + "a".repeat(16), label: "Private account", boundOrigins: [loginSelection.origin],
  revision: 1, updatedAt: "2026-11-26", staySignedInEnabled: false };
function loginWire() {
  const wire = transport();
  const pending = snapshot({ phase: "needs_owner", savedLoginsAvailable: true, credentialRequest: loginSelection,
    authorizationExpiresAt: 2_000_000_000 });
  vi.mocked(wire.read).mockResolvedValue(pending);
  wire.prepareCredential = vi.fn().mockResolvedValue({ ...pending, revision: 2,
    review: { id: "fill_review", purpose: "credential_fill", origins: [loginSelection.origin], details: [] } });
  vi.mocked(wire.review).mockResolvedValue({ ...pending, revision: 3 });
  wire.useTransientCredential = vi.fn().mockResolvedValue(snapshot({ credentialEntryActive: true, revision: 4 }));
  credentials.list.mockResolvedValue([loginSummary]);
  credentials.snapshot.mockResolvedValue({ item: { revision: 1, updated_at: loginSummary.updatedAt,
    credential: { username: "synthetic-owner" }, value: "synthetic-password" }, contentRevision: 2, manifestRevision: 3 });
  credentials.seal.mockResolvedValue({ envelope: { aad: { operationId: loginSelection.operationId, controlEpoch: 1 } } });
  return { wire, pending };
}
it("requires the fixed host Allow after metadata-only account selection and keeps Type myself available", async () => {
  const { wire, pending } = loginWire();
  const controller = new ComputerUseTaskController(binding, wire); await controller.refresh();
  const manual = vi.fn();
  const view = render(<ComputerUseCredentials controller={controller} snapshot={pending} route="/one" pending={false} onTypeMyself={manual} />);
  expect(screen.getByText("Sign in to https://example.com?")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Allow" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Choose saved login" }));
  fireEvent.click(await screen.findByRole("button", { name: "Private account" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Allow" })).toBeEnabled());
  expect(wire.prepareCredential).toHaveBeenCalledWith(binding, loginSummary.id, loginSelection.operationId, 1,
    { recordRevision: 1, sourceContentRevision: 2, sourceManifestRevision: 3, rememberSession: false }, expect.any(AbortSignal));
  expect(credentials.seal).not.toHaveBeenCalled(); expect(wire.review).not.toHaveBeenCalled(); expect(wire.useTransientCredential).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Allow" }));
  await waitFor(() => expect(wire.useTransientCredential).toHaveBeenCalledOnce());
  expect(wire.review).toHaveBeenCalledWith(binding, "fill_review", expect.any(AbortSignal));
  expect(credentials.seal.mock.invocationCallOrder[0]).toBeGreaterThan(vi.mocked(wire.review).mock.invocationCallOrder[0]!);
  expect(credentials.seal.mock.calls[0]![2]).toMatchObject({ leaseKey: loginSelection.leaseKey, podId: binding.podId });
  expect(api.ownerCredentialSealContext).not.toHaveBeenCalled();
  view.unmount(); controller.dispose();
  const next = loginWire(); const nextController = new ComputerUseTaskController(binding, next.wire); await nextController.refresh();
  render(<ComputerUseCredentials controller={nextController} snapshot={next.pending} route="/one" pending={false} onTypeMyself={manual} />);
  fireEvent.click(screen.getByRole("button", { name: "Type myself" })); expect(manual).toHaveBeenCalledOnce();
  expect(next.wire.useTransientCredential).not.toHaveBeenCalled(); nextController.dispose();
});
it.each([
  ["empty username", "", "synthetic-password"],
  ["oversized password", "synthetic-owner", "p".repeat(5000)],
  ["UTF-8 byte overflow", "synthetic-owner", "😀".repeat(1025)],
  ["encoded payload overflow", "synthetic-owner", "\u0001".repeat(3000)],
])("keeps a saved login available for manual entry without preparing or approving %s", async (_reason, username, password) => {
  const { wire, pending } = loginWire();
  credentials.snapshot.mockResolvedValue({ item: { revision: 1, updated_at: loginSummary.updatedAt,
    credential: { username }, value: password }, contentRevision: 2, manifestRevision: 3 });
  const controller = new ComputerUseTaskController(binding, wire); await controller.refresh();
  const manual = vi.fn();
  const view = render(<ComputerUseCredentials controller={controller} snapshot={pending} route="/one" pending={false} onTypeMyself={manual} />);
  fireEvent.click(screen.getByRole("button", { name: "Choose saved login" }));
  fireEvent.click(await screen.findByRole("button", { name: "Private account" }));
  await waitFor(() => expect(morphyToast.error).toHaveBeenCalledWith("Use Type myself for this saved login."));
  expect(screen.getByRole("button", { name: "Allow" })).toBeDisabled();
  expect(wire.prepareCredential).not.toHaveBeenCalled(); expect(wire.review).not.toHaveBeenCalled();
  expect(credentials.seal).not.toHaveBeenCalled(); expect(wire.useTransientCredential).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Choose saved login" }));
  fireEvent.click(await screen.findByRole("button", { name: "Private account" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(wire.prepareCredential).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Type myself" })); expect(manual).toHaveBeenCalledOnce();
  view.unmount(); controller.dispose();
});
it.each(["owner", "selection"])("fences a selected account before prepare when its %s changes", async fault => {
  const { wire, pending } = loginWire(); const controller = new ComputerUseTaskController(binding, wire); await controller.refresh();
  const view = render(<ComputerUseCredentials controller={controller} snapshot={pending} route="/one" pending={false} onTypeMyself={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Choose saved login" }));
  const choose = await screen.findByRole("button", { name: "Private account" });
  if (fault === "owner") act(() => { publishValidatedAuthSessionOwner(null); publishValidatedAuthSessionOwner("owner"); });
  else { vi.mocked(wire.read).mockResolvedValue({ ...pending, revision: 2, credentialRequest: { ...loginSelection, operationId: "replacement_operation" } }); await act(() => controller.refresh()); }
  fireEvent.click(choose); await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(wire.prepareCredential).not.toHaveBeenCalled(); expect(credentials.seal).not.toHaveBeenCalled(); controller.dispose(); view.unmount();
});
it.each(["lock", "epoch", "privacy"])("retires delayed account reads and post-Allow sealing on same-owner %s", async retirement => {
  const identity = snapshotValidatedAuthSessionOwner(); const { wire, pending } = loginWire();
  const controller = new ComputerUseTaskController(binding, wire); await controller.refresh();
  const retire = () => {
    if (retirement === "lock") { credentialSession.key = null; credentialSession.token = null; advanceVaultSessionEpoch(); }
    else if (retirement === "epoch") advanceVaultSessionEpoch();
    else { credentialSession.privacy = { shielded: true, generation: 1, appIsActive: false, cause: "inactive" }; credentialSession.listeners.forEach(listener => listener()); }
  };
  let finishRead!: (value: unknown) => void;
  credentials.list.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
  const view = render(<ComputerUseCredentials controller={controller} snapshot={pending} route="/one" pending={false} onTypeMyself={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Choose saved login" })); await waitFor(() => expect(credentials.list).toHaveBeenCalledOnce());
  act(retire); await act(async () => finishRead([loginSummary]));
  expect(screen.queryByRole("button", { name: "Private account" })).toBeNull(); expect(screen.queryByRole("dialog")).toBeNull();
  expect(snapshotValidatedAuthSessionOwner()).toEqual(identity);
  act(() => { credentialSession.key = "synthetic-key"; credentialSession.token = "synthetic-vault-owner"; credentialSession.privacy = undefined;
    credentialSession.listeners.forEach(listener => listener()); advanceVaultSessionEpoch(); });
  credentials.list.mockResolvedValue([loginSummary]); let finishSeal!: (value: unknown) => void; let beforeEffect!: () => Promise<void>;
  credentials.seal.mockImplementationOnce(context => { beforeEffect = context.beforeEffect; return new Promise(resolve => { finishSeal = resolve; }); });
  fireEvent.click(screen.getByRole("button", { name: "Choose saved login" })); fireEvent.click(await screen.findByRole("button", { name: "Private account" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Allow" })).toBeEnabled()); fireEvent.click(screen.getByRole("button", { name: "Allow" }));
  await waitFor(() => expect(credentials.seal).toHaveBeenCalledOnce()); act(retire);
  await act(async () => finishSeal({ envelope: { aad: { operationId: loginSelection.operationId, controlEpoch: 1 } } }));
  expect(wire.useTransientCredential).not.toHaveBeenCalled(); await expect(beforeEffect()).rejects.toThrow();
  expect(snapshotValidatedAuthSessionOwner()).toEqual(identity); view.unmount(); controller.dispose();
});

it("waits for the first browser status on return and offers retry only after an actual failure", async () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const api = transport();
  vi.mocked(api.read)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(snapshot({ phase: "completed", summary: "Read the example page." }));
  const view = render(<ComputerUseTaskCard binding={binding} transport={api} />);
  try {
    expect(api.read).not.toHaveBeenCalled();
    expect(screen.getByText("Checking browser availability…")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
    hidden.mockReturnValue(false);
    fireEvent(document, new Event("visibilitychange"));
    expect(await screen.findByText(/Couldn’t reach the browser/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByText("Read the example page.")).toBeVisible();
    expect(api.read).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
  } finally {
    view.unmount();
    hidden.mockRestore();
  }
});

it("recovers from a rejected first event using the bound task, without accepting a late event", async () => {
  const api = transport();
  api.watchEvents = vi.fn(async (_binding, _signal, receive) => {
    receive(snapshot({ controlEpoch: 0 }));
    receive(snapshot({ revision: 5, phase: "completed", summary: "Late event" }));
  });
  vi.mocked(api.read).mockResolvedValue(snapshot({ phase: "completed", summary: "Verified result" }));
  const view = render(<ComputerUseTaskCard binding={binding} transport={api} />);
  try {
    expect(await screen.findByText("Verified result")).toBeVisible();
    expect(screen.queryByText("Late event")).toBeNull();
    expect(api.read).toHaveBeenCalledTimes(1);
  } finally {
    view.unmount();
  }
});

it("refreshes and reconnects watchEvents SSE when an active stream closes before terminal completion", async () => {
  vi.useFakeTimers();
  try {
    const api = transport();
    let streams = 0;
    api.watchEvents = vi.fn(async (_binding, _signal, receive) => {
      streams += 1;
      if (streams === 1) {
        receive(snapshot({ phase: "running", revision: 1, credentialEntryActive: true }));
        return;
      }
      receive(snapshot({ phase: "completed", revision: 3, summary: "Signed in to Secure Area." }));
    });
    vi.mocked(api.read).mockResolvedValue(
      snapshot({ phase: "running", revision: 2, credentialEntryActive: true }),
    );

    const view = render(<ComputerUseTaskCard binding={binding} transport={api} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(api.read).toHaveBeenCalledTimes(1);
    expect(api.watchEvents).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
    });
    expect(api.watchEvents).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Signed in to Secure Area.")).toBeVisible();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    // Terminal phase stops further SSE reconnects.
    expect(api.watchEvents).toHaveBeenCalledTimes(2);
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it("claims post-takeover captured login once into Secrets and supports Launch browser / Dismiss on terminal cards", async () => {
  publishValidatedAuthSessionOwner("owner");
  credentialSession.key = "synthetic-key";
  credentialSession.token = "synthetic-vault-owner";
  credentials.importCsv.mockResolvedValue({ created: 1, updated: 0 });

  const wire = transport();
  const offer = {
    canSaveLogin: true as const,
    origin: "https://the-internet.herokuapp.com",
    usernameHint: "to***h",
    expiresAt: Math.floor(Date.now() / 1000) + 600,
  };
  wire.claimCapturedLogin = vi.fn().mockResolvedValue({
    origin: "https://the-internet.herokuapp.com",
    username: "tomsmith",
    password: "SYNTHETIC_CAPTURED_PASSWORD",
  });
  vi.mocked(wire.read)
    .mockResolvedValueOnce(
      snapshot({
        phase: "completed",
        controlOwner: "stopped",
        revision: 2,
        summary: "Logged in successfully.",
        loginCapture: offer,
      }),
    )
    .mockResolvedValueOnce(
      snapshot({
        phase: "completed",
        controlOwner: "stopped",
        revision: 3,
        summary: "Logged in successfully.",
      }),
    );

  const onLaunchBrowser = vi.fn();
  const onDismiss = vi.fn();
  const view = render(
    <ComputerUseTaskCard
      binding={binding}
      transport={wire}
      onLaunchBrowser={onLaunchBrowser}
      onDismiss={onDismiss}
    />,
  );

  expect(
    await screen.findByText("Save login for the-internet.herokuapp.com (to***h)?"),
  ).toBeVisible();
  // Dismiss is hidden while an unsaved login capture offer is still pending.
  expect(screen.queryByTestId("browser-dismiss-terminal")).toBeNull();

  fireEvent.click(screen.getByTestId("browser-save-captured-login"));
  await waitFor(() => expect(wire.claimCapturedLogin).toHaveBeenCalledOnce());
  await waitFor(() =>
    expect(credentials.importCsv).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "owner", vaultKey: "synthetic-key" }),
      [
        {
          label: "the-internet.herokuapp.com",
          boundOrigins: ["https://the-internet.herokuapp.com"],
          username: "tomsmith",
          password: "SYNTHETIC_CAPTURED_PASSWORD",
          staySignedInEnabled: true,
        },
      ],
    ),
  );

  // Once saved, Launch browser and Dismiss are both available on the terminal card.
  const launchBtn = await screen.findByTestId("browser-launch-new");
  const dismissBtn = await screen.findByTestId("browser-dismiss-terminal");
  fireEvent.click(launchBtn);
  fireEvent.click(dismissBtn);
  expect(onLaunchBrowser).toHaveBeenCalledOnce();
  expect(onDismiss).toHaveBeenCalledOnce();
  view.unmount();
});

it("keeps Take control enabled and Review request visible on Browser tab during open-web disclose pause and auto-recovers after transient control failure", async () => {
  const wire = transport();
  const discloseReview = {
    id: "google-disclose",
    purpose: "disclose" as const,
    origins: [],
    destination: "https://www.google.com",
    details: [{ label: "Website action", value: "Send information" }],
  };
  vi.mocked(wire.read).mockResolvedValue(
    snapshot({
      phase: "needs_owner",
      approvedOrigins: [],
      review: discloseReview,
    }),
  );
  vi.mocked(wire.control).mockRejectedValueOnce(new Error("BROWSER_TASK_UNAVAILABLE"));

  const view = render(
    <WorkspaceSplitPaneProvider>
      <ComputerUseTaskCard binding={binding} transport={wire} />
      <WorkspaceSplitPaneDock />
    </WorkspaceSplitPaneProvider>,
  );

  fireEvent.click(await screen.findByRole("button", { name: "Open browser" }));
  const dock = await screen.findByTestId("workspace-split-pane-dock");
  const takeControl = within(dock).getByRole("button", { name: "Take control" });
  expect(takeControl).toBeEnabled();
  expect(within(dock).getByRole("button", { name: "Review request" })).toBeVisible();

  // A transient control failure triggers an automatic refresh so controls never stay dead.
  vi.mocked(wire.read).mockResolvedValue(
    snapshot({
      phase: "needs_owner",
      controlOwner: "owner",
      controlEpoch: 2,
      revision: 2,
      approvedOrigins: ["https://www.google.com"],
    }),
  );
  fireEvent.click(takeControl);
  await waitFor(() =>
    expect(within(dock).getByRole("button", { name: "Give control to One" })).toBeEnabled(),
  );
  view.unmount();
});

it("anchors Browser cards inline at their turn message and hides unanchored terminal tasks from earlier chats", async () => {
  publishValidatedAuthSessionOwner("owner");
  const herokuBinding = { ...binding, taskId: "browser_" + "1".repeat(32) };
  const googleBinding = { ...binding, taskId: "browser_" + "2".repeat(32) };
  const tasksSpy = vi.spyOn(ComputerUseClient.prototype, "tasks").mockResolvedValue([
    { binding: herokuBinding, phase: "completed", current: true },
    { binding: googleBinding, phase: "running", current: true },
  ]);
  const direct = transport();
  vi.mocked(direct.read).mockImplementation(async (target) =>
    snapshot({
      binding: target,
      phase: "running",
      approvedOrigins: ["https://www.google.com"],
    }),
  );
  const transportSpy = vi.spyOn(ComputerUseClient.prototype, "transport").mockReturnValue(direct);

  try {
    const view = render(
      <BrowserTasksTimelineProvider
        enabled
        ownerId="owner"
        conversationKey="thread-google"
        taskMessageAnchors={{ [googleBinding.taskId]: "msg-turn-1" }}
        visibleMessageIds={["msg-turn-1", "msg-turn-2"]}
        refreshKey={1}
        route="/"
      >
        <div data-testid="row-turn-1">
          <p>Turn 1: Open google.com</p>
          <BrowserTaskReceipt taskId={googleBinding.taskId} phase="running" />
          <BrowserTaskReceipt taskId={herokuBinding.taskId} phase="completed" />
          <BrowserTasksMessageSlot messageId="msg-turn-1" />
        </div>
        <div data-testid="row-turn-2">
          <p>Turn 2: Follow-up question</p>
          <BrowserTasksMessageSlot messageId="msg-turn-2" />
        </div>
        <div data-testid="row-fallback">
          <BrowserTasksFallbackSlot />
        </div>
      </BrowserTasksTimelineProvider>,
    );

    const row1 = screen.getByTestId("row-turn-1");
    const row2 = screen.getByTestId("row-turn-2");
    const fallback = screen.getByTestId("row-fallback");

    expect(await within(row1).findByText("www.google.com")).toBeVisible();
    expect(within(row1).queryByText(/Last update · Running/)).toBeNull();
    expect(within(row1).getByText(/Last update · Completed/)).toBeVisible();
    // Newer Turn 2 and post-transcript fallback stay clean; completed Heroku task from earlier chat is absent.
    expect(within(row2).queryByLabelText("Browser tasks")).toBeNull();
    expect(within(fallback).queryByLabelText("Browser tasks")).toBeNull();
    expect(direct.read).toHaveBeenCalledWith(googleBinding, expect.any(AbortSignal));
    expect(direct.read).not.toHaveBeenCalledWith(herokuBinding, expect.any(AbortSignal));
    view.unmount();
  } finally {
    tasksSpy.mockRestore();
    transportSpy.mockRestore();
  }
});

it("rolls needs_owner Browser checkpoints with multi-file 50 MB staged downloads to the latest message and leaves a compact scrollback receipt", async () => {
  publishValidatedAuthSessionOwner("owner");
  const downloadBinding = { ...binding, taskId: "browser_" + "7".repeat(32) };
  const tasksSpy = vi.spyOn(ComputerUseClient.prototype, "tasks").mockResolvedValue([
    { binding: downloadBinding, phase: "needs_owner", current: true },
  ]);
  const direct = transport();
  const stagedA = "a".repeat(32);
  const stagedB = "b".repeat(32);
  vi.mocked(direct.read).mockResolvedValue(
    snapshot({
      binding: downloadBinding,
      phase: "needs_owner",
      code: "BROWSER_DOWNLOAD_READY",
      goalCompleted: true,
      approvedOrigins: ["https://client.schwab.com"],
      downloads: [
        {
          id: "1".repeat(32),
          name: "schwab-nov-2026.pdf",
          size: 12 * 1024 * 1024,
          sha256: "c".repeat(64),
          mimeType: "application/pdf",
          stagedFileId: stagedA,
        },
        {
          id: "2".repeat(32),
          name: "schwab-dec-2026.pdf",
          size: 18 * 1024 * 1024,
          sha256: "d".repeat(64),
          mimeType: "application/pdf",
          stagedFileId: stagedB,
        },
      ],
    }),
  );
  const transportSpy = vi.spyOn(ComputerUseClient.prototype, "transport").mockReturnValue(direct);
  const onStagedDownloads = vi.fn();

  try {
    const view = render(
      <BrowserTasksTimelineProvider
        enabled
        ownerId="owner"
        conversationKey="thread-schwab"
        taskMessageAnchors={{ [downloadBinding.taskId]: "msg-turn-1" }}
        visibleMessageIds={["msg-turn-1", "msg-turn-2"]}
        refreshKey={1}
        route="/"
        onStagedDownloads={onStagedDownloads}
      >
        <div data-testid="row-turn-1">
          <BrowserTasksMessageSlot messageId="msg-turn-1" />
        </div>
        <div data-testid="row-turn-2">
          <BrowserTasksMessageSlot messageId="msg-turn-2" />
        </div>
      </BrowserTasksTimelineProvider>,
    );

    const row1 = screen.getByTestId("row-turn-1");
    const row2 = screen.getByTestId("row-turn-2");

    expect(await within(row1).findByTestId("browser-rolled-receipt")).toBeVisible();
    expect(await within(row2).findByText("schwab-nov-2026.pdf")).toBeVisible();
    expect(within(row2).getByText("schwab-dec-2026.pdf")).toBeVisible();
    expect(onStagedDownloads).toHaveBeenCalledTimes(1);
    view.unmount();
  } finally {
    tasksSpy.mockRestore();
    transportSpy.mockRestore();
  }
});

it("keeps unanchored outcome_uncertain and prior-incarnation tasks out of BrowserTasksTimelineProvider new chats", async () => {
  publishValidatedAuthSessionOwner("owner");
  const uncertainBinding = { ...binding, taskId: "browser_" + "3".repeat(32) };
  const priorIncarnationBinding = {
    ...binding,
    incarnation: "old_incarnation",
    taskId: "browser_" + "4".repeat(32),
  };
  const tasksSpy = vi.spyOn(ComputerUseClient.prototype, "tasks").mockResolvedValue([
    { binding: uncertainBinding, phase: "outcome_uncertain", current: true },
    { binding: priorIncarnationBinding, phase: "outcome_uncertain", current: false },
  ]);
  const direct = transport();
  const transportSpy = vi.spyOn(ComputerUseClient.prototype, "transport").mockReturnValue(direct);
  const reviewCount = vi.fn();

  try {
    const view = render(
      <BrowserTasksTimelineProvider
        enabled
        ownerId="owner"
        conversationKey="draft"
        taskMessageAnchors={{}}
        visibleMessageIds={["msg-new-turn-1"]}
        refreshKey={1}
        route="/one"
        onReviewCountChange={reviewCount}
      >
        <div data-testid="new-chat-row-1">
          <p>Turn 1 in new chat</p>
          <BrowserTasksMessageSlot messageId="msg-new-turn-1" />
        </div>
        <div data-testid="new-chat-fallback">
          <BrowserTasksFallbackSlot />
        </div>
      </BrowserTasksTimelineProvider>,
    );

    await waitFor(() => expect(tasksSpy).toHaveBeenCalled());
    await waitFor(() => expect(reviewCount).toHaveBeenLastCalledWith(0));
    expect(within(screen.getByTestId("new-chat-row-1")).queryByLabelText("Browser task")).toBeNull();
    expect(
      within(screen.getByTestId("new-chat-row-1")).queryByLabelText("Interrupted browser task"),
    ).toBeNull();
    expect(
      within(screen.getByTestId("new-chat-fallback")).queryByLabelText("Browser task"),
    ).toBeNull();
    expect(
      within(screen.getByTestId("new-chat-fallback")).queryByLabelText("Interrupted browser task"),
    ).toBeNull();
    expect(direct.read).not.toHaveBeenCalled();
    view.unmount();
  } finally {
    tasksSpy.mockRestore();
    transportSpy.mockRestore();
  }
});

it("keeps chat-started browser tasks in background mode until expanded, maps BROWSER_TASK_ACTIVE honestly, and supports Fullscreen", async () => {
  const { browserTaskProgress } = await import("@/lib/computer-use/chat-progress");
  const blocked = browserTaskProgress(
    JSON.stringify({ status: "blocked", code: "BROWSER_TASK_ACTIVE" }),
    "owner",
  );
  expect(blocked.accepted).toBe(false);
  expect(blocked.event.message).toBe("A browser session is already active.");

  const liveBinding = { ...binding, taskId: "browser_" + "9".repeat(32) };
  const tasksSpy = vi
    .spyOn(ComputerUseClient.prototype, "tasks")
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ binding: liveBinding, phase: "needs_owner", current: true }]);
  const direct = transport();
  vi.mocked(direct.read).mockResolvedValue(
    snapshot({
      binding: liveBinding,
      phase: "needs_owner",
      controlOwner: "owner",
      code: "BROWSER_AGENT_HALTED",
      goalCompleted: true,
      summary: "Opened google.com.",
      approvedOrigins: ["https://www.google.com"],
    }),
  );
  const transportSpy = vi.spyOn(ComputerUseClient.prototype, "transport").mockReturnValue(direct);

  try {
    const view = render(
      <WorkspaceSplitPaneProvider>
        <ComputerUseActiveTasks ownerId="owner" refreshKey={1} route="/" />
        <WorkspaceSplitPaneDock />
      </WorkspaceSplitPaneProvider>,
    );
    await waitFor(() => expect(tasksSpy).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("workspace-split-pane-dock")).toBeNull();

    // Chat starts/continues a live browser task -> stays cleanly in background mode until user clicks Open browser.
    view.rerender(
      <WorkspaceSplitPaneProvider>
        <ComputerUseActiveTasks ownerId="owner" refreshKey={2} route="/" />
        <WorkspaceSplitPaneDock />
      </WorkspaceSplitPaneProvider>,
    );
    expect(await screen.findByTestId("browser-background-chip")).toBeVisible();
    expect(screen.queryByTestId("workspace-split-pane-dock")).toBeNull();

    // Explicit click on Open browser expands into Split Pane.
    fireEvent.click(await screen.findByRole("button", { name: "Open browser" }));
    const dock = await screen.findByTestId("workspace-split-pane-dock");
    expect(dock).toBeVisible();
    // Single unified top bar: no Fit this screen button, no broken Resume agent, no duplicate Close pill next to X.
    expect(within(dock).queryByRole("button", { name: "Fit this screen" })).toBeNull();
    expect(within(dock).queryByRole("button", { name: "Resume agent" })).toBeNull();
    expect(within(dock).queryByRole("button", { name: "Close" })).toBeNull();
    expect(within(dock).getByTestId("browser-overflow-trigger")).toBeEnabled();
    expect(within(dock).getByTestId("browser-fullscreen-toggle")).toBeEnabled();
    // Inline Chat card collapses cleanly to a single-line live chip while Split Pane is open.
    expect(screen.getByTestId("browser-inline-active-chip")).toBeVisible();

    // True Fullscreen toggle expands edge-to-edge and Esc returns cleanly to Split Pane.
    fireEvent.click(within(dock).getByTestId("browser-fullscreen-toggle"));
    expect(await screen.findByTestId("workspace-fullscreen-overlay")).toBeVisible();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("workspace-fullscreen-overlay")).toBeNull());
    expect(screen.getByTestId("workspace-split-pane-dock")).toBeVisible();
    view.unmount();
  } finally {
    tasksSpy.mockRestore();
    transportSpy.mockRestore();
  }
});

it("shows honest session-ended copy when capability is ready and phase is unavailable", async () => {
  const wire = transport();
  vi.mocked(wire.read).mockResolvedValue(
    snapshot({
      phase: "unavailable",
      capability: "ready",
      controlOwner: "stopped",
      code: "BROWSER_TASK_UNAVAILABLE",
    }),
  );
  const view = render(
    <ComputerUseTaskCard binding={binding} transport={wire} onLaunchBrowser={vi.fn()} />,
  );
  expect(
    await screen.findByText("This browser session stopped unexpectedly. Launch browser to start a fresh one."),
  ).toBeVisible();
  expect(screen.queryByText("Browser unavailable on Agent One.")).toBeNull();
  view.unmount();
});

it("resolves Close cleanly when SSE confirms cancelled and unmounts the controller before the HTTP reply", async () => {
  const wire = transport();
  const controller = new ComputerUseTaskController(binding, wire);
  vi.mocked(wire.read).mockResolvedValueOnce(
    snapshot({ phase: "needs_owner", controlOwner: "owner", controlEpoch: 2, revision: 2 }),
  );
  await controller.refresh();

  vi.mocked(wire.control).mockImplementationOnce(
    (_binding, _op, _epoch, signal) =>
      new Promise<ComputerUseSnapshot>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
          once: true,
        });
      }),
  );

  const closing = controller.control("cancel");
  controller.applyEvent(
    snapshot({ phase: "cancelled", controlOwner: "stopped", controlEpoch: 3, revision: 3 }),
  );
  controller.dispose();
  await expect(closing).resolves.toBeUndefined();
});

it("manages live tabs from the character panel and leaves the preview free of tab controls", async () => {
  const wire = transport();
  let tabs = [
    { tabId: "tab_1", url: "https://example.com/?token=private-marker", title: "Example", active: true },
    { tabId: "tab_2", url: "https://news.example.com", title: "News", active: false },
  ];
  const read = vi.fn(async () => tabs);
  const live = { ...wire, listTabs: read };
  const initial = snapshot({ phase: "needs_owner", controlOwner: "owner", controlEpoch: 2, revision: 2 });
  vi.mocked(wire.read).mockResolvedValue(initial);
  vi.mocked(wire.input).mockImplementation(async (_, action) => {
    if (action.operation === "switch_tab") tabs = tabs.map((tab) => ({ ...tab, active: tab.tabId === action.tab_id }));
    if (action.operation === "close_tab") tabs = tabs.filter((tab) => tab.tabId !== action.tab_id);
    if (action.operation === "new_tab") {
      tabs = [...tabs.map((tab) => ({ ...tab, active: false })),
        { tabId: "tab_3", title: "", url: "about:blank", active: true }];
    }
    return { ...initial, revision: action.sequence + 2, nextSequence: action.sequence + 1 };
  });
  const opened = vi.fn();
  const page = (owner: string, scope = "one") => (
    <WorkspaceSplitPaneProvider scopeKey={scope}>
      <ComputerUseTaskCard binding={binding} transport={live} />
      <BrowserTabManager ownerId={owner} onOpenPreview={opened} />
      <WorkspaceSplitPaneDock />
    </WorkspaceSplitPaneProvider>
  );
  const view = render(page("other"));
  await screen.findByRole("button", { name: "Open browser" });
  expect(read).not.toHaveBeenCalled();
  view.rerender(page("owner"));
  const manager = await screen.findByRole("region", { name: "Browser tabs" });
  const row = (name: RegExp) => within(manager).getByRole("button", { name });
  await within(manager).findByText("News");
  expect(read).toHaveBeenCalledTimes(1);
  expect(manager).not.toHaveTextContent("private-marker");
  fireEvent.click(row(/^News/));
  await waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
  const dock = await screen.findByTestId("workspace-split-pane-dock");
  expect(within(dock).queryByRole("tablist")).toBeNull();
  expect(within(dock).getByTestId("browser-address-input")).toHaveAttribute("placeholder", "https://news.example.com");
  fireEvent.click(row(/^Close Example/));
  await waitFor(() => expect(within(manager).queryByText("Example")).toBeNull());
  await waitFor(() => expect(row(/^New tab$/)).toBeEnabled());
  fireEvent.click(row(/^New tab$/));
  await waitFor(() => expect(opened).toHaveBeenCalledTimes(2));
  expect(vi.mocked(wire.input).mock.calls.map(([, action]) => [action.operation, action.control_epoch, action.sequence]))
    .toEqual([["switch_tab", 2, 1], ["close_tab", 2, 2], ["new_tab", 2, 3]]);
  expect(read).toHaveBeenCalledTimes(4);
  view.rerender(page("owner", "next-conversation"));
  expect(screen.queryByRole("region", { name: "Browser tabs" })).toBeNull();
  view.unmount();
});

it("discards an old tab response after takeover or dismissal and never changes control", async () => {
  const wire = transport();
  let resolveTabs!: (tabs: never[]) => void;
  const listTabs = vi.fn(() => new Promise<never[]>((resolve) => { resolveTabs = resolve; }));
  const controller = new ComputerUseTaskController(binding, { ...wire, listTabs });
  await controller.refresh();
  const request = new AbortController();
  const before = controller.refreshTabs(request.signal);
  controller.applyEvent(snapshot({ controlOwner: "owner", controlEpoch: 2, revision: 2 }));
  resolveTabs([]);
  await expect(before).rejects.toThrow("BROWSER_REQUEST_ENDED");
  const after = controller.refreshTabs(request.signal);
  request.abort();
  resolveTabs([]);
  await expect(after).rejects.toThrow("BROWSER_REQUEST_ENDED");
  expect(wire.input).not.toHaveBeenCalled();
  expect(wire.control).not.toHaveBeenCalled();
  expect(controller.getSnapshot().snapshot?.tabs).toBeUndefined();
  controller.dispose();
});

it("hands control directly to the owner when clicking the live canvas while One is browsing", async () => {
  const wire = transport();
  const runningSnap = snapshot({
    phase: "running",
    controlOwner: "agent",
    controlEpoch: 1,
    revision: 1,
  });
  const ownerSnap = snapshot({
    phase: "needs_owner",
    controlOwner: "owner",
    controlEpoch: 2,
    revision: 2,
  });
  vi.mocked(wire.read).mockResolvedValue(runningSnap);
  vi.mocked(wire.control).mockResolvedValue(ownerSnap);
  const view = render(
    <WorkspaceSplitPaneProvider>
      <ComputerUseTaskCard binding={binding} transport={wire} />
      <WorkspaceSplitPaneDock />
    </WorkspaceSplitPaneProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Open browser" }));
  const dock = await screen.findByTestId("workspace-split-pane-dock");
  const canvas = await within(dock).findByLabelText("Browser screen. Take control to interact.");
  fireEvent.pointerDown(canvas, { button: 0, clientX: 40, clientY: 40 });
  await waitFor(() =>
    expect(wire.control).toHaveBeenCalledWith(
      binding,
      "takeover",
      1,
      expect.any(AbortSignal),
    ),
  );
  view.unmount();
});

it("keeps browser status chip title on a single line and auto-reconnects transient preview drops", async () => {
  vi.useFakeTimers();
  try {
    const wire = transport();
    vi.mocked(wire.read).mockResolvedValue(
      snapshot({
        phase: "running",
        controlOwner: "agent",
        approvedOrigins: ["https://www.berkshirehathaway.com"],
      }),
    );
    let calls = 0;
    vi.mocked(wire.watchFrames).mockImplementation(async (_b, signal) => {
      calls += 1;
      if (calls === 1) {
        throw new Error("BROWSER_FRAME_UNAVAILABLE");
      }
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    });

    const view = render(
      <WorkspaceSplitPaneProvider>
        <ComputerUseTaskCard binding={binding} transport={wire} />
        <WorkspaceSplitPaneDock />
      </WorkspaceSplitPaneProvider>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const chipTitle = screen.getByTestId("browser-chip-title");
    expect(chipTitle.className).toContain("whitespace-nowrap");
    expect(chipTitle.className).toContain("shrink-0");

    fireEvent.click(screen.getByRole("button", { name: "Open browser" }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByText(/Preview disconnected/i)).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
    });
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(/Preview disconnected/i)).toBeNull();
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it("uses plain human sign-in copy without internal security machinery wording", async () => {
  const wire = transport();
  vi.mocked(wire.read).mockResolvedValue(
    snapshot({
      phase: "needs_owner",
      controlOwner: "agent",
      approvedOrigins: [],
    }),
  );
  const view = render(<ComputerUseTaskCard binding={binding} transport={wire} />);
  const entryCard = await screen.findByTestId("browser-protected-entry-card");
  expect(entryCard).toHaveTextContent("Sign in to continue");
  expect(entryCard).toHaveTextContent("One pauses while you sign in.");
  expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled();
  expect(view.container.textContent).not.toMatch(
    /Protected sign-in|Model screen viewing|Sign in privately/i,
  );
  view.unmount();
});

it("shows clean idle timeout recovery copy and an actionable Continue session button", async () => {
  const wire = transport();
  vi.mocked(wire.read).mockResolvedValue(
    snapshot({
      phase: "unavailable",
      capability: "ready",
      controlOwner: "stopped",
      code: "BROWSER_IDLE_CLOSED",
      summary: "The browser was idle for too long and closed.",
    }),
  );
  const onLaunchBrowser = vi.fn();
  const view = render(
    <ComputerUseTaskCard
      binding={binding}
      transport={wire}
      onLaunchBrowser={onLaunchBrowser}
    />,
  );
  expect(await screen.findByText("Browser · Timed out")).toBeVisible();
  expect(screen.getByText("This session timed out. Continue where you left off.")).toBeVisible();
  expect(screen.queryByText(/idle for too long/i)).toBeNull();

  const continueBtn = screen.getByRole("button", { name: "Continue session" });
  expect(continueBtn).toBeEnabled();
  fireEvent.click(continueBtn);
  expect(onLaunchBrowser).toHaveBeenCalledOnce();
  view.unmount();

  // Standalone timed-out card without onLaunchBrowser still exposes an actionable Continue session button.
  const standaloneView = render(<ComputerUseTaskCard binding={binding} transport={wire} />);
  const standaloneContinue = await screen.findByTestId("browser-continue-session");
  expect(standaloneContinue).toBeEnabled();
  expect(standaloneContinue).toHaveTextContent("Continue session");
  standaloneView.unmount();
});

it("renders Browser task summary markdown cleanly and supports BROWSER_AGENT_STANDBY handback", async () => {
  const wire = transport();
  const releaseControl = vi.fn().mockResolvedValue(
    snapshot({
      phase: "needs_owner",
      capability: "ready",
      controlOwner: "agent",
      controlEpoch: 3,
      goalCompleted: true,
      code: "BROWSER_AGENT_STANDBY",
      summary: "**Download & Platform Sections:**\n- **Desktop:** Buttons for `macOS` and `Windows`.",
    }),
  );
  wire.releaseControl = releaseControl;
  vi.mocked(wire.read).mockResolvedValue(
    snapshot({
      phase: "needs_owner",
      capability: "ready",
      controlOwner: "owner",
      controlEpoch: 2,
      goalCompleted: true,
      summary: "**Download & Platform Sections:**\n- **Desktop:** Buttons for `macOS` and `Windows`.",
    }),
  );
  const view = render(<ComputerUseTaskCard binding={binding} transport={wire} />);
  const summaryEl = await screen.findByTestId("browser-task-summary");
  // Raw markdown syntax must be rendered, never printed as literal asterisks/backticks.
  expect(summaryEl.textContent).not.toContain("**Download");
  expect(summaryEl.querySelector("strong")?.textContent).toContain("Download & Platform Sections:");
  expect(summaryEl.querySelector("code")?.textContent).toBe("macOS");

  // Owner in control on a finished browser still gets an enabled Give control to One button.
  const giveBack = screen.getByRole("button", { name: "Give control to One" });
  expect(giveBack).toBeEnabled();
  fireEvent.click(giveBack);
  await waitFor(() => expect(releaseControl).toHaveBeenCalledOnce());

  // Standby keeps live preview wording calm without showing a protected sign-in prompt.
  expect(await screen.findByText("Browser · Ready for One")).toBeVisible();
  expect(screen.queryByTestId("browser-protected-entry-card")).toBeNull();
  expect(screen.getByRole("button", { name: "Take control" })).toBeVisible();
  view.unmount();
});
