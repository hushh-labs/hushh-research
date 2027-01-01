import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { ProtectedChatEntry } from "@/components/onboarding/protected-chat-entry";

const f = vi.hoisted(() => {
  const user = { uid: "a" };
  const session = { userId: "a", isSessionCurrent: vi.fn(() => true) };
  return {
    intent: false, cached: vi.fn(), refresh: vi.fn(),
    user, session, capture: () => session, unlocked: true, key: true,
    router: { replace: vi.fn(), push: vi.fn() },
    state: { setupCompleted: false, phoneVerified: true, hasVault: true, oneRuntimeSetupChoice: "managed", onboardingCallbackState: "none" },
    bootstrapState: vi.fn(), updatePreVaultState: vi.fn(), markOneRuntimeChoice: vi.fn(),
    hasOneRuntimeChoice: vi.fn(), hasOneCloudProject: vi.fn(), selectHostedCloud: vi.fn(),
    sensitive: vi.fn(), sync: vi.fn(), finance: vi.fn(), migrate: vi.fn(), prime: vi.fn(),
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => f.router }));
vi.mock("@/components/app-ui/hushh-loader", () => ({ HushhLoader: () => <p>Loading</p> }));
vi.mock("@/components/vault/vault-unlock-dialog", () => ({ VaultUnlockDialog: () => <p>Create vault</p> }));
vi.mock("@/lib/firebase/auth-context", () => ({ useAuth: () => ({ user: f.user, userId: "a" }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultKey: "key", vaultOwnerToken: "token", isVaultUnlocked: f.unlocked }) }));
vi.mock("@/lib/finance-sharing/use-finance-share-context", () => ({ useFinanceShareContext: () => ({ capture: f.capture }) }));
vi.mock("@/lib/finance-sharing/portfolio-review-authorization", () => ({}));
vi.mock("@/lib/one/owner-cloud", () => ({ isPooledSandboxSwitchAvailable: () => false }));
vi.mock("@/lib/one/setup-runtime-readiness", () => ({ hasStoredAiKey: async () => f.key }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: f }));
vi.mock("@/lib/services/account-identity-service", () => ({ AccountIdentityService: { peekCachedIdentity: f.cached, refreshCurrentUserIdentity: f.refresh, hasVerifiedPhone: (data: { phone_verified?: boolean }) => data?.phone_verified } }));
vi.mock("@/lib/services/pre-vault-user-state-service", () => ({
  PreVaultUserStateService: { ...f, getCachedBootstrapState: () => f.state },
}));
vi.mock("@/lib/services/pre-vault-sensitive-draft-service", () => ({ PreVaultSensitiveDraftService: { finalizeForVault: f.sensitive, hasFinanceIntent: () => f.intent } }));
vi.mock("@/lib/services/finance-setup-draft-service", () => ({ FinanceSetupDraftService: { finalizeForVault: f.finance } }));
vi.mock("@/lib/services/post-unlock-sync-service", () => ({ PostUnlockSyncService: { run: f.sync } }));
vi.mock("@/lib/services/onboarding-buffer-migration-service", () => ({ migrateOnboardingBuffer: f.migrate }));
vi.mock("@/lib/services/one-setup-exit-service", () => ({ primeOneSetupResolved: f.prime }));
vi.mock("@/lib/connections/gemini-runtime-configuration", () => ({ notifyGeminiRuntimeConfigurationChanged: vi.fn() }));
const mount = (returnTo: string | null = null) => render(<ProtectedChatEntry returnTo={returnTo}>Chat</ProtectedChatEntry>);
beforeEach(() => {
  vi.clearAllMocks();
  f.unlocked = f.key = true;
  f.cached.mockReturnValue(null);
  f.intent = false;
  f.session.userId = "a";
  Object.assign(f.state, { setupCompleted: false, phoneVerified: true, phoneMandateExempt: false, hasVault: true, oneRuntimeSetupChoice: "managed", onboardingCallbackState: "none", onboardingJourneyVersion: null, onboardingPhase: null });
  f.session.isSessionCurrent.mockReturnValue(true);
  f.hasOneCloudProject.mockReturnValue(true);
  f.hasOneRuntimeChoice.mockReturnValue(true);
  f.migrate.mockResolvedValue({ remainingIds: [] });
  f.updatePreVaultState.mockResolvedValue({ setupCompleted: true, hasVault: true });
});
it("opens chat directly for a returning owner without extra reads or writes", () => {
  f.state.setupCompleted = true;
  mount("//untrusted");
  expect(screen.getByText("Chat")).toBeVisible();
  expect(f.bootstrapState).not.toHaveBeenCalled();
  expect(f.updatePreVaultState).not.toHaveBeenCalled();
  expect(f.router.replace).not.toHaveBeenCalled();
});
it("finishes an unresolved journey instead of bouncing to a guarded page", async () => {
  Object.assign(f.state, { setupCompleted: null, onboardingJourneyVersion: 1, onboardingPhase: "setup_hub" });
  mount("/one");
  await waitFor(() => expect(f.router.replace).toHaveBeenCalledWith("/one"));
  expect(f.updatePreVaultState).toHaveBeenCalledWith("a", expect.objectContaining({ setupCompleted: true }));
  expect(f.updatePreVaultState.mock.invocationCallOrder[0]).toBeLessThan(f.router.replace.mock.invocationCallOrder[0]);
});
it("opens chat directly for a legacy vault owner without a journey", () => {
  Object.assign(f.state, { setupCompleted: null, onboardingJourneyVersion: null, onboardingPhase: null });
  mount();
  expect(screen.getByText("Chat")).toBeVisible();
  expect(f.updatePreVaultState).not.toHaveBeenCalled();
});
it("requires phone first and preserves a child return", async () => {
  f.state.phoneVerified = false;
  mount("/one/setup/cloud");
  await waitFor(() => expect(f.router.replace).toHaveBeenCalledWith(expect.stringContaining("/register-phone?redirect=%2Fone%2Fsetup%2Fcloud&entry=one")));
  expect(f.updatePreVaultState).not.toHaveBeenCalled();
});
it("asks a reset account for a new vault, never for its phone again", async () => {
  Object.assign(f.state, { phoneVerified: false, phoneMandateExempt: true, hasVault: false });
  f.unlocked = false;
  mount();
  await screen.findByText("Create vault");
  expect(f.router.replace).not.toHaveBeenCalled();
});
it("holds for vault creation", async () => {
  f.state.hasVault = f.unlocked = false;
  mount();
  await screen.findByText("Create vault");
  expect(f.updatePreVaultState).not.toHaveBeenCalled();
});
it("provisions, migrates and commits before opening chat", async () => {
  f.hasOneCloudProject.mockReturnValueOnce(false);
  f.hasOneRuntimeChoice.mockReturnValueOnce(false);
  f.bootstrapState.mockResolvedValue(f.state);
  f.markOneRuntimeChoice.mockResolvedValue(f.state);
  mount();
  await screen.findByText("Chat");
  expect(f.selectHostedCloud).toHaveBeenCalledOnce();
  expect(f.markOneRuntimeChoice).toHaveBeenCalledWith("a", "hushh_managed_vertex");
  for (const step of [f.sensitive, f.finance, f.sync, f.migrate]) {
    expect(step).toHaveBeenCalledOnce();
    expect(step.mock.invocationCallOrder[0]).toBeLessThan(f.updatePreVaultState.mock.invocationCallOrder[0]);
  }
  expect(f.updatePreVaultState).toHaveBeenCalledWith("a", expect.objectContaining({ setupCompleted: true, onboardingPhase: "root_completion" }));
  expect(f.prime).toHaveBeenCalledOnce();
});
it.each(["key", "draft", "session", "completion", "runtime", "hosting"])("fails closed for %s", async (reason) => {
  if (reason === "key") { f.key = false; f.state.oneRuntimeSetupChoice = "byok_pending_vault"; }
  if (reason === "draft") f.migrate.mockResolvedValue({ remainingIds: ["pending"] });
  if (reason === "session") f.session.isSessionCurrent.mockReturnValue(false);
  if (reason === "completion") f.updatePreVaultState.mockResolvedValue({ setupCompleted: true, hasVault: false });
  if (reason === "runtime") f.hasOneRuntimeChoice.mockReturnValue(false);
  if (reason === "hosting") f.hasOneCloudProject.mockReturnValue(false);
  mount();
  await screen.findByRole("alert");
  expect(f.prime).not.toHaveBeenCalled();
  expect(screen.queryByText("Chat")).toBeNull();
});
it("returns to the requested Contacts screen only after vault completion", async () => {
  const contacts = "/one/welcome?return_to=%2F";
  mount(contacts);
  await waitFor(() => expect(f.router.replace).toHaveBeenCalledWith(contacts));
  expect(f.prime.mock.invocationCallOrder[0]).toBeLessThan(f.router.replace.mock.invocationCallOrder[0]);
});
it("routes a missing personal key to AI access with its return", async () => {
  f.key = false;
  f.state.oneRuntimeSetupChoice = "byok_pending_vault";
  mount("/circle");
  fireEvent.click(await screen.findByRole("button", { name: "AI access settings" }));
  expect(f.router.push).toHaveBeenCalledWith("/one/setup/connections?return_to=%2Fcircle");
  expect(f.updatePreVaultState).not.toHaveBeenCalled();
});
it("keeps pending callbacks intact", async () => {
  f.state.onboardingCallbackState = "pending";
  mount("/one/setup/cloud/azure/return?state=test");
  await waitFor(() => expect(f.router.replace).toHaveBeenCalledWith("/one/setup/cloud/azure/return?state=test"));
  expect(f.updatePreVaultState.mock.calls[0][1]).not.toHaveProperty("onboardingPhase");
});
it("preserves staged Finance after a completed return", async () => {
  f.state.setupCompleted = true;
  f.intent = true;
  mount("/circle/join?invite=test");
  await waitFor(() => expect(f.router.replace).toHaveBeenCalledWith("/one/setup/finance/import?return_to=%2Fcircle%2Fjoin%3Finvite%3Dtest"));
});
it("refreshes stale identity and refuses a revoked phone claim", async () => {
  f.cached.mockReturnValue({ isStale: true, data: { phone_verified: true } });
  f.refresh.mockResolvedValue({ phone_verified: false });
  mount();
  await waitFor(() => expect(f.router.replace).toHaveBeenCalledWith(expect.stringContaining("/register-phone")));
  expect(f.updatePreVaultState).not.toHaveBeenCalled();
});
it("never defaults a staged BYOK choice to managed hosting", async () => {
  f.state.oneRuntimeSetupChoice = "byok_pending_vault";
  f.hasOneCloudProject.mockReturnValue(false);
  mount();
  await screen.findByRole("alert");
  expect(f.selectHostedCloud).not.toHaveBeenCalled();
});
it("requires the captured session to belong to the current owner", async () => {
  f.session.userId = "b";
  mount();
  await screen.findByRole("alert");
  expect(f.sensitive).not.toHaveBeenCalled();
  expect(f.updatePreVaultState).not.toHaveBeenCalled();
});
