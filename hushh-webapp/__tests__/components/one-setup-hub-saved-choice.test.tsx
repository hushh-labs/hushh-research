import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OneSetupHub } from "@/components/onboarding/setup/one-setup-hub";
import {
  clearPostSetupStarterPrompts,
  clearValueFirstOnboardingDraft,
  ONBOARDING_RESUME_STORAGE_KEY,
  readPostSetupStarterPrompts,
} from "@/lib/onboarding/value-first-onboarding-state";

const state = vi.hoisted(() => ({
  phoneHint: null as boolean | null,
  contactsAvailable: false,
  startContacts: vi.fn(),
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
  user: { uid: "owner", displayName: "Kushal Trivedi" },
  unlocked: false,
  pendingContactsWelcome: false,
  completionOrder: [] as string[],
  listener: null as null | ((event: { type: string; key: string }) => void),
  unsubscribe: vi.fn(),
  replace: vi.fn(),
  push: vi.fn(),
  queueEntryWelcome: vi.fn(),
  updatePreferences: vi.fn(),
  acknowledgeSetupExit: vi.fn(),
  syncOneChatOnboarding: vi.fn(),
  saveOneName: vi.fn(),
  saveOwnerStyleSettings: vi.fn(),
  clearCoreMarkdown: vi.fn(),
  clearPkmContext: vi.fn(),
  selectHostedCloud: vi.fn(),
  emailStatus: "loading" as "loading" | "saving" | "failed",
  personalAgentStatus: {
    hostingMode: "unplaced",
    state: "none",
    deploymentTarget: null as string | null,
  } as Record<string, unknown>,
}));

vi.mock("@/components/account/use-marketing-preference", () => ({
  useMarketingPreference: () => ({
    value:
      state.emailStatus === "saving"
        ? { enabled: false, frequency: "weekly" }
        : null,
    enabledDraft: false,
    frequencyDraft: "weekly",
    loading: state.emailStatus === "loading",
    busy: state.emailStatus === "saving",
    error: state.emailStatus === "failed" ? "Unavailable" : null,
    saved: false,
    save: vi.fn(),
    edit: vi.fn(),
    refresh: vi.fn(),
  }),
}));

vi.mock("@/lib/services/initial-contacts-onboarding-service", () => {
  const none = { ownerId: null, status: "idle", source: "none" };
  const found = { ownerId: "owner", status: "deferred", source: "google" };
  const read = () => (state.contactsAvailable ? found : none);
  return {
    InitialContactsOnboardingService: {
      subscribe: () => () => undefined,
      getSnapshot: read,
      getServerSnapshot: read,
      wasDismissed: () => false,
      startSource: state.startContacts,
    },
  };
});
vi.mock("@/lib/services/finance-profile-service", () => ({
  resolveKaiOnboardingCompletion: () => false,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({
    replace: state.replace,
    push: state.push,
    prefetch: vi.fn(),
  }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/firebase/auth-context", () => ({
  useAuth: () => ({ user: state.user, userId: state.user.uid }),
}));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    isVaultUnlocked: state.unlocked,
    vaultKey: "vault-key",
    vaultOwnerToken: "vault-token",
    getVaultOwnerToken: () => "vault-token",
  }),
}));
vi.mock("@/components/vault/vault-unlock-dialog", () => ({
  VaultUnlockDialog: ({ open }: { open: boolean }) =>
    open ? <div role="dialog">Create your vault</div> : null,
}));
vi.mock("@/lib/services/cache-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/services/cache-service")>()),
  CACHE_KEYS: { PRE_VAULT_BOOTSTRAP: (id: string) => `bootstrap:${id}` },
  CacheService: {
    getInstance: () => ({
      subscribe: (listener: typeof state.listener) => {
        state.listener = listener;
        return state.unsubscribe;
      },
    }),
  },
}));
vi.mock("@/lib/services/pre-vault-user-state-service", () => ({
  PreVaultUserStateService: {
    getCachedBootstrapState: () => ({
      phoneVerified: state.phoneHint,
      saved: state.saved,
      oneRuntimeSetupChoice: state.choice,
      initialContactsWelcomeAcknowledged: !state.pendingContactsWelcome,
    }),
    bootstrapState: async () => ({
      phoneVerified: state.phoneHint,
      saved: state.saved,
      oneRuntimeSetupChoice: state.choice,
      initialContactsWelcomeAcknowledged: !state.pendingContactsWelcome,
    }),
    hasOneCloudProject: () => state.hasCloudProject,
    hasOneRuntimeChoice: (value: { saved: boolean }) => value.saved,
    markOneRuntimeChoice: async () => {
      state.saved = true;
      state.choice = "hushh_managed_vertex";
      return {
        phoneVerified: state.phoneHint,
        saved: state.saved,
        oneRuntimeSetupChoice: state.choice,
        initialContactsWelcomeAcknowledged: !state.pendingContactsWelcome,
      };
    },
    syncOneChatOnboarding: state.syncOneChatOnboarding,
  },
}));
vi.mock("@/lib/services/account-identity-service", () => ({
  AccountIdentityService: {
    peekCachedIdentity: () =>
      state.cachedPhone
        ? {
            data: { phone_verified: state.cachedPhoneVerified },
            isStale: state.stalePhone,
          }
        : null,
    refreshCurrentUserIdentity: state.refreshPhone,
    hasVerifiedPhone: (identity: { phone_verified?: boolean } | null) =>
      identity?.phone_verified === true,
  },
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    getByocSetupStatus: async () => ({ status: "idle" }),
    getPersonalAgentStatus: async () => state.personalAgentStatus,
    selectHostedCloud: state.selectHostedCloud,
  },
}));
vi.mock("@/lib/onboarding/use-capability-setup-states", () => ({
  useCapabilitySetupStates: () => ({
    byId: {},
    isLoading: false,
    isEnriching: false,
  }),
}));
vi.mock("@/lib/agent/chat-memory-owner", () => ({
  ownerChatMemory: () => ({
    queueSnapshot: state.queueSnapshot,
    registerSnapshot: state.registerSnapshot,
    trigger: state.triggerMemory,
    isSnapshotCommitted: state.isSnapshotCommitted,
  }),
}));
vi.mock("@/lib/services/one-setup-exit-service", () => ({
  acknowledgeOneSetupExit: state.acknowledgeSetupExit,
}));
vi.mock("@/lib/services/pre-vault-sensitive-draft-service", () => ({
  PreVaultSensitiveDraftService: {
    finalizeForVault: vi.fn().mockResolvedValue(undefined),
    hasFinanceIntent: () => false,
    hasGeminiRuntime: () => state.stagedGeminiKey,
  },
}));
vi.mock("@/lib/services/personal-knowledge-model-service", () => ({
  GEMINI_RUNTIME_CREDENTIAL_REF: "gemini-key",
  OPENAI_RUNTIME_CREDENTIAL_REF: "openai-key",
  PersonalKnowledgeModelService: {
    loadRuntimeSecret: async ({ credentialRef }: { credentialRef: string }) => {
      if (credentialRef.endsWith("selected_provider")) {
        if (state.providerReadError) throw new Error("selected provider unavailable");
        return state.selectedProvider;
      }
      if (credentialRef === "gemini-key") {
        return state.savedGeminiKey ? "saved-gemini-key" : null;
      }
      return state.savedProviderKey ? "saved-provider-key" : null;
    },
  },
}));
vi.mock("@/lib/services/finance-setup-draft-service", () => ({
  FinanceSetupDraftService: {
    finalizeForVault: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock("@/lib/services/post-unlock-sync-service", () => ({
  PostUnlockSyncService: { run: vi.fn().mockResolvedValue(undefined) },
}));
vi.mock("@/lib/services/world-model-research-service", () => ({
  WorldModelResearchService: { updatePreferences: state.updatePreferences },
}));
vi.mock("@/lib/connections/gemini-runtime-configuration", () => ({
  notifyGeminiRuntimeConfigurationChanged: vi.fn(),
}));
vi.mock("@/lib/agent/one-conversation-session", () => ({
  useOneConversationSession: () => state.queueEntryWelcome,
}));
vi.mock("@/lib/finance/actions/voice-surface-metadata", () => ({
  usePublishVoiceSurfaceMetadata: vi.fn(),
}));
vi.mock("@/lib/agent/local-onboarding-actions", () => ({
  useLocalOnboardingActionHandler: vi.fn(),
}));
vi.mock("@/lib/agent/one-name-preference-writer", () => ({
  saveOneName: state.saveOneName,
}));
vi.mock("@/lib/agent/owner-style-settings-writer", () => ({
  saveOwnerStyleSettings: state.saveOwnerStyleSettings,
}));
vi.mock("@/lib/pkm/agent-core-markdown-files", () => ({
  clearCoreAgentMarkdownCache: state.clearCoreMarkdown,
}));
vi.mock("@/lib/agent/agent-pkm-memory", () => ({
  clearAgentPkmContext: state.clearPkmContext,
}));

async function advanceToStep3() {
  await screen.findByText("Name your agent");
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await screen.findByText("What I can help with");
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await screen.findByText("Conversation style");
  return screen.getByTestId("one-setup-master-ack");
}

beforeEach(() => {
  clearValueFirstOnboardingDraft("owner");
  clearPostSetupStarterPrompts("owner");
  publishValidatedAuthSessionPrincipal({
    firebaseUid: state.user.uid,
    ownerId: state.user.uid,
    accountGeneration: 0,
  });
  state.phoneHint = null;
  state.contactsAvailable = false;
  state.startContacts.mockReset();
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
  state.personalAgentStatus = {
    hostingMode: "unplaced",
    state: "none",
    deploymentTarget: null,
  };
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
  state.push.mockClear();
  state.queueEntryWelcome.mockReset();
  state.syncOneChatOnboarding.mockReset().mockResolvedValue({});
  state.saveOneName.mockReset().mockResolvedValue(true);
  state.saveOwnerStyleSettings.mockReset().mockResolvedValue(true);
  state.clearCoreMarkdown.mockReset();
  state.clearPkmContext.mockReset();
  state.selectHostedCloud.mockReset().mockImplementation(async () => {
    state.hasCloudProject = true;
    return { status: "selected" };
  });
  state.updatePreferences.mockReset().mockImplementation(async () => {
    state.completionOrder.push("pwm-preferences");
  });
  state.acknowledgeSetupExit.mockReset().mockImplementation(async () => {
    state.completionOrder.push("setup-acknowledgement");
  });
});

describe("Value-first conversational A2UI onboarding", () => {
  it("renders Step 1 immediately at 0ms with zero AI/hosting interrogation", async () => {
    state.hasCloudProject = false;
    render(<OneSetupHub />);

    expect(screen.getByText("Name your agent")).toBeInTheDocument();
    expect(screen.queryByText(/Choose your AI/i)).toBeNull();
    expect(screen.queryByText(/Choose where Agent One works/i)).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();

    expect(screen.queryByText(/hosting/i)).toBeNull();
    expect(screen.queryByText("Import memory")).toBeNull();
  });

  it("keeps the quiet links below the last step only", async () => {
    state.saved = true;
    render(<OneSetupHub />);
    const finish = await advanceToStep3();

    const hosting = screen.getByTestId("one-setup-hosting-settings-link");
    expect(hosting).toHaveAttribute("href", "/one/setup/cloud");
    expect(hosting).toHaveTextContent("Hosting settings");
    for (const link of [
      hosting,
      screen.getByTestId("one-setup-import-memory-link"),
    ]) {
      expect(
        finish.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
  });

  it("offers only apps it can really connect, and opens the one you tap", async () => {
    render(<OneSetupHub />);
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await screen.findByText("What I can help with");

    expect(screen.queryByText("Drive")).toBeNull();
    for (const app of ["Mail", "Calendar", "Finance"]) {
      expect(screen.getByText(app)).toBeInTheDocument();
    }
    // Contacts has nothing to connect to for this account, so it is not offered.
    expect(screen.queryByText("Contacts")).toBeNull();
    const connect = document.querySelector<HTMLElement>(
      '[data-a2ui-intent="onboarding.connect:gmail"]',
    )!;
    expect(connect).toHaveTextContent("Connect");
    fireEvent.click(connect);
    expect(state.push).toHaveBeenCalledWith("/one/setup/gmail");
  });

  it("keeps the chosen style when Import memory is opened before finishing", async () => {
    state.saved = true;
    state.unlocked = true;
    render(<OneSetupHub />);
    await advanceToStep3();
    fireEvent.click(screen.getByLabelText("Direct and concise"));
    fireEvent.click(screen.getByTestId("one-setup-import-memory-link"));
    await screen.findByRole("textbox", { name: "Bring the reply to One" });
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await waitFor(() =>
      expect(state.saveOwnerStyleSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          settings: expect.objectContaining({ tone: "direct", length: "short" }),
        }),
      ),
    );
  });

  it("opens on the step the person left when sign-in reloaded the page", async () => {
    window.sessionStorage.setItem(
      ONBOARDING_RESUME_STORAGE_KEY,
      JSON.stringify({
        ownerId: "owner",
        agentName: "Jarvis",
        step: "connectors",
        expiresAt: Date.now() + 60_000,
      }),
    );
    render(<OneSetupHub />);

    // No wait: the first frame is already the right step.
    expect(screen.getByText("What I can help with")).toBeInTheDocument();
    expect(screen.getByText(/You can call me Jarvis/i)).toBeInTheDocument();
    expect(screen.queryByText("Name your agent")).toBeNull();
  });

  it("persists custom agent name, custom style note, curated starter prompts, and marks chat onboarding complete", async () => {
    state.saved = true;
    state.unlocked = true;
    state.contactsAvailable = true;
    render(<OneSetupHub />);

    // Step 1: Custom agent name
    fireEvent.change(screen.getByPlaceholderText("e.g. Jarvis"), {
      target: { value: "Jarvis" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    // Step 2: connect Contacts
    await screen.findByText("What I can help with");
    expect(screen.getByText(/You can call me Jarvis/i)).toBeInTheDocument();
    fireEvent.click(
      document.querySelector('[data-a2ui-intent="onboarding.connect:contacts"]')!,
    );
    expect(state.startContacts).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    // Step 3: Custom style note, then finish in the same step
    await screen.findByText("Conversation style");
    fireEvent.click(screen.getByLabelText("Custom style"));
    fireEvent.change(
      screen.getByPlaceholderText(/Lead with a one-line answer/i),
      { target: { value: "Always lead with 2 crisp bullets." } },
    );
    const finish = screen.getByTestId("one-setup-master-ack");
    await waitFor(() => expect(finish).toBeEnabled());
    fireEvent.click(finish);

    await waitFor(() =>
      expect(state.acknowledgeSetupExit).toHaveBeenCalledOnce(),
    );
    expect(state.saveOneName).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "owner",
        name: "Jarvis",
      }),
    );
    expect(state.saveOwnerStyleSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "owner",
        settings: expect.objectContaining({
          owner_style_note: "Always lead with 2 crisp bullets.",
          avoid_em_dashes: true,
        }),
      }),
    );
    expect(state.clearCoreMarkdown).toHaveBeenCalledWith("owner");
    expect(state.syncOneChatOnboarding).toHaveBeenCalledWith(
      "owner",
      expect.objectContaining({
        status: "completed",
        answered: ["name", "tone"],
      }),
    );
    expect(readPostSetupStarterPrompts("owner")).toEqual([
      "Who has access to my information right now?",
      "What's on my calendar this week?",
      "Which emails need a reply?",
    ]);
    expect(
      window.sessionStorage.getItem(ONBOARDING_RESUME_STORAGE_KEY),
    ).toBeNull();
    // Contacts still has its own welcome to show after setup.
    expect(state.replace).toHaveBeenCalledWith("/one/welcome?return_to=%2F");
  });

  it("silently provisions Private Sandbox + managed Gemini Helium without interrupting the user", async () => {
    state.hasCloudProject = false;
    state.saved = false;
    render(<OneSetupHub />);

    const finish = await advanceToStep3();
    await waitFor(() => expect(state.selectHostedCloud).toHaveBeenCalledOnce());
    await waitFor(() => expect(finish).toBeEnabled());
    fireEvent.click(finish);
    await screen.findByRole("dialog");
  });
});

describe("Setup saved AI choice & security invariants", () => {
  it.each(["loading", "saving", "failed"] as const)(
    "finishes independently of optional email state: %s",
    async (status) => {
      state.saved = true;
      state.unlocked = true;
      state.emailStatus = status;
      render(<OneSetupHub />);
      const finish = await advanceToStep3();
      await waitFor(() => expect(finish).toBeEnabled());
      fireEvent.click(finish);
      await waitFor(() =>
        expect(state.acknowledgeSetupExit).toHaveBeenCalledOnce(),
      );
      expect(state.replace).toHaveBeenCalledWith("/");
    },
  );

  it("requires a BYOK key again after a reload loses its process-memory draft", async () => {
    state.saved = true;
    state.choice = "byok_pending_vault";
    const view = render(<OneSetupHub />);
    const finish = await advanceToStep3();
    expect(finish).toBeDisabled();
    expect(screen.getByText("Finish your AI key")).toBeVisible();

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

  it.each([null, "gemini", "openai"])(
    "accepts a BYOK choice backed by its selected encrypted key (%s)",
    async (provider) => {
      state.saved = true;
      state.choice = "byok_pending_vault";
      state.unlocked = true;
      state.selectedProvider = provider;
      state.savedGeminiKey = provider === null || provider === "gemini";
      state.savedProviderKey = provider === "openai";
      render(<OneSetupHub />);

      const finish = await advanceToStep3();
      await waitFor(() => expect(finish).toBeEnabled());
      fireEvent.click(finish);
      await waitFor(() =>
        expect(state.acknowledgeSetupExit).toHaveBeenCalledOnce(),
      );
      expect(state.replace).toHaveBeenCalledWith("/");
    },
  );

  it.each([
    "openai",
    "azure_openai",
    "unknown_provider",
    "INVALID!",
    "",
    "unreadable",
  ])(
    "refuses a selected provider without its usable stored key (%s)",
    async (provider) => {
      state.saved = true;
      state.choice = "byok_pending_vault";
      state.unlocked = true;
      state.selectedProvider = provider === "unreadable" ? null : provider;
      state.providerReadError = provider === "unreadable";
      state.savedGeminiKey = true;
      render(<OneSetupHub />);
      const finish = await advanceToStep3();
      await act(async () => {});
      expect(finish).toBeDisabled();
      expect(state.acknowledgeSetupExit).not.toHaveBeenCalled();
    },
  );

  it("finishes with pending Contacts welcome and discloses default-on research without a choice", async () => {
    state.saved = true;
    state.unlocked = true;
    state.pendingContactsWelcome = true;
    render(<OneSetupHub />);

    const finish = await advanceToStep3();
    // Readable while the section is still closed, and above the final action.
    const notice = screen.getByText(/looks up public information about you/);
    expect(
      notice.compareDocumentPosition(finish) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.click(finish);

    await waitFor(() =>
      expect(state.replace).toHaveBeenCalledWith("/one/welcome?return_to=%2F"),
    );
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
    const finish = await advanceToStep3();
    fireEvent.click(finish);

    await waitFor(() =>
      expect(state.queueEntryWelcome).toHaveBeenCalledWith("owner"),
    );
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

describe("reset phone admission", () => {
  it("keeps the preserved bootstrap phone claim after reset clears local identity", async () => {
    state.cachedPhone = false;
    state.phoneHint = true;
    state.refreshPhone.mockResolvedValue(null);
    state.saved = true;
    render(<OneSetupHub />);
    const finish = await advanceToStep3();
    expect(finish).toBeEnabled();
    expect(state.refreshPhone).not.toHaveBeenCalled();
  });

  it("still requires verification for an explicitly unverified identity", async () => {
    state.cachedPhone = false;
    state.phoneHint = false;
    state.refreshPhone.mockResolvedValue({ phone_verified: false });
    state.saved = true;
    render(<OneSetupHub />);
    const finish = await advanceToStep3();
    expect(screen.getByText("Verify your phone")).toBeVisible();
    expect(finish).toBeDisabled();
    expect(state.acknowledgeSetupExit).not.toHaveBeenCalled();
  });

  it("offers retry for unavailable identity instead of declaring it unverified", async () => {
    state.cachedPhone = false;
    state.refreshPhone.mockResolvedValue(null);
    state.saved = true;
    state.unlocked = true;
    render(<OneSetupHub />);
    await screen.findByText(
      "Unable to check phone verification. Please try again.",
    );
    const finish = await advanceToStep3();
    expect(finish).toBeDisabled();
    state.refreshPhone.mockResolvedValue({ phone_verified: true });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(state.replace).toHaveBeenCalledWith("/"));
    expect(
      screen.queryByText(
        "Unable to check phone verification. Please try again.",
      ),
    ).toBeNull();
  });

  it("revalidates a stale verified identity before allowing setup completion", async () => {
    state.stalePhone = true;
    state.phoneHint = true;
    state.refreshPhone.mockResolvedValue({ phone_verified: false });
    state.saved = true;
    render(<OneSetupHub />);
    const finish = await advanceToStep3();
    expect(screen.getByText("Verify your phone")).toBeVisible();
    expect(finish).toBeDisabled();
    expect(state.refreshPhone).toHaveBeenCalled();
  });

  it("does not let an older bootstrap hint override a fresh unverified identity", async () => {
    state.cachedPhoneVerified = false;
    state.phoneHint = true;
    state.saved = true;
    render(<OneSetupHub />);
    const finish = await advanceToStep3();
    expect(screen.getByText("Verify your phone")).toBeVisible();
    expect(finish).toBeDisabled();
  });
});

describe("optional onboarding memory import", () => {
  async function openImport() {
    state.saved = true;
    state.unlocked = true;
    render(<OneSetupHub />);
    await advanceToStep3();
    fireEvent.click(screen.getByTestId("one-setup-import-memory-link"));
    return screen.findByRole("textbox", { name: "Bring the reply to One" });
  }

  it.each(["Finish setup", "Skip"])(
    "%s with empty input completes without a memory write",
    async (label) => {
      await openImport();
      expect(state.acknowledgeSetupExit).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: label }));
      await waitFor(() => expect(state.replace).toHaveBeenCalledWith("/"));
      expect(state.registerSnapshot).not.toHaveBeenCalled();
      expect(state.queueSnapshot).not.toHaveBeenCalled();
      expect(state.triggerMemory).not.toHaveBeenCalled();
    },
  );

  it("Back returns to Step 3 and discards the unsubmitted draft", async () => {
    fireEvent.change(await openImport(), {
      target: { value: "Unsubmitted personal detail" },
    });
    act(() => {
      expect(unwindBackLayer("/one/setup")).toBe(true);
    });
    const reply = { name: "Bring the reply to One" };
    expect(screen.queryByRole("textbox", reply)).toBeNull();
    expect(state.registerSnapshot).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("one-setup-import-memory-link"));
    expect(await screen.findByRole("textbox", reply)).toHaveValue("");
  });

  it("hands off to Chat's background writer and navigates without awaiting inference", async () => {
    state.triggerMemory.mockReturnValue(new Promise(() => {}));
    fireEvent.change(await openImport(), {
      target: { value: "I prefer concise answers." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
    await waitFor(() => expect(state.replace).toHaveBeenCalledWith("/"));
    expect(state.registerSnapshot).toHaveBeenCalledWith({
      conversationId: "onboarding-memory-import",
      messages: [
        {
          id: expect.any(String),
          conversationId: "onboarding-memory-import",
          role: "user",
          content: "I prefer concise answers.",
        },
      ],
    });
    expect(state.triggerMemory).not.toHaveBeenCalled();
  });

  it("does not queue an import before setup succeeds, so Skip after failure discards it", async () => {
    state.acknowledgeSetupExit.mockRejectedValueOnce(
      new Error("Setup save unavailable"),
    );
    fireEvent.change(await openImport(), {
      target: { value: "I prefer concise answers." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
    await screen.findByText("Setup save unavailable");
    expect(state.queueSnapshot).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await waitFor(() => expect(state.replace).toHaveBeenCalledWith("/"));
    expect(state.queueSnapshot).not.toHaveBeenCalled();
  });
});

it("auto-defaults oneRuntimeSetupChoice when Hussh Private Sandbox (ace) is auto-placed", async () => {
  state.hasCloudProject = true;
  state.saved = false;
  state.personalAgentStatus = {
    hostingMode: "hussh_pods",
    deploymentTarget: "ace",
    state: "active",
  };
  render(<OneSetupHub />);
  const finish = await advanceToStep3();
  await waitFor(() => expect(finish).toBeEnabled());
  fireEvent.click(finish);
  await screen.findByRole("dialog");
});
