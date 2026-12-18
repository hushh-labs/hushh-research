import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OneSetupHub } from "@/components/onboarding/setup/one-setup-hub";

const state = vi.hoisted(() => ({
  phoneHint: null as boolean | null,
  cachedPhone: true,
  stalePhone: false,
  cachedPhoneVerified: true,
  refreshPhone: vi.fn(),
  hasCloudProject: true,
  registerSnapshot: vi.fn(),
  queueSnapshot: vi.fn(),
  triggerMemory: vi.fn(),
  isSnapshotCommitted: vi.fn(),
  saved: false,
  choice: "hushh_managed_vertex" as "hushh_managed_vertex" | "byok_pending_vault",
  stagedGeminiKey: false,
  savedGeminiKey: false,
  selectedProvider: null as string | null,
  savedProviderKey: false,
  providerReadError: false,
  user: { uid: "owner" },
  unlocked: false,
  pendingContactsWelcome: false,
  completionOrder: [] as string[],
  listener: null as null | ((event: { type: string; key: string }) => void),
  unsubscribe: vi.fn(),
  replace: vi.fn(),
  queueEntryWelcome: vi.fn(),
  updatePreferences: vi.fn(),
  acknowledgeSetupExit: vi.fn(),
  emailStatus: "loading" as "loading" | "saving" | "failed",
  personalAgentStatus: { hostingMode: "unplaced", state: "none", deploymentTarget: null as string | null } as Record<string, unknown>,
}));
vi.mock("@/components/account/use-marketing-preference", () => ({ useMarketingPreference: () => ({
  value: state.emailStatus === "saving" ? { enabled: false, frequency: "weekly" } : null,
  enabledDraft: false, frequencyDraft: "weekly", loading: state.emailStatus === "loading",
  busy: state.emailStatus === "saving", error: state.emailStatus === "failed" ? "Unavailable" : null,
  saved: false, save: vi.fn(), edit: vi.fn(), refresh: vi.fn(),
}) }));
vi.mock("@/lib/services/initial-contacts-onboarding-service", () => {
  const snapshot = { ownerId: null, status: "idle", source: "none" };
  return {
    InitialContactsOnboardingService: {
      subscribe: () => () => undefined,
      getSnapshot: () => snapshot,
      getServerSnapshot: () => snapshot,
      wasDismissed: () => false,
      startSource: vi.fn(),
    },
  };
});
vi.mock("@/lib/services/finance-profile-service", () => ({ resolveKaiOnboardingCompletion: () => false }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: state.replace, push: vi.fn(), prefetch: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/firebase/auth-context", () => ({ useAuth: () => ({ user: state.user, userId: state.user.uid }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ isVaultUnlocked: state.unlocked, vaultKey: "vault-key", vaultOwnerToken: "vault-token", getVaultOwnerToken: () => "vault-token" }) }));
vi.mock("@/components/vault/vault-unlock-dialog", () => ({ VaultUnlockDialog: ({ open }: { open: boolean }) => open ? <div role="dialog">Set a lock</div> : null }));
vi.mock("@/lib/services/cache-service", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/services/cache-service")>(),
  CACHE_KEYS: { PRE_VAULT_BOOTSTRAP: (id: string) => `bootstrap:${id}` },
  CacheService: { getInstance: () => ({ subscribe: (listener: typeof state.listener) => {
    state.listener = listener;
    return state.unsubscribe;
  } }) },
}));
vi.mock("@/lib/services/pre-vault-user-state-service", () => ({ PreVaultUserStateService: {
  getCachedBootstrapState: () => ({ phoneVerified: state.phoneHint, saved: state.saved, oneRuntimeSetupChoice: state.choice, initialContactsWelcomeAcknowledged: !state.pendingContactsWelcome }),
  bootstrapState: async () => ({ phoneVerified: state.phoneHint, saved: state.saved, oneRuntimeSetupChoice: state.choice, initialContactsWelcomeAcknowledged: !state.pendingContactsWelcome }),
  hasOneCloudProject: () => state.hasCloudProject,
  hasOneRuntimeChoice: (value: { saved: boolean }) => value.saved,
  markOneRuntimeChoice: async () => {
    state.saved = true;
    state.choice = "hushh_managed_vertex";
    return { phoneVerified: state.phoneHint, saved: state.saved, oneRuntimeSetupChoice: state.choice, initialContactsWelcomeAcknowledged: !state.pendingContactsWelcome };
  },
} }));
vi.mock("@/lib/services/account-identity-service", () => ({ AccountIdentityService: {
  peekCachedIdentity: () => state.cachedPhone ? ({ data: { phone_verified: state.cachedPhoneVerified }, isStale: state.stalePhone }) : null,
  refreshCurrentUserIdentity: state.refreshPhone,
  hasVerifiedPhone: (identity: { phone_verified?: boolean } | null) => identity?.phone_verified === true,
} }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: {
  getByocSetupStatus: async () => ({ status: "idle" }),
  getPersonalAgentStatus: async () => state.personalAgentStatus,
} }));
vi.mock("@/lib/onboarding/use-capability-setup-states", () => ({ useCapabilitySetupStates: () => ({ byId: {}, isLoading: false, isEnriching: false }) }));
vi.mock("@/components/dashboard/one-agent-presence", () => ({ OneAgentPresence: () => null }));
vi.mock("@/components/profile/public-profile-discovery-card", () => ({ PublicProfileDiscoveryCard: () => null }));

vi.mock("@/lib/agent/chat-memory-owner", () => ({ ownerChatMemory: () => ({ queueSnapshot: state.queueSnapshot, registerSnapshot: state.registerSnapshot, trigger: state.triggerMemory, isSnapshotCommitted: state.isSnapshotCommitted }) }));
vi.mock("@/lib/services/one-setup-exit-service", () => ({ acknowledgeOneSetupExit: state.acknowledgeSetupExit }));
vi.mock("@/lib/services/pre-vault-sensitive-draft-service", () => ({ PreVaultSensitiveDraftService: { finalizeForVault: vi.fn().mockResolvedValue(undefined), hasFinanceIntent: () => false, hasGeminiRuntime: () => state.stagedGeminiKey } }));
vi.mock("@/lib/services/personal-knowledge-model-service", () => ({
  GEMINI_RUNTIME_CREDENTIAL_REF: "gemini-key",
  OPENAI_RUNTIME_CREDENTIAL_REF: "openai-key",
  PersonalKnowledgeModelService: {
    loadRuntimeSecret: async ({ credentialRef }: { credentialRef: string }) => {
      if (credentialRef.endsWith("selected_provider")) {
        if (state.providerReadError) throw new Error("selected provider unavailable");
        return state.selectedProvider;
      }
      if (credentialRef === "gemini-key") return state.savedGeminiKey ? "saved-gemini-key" : null;
      return state.savedProviderKey ? "saved-provider-key" : null;
    },
  },
}));
vi.mock("@/lib/services/finance-setup-draft-service", () => ({ FinanceSetupDraftService: { finalizeForVault: vi.fn().mockResolvedValue(undefined) } }));
vi.mock("@/lib/services/post-unlock-sync-service", () => ({ PostUnlockSyncService: { run: vi.fn().mockResolvedValue(undefined) } }));
vi.mock("@/lib/services/world-model-research-service", () => ({ WorldModelResearchService: { updatePreferences: state.updatePreferences } }));
vi.mock("@/lib/connections/gemini-runtime-configuration", () => ({ notifyGeminiRuntimeConfigurationChanged: vi.fn() }));
vi.mock("@/lib/agent/one-conversation-session", () => ({ useOneConversationSession: () => state.queueEntryWelcome }));
vi.mock("@/lib/finance/actions/voice-surface-metadata", () => ({ usePublishVoiceSurfaceMetadata: vi.fn() }));
vi.mock("@/lib/agent/local-onboarding-actions", () => ({ useLocalOnboardingActionHandler: vi.fn() }));

beforeEach(() => {
  state.phoneHint = null;
  state.registerSnapshot.mockReset().mockResolvedValue(undefined);
  state.triggerMemory.mockReset().mockResolvedValue(true);
  state.isSnapshotCommitted.mockReset().mockResolvedValue(true);
  state.cachedPhone = true;
  state.stalePhone = false;
  state.cachedPhoneVerified = true;
  state.refreshPhone.mockReset().mockResolvedValue({ phone_verified: true });
  state.hasCloudProject = true;
  state.saved = false;
  state.emailStatus = "loading";
  state.personalAgentStatus = { hostingMode: "unplaced", state: "none", deploymentTarget: null };
  state.choice = "hushh_managed_vertex";
  state.stagedGeminiKey = false;
  state.savedGeminiKey = false;
  state.selectedProvider = null;
  state.savedProviderKey = false;
  state.providerReadError = false;
  state.unlocked = false;
  state.pendingContactsWelcome = false;
  state.completionOrder.length = 0;
  state.listener = null;
  state.unsubscribe.mockClear();
  state.replace.mockClear();
  state.queueEntryWelcome.mockReset();
  state.updatePreferences.mockReset().mockImplementation(async () => {
    state.completionOrder.push("pwm-preferences");
  });
  state.acknowledgeSetupExit.mockReset().mockImplementation(async () => {
    state.completionOrder.push("setup-acknowledgement");
  });
});
describe("Setup saved AI choice", () => {
  it.each(["loading", "saving", "failed"] as const)("finishes independently of optional email state: %s", async (status) => {
    state.saved = true; state.unlocked = true; state.emailStatus = status;
    render(<OneSetupHub />);
    const finish = await screen.findByRole("button", { name: "Continue" });
    await waitFor(() => expect(finish).toBeEnabled());
    fireEvent.click(finish);
    fireEvent.click(await screen.findByRole("button", { name: "Finish setup" }));
    await waitFor(() => expect(state.acknowledgeSetupExit).toHaveBeenCalledOnce());
    expect(state.replace).toHaveBeenCalledWith("/");
  });
  it("requires a BYOK key again after a reload loses its process-memory draft", async () => {
    state.saved = true;
    state.choice = "byok_pending_vault";
    const view = render(<OneSetupHub />);
    const finish = await screen.findByRole("button", { name: "Continue" });
    expect(finish).toBeDisabled();
    expect(screen.getByTestId("one-setup-foundation")).toHaveTextContent("Choose AI access.");

    state.stagedGeminiKey = true;
    act(() => state.listener?.({ type: "set", key: "bootstrap:owner" }));
    await waitFor(() => expect(finish).toBeEnabled());

    // A stale enabled button must still re-check the volatile credential.
    state.stagedGeminiKey = false;
    fireEvent.click(finish);
    await waitFor(() => expect(finish).toBeDisabled());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(state.acknowledgeSetupExit).not.toHaveBeenCalled();
    view.unmount();
  });

  it.each([null, "gemini", "openai"])("accepts a BYOK choice backed by its selected encrypted key (%s)", async provider => {
    state.saved = true;
    state.choice = "byok_pending_vault";
    state.unlocked = true;
    state.selectedProvider = provider;
    state.savedGeminiKey = provider === null || provider === "gemini";
    state.savedProviderKey = provider === "openai";
    render(<OneSetupHub />);

    const finish = await screen.findByRole("button", { name: "Continue" });
    await waitFor(() => expect(finish).toBeEnabled());
    fireEvent.click(finish);
    fireEvent.click(await screen.findByRole("button", { name: "Finish setup" }));
    await waitFor(() => expect(state.acknowledgeSetupExit).toHaveBeenCalledOnce());
    expect(state.replace).toHaveBeenCalledWith("/");
  });

  it.each(["openai", "azure_openai", "unknown_provider", "INVALID!", "", "unreadable"])("refuses a selected provider without its usable stored key (%s)", async provider => {
    state.saved = true;
    state.choice = "byok_pending_vault";
    state.unlocked = true;
    state.selectedProvider = provider === "unreadable" ? null : provider;
    state.providerReadError = provider === "unreadable";
    state.savedGeminiKey = true; // An unrelated key must not repair the selection.
    render(<OneSetupHub />);
    const finish = await screen.findByRole("button", { name: "Continue" });
    await act(async () => {});
    expect(finish).toBeDisabled();
    expect(state.acknowledgeSetupExit).not.toHaveBeenCalled();
  });

  it("removes redundant progress and disables Finish until the current owner's saved choice arrives", async () => {
    const view = render(<OneSetupHub />);
    const finish = await screen.findByRole("button", { name: "Continue" });
    expect(finish).toBeDisabled();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText("Set up the rest later.")).toBeNull();
    expect(screen.queryByRole("button", { name: /Choose your AI/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Set up Agent One: Continue" })).toBeVisible();
    fireEvent.click(finish);
    expect(screen.queryByRole("dialog")).toBeNull();
    // Pending or rejected saves do not publish a successful cache write.
    act(() => state.listener?.({ type: "set", key: "bootstrap:owner" }));
    expect(finish).toBeDisabled();
    state.saved = true;
    act(() => state.listener?.({ type: "set", key: "bootstrap:other-owner" }));
    expect(finish).toBeDisabled();
    act(() => state.listener?.({ type: "set", key: "bootstrap:owner" }));
    await waitFor(() => expect(finish).toBeEnabled());
    expect(screen.getByRole("button", { name: "Agent home: Connected" })).toBeVisible();
    fireEvent.click(finish);
    fireEvent.click(await screen.findByRole("button", { name: "Finish setup" }));
    await screen.findByRole("dialog");
    view.unmount();
    expect(state.unsubscribe).toHaveBeenCalledOnce();
  });

  it("finishes with pending Contacts welcome and discloses default-on research without a choice", async () => {
    state.saved = true;
    state.unlocked = true;
    state.pendingContactsWelcome = true;
    render(<OneSetupHub />);

    // Research is disclosed, not asked: no checkbox and no preferences write.
    expect(screen.getByTestId("pwm-research-disclosure")).toHaveTextContent(
      /public information about you/,
    );
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Finish setup" }));

    await waitFor(() => expect(state.replace).toHaveBeenCalledWith("/one/welcome?return_to=%2F"));
    expect(state.acknowledgeSetupExit).toHaveBeenCalledOnce();
    expect(state.queueEntryWelcome).not.toHaveBeenCalled();
    expect(state.updatePreferences).not.toHaveBeenCalled();
    expect(state.completionOrder).toEqual(["setup-acknowledgement"]);
  });

  it("queues the first Chat greeting before setup acknowledgement settles", async () => {
    state.saved = true;
    state.unlocked = true;
    let releaseAcknowledgement: (() => void) | undefined;
    const acknowledgement = new Promise<void>((resolve) => {
      releaseAcknowledgement = resolve;
    });
    state.acknowledgeSetupExit.mockImplementation(() => {
      state.completionOrder.push("acknowledgement-started");
      return acknowledgement;
    });
    state.queueEntryWelcome.mockImplementation(() => {
      state.completionOrder.push("greeting-queued");
    });

    render(<OneSetupHub />);
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Finish setup" }));

    await waitFor(() => expect(state.queueEntryWelcome).toHaveBeenCalledWith("owner"));
    expect(state.completionOrder).toEqual([
      "acknowledgement-started",
      "greeting-queued",
    ]);
    expect(state.replace).not.toHaveBeenCalled();

    await act(async () => {
      releaseAcknowledgement?.();
      await acknowledgement;
    });
    await waitFor(() => expect(state.replace).toHaveBeenCalledWith("/"));
  });
});

beforeEach(() => publishValidatedAuthSessionPrincipal({ firebaseUid: state.user.uid, ownerId: state.user.uid, accountGeneration: 0 }));

describe("reset phone admission", () => {
  it("keeps the preserved bootstrap phone claim after reset clears local identity", async () => {
    state.cachedPhone = false;
    state.phoneHint = true;
    state.refreshPhone.mockResolvedValue(null);
    state.saved = true;
    render(<OneSetupHub />);
    await screen.findByRole("button", { name: "Verify your phone: Verified" });
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
    expect(state.refreshPhone).not.toHaveBeenCalled();
  });
  it("still requires verification for an explicitly unverified identity", async () => {
    state.cachedPhone = false;
    state.phoneHint = false;
    state.refreshPhone.mockResolvedValue({ phone_verified: false });
    state.saved = true;
    render(<OneSetupHub />);
    await screen.findByRole("button", { name: "Verify your phone: Required" });
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    expect(state.acknowledgeSetupExit).not.toHaveBeenCalled();
  });
  it("offers retry for unavailable identity instead of declaring it unverified", async () => {
    state.cachedPhone = false;
    state.refreshPhone.mockResolvedValue(null);
    state.saved = true;
    render(<OneSetupHub />);
    await screen.findByText("Unable to check phone verification. Please try again.");
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    state.refreshPhone.mockResolvedValue({ phone_verified: true });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("textbox", { name: "Bring the reply to One" });
    expect(screen.queryByText("Unable to check phone verification. Please try again.")).toBeNull();
  });
});

it("revalidates a stale verified identity before allowing setup completion", async () => {
  state.stalePhone = true;
  state.phoneHint = true;
  state.refreshPhone.mockResolvedValue({ phone_verified: false });
  state.saved = true;
  render(<OneSetupHub />);
  await screen.findByRole("button", { name: "Verify your phone: Required" });
  expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  expect(state.refreshPhone).toHaveBeenCalled();
});

it("does not let an older bootstrap hint override a fresh unverified identity", async () => {
  state.cachedPhoneVerified = false;
  state.phoneHint = true;
  state.saved = true;
  render(<OneSetupHub />);
  await screen.findByRole("button", { name: "Verify your phone: Required" });
  expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
});


describe("optional onboarding memory import", () => {
  async function openImport() {
    state.saved = true;
    state.unlocked = true;
    render(<OneSetupHub />);
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    return screen.findByRole("textbox", { name: "Bring the reply to One" });
  }
  it.each(["Finish setup", "Skip"])("%s with empty input completes without a memory write", async label => {
    await openImport();
    expect(state.acknowledgeSetupExit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() => expect(state.replace).toHaveBeenCalledWith("/"));
    expect(state.registerSnapshot).not.toHaveBeenCalled();
    expect(state.queueSnapshot).not.toHaveBeenCalled();
    expect(state.triggerMemory).not.toHaveBeenCalled();
  });
  it("Back returns to the checklist and discards the unsubmitted draft", async () => {
    fireEvent.change(await openImport(), { target: { value: "Unsubmitted personal detail" } });
    act(() => { expect(unwindBackLayer("/one/setup")).toBe(true); });
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(state.registerSnapshot).not.toHaveBeenCalled();
    expect(state.queueSnapshot).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("textbox")).toHaveValue("");
  });
  it("Skip discards an unsubmitted pasted draft", async () => {
    fireEvent.change(await openImport(), { target: { value: "I prefer concise answers." } });
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await waitFor(() => expect(state.replace).toHaveBeenCalledWith("/"));
    expect(state.registerSnapshot).not.toHaveBeenCalled();
    expect(state.queueSnapshot).not.toHaveBeenCalled();
  });
  it("hands off to Chat's background writer and navigates without awaiting inference", async () => {
    // A model that never answers must not hold onboarding open.
    state.triggerMemory.mockReturnValue(new Promise(() => {}));
    fireEvent.change(await openImport(), { target: { value: "I prefer concise answers." } });
    fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
    await waitFor(() => expect(state.replace).toHaveBeenCalledWith("/"));
    expect(state.registerSnapshot).toHaveBeenCalledWith({
      conversationId: "onboarding-memory-import",
      messages: [{ id: expect.any(String), conversationId: "onboarding-memory-import", role: "user", content: "I prefer concise answers." }],
    });
    expect(state.triggerMemory).not.toHaveBeenCalled();
    expect(state.isSnapshotCommitted).not.toHaveBeenCalled();
  });
  it("does not queue an import before setup succeeds, so Skip after failure discards it", async () => {
    state.acknowledgeSetupExit.mockRejectedValueOnce(new Error("Setup save unavailable"));
    fireEvent.change(await openImport(), { target: { value: "I prefer concise answers." } });
    fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
    await screen.findByText("Setup save unavailable");
    expect(state.queueSnapshot).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await waitFor(() => expect(state.replace).toHaveBeenCalledWith("/"));
    expect(state.queueSnapshot).not.toHaveBeenCalled();
  });
});

it("displays Hussh Confidential Sandbox copy on Dev cutover lane without Hussh Shared", async () => {
  vi.stubEnv("NEXT_PUBLIC_APP_ENV", "dev");
  try {
    state.hasCloudProject = false;
    state.saved = false;
    render(<OneSetupHub />);
    expect(
      await screen.findByText("Choose Hussh Confidential Sandbox or your own cloud."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Hussh Shared/i)).toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("auto-defaults oneRuntimeSetupChoice when Hussh Confidential Sandbox (ace) is auto-placed", async () => {
  state.hasCloudProject = true;
  state.saved = false;
  state.personalAgentStatus = {
    hostingMode: "hussh_pods",
    deploymentTarget: "ace",
    state: "active",
  };
  render(<OneSetupHub />);
  const finish = await screen.findByRole("button", { name: "Continue" });
  await waitFor(() => expect(finish).toBeEnabled());
  expect(screen.getByRole("button", { name: "Agent home: Connected" })).toBeVisible();
  fireEvent.click(finish);
  fireEvent.click(await screen.findByRole("button", { name: "Finish setup" }));
  await screen.findByRole("dialog");
});
