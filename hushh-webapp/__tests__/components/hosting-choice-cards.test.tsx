import { unwindBackLayer } from "@/lib/navigation/back-layers";
/**
 * The cloud step's hosting choice is a radio group whose arrows only move the
 * selection. A tap or an arrow key must never commit a placement on its own:
 * the server write belongs to the one explicit button under the cards.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiService } from "@/lib/services/api-service";
import {
  FIRST_RUN_HOSTED_NOTE,
  OWN_CLOUD_TRUST_NOTE,
  PRIVATE_SANDBOX_TRUST_NOTE,
} from "@/lib/one/private-sandbox-copy";
import { ByocCloudSetupPage } from "@/components/connections/byoc-cloud-setup-page";
import { hostingOptionsFor } from "@/components/connections/hosting-placement-cards";
import { publishValidatedAuthSessionOwner, publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";

vi.mock("@/lib/firebase/auth-context", () => ({
  useAuth: () => ({ user: { uid: "uid-first-run" }, loading: false }),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/lib/finance/actions/voice-surface-metadata", () => ({
  usePublishVoiceSurfaceMetadata: () => undefined,
}));

vi.mock("@/lib/services/pre-vault-user-state-service", () => ({
  PreVaultUserStateService: {
    getCachedBootstrapState: () => null,
    bootstrapState: () => Promise.resolve(null),
    hasOneCloudProject: () => false,
  },
}));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    getByocSetupStatus: vi.fn(),
    getPersonalAgentStatus: vi.fn(),
    suggestByocProject: vi.fn().mockResolvedValue(null),
    saveByocProject: vi.fn(),
    selectHostedCloud: vi.fn(),
    beginByocAuthorize: vi.fn(),
  },
}));

vi.mock("@/components/connections/byoc-cloud-card", () => ({
  ByocCloudCard: () => <div data-testid="byoc-cloud-card">naming form</div>,
}));
vi.mock("@/components/connections/gemini-runtime-configuration-page", () => ({
  GeminiRuntimeConfigurationPage: () => <section aria-label="AI access" />,
}));

vi.mock("@/components/onboarding/setup/setup-completion-footer", () => ({
  SetupCompletionFooter: () => null,
}));

vi.mock("@/components/app-ui/app-page-shell", () => ({
  AppPageShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
  AppPageHeaderRegion: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AppPageContentRegion: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/app-ui/page-sections", () => ({
  PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));

async function renderUnplacedDefault(owningRoute?: "/one/setup" | "/one/setup/cloud") {
  vi.mocked(ApiService.getPersonalAgentStatus).mockResolvedValue({ featureEnabled: true, hostingMode: "unplaced" } as never);
  vi.mocked(ApiService.getByocSetupStatus).mockResolvedValue({ status: "none" } as never);
  render(<ByocCloudSetupPage owningRoute={owningRoute} />);
  return screen.findByRole("radiogroup", { name: "Where your agent runs" });
}

describe("Hosting choice cards on the cloud step", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    publishValidatedAuthSessionPrincipal({ firebaseUid: "uid-first-run", ownerId: "uid-first-run", accountGeneration: 0 });
  });
  afterEach(() => {
    publishValidatedAuthSessionOwner(null);
    vi.unstubAllEnvs();
  });

  it("presents only Hussh Private Sandbox and Bring your own cloud without Hussh Shared", async () => {
    await renderUnplacedDefault();
    expect(screen.queryByRole("radio", { name: "Hussh Shared" })).toBeNull();
    const sandbox = screen.getByRole("radio", { name: "Hussh Private Sandbox" });
    const own = screen.getByRole("radio", { name: "Bring your own cloud" });

    expect(sandbox).toHaveAttribute("tabindex", "0");
    expect(own).toHaveAttribute("tabindex", "-1");
    expect(screen.queryByTestId("cloud-tier-shared-continue")).toBeNull();
  });

  it("states what each placement protects without promising keys only you hold", async () => {
    await renderUnplacedDefault();
    expect(PRIVATE_SANDBOX_TRUST_NOTE).toBe(
      "Runs in its own isolated container, encrypted at rest, with access controlled and audited. Hussh operates this environment.",
    );
    expect(OWN_CLOUD_TRUST_NOTE).toBe(
      "Data and keys stay in your account. Hussh keeps setup and update access so it can run your agent. You can revoke it any time.",
    );
    expect(screen.getByTestId("cloud-tier-hosted")).toHaveTextContent(PRIVATE_SANDBOX_TRUST_NOTE);
    expect(screen.getByTestId("cloud-tier-own")).toHaveTextContent(OWN_CLOUD_TRUST_NOTE);
    expect(document.body).not.toHaveTextContent(/confidential|zero-knowledge|cannot read|only you hold/i);
  });

  // UAT-04: first run keeps the tier name, describes it in plain words, and
  // states only the Private Sandbox row of hosting.md "Who can read what".
  it("describes the Private Sandbox plainly on first run without widening its promise", () => {
    const [hosted] = hostingOptionsFor({
      azureSelectable: false,
      hostedUnderMaintenance: false,
      ownCloudAvailable: true,
      pooledSandboxAvailable: true,
      firstRun: true,
    });
    expect(hosted?.value).toBe("hosted");
    expect(hosted?.title).toBe("Hussh Private Sandbox");
    expect(hosted?.description).toBe(
      "Nothing to set up. Agent One gets its own private space. It is encrypted when stored, and access is limited and audited. Hussh runs it for you.",
    );
    expect(FIRST_RUN_HOSTED_NOTE).not.toMatch(/container|confidential|zero-knowledge|cannot read|only you hold|every access|[\u2013\u2014]/i);

    const [settingsHosted] = hostingOptionsFor({
      azureSelectable: false,
      hostedUnderMaintenance: false,
      ownCloudAvailable: true,
      pooledSandboxAvailable: true,
    });
    expect(settingsHosted?.title).toBe("Hussh Private Sandbox");
    expect(settingsHosted?.description).toBe(PRIVATE_SANDBOX_TRUST_NOTE);
  });

  it("moves the selection with the arrows between Private Sandbox and Bring your own cloud without committing", async () => {
    await renderUnplacedDefault();
    const sandbox = screen.getByRole("radio", { name: "Hussh Private Sandbox" });
    fireEvent.click(sandbox);
    expect(sandbox).toHaveAttribute("aria-checked", "true");

    fireEvent.keyDown(sandbox, { key: "ArrowDown" });
    const own = screen.getByRole("radio", { name: "Bring your own cloud" });
    expect(own).toHaveAttribute("aria-checked", "true");
    expect(own).toHaveFocus();
    expect(screen.getByTestId("byoc-cloud-card")).toBeInTheDocument();

    fireEvent.keyDown(own, { key: "ArrowDown" });
    expect(sandbox).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByTestId("byoc-cloud-card")).toBeNull();

    expect(ApiService.selectHostedCloud).not.toHaveBeenCalled();
  });

  it.each(["/one/setup", "/one/setup/cloud"] as const)("keeps %s active during a pending Private Sandbox selection", async (route) => {
    let settle!: () => void;
    vi.mocked(ApiService.selectHostedCloud).mockImplementation(() => new Promise(resolve => {
      settle = () => resolve({ deploymentTarget: "ace", assurance: "Isolated", migratable: true, nextStep: "" } as never);
    }));
    await renderUnplacedDefault(route);
    fireEvent.click(screen.getByRole("radio", { name: "Hussh Private Sandbox" }));
    fireEvent.click(screen.getByTestId("cloud-tier-hosted-continue"));
    expect(unwindBackLayer(route)).toBe(true);
    expect(unwindBackLayer(`${route}/index.html`)).toBe(true);
    const otherRoute = route === "/one/setup" ? "/one/setup/cloud" : "/one/setup";
    expect(unwindBackLayer(otherRoute)).toBe(false);
    await act(async () => { settle(); });
    expect(unwindBackLayer(route)).toBe(false);
  });

  it("names Azure only on a build where it can be chosen", async () => {
    await renderUnplacedDefault();
    expect(screen.getByRole("radio", { name: "Bring your own cloud" })).toHaveAccessibleDescription(
      `Runs in your own Google Cloud account, which you pay for. ${OWN_CLOUD_TRUST_NOTE}`,
    );
  });

  it("commits Hussh Private Sandbox through the single explicit button under the cards", async () => {
    vi.mocked(ApiService.selectHostedCloud).mockReturnValue(new Promise(() => {}) as never);
    await renderUnplacedDefault();

    fireEvent.click(screen.getByRole("radio", { name: "Hussh Private Sandbox" }));
    expect(ApiService.selectHostedCloud).not.toHaveBeenCalled();
    const commit = screen.getByTestId("cloud-tier-hosted-continue");
    expect(commit).toHaveTextContent("Start Hussh Private Sandbox");

    await act(async () => {
      fireEvent.click(commit);
    });
    expect(ApiService.selectHostedCloud).toHaveBeenCalledTimes(1);
    expect(commit).toHaveTextContent("Setting that up…");
  });
});
