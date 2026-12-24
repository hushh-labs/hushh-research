import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  publishValidatedAuthSessionOwner,
  publishValidatedAuthSessionPrincipal,
} from "@/lib/auth/session-owner";
import { VaultContext } from "@/lib/vault/vault-context";
import { PreVaultSensitiveDraftService } from "@/lib/services/pre-vault-sensitive-draft-service";
import { OpenAiKeyCard } from "@/components/connections/openai-key-card";
import { ByocCloudSetupPage } from "@/components/connections/byoc-cloud-setup-page";

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  setTheme: vi.fn(),
  getPersonalAgentStatus: vi.fn(),
  getByocSetupStatus: vi.fn(),
  markOneRuntimeChoice: vi.fn(),
  finalizeForVault: vi.fn(),
  postUnlockRun: vi.fn(),
  financeFinalize: vi.fn(),
  acknowledgeExit: vi.fn(),
  queueWelcome: vi.fn(),
  sendAiSelectionToAgent: vi.fn(),
  loadAgentAiState: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("next-themes", () => ({
  useTheme: () => ({
    theme: "system",
    resolvedTheme: "light",
    setTheme: mocks.setTheme,
  }),
}));

vi.mock("@/lib/firebase/auth-context", () => ({
  useAuth: () => ({
    user: { uid: "first-run-owner", email: "owner@hussh.si" },
    loading: false,
  }),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mocks.replace, push: vi.fn() }),
  usePathname: () => "/one/setup/cloud",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/lib/utils/browser-navigation", async (original) => ({
  ...(await original<object>()),
  requestInternalAppNavigation: () => false,
}));

vi.mock("@/lib/finance/actions/voice-surface-metadata", () => ({
  usePublishVoiceSurfaceMetadata: () => undefined,
}));

vi.mock("@hushh/morphy/ui/morphy", async (original) => ({
  ...(await original<object>()),
  morphyToast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    promise: vi.fn(),
  },
}));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    getPersonalAgentStatus: (...args: unknown[]) =>
      mocks.getPersonalAgentStatus(...args),
    getByocSetupStatus: (...args: unknown[]) =>
      mocks.getByocSetupStatus(...args),
    suggestByocProject: vi.fn().mockResolvedValue(null),
    selectHostedCloud: vi.fn(),
    beginByocAuthorize: vi.fn(),
    adoptPooledSandbox: vi.fn(),
    reconnectOwnerPod: vi.fn(),
  },
}));

vi.mock("@/lib/services/pre-vault-user-state-service", () => ({
  PreVaultUserStateService: {
    getCachedBootstrapState: () => ({
      setupCompleted: false,
      oneRuntimeSetupChoice: null,
    }),
    bootstrapState: vi.fn().mockResolvedValue({
      setupCompleted: false,
      oneRuntimeSetupChoice: "hushh_managed_vertex",
    }),
    hasOneCloudProject: () => false,
    hasOneRuntimeChoice: () => false,
    markOneRuntimeChoice: (...args: unknown[]) =>
      mocks.markOneRuntimeChoice(...args),
  },
}));

vi.mock("@/lib/services/post-unlock-sync-service", () => ({
  PostUnlockSyncService: {
    run: (...args: unknown[]) => mocks.postUnlockRun(...args),
  },
}));

vi.mock("@/lib/services/finance-setup-draft-service", () => ({
  FinanceSetupDraftService: {
    finalizeForVault: (...args: unknown[]) => mocks.financeFinalize(...args),
  },
}));

vi.mock("@/lib/services/one-setup-exit-service", () => ({
  acknowledgeOneSetupExit: (...args: unknown[]) =>
    mocks.acknowledgeExit(...args),
}));

vi.mock("@/lib/agent/one-conversation-session", () => ({
  useOneConversationSession: (
    selector: (s: { queueEntryWelcome: typeof mocks.queueWelcome }) => unknown,
  ) => selector({ queueEntryWelcome: mocks.queueWelcome }),
}));

vi.mock("@/components/connections/gemini-runtime-configuration-page", () => ({
  GeminiRuntimeConfigurationPage: ({
    onSetupReadyChange,
  }: {
    onSetupReadyChange?: (ready: boolean) => void;
  }) => (
    <section aria-label="AI access" data-testid="mock-step-2-ai">
      <button type="button" onClick={() => onSetupReadyChange?.(true)}>
        Confirm Built-in AI
      </button>
    </section>
  ),
}));

vi.mock("@/components/vault/vault-flow", () => ({
  VaultFlow: ({ onSuccess }: { onSuccess: () => void }) => (
    <div data-testid="mock-inline-vault-flow">
      <button type="button" onClick={onSuccess}>
        Complete Vault Creation
      </button>
    </div>
  ),
}));

vi.mock("@/lib/one/ai-selection-agent", async (original) => ({
  ...(await original<typeof import("@/lib/one/ai-selection-agent")>()),
  loadAgentAiState: (...args: unknown[]) => mocks.loadAgentAiState(...args),
  sendAiSelectionToAgent: (...args: unknown[]) =>
    mocks.sendAiSelectionToAgent(...args),
}));

describe("4-step pre-chat setup funnel & pre-vault Claude/OpenAI key staging", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "dev");
    PreVaultSensitiveDraftService.clearForUser("first-run-owner");
    publishValidatedAuthSessionOwner(null);
    publishValidatedAuthSessionPrincipal({
      firebaseUid: "first-run-owner",
      ownerId: "first-run-owner",
      accountGeneration: 0,
    });
    mocks.getPersonalAgentStatus.mockResolvedValue({
      featureEnabled: true,
      hostingMode: "hussh_pods",
      deploymentTarget: "ace",
      state: "active",
    });
    mocks.getByocSetupStatus.mockResolvedValue({ status: "none" });
    mocks.markOneRuntimeChoice.mockResolvedValue({
      oneRuntimeSetupChoice: "hushh_managed_vertex",
    });
    mocks.postUnlockRun.mockResolvedValue({ onboardingSynced: true });
    mocks.financeFinalize.mockResolvedValue(undefined);
    mocks.acknowledgeExit.mockResolvedValue(undefined);
    mocks.loadAgentAiState.mockResolvedValue({
      readiness: { kind: "ready" },
      selection: null,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    publishValidatedAuthSessionOwner(null);
  });

  it("walks Steps 1 -> 2 -> 3 (sample request) -> 4 (inline Vault lock) and finalizes to Chat", async () => {
    const vaultState = {
      vaultKey: null as string | null,
      vaultOwnerToken: null as string | null,
      isVaultUnlocked: false,
    };

    const renderWithVault = () => (
      <VaultContext.Provider
        value={
          {
            vaultKey: vaultState.vaultKey,
            vaultOwnerToken: vaultState.vaultOwnerToken,
            vaultOwnerTokenExpiresAt: null,
            isVaultUnlocked: vaultState.isVaultUnlocked,
            unlockVault: vi.fn(),
            lockVault: vi.fn(),
            getVaultKey: () => vaultState.vaultKey,
            getVaultOwnerToken: () => vaultState.vaultOwnerToken,
          } as never
        }
      >
        <ByocCloudSetupPage />
      </VaultContext.Provider>
    );

    const view = render(renderWithVault());

    // STEP 1: Experience strip + Hosting choice (AI access is NOT stacked on Step 1)
    expect(await screen.findByTestId("setup-experience-strip")).toBeVisible();
    expect(screen.getByTestId("first-run-setup-step-label")).toHaveTextContent(
      "Step 1 of 4",
    );
    const themeRadios = screen.getByTestId("setup-theme-segmented");
    const radioButtons = themeRadios.querySelectorAll('[role="radio"]');
    expect(radioButtons).toHaveLength(3);
    expect(radioButtons[0]).toHaveTextContent("Light");
    expect(radioButtons[1]).toHaveTextContent("System");
    expect(radioButtons[2]).toHaveTextContent("Dark");
    expect(screen.queryByTestId("mock-step-2-ai")).toBeNull();

    const step1Continue = await screen.findByTestId("first-run-step-1-continue");
    fireEvent.click(step1Continue);

    // STEP 2: Dedicated Choose your AI screen
    expect(screen.getByTestId("first-run-setup-step-label")).toHaveTextContent(
      "Step 2 of 4",
    );
    expect(screen.getByText("Choose your AI")).toBeVisible();
    expect(screen.getByTestId("mock-step-2-ai")).toBeVisible();

    // Back button returns cleanly to Step 1, then Continue returns to Step 2
    fireEvent.click(screen.getByTestId("first-run-setup-back"));
    expect(screen.getByTestId("first-run-setup-step-label")).toHaveTextContent(
      "Step 1 of 4",
    );
    fireEvent.click(screen.getByTestId("first-run-step-1-continue"));
    expect(screen.getByTestId("first-run-setup-step-label")).toHaveTextContent(
      "Step 2 of 4",
    );

    fireEvent.click(screen.getByRole("button", { name: "Confirm Built-in AI" }));
    fireEvent.click(screen.getByTestId("first-run-step-2-continue"));

    // STEP 3: sample request
    expect(
      await screen.findByText("Your information, your call"),
    ).toBeVisible();
    expect(screen.getByTestId("first-run-setup-step-label")).toHaveTextContent(
      "Step 3 of 4",
    );
    const knockCard = screen.getByTestId("pchp-live-knock-card");
    expect(knockCard).toHaveTextContent("Example request");
    expect(knockCard).toHaveTextContent("Grand Hotel Check-in");
    expect(knockCard).toHaveTextContent("Room preference");
    expect(knockCard).toHaveTextContent("Dietary allergies");

    // Approve -> Stop sharing -> Start over -> Decline
    fireEvent.click(screen.getByTestId("pchp-preview-approve"));
    expect(screen.getByTestId("pchp-preview-receipt")).toHaveTextContent(
      "The hotel can see both details.",
    );
    fireEvent.click(screen.getByTestId("pchp-preview-receipt"));
    expect(screen.getByTestId("pchp-preview-revoked")).toHaveTextContent(
      "Sharing stopped right away.",
    );
    fireEvent.click(screen.getByTestId("pchp-preview-reset"));
    fireEvent.click(screen.getByTestId("pchp-preview-decline"));
    expect(screen.getByTestId("pchp-preview-declined")).toHaveTextContent(
      "Declined. Nothing was shared.",
    );

    fireEvent.click(screen.getByTestId("first-run-step-3-create-vault"));

    // STEP 4: Inline Create your vault (VaultFlow) -> finalization
    expect(screen.getByTestId("first-run-setup-step-label")).toHaveTextContent(
      "Step 4 of 4",
    );
    expect(screen.getByTestId("mock-inline-vault-flow")).toBeVisible();

    vaultState.vaultKey = "created-vault-key";
    vaultState.vaultOwnerToken = "created-owner-token";
    vaultState.isVaultUnlocked = true;
    fireEvent.click(
      screen.getByRole("button", { name: "Complete Vault Creation" }),
    );
    view.rerender(renderWithVault());

    await waitFor(() => {
      expect(mocks.postUnlockRun).toHaveBeenCalledWith({
        userId: "first-run-owner",
        vaultKey: "created-vault-key",
        vaultOwnerToken: "created-owner-token",
      });
    });
    await waitFor(() => {
      expect(mocks.replace).toHaveBeenCalledWith("/");
    });
  });

  // UAT-04 (fresh start, 14 to 18 Dec): a new person met sandbox, protocol
  // and key-custody jargon, plus an "existing setup" line, and the primary
  // action sat under the bottom talk bar on a 390px phone.
  it("speaks plainly on every first-run step and pins each primary action (UAT-04)", async () => {
    // The tier keeps its documented name (Private Sandbox); its description,
    // the steps and the example card carry no other jargon.
    const JARGON = /lockdown|pchp|knock|subscribes|signed receipt|zero trace|api key|existing setup|end-to-end|hussh pods|isolated container|in your sandbox|not even hussh/i;
    const expectPlain = (step: string) => {
      const text = document.body.textContent ?? "";
      expect(text, step).not.toMatch(JARGON);
      expect(text, step).not.toMatch(/[\u2013\u2014]/);
      expect(text, step).not.toMatch(/\bhussh\b/);
    };
    const expectPinned = (testId: string) => {
      const wrapper = screen.getByTestId(testId).closest("[data-setup-footer-placement]");
      expect(wrapper, testId).toHaveAttribute("data-setup-footer-placement", "pinned");
      expect(wrapper?.className, testId).toContain("sticky");
      expect(wrapper?.className, testId).toContain("bottom-[var(--app-sticky-bottom-offset,0px)]");
    };

    render(
      <VaultContext.Provider
        value={
          {
            vaultKey: null,
            vaultOwnerToken: null,
            vaultOwnerTokenExpiresAt: null,
            isVaultUnlocked: false,
            unlockVault: vi.fn(),
            lockVault: vi.fn(),
            getVaultKey: () => null,
            getVaultOwnerToken: () => null,
          } as never
        }
      >
        <ByocCloudSetupPage />
      </VaultContext.Provider>,
    );

    const step1Continue = await screen.findByTestId("first-run-step-1-continue");
    expect(screen.getByText("Choose where Agent One works for you.")).toBeVisible();
    expect(screen.getByRole("radio", { name: /Hussh Private Sandbox/ })).toBeInTheDocument();
    expect(screen.getByTestId("cloud-tier-hosted")).toHaveTextContent(
      "Nothing to set up. Agent One gets its own private space. It is encrypted when stored, and access is limited and audited. Hussh runs it for you.",
    );
    expectPlain("step 1");
    expectPinned("first-run-step-1-continue");

    fireEvent.click(step1Continue);
    expect(
      screen.getByText("Built-in AI works right away. You can also use your own AI key."),
    ).toBeVisible();
    expectPlain("step 2");
    expectPinned("first-run-step-2-continue");

    fireEvent.click(screen.getByRole("button", { name: "Confirm Built-in AI" }));
    fireEvent.click(screen.getByTestId("first-run-step-2-continue"));
    expect(await screen.findByText("Your information, your call")).toBeVisible();
    expect(
      screen.getByText(
        "Google or Apple signs you in. Your Vault key is a second lock on your vault, and only you hold it. Hussh sees only the locked copy. You also use it to approve requests.",
      ),
    ).toBeVisible();
    expect(screen.getByTestId("pchp-live-knock-card")).toHaveTextContent("Example request");
    expectPlain("step 3");
    fireEvent.click(screen.getByTestId("pchp-preview-approve"));
    expect(screen.getByTestId("pchp-preview-receipt")).toHaveTextContent("Stop sharing");
    expect(document.body.textContent).not.toMatch(/revoke|world model/i);
    expectPinned("first-run-step-3-create-vault");
  });

  it("validates a Claude key live against the Pod pre-vault and stages in memory without calling onRequestVaultCreation", async () => {
    const onRequestVaultCreation = vi.fn();
    mocks.sendAiSelectionToAgent.mockResolvedValue({
      ok: true,
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      checkedAtMs: 123,
    });

    render(
      <OpenAiKeyCard
        provider="anthropic"
        userId="first-run-owner"
        vaultKey={null}
        vaultOwnerToken={null}
        needsVaultCreation
        needsUnlock={false}
        onRequestVaultCreation={onRequestVaultCreation}
        onRequestVaultUnlock={vi.fn()}
        defaultModel="claude-sonnet-4-5"
      />,
    );

    const input = await screen.findByLabelText("Claude API key");
    fireEvent.change(input, { target: { value: "sk-ant-live-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Check and use" }));

    await waitFor(() => {
      expect(mocks.sendAiSelectionToAgent).toHaveBeenCalledWith({
        provider: "anthropic",
        model: null,
        apiKey: "sk-ant-live-key",
        transport: null,
        vertexProject: null,
        vertexLocation: null,
      });
    });
    expect(onRequestVaultCreation).not.toHaveBeenCalled();

    const staged =
      PreVaultSensitiveDraftService.getStagedAiConfigurations(
        "first-run-owner",
      );
    expect(staged?.configurations).toEqual([
      expect.objectContaining({
        provider: "anthropic",
        label: "Claude",
        apiKey: "sk-ant-live-key",
        model: "claude-sonnet-4-5",
      }),
    ]);
    expect(staged?.activeConfigId).toBe(staged?.configurations[0]?.id);
  });
});
