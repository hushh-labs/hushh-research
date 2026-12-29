import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  owner: "owner-a" as string | null,
  ready: true,
  pathname: "/",
  notifyPresented: true,
  bootstrap: vi.fn(),
  status: vi.fn(),
  seen: new Set<string>(),
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: state.owner, loading: false }) }));
vi.mock("next/navigation", () => ({ usePathname: () => state.pathname }));
vi.mock("@/lib/agent/agent-runtime-context", () => ({
  useAgentRuntimeState: () => ({ hasVaultAccess: state.ready, onboardingActive: false }),
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: { getPersonalAgentStatus: state.status, prewarmOwnerPodChatAccess: async () => undefined },
}));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ isVaultUnlocked: state.ready }) }));
vi.mock("@/components/agent/agent-chat-turn-notifier", () => ({ AgentChatTurnNotifier: () => null }));
vi.mock("@/components/agent/agent-consent-continuation-notifier", () => ({ AgentConsentContinuationNotifier: () => null }));
vi.mock("@/components/agent/agent-feed-attention-notifier", () => ({ AgentFeedAttentionNotifier: () => null }));
vi.mock("@/lib/services/pre-vault-user-state-service", () => ({
  PreVaultUserStateService: { bootstrapState: state.bootstrap, isSetupResolved: (s: { setupCompleted: boolean }) => s.setupCompleted },
}));
vi.mock("@/lib/services/onboarding-local-service", () => ({
  OnboardingLocalService: {
    hasSeenRelease: async (owner: string, id: string) => state.seen.has(`${owner}:${id}`),
    markReleaseSeen: async (owner: string, id: string) => { state.seen.add(`${owner}:${id}`); },
  },
}));
vi.mock("@/components/app-ui/release-notice-dialog", () => ({
  ReleaseNoticeDialog: ({ notice, onPresented, onClose }: {
    notice: { title: string } | null; onPresented: () => void; onClose: () => void;
  }) => {
    useEffect(() => { if (notice && state.notifyPresented) onPresented(); }, [notice, onPresented]);
    return notice ? <button onClick={onClose}>{notice.title}</button> : null;
  },
}));

import { AgentAppNotifiers } from "@/components/agent/agent-app-notifiers";
import { AgentReleaseNotifier } from "@/components/agent/agent-release-notifier";
import { completedPodNotice, publishPodUpdateObservation } from "@/lib/agent/pod-update-notice";
import { currentManagedAppRelease } from "@/lib/agent/managed-app-release";

const digest = `sha256:${"a".repeat(64)}`;
const receipt = {
  installedReleaseVerified: true,
  installedRelease: { version: "2026.10-dev.9", imageDigest: digest },
  completedUpdate: {
    notes: { improvements: ["Faster sync"], fixes: [], security: [] },
    operationId: "operation-a", releaseId: "release-a", podIncarnation: "pod-a",
    imageDigest: digest, verifiedAt: "2026-10-07T00:00:00Z", version: "2026.10-dev.9",
  },
};

beforeEach(() => {
  state.owner = "owner-a";
  state.ready = true;
  state.pathname = "/";
  state.notifyPresented = true;
  state.seen.clear();
  state.bootstrap.mockReset().mockResolvedValue({ userId: "owner-a", setupCompleted: true, firstLoginAt: Date.parse("2026-09-01") });
  state.status.mockReset().mockResolvedValue({});
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://dev.one.hushh.ai");
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

describe("Release notices", () => {
  it("leaves an empty update unread until meaningful changes arrive", async () => {
    // A verified version alone must never open or consume a notice.
    const empty = { ...receipt, completedUpdate: { ...receipt.completedUpdate, notes: undefined } };
    expect(completedPodNotice(empty)).toBeNull();
    const notes = { improvements: [" ", "", "  "], fixes: [], security: [] as string[] };
    const blank = { ...receipt, completedUpdate: { ...receipt.completedUpdate, notes } };
    expect(completedPodNotice(blank)).toBeNull();
    state.seen.add(`owner-a:${currentManagedAppRelease()!.id}`);
    state.status.mockResolvedValue(empty);
    render(<AgentReleaseNotifier />);
    await waitFor(() => expect(state.status).toHaveBeenCalled());
    await act(async () => publishPodUpdateObservation("owner-a", blank));
    expect(screen.queryByRole("button")).toBeNull();
    expect(state.seen.size).toBe(1);
    notes.security.push("  Safer sign-in  ");
    expect(completedPodNotice(blank)?.changes).toEqual(["Safer sign-in"]);
    await act(async () => publishPodUpdateObservation("owner-a", blank));
    await screen.findByRole("button", { name: "Agent One is updated" });
  });

  it.each(["/one/consent", "/one/consent/", "/people/approved-person"])("defers announcements on %s without acknowledging unseen receipts", async (pathname) => {
    state.pathname = pathname;
    state.status.mockResolvedValue(receipt);
    const view = render(<AgentReleaseNotifier />);
    await act(async () => { await Promise.resolve(); });
    publishPodUpdateObservation("owner-a", receipt);
    expect(screen.queryByRole("button")).toBeNull();
    expect(state.seen.size).toBe(0);
    expect(state.status).not.toHaveBeenCalled();

    state.pathname = "/";
    view.rerender(<AgentReleaseNotifier />);
    await screen.findByRole("button", { name: "What’s new in One" });
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() => expect(state.seen).toEqual(new Set([`owner-a:${currentManagedAppRelease()!.id}`])));
  });

  it("shows one announcement per visit and keeps the other, unread, for the next", async () => {
    state.status.mockResolvedValue(receipt);
    const visit = render(<AgentReleaseNotifier />);
    fireEvent.click(await screen.findByRole("button", { name: "What’s new in One" }));
    publishPodUpdateObservation("owner-a", receipt);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(screen.queryByRole("button")).toBeNull();
    expect(state.seen).toEqual(new Set([`owner-a:${currentManagedAppRelease()!.id}`]));

    visit.unmount();
    render(<AgentReleaseNotifier />);
    fireEvent.click(await screen.findByRole("button", { name: "Agent One is updated" }));
    await waitFor(() => expect(state.seen).toContain(`owner-a:${completedPodNotice(receipt)!.id}`));
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("keeps one announcement per visit when the person opens Chat and comes back", async () => {
    state.status.mockResolvedValue(receipt);
    state.pathname = "/one";
    const view = render(<AgentAppNotifiers />);
    fireEvent.click(await screen.findByRole("button", { name: "What’s new in One" }));
    for (const pathname of ["/", "/one/calendar", "/", "/one"]) {
      state.pathname = pathname;
      view.rerender(<AgentAppNotifiers />);
      publishPodUpdateObservation("owner-a", receipt);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
      expect(screen.queryByRole("button")).toBeNull();
    }
    // The second announcement stays unread for the next visit.
    expect(state.seen).toEqual(new Set([`owner-a:${currentManagedAppRelease()!.id}`]));
  });

  it("holds announcements while Chat is open and shows one after the person leaves", async () => {
    state.status.mockResolvedValue(receipt);
    const view = render(<AgentAppNotifiers />);
    publishPodUpdateObservation("owner-a", receipt);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(screen.queryByRole("button")).toBeNull();
    expect(state.seen.size).toBe(0);
    expect(state.status).not.toHaveBeenCalled();

    state.pathname = "/one";
    view.rerender(<AgentAppNotifiers />);
    await screen.findByRole("button", { name: "What’s new in One" });
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it("shows existing owners once across sibling instances and refresh", async () => {
    const view = render(<><AgentReleaseNotifier /><AgentReleaseNotifier /></>);
    await screen.findByRole("button", { name: "What’s new in One" });
    expect(screen.getAllByRole("button")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() => expect(state.seen.size).toBe(1));
    view.unmount();
    render(<AgentReleaseNotifier />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each([Date.parse("2026-10-08"), null])("does not give new or unknown accounts catch-up notices (%s)", async (firstLoginAt) => {
    state.bootstrap.mockResolvedValue({ userId: "owner-a", setupCompleted: true, firstLoginAt });
    render(<AgentReleaseNotifier />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole("button")).toBeNull();
    expect(state.seen.size).toBe(firstLoginAt === null ? 0 : 1);
  });

  it("uses the earlier server account date for legacy records with a repaired first-login date", async () => {
    state.bootstrap.mockResolvedValue({ userId: "owner-a", setupCompleted: true, firstLoginAt: Date.parse("2026-10-08"), createdAt: Date.parse("2026-09-01") });
    render(<AgentReleaseNotifier />);
    await screen.findByRole("button", { name: "What’s new in One" });
  });

  it("drops delayed evidence from a previous owner and waits for unlock", async () => {
    let finish!: (value: object) => void;
    state.bootstrap.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const view = render(<AgentReleaseNotifier />);
    state.owner = "owner-b";
    state.ready = false;
    view.rerender(<AgentReleaseNotifier />);
    await act(async () => finish({ userId: "owner-a", setupCompleted: true, firstLoginAt: 1 }));
    publishPodUpdateObservation("owner-a", receipt);
    expect(screen.queryByRole("button")).toBeNull();
    expect(state.seen.size).toBe(0);
  });

  it("does not reopen a retired owner’s dialog when switching A to B to A", async () => {
    const view = render(<AgentReleaseNotifier />);
    await screen.findByRole("button", { name: "What’s new in One" });
    state.owner = "owner-b";
    state.ready = false;
    view.rerender(<AgentReleaseNotifier />);
    state.owner = "owner-a";
    state.ready = true;
    view.rerender(<AgentReleaseNotifier />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("keeps verified pod completion independent of a newer offer", async () => {
    state.bootstrap.mockResolvedValue({ userId: "owner-a", setupCompleted: true, firstLoginAt: null });
    state.status.mockResolvedValue({ ...receipt, updateAvailable: true, updateVerified: false });
    render(<AgentReleaseNotifier />);
    await screen.findByRole("button", { name: "Agent One is updated" });
    const notice = completedPodNotice(receipt)!;
    await waitFor(() => expect(state.seen.has(`owner-a:${notice.id}`)).toBe(true));
    fireEvent.click(screen.getByRole("button"));
    await act(async () => publishPodUpdateObservation("owner-a", receipt));
    expect(screen.queryByRole("button")).toBeNull();
    expect(completedPodNotice({ ...receipt, installedReleaseVerified: false })).toBeNull();
    expect(completedPodNotice({ ...receipt, installedRelease: { version: "old", imageDigest: `sha256:${"b".repeat(64)}` } })).toBeNull();
  });

  it("remembers explicit dismissal when the autofocus presentation callback is suppressed", async () => {
    state.notifyPresented = false;
    state.bootstrap.mockResolvedValue({ userId: "owner-a", setupCompleted: true, firstLoginAt: null });
    state.status.mockResolvedValue(receipt);
    render(<AgentReleaseNotifier />);
    fireEvent.click(await screen.findByRole("button", { name: "Agent One is updated" }));
    await waitFor(() => expect(screen.queryByRole("button")).toBeNull());
    await act(async () => publishPodUpdateObservation("owner-a", receipt));
    expect(state.seen.has(`owner-a:${completedPodNotice(receipt)!.id}`)).toBe(true);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("defers announcements until the person leaves the Location map and Check-In", async () => {
    state.pathname = "/one/location/map";
    const view = render(<AgentReleaseNotifier />);
    state.pathname = "/one/location/check-in";
    view.rerender(<AgentReleaseNotifier />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(state.seen.size).toBe(0);
    state.pathname = "/one/location";
    view.rerender(<AgentReleaseNotifier />);
    await screen.findByRole("button", { name: "What’s new in One" });
  });

  it("cancels queued dialogs on unmount so they cannot retain a sibling tab lock", async () => {
    state.status.mockResolvedValue(receipt);
    const view = render(<AgentReleaseNotifier />);
    await screen.findByRole("button", { name: "What’s new in One" });
    view.unmount();
    state.bootstrap.mockResolvedValue({ userId: "owner-a", setupCompleted: true, firstLoginAt: null });
    render(<AgentReleaseNotifier />);
    await screen.findByRole("button", { name: "Agent One is updated" });
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it("retains the dev announcement on both audited dev domain aliases", () => {
    expect(currentManagedAppRelease("https://dev.one.hussh.ai")).toEqual(currentManagedAppRelease("https://dev.one.hushh.ai"));
    expect(currentManagedAppRelease("https://dev.one.hussh.ai")).not.toBeNull();
  });

  it("does not advertise the dev announcement on UAT, production or an unknown origin", () => {
    for (const url of ["https://uat.one.hushh.ai", "https://one.hushh.ai", "https://dev.one.hushh.ai.attacker.invalid", "broken"]) {
      expect(currentManagedAppRelease(url)).toBeNull();
    }
  });
});
