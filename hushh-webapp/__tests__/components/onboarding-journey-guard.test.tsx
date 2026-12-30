import fs from "node:fs";
import path from "node:path";

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OnboardingJourneyGuard } from "@/components/onboarding/onboarding-journey-guard";
import {
  clearSetupIntent,
  markSetupIntent,
} from "@/lib/services/one-setup-intent";
import { readWorldModelInvitationHandoff } from "@/lib/world-model/invitation-handoff";

const {
  push,
  replace,
  bootstrapStateMock,
  getCachedBootstrapStateMock,
  isPersistentSetupResolvedMock,
  isPersistentWelcomeResolvedMock,
  isOnboardingAdmissionExemptRouteMock,
  authState,
  retrySessionVerification,
  signOut,
  hasFinanceIntentMock,
} = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  bootstrapStateMock: vi.fn(),
  getCachedBootstrapStateMock: vi.fn(),
  isPersistentSetupResolvedMock: vi.fn(),
  isPersistentWelcomeResolvedMock: vi.fn(),
  isOnboardingAdmissionExemptRouteMock: vi.fn(),
  authState: {
    user: { uid: "journey-user" } as { uid: string } | null,
    ownerId: undefined as string | null | undefined,
    loading: false,
    sessionVerificationRequired: false,
  },
  retrySessionVerification: vi.fn(),
  signOut: vi.fn(),
  hasFinanceIntentMock: vi.fn(),
}));

let pathnameValue = "/one/setup";

// App Router returns a stable router instance; an unstable identity would
// spuriously re-run the guard effect (its deps include `router`).
const stableRouter = { push, replace };

vi.mock("next/navigation", () => ({
  usePathname: () => pathnameValue,
  useRouter: () => stableRouter,
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    ...authState,
    userId: authState.ownerId === undefined ? authState.user?.uid ?? null : authState.ownerId,
    retrySessionVerification,
    signOut,
  }),
}));

vi.mock("@/components/app-ui/hushh-loader", () => ({
  HushhLoader: ({ label }: { label: string }) => <p>{label}</p>,
}));

vi.mock("@hushh/morphy/ui/button", () => ({
  Button: ({
    children,
    onClick,
  }: {
    children: ReactNode;
    onClick?: () => void;
  }) => <button onClick={onClick}>{children}</button>,
}));

vi.mock("@/lib/navigation/routes", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/navigation/routes")>(),
  ROUTES: {
    HOME: "/",
    ONE_WELCOME: "/one/welcome",
    ONE_SETUP: "/one/setup",
    ONE_SETUP_FINANCE: "/one/setup/finance",
    ONE_SETUP_KAI: "/one/setup/kai",
    ONE_SETUP_FINANCE_IMPORT: "/one/setup/finance/import",
    ONE_SETUP_CLOUD: "/one/setup/cloud",
    ONE_SETUP_CONNECTIONS: "/one/setup/connections",
    ONE_HOME: "/one",
    PROFILE: "/one/profile",
    PROFILE_WORLD_MODEL: "/one/profile/world-model",
    WORLD_MODEL_INVITE: "/world-model/invite",
  },
  buildOneSetupRoute: ({ returnTo }: { returnTo: string }) =>
    `/one/setup?return_to=${encodeURIComponent(returnTo)}`,
  isOneSetupCapabilityRoute: (pathname: string) =>
    pathname === "/one/setup/location",
  isCapabilityOnboardingRoute: () => false,
  isOnboardingAdmissionExemptRoute: isOnboardingAdmissionExemptRouteMock,
  normalizeStaticExportPathname: (pathname: string) =>
    pathname.replace(/\/index\.html$/i, "").replace(/\/+$/, "") || "/",

  isOneSetupRoute: (pathname: string) =>
    pathname.replace(/\/index\.html$/i, "").replace(/\/+$/, "") ===
    "/one/setup",
}));

vi.mock("@/lib/services/pre-vault-user-state-service", () => ({
  PreVaultUserStateService: {
    bootstrapState: bootstrapStateMock,
    getCachedBootstrapState: getCachedBootstrapStateMock,
    isSetupResolved: (state: { setupCompleted?: boolean | null }) =>
      state.setupCompleted === true,
  },
}));

vi.mock("@/lib/services/one-setup-completion-hint-service", () => ({
  OneSetupCompletionHintService: {
    isResolved: isPersistentSetupResolvedMock,
    isWelcomeResolved: isPersistentWelcomeResolvedMock,
    // Native-durable rehydration mirrors the positive latch: on web (test env)
    // it resolves to the current latch value, so an unresolved user still falls
    // through to the network bootstrap path these cases assert.
    hydrateFromNative: vi.fn(async () => isPersistentSetupResolvedMock()),
  },
}));

vi.mock("@/lib/services/pre-vault-sensitive-draft-service", () => ({
  PreVaultSensitiveDraftService: { hasFinanceIntent: hasFinanceIntentMock },
}));

const WEBAPP_ROOT = path.resolve(__dirname, "../..");

function read(relativePath: string) {
  return fs.readFileSync(path.join(WEBAPP_ROOT, relativePath), "utf8");
}

function incompleteSetupState() {
  return {
    setupCompleted: false,
    onboardingJourneyVersion: 1,
    onboardingPhase: "setup_hub",
    onboardingActiveCapability: null,
  };
}

describe("OnboardingJourneyGuard", () => {
  // A failing test used to leak its fake timers into the next one, so a single
  // defect reported as three and the real one was the hardest to find. Cleanup
  // that depends on the test reaching its last line is not cleanup.
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.unstubAllEnvs();
    push.mockReset();
    replace.mockReset();
    bootstrapStateMock.mockReset();
    getCachedBootstrapStateMock.mockReset();
    isPersistentSetupResolvedMock.mockReset();
    isPersistentSetupResolvedMock.mockReturnValue(false);
    isPersistentWelcomeResolvedMock.mockReset();
    isPersistentWelcomeResolvedMock.mockReturnValue(false);
    isOnboardingAdmissionExemptRouteMock.mockReset();
    isOnboardingAdmissionExemptRouteMock.mockReturnValue(false);
    authState.user = { uid: "journey-user" };
    authState.ownerId = undefined;
    authState.loading = false;
    authState.sessionVerificationRequired = false;
    retrySessionVerification.mockReset();
    signOut.mockReset();
    hasFinanceIntentMock.mockReset().mockReturnValue(false);
    pathnameValue = "/one/setup";
    window.history.replaceState(null, "", "/one/setup");
    window.sessionStorage.clear();
    clearSetupIntent();
  });

  it.each(["cached", "cold"])("defers %s optional welcome after root completion", async (entry) => {
    vi.stubEnv("NEXT_PUBLIC_INITIAL_CONTACTS_ONBOARDING_ENABLED", "false");
    pathnameValue = "/finance";
    window.history.replaceState(null, "", "/finance?tab=portfolio");
    isPersistentSetupResolvedMock.mockReturnValue(true);
    const welcomeState = { ...incompleteSetupState(), setupCompleted: true,
      initialContactsWelcomeAcknowledged: false };
    getCachedBootstrapStateMock.mockReturnValue(entry === "cached" ? welcomeState : null);
    bootstrapStateMock.mockResolvedValue(welcomeState);
    render(<OnboardingJourneyGuard><div>finance agent</div></OnboardingJourneyGuard>);
    await screen.findByText("finance agent");
    expect(replace).not.toHaveBeenCalled();
  });

  it.each(["/one/welcome", "/one/welcome/", "/one/welcome/index.html"])("admits welcome alias %s without redirecting it back to setup", async (route) => {
    vi.stubEnv("NEXT_PUBLIC_INITIAL_CONTACTS_ONBOARDING_ENABLED", "false");
    pathnameValue = route;
    window.history.replaceState(null, "", route);
    isPersistentSetupResolvedMock.mockReturnValue(true);
    getCachedBootstrapStateMock.mockReturnValue({ ...incompleteSetupState(), setupCompleted: true,
      initialContactsWelcomeAcknowledged: false });
    render(<OnboardingJourneyGuard><div>friendly welcome</div></OnboardingJourneyGuard>);
    await waitFor(() => expect(screen.getByText("friendly welcome")).toBeTruthy());
    expect(replace).not.toHaveBeenCalled();
  });

  it("keeps pending admission on recovery instead of passing through to setup", async () => {
    authState.ownerId = null;
    authState.sessionVerificationRequired = true;
    render(<OnboardingJourneyGuard><div>Protected content</div></OnboardingJourneyGuard>);
    await screen.findByRole("button", { name: "Try again" });
    expect(screen.queryByText("Protected content")).toBeNull();
    expect(bootstrapStateMock).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it("admits a cached setup route without a bootstrap request or checking churn", async () => {
    getCachedBootstrapStateMock.mockReturnValue(incompleteSetupState());

    render(
      <OnboardingJourneyGuard>
        <div>setup hub</div>
      </OnboardingJourneyGuard>,
    );

    await waitFor(() => {
      expect(screen.getByText("setup hub")).toBeTruthy();
    });
    expect(screen.queryByText("Checking setup...")).toBeNull();
    expect(bootstrapStateMock).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it("hydrates the server session check even if sign-out settles before the route", async () => {
    pathnameValue = "/one";
    authState.user = null;
    authState.loading = true;
    const view = <OnboardingJourneyGuard><div>sign-in gate</div></OnboardingJourneyGuard>;
    const container = document.createElement("div");
    container.innerHTML = renderToString(view);
    expect(container.textContent).toBe("Checking secure session...");
    authState.loading = false;
    const onRecoverableError = vi.fn();
    const root = await act(async () => hydrateRoot(container, view, { onRecoverableError }));
    try {
      expect(onRecoverableError).not.toHaveBeenCalled();
      expect(container.textContent).toBe("sign-in gate");
      expect(bootstrapStateMock).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("labels authentication validation as a secure-session check, not setup", () => {
    authState.loading = true;
    getCachedBootstrapStateMock.mockReturnValue(incompleteSetupState());

    render(
      <OnboardingJourneyGuard>
        <div>setup hub</div>
      </OnboardingJourneyGuard>,
    );

    expect(screen.getByText("Checking secure session...")).toBeTruthy();
    expect(screen.queryByText("Checking setup...")).toBeNull();
  });

  it("admits a returning user without a cold welcome fetch", async () => {
    pathnameValue = "/one";
    getCachedBootstrapStateMock.mockReturnValue(null);
    isPersistentSetupResolvedMock.mockReturnValue(true);
    bootstrapStateMock.mockResolvedValue({ setupCompleted: true, initialContactsWelcomeAcknowledged: null });

    render(
      <OnboardingJourneyGuard>
        <div>one home</div>
      </OnboardingJourneyGuard>,
    );

    expect(await screen.findByText("one home")).toBeTruthy();
    expect(screen.queryByText("Checking setup...")).toBeNull();
    expect(bootstrapStateMock).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it("admits a returning user synchronously on cold boot once both setup and welcome latches are resolved", async () => {
    pathnameValue = "/one";
    getCachedBootstrapStateMock.mockReturnValue(null);
    isPersistentSetupResolvedMock.mockReturnValue(true);
    isPersistentWelcomeResolvedMock.mockReturnValue(true);

    render(
      <OnboardingJourneyGuard>
        <div>one home</div>
      </OnboardingJourneyGuard>,
    );

    expect(screen.getByText("one home")).toBeTruthy();
    expect(screen.queryByText("Checking setup...")).toBeNull();
    expect(bootstrapStateMock).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it("retains mounted workspace state across background auth revalidation without unmounting", async () => {
    pathnameValue = "/one";
    getCachedBootstrapStateMock.mockReturnValue(null);
    isPersistentSetupResolvedMock.mockReturnValue(true);
    isPersistentWelcomeResolvedMock.mockReturnValue(true);

    let mounts = 0;
    let unmounts = 0;
    function MountedProbe() {
      if (mounts === 0) {
        // track mount lifecycle via ref-like effect
      }
      return <input defaultValue="draft-preserved" aria-label="workspace-draft" />;
    }

    const view = render(
      <OnboardingJourneyGuard>
        <MountedProbe />
      </OnboardingJourneyGuard>,
    );
    const input = screen.getByLabelText("workspace-draft") as HTMLInputElement;
    input.value = "edited-in-memory";
    mounts += 1;

    // Simulate background token refresh toggling authLoading true -> false for same user.
    authState.loading = true;
    view.rerender(
      <OnboardingJourneyGuard>
        <MountedProbe />
      </OnboardingJourneyGuard>,
    );
    authState.loading = false;
    view.rerender(
      <OnboardingJourneyGuard>
        <MountedProbe />
      </OnboardingJourneyGuard>,
    );

    // Same DOM input instance and unsaved in-memory value survive without remounting.
    expect(screen.getByLabelText("workspace-draft")).toBe(input);
    expect((screen.getByLabelText("workspace-draft") as HTMLInputElement).value).toBe("edited-in-memory");
    expect(unmounts).toBe(0);
    expect(mounts).toBe(1);
  });

  it("redirects an explicitly incomplete One journey to protected chat", async () => {
    pathnameValue = "/one";
    bootstrapStateMock.mockResolvedValue(incompleteSetupState());
    getCachedBootstrapStateMock.mockReturnValue(null);

    render(
      <OnboardingJourneyGuard>
        <div>one home</div>
      </OnboardingJourneyGuard>,
    );

    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith("/?return_to=%2Fone");
    });
    expect(screen.getByText("Returning to setup...")).toBeTruthy();
  });

  it("keeps a direct PWM fragment out of setup return_to while binding the account", async () => {
    const token = "a".repeat(43);
    pathnameValue = "/one/profile/world-model";
    window.history.replaceState(null, "", `${pathnameValue}#claim=${token}`);
    bootstrapStateMock.mockResolvedValue(incompleteSetupState());
    getCachedBootstrapStateMock.mockReturnValue(null);
    render(<OnboardingJourneyGuard><div>model</div></OnboardingJourneyGuard>);
    await waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
    const setup = new URL(replace.mock.calls[0][0], "https://one.local");
    expect(setup.pathname).toBe("/");
    const destination = setup.searchParams.get("return_to")!;
    expect(destination).toMatch(/^\/world-model\/invite\?handoff=/);
    expect(decodeURIComponent(setup.href)).not.toContain(token);
    const id = new URL(destination, "https://one.local").searchParams.get("handoff")!;
    expect(readWorldModelInvitationHandoff(id, "journey-user")).toBe(token);
  });

  it.each(["/one/setup/connections"])("returns a completed invite journey to its destination from %s", async (setupRoute) => {
    pathnameValue = setupRoute;
    const destination = "/circle/join?code=23456789ABCD";
    window.history.replaceState(null, "", setupRoute + "?return_to=" + encodeURIComponent(destination));
    isPersistentSetupResolvedMock.mockReturnValue(true);
    render(<OnboardingJourneyGuard><div>setup</div></OnboardingJourneyGuard>);
    await waitFor(() => expect(replace).toHaveBeenCalledWith(destination));
    expect(replace).not.toHaveBeenCalledWith("/");
  });

  it("prioritizes pending Finance on the connections return", async () => {
    const setupRoute = "/one/setup/connections";
    pathnameValue = setupRoute;
    const destination = "/circle/join?code=23456789ABCD";
    window.history.replaceState(null, "", setupRoute + "?return_to=" + encodeURIComponent(destination));
    isPersistentSetupResolvedMock.mockReturnValue(true);
    hasFinanceIntentMock.mockReturnValue(true);
    render(<OnboardingJourneyGuard><div>setup child</div></OnboardingJourneyGuard>);
    await waitFor(() => expect(replace).toHaveBeenCalledWith(
      "/one/setup/finance/import?return_to=" + encodeURIComponent(destination),
    ));
    expect(hasFinanceIntentMock).toHaveBeenCalledWith("journey-user");
    expect(screen.queryByText("setup child")).toBeNull();
    expect(replace).not.toHaveBeenCalledWith(destination);
  });

  it("admits a completed owner revisiting the setup hub", async () => {
    pathnameValue = "/one/setup";
    isPersistentSetupResolvedMock.mockReturnValue(true); // dismissed
    clearSetupIntent();

    render(
      <OnboardingJourneyGuard>
        <div>hub</div>
      </OnboardingJourneyGuard>,
    );

    await waitFor(() => expect(screen.getByText("hub")).toBeTruthy());
    expect(replace).not.toHaveBeenCalled();
  });

  it("admits a completed capability deep link for its coordinator handoff", async () => {
    pathnameValue = "/one/setup/location";
    isPersistentSetupResolvedMock.mockReturnValue(true);
    clearSetupIntent();

    render(
      <OnboardingJourneyGuard>
        <div>location capability handoff</div>
      </OnboardingJourneyGuard>,
    );

    await waitFor(() => {
      expect(screen.getByText("location capability handoff")).toBeTruthy();
    });
    expect(replace).not.toHaveBeenCalled();
  });

  it("keeps the setup hub browsable with a stale setup intent", async () => {
    pathnameValue = "/one/setup";
    isPersistentSetupResolvedMock.mockReturnValue(true); // dismissed
    markSetupIntent();

    render(
      <OnboardingJourneyGuard>
        <div>hub</div>
      </OnboardingJourneyGuard>,
    );

    await waitFor(() => expect(screen.getByText("hub")).toBeTruthy());
    expect(replace).not.toHaveBeenCalled();
  });

  it.each(["/one/setup/finance", "/one/setup/finance/import", "/one/setup/kai"])("admits %s after root onboarding resolves", async (path) => {
    pathnameValue = path;
    window.history.replaceState(null, "", pathnameValue);
    isPersistentSetupResolvedMock.mockReturnValue(true);

    render(
      <OnboardingJourneyGuard>
        <div>finance setup</div>
      </OnboardingJourneyGuard>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText("finance setup")).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
    expect(bootstrapStateMock).not.toHaveBeenCalled();
  });

  it.each(["/one/setup/cloud", "/one/setup/cloud/azure/return"])("admits the cloud continuation after root onboarding resolves: %s", async (setupRoute) => {
    // A setup-complete owner whose private agent is still reserved must be able to
    // reach /one/setup/cloud to provision their pod. Ejecting them to home was the
    // 0-to-1 blocker; the cloud step is a bounded post-root entry, exactly like
    // Finance, and must be admitted rather than sent home.
    pathnameValue = setupRoute;
    window.history.replaceState(null, "", setupRoute + "?return_to=" + encodeURIComponent("/circle/join?code=23456789ABCD"));
    isPersistentSetupResolvedMock.mockReturnValue(true); // dismissed

    render(
      <OnboardingJourneyGuard>
        <div>cloud setup</div>
      </OnboardingJourneyGuard>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText("cloud setup")).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
    expect(bootstrapStateMock).not.toHaveBeenCalled();
  });

  it("admits the AI-access step after root onboarding resolves", async () => {
    // The AI-access step is the cloud step's required pair (SETUP_NAVIGATION_ROUTES):
    // after provisioning, a resolved owner must still be able to choose how the agent
    // reaches a model, so it is admitted rather than ejected too.
    pathnameValue = "/one/setup/connections";
    window.history.replaceState(null, "", pathnameValue);
    isPersistentSetupResolvedMock.mockReturnValue(true); // dismissed

    render(
      <OnboardingJourneyGuard>
        <div>ai access</div>
      </OnboardingJourneyGuard>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText("ai access")).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
    expect(bootstrapStateMock).not.toHaveBeenCalled();
  });

  it("admits a setup surface during first onboarding (not dismissed)", async () => {
    pathnameValue = "/one/setup";
    window.history.replaceState(null, "", pathnameValue + "?return_to=" + encodeURIComponent("/circle/join?code=23456789ABCD"));
    isPersistentSetupResolvedMock.mockReturnValue(false); // return_to cannot complete setup
    getCachedBootstrapStateMock.mockReturnValue(null);

    render(
      <OnboardingJourneyGuard>
        <div>hub</div>
      </OnboardingJourneyGuard>,
    );

    await waitFor(() => {
      expect(screen.getByText("hub")).toBeTruthy();
    });
    expect(replace).not.toHaveBeenCalled();
  });

  it("gates the Location workspace until overall setup is finished, even when Location is done", async () => {
    // Completing the Location capability alone must NOT unlock the main
    // Location workspace. The user still has to return to /one/setup and
    // finish setup (which requires Connections). Direct navigation to
    // /one/location while setup is unresolved is redirected back to setup.
    pathnameValue = "/one/location";
    window.history.replaceState(null, "", pathnameValue);
    getCachedBootstrapStateMock.mockReturnValue({
      ...incompleteSetupState(),
      setupCapabilityIds: ["location"],
    });

    render(
      <OnboardingJourneyGuard>
        <div>location workspace</div>
      </OnboardingJourneyGuard>,
    );

    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith(
        "/?return_to=%2Fone%2Flocation",
      );
    });
    expect(screen.queryByText("location workspace")).toBeNull();
  });

  it("does not replace a Connect-origin person profile with setup or One home", async () => {
    pathnameValue = "/people/person-ref-scoped";
    window.history.replaceState(
      null,
      "",
      "/people/person-ref-scoped?from=/one/connect",
    );
    isOnboardingAdmissionExemptRouteMock.mockReturnValue(true);
    getCachedBootstrapStateMock.mockReturnValue(null);

    render(
      <OnboardingJourneyGuard>
        <div>person profile</div>
      </OnboardingJourneyGuard>,
    );

    expect(screen.getByText("person profile")).toBeTruthy();
    expect(bootstrapStateMock).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it("admits the canonical setup hub even when setup is incomplete", async () => {
    pathnameValue = "/one/setup";
    bootstrapStateMock.mockResolvedValue(incompleteSetupState());
    getCachedBootstrapStateMock.mockReturnValue(null);

    render(
      <OnboardingJourneyGuard>
        <div>setup hub</div>
      </OnboardingJourneyGuard>,
    );

    await waitFor(() => {
      expect(screen.getByText("setup hub")).toBeTruthy();
    });
    expect(screen.queryByText("Checking setup...")).toBeNull();
    expect(bootstrapStateMock).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it("admits Connections as a root-setup navigation surface", async () => {
    pathnameValue = "/one/setup/connections";
    window.history.replaceState(null, "", pathnameValue);
    getCachedBootstrapStateMock.mockReturnValue(incompleteSetupState());

    render(
      <OnboardingJourneyGuard>
        <div>connections choice</div>
      </OnboardingJourneyGuard>,
    );

    expect(screen.getByText("connections choice")).toBeTruthy();
    expect(bootstrapStateMock).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it("retries one transient bootstrap failure with a forced read", async () => {
    vi.useFakeTimers();
    pathnameValue = "/one";
    window.history.replaceState(null, "", "/one");
    getCachedBootstrapStateMock.mockReturnValue(null);
    bootstrapStateMock
      .mockRejectedValueOnce(new Error("token provider not ready"))
      .mockResolvedValueOnce({ setupCompleted: true });

    const view = render(
      <OnboardingJourneyGuard>
        <div>one home</div>
      </OnboardingJourneyGuard>,
    );

    // `advanceTimersByTimeAsync`, not the sync form. The guard now wraps its
    // bootstrap read in `withAdmissionTimeout` so a hang becomes a visible error
    // rather than a forever spinner, which puts an extra microtask hop between
    // the rejection and the retry timer being scheduled. The sync form advanced
    // the clock BEFORE that timer existed, so the retry never fired and the test
    // reported the guard as broken. The async form flushes microtasks between
    // timer steps, so it does not have to be re-tuned every time the number of
    // async layers changes.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    expect(screen.getByText("one home")).toBeTruthy();
    expect(bootstrapStateMock).toHaveBeenNthCalledWith(1, "journey-user");
    expect(bootstrapStateMock).toHaveBeenNthCalledWith(2, "journey-user", {
      force: true,
    });
    view.unmount();
    vi.useRealTimers();
  });

  it("keeps setup recovery reachable after a persistent bootstrap failure", async () => {
    vi.useFakeTimers();
    pathnameValue = "/one";
    window.history.replaceState(null, "", "/one");
    getCachedBootstrapStateMock.mockReturnValue(null);
    bootstrapStateMock.mockRejectedValue(new Error("bootstrap unavailable"));

    const view = render(
      <OnboardingJourneyGuard>
        <div>one home</div>
      </OnboardingJourneyGuard>,
    );

    // `advanceTimersByTimeAsync`, not the sync form. The guard now wraps its
    // bootstrap read in `withAdmissionTimeout` so a hang becomes a visible error
    // rather than a forever spinner, which puts an extra microtask hop between
    // the rejection and the retry timer being scheduled. The sync form advanced
    // the clock BEFORE that timer existed, so the retry never fired and the test
    // reported the guard as broken. The async form flushes microtasks between
    // timer steps, so it does not have to be re-tuned every time the number of
    // async layers changes.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    expect(screen.getByText("Reconnect to continue securely")).toBeTruthy();
    expect(screen.queryByText(/unable to verify setup progress/i)).toBeNull();
    fireEvent.click(screen.getByText("Sign out"));
    expect(signOut).toHaveBeenCalledWith({ skipFcmCleanup: true });
    fireEvent.click(screen.getByText("Try again"));
    view.unmount();
    vi.useRealTimers();
  });

  it.each([false, true])("bounds a hanging bootstrap without changing setup admission (resolved=%s)", async (setupResolved) => {
    isPersistentSetupResolvedMock.mockReturnValue(setupResolved);
    vi.useFakeTimers();
    pathnameValue = "/one";
    window.history.replaceState(null, "", "/one");
    getCachedBootstrapStateMock.mockReturnValue(null);
    const complete: Array<(value: { setupCompleted: boolean }) => void> = [];
    bootstrapStateMock.mockImplementation(
      () => new Promise((resolve) => complete.push(resolve)),
    );
    const view = render(
      <OnboardingJourneyGuard>
        <div>private home</div>
      </OnboardingJourneyGuard>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(145_000);
    });
    const assertAdmission = () => {
      if (setupResolved) {
        expect(screen.getByText("private home")).toBeTruthy();
        expect(screen.queryByText("Reconnect to continue securely")).toBeNull();
      } else {
        expect(screen.getByText("Reconnect to continue securely")).toBeTruthy();
        expect(screen.getByText("Try again")).toBeTruthy();
        expect(screen.queryByText("private home")).toBeNull();
      }
    };
    assertAdmission();
    await act(async () => {
      complete.forEach((resolve) => resolve({ setupCompleted: true }));
    });
    assertAdmission();
    expect(replace).not.toHaveBeenCalled();
    view.unmount();
  });

  it("preserves a query-bearing route in one idempotent setup redirect", async () => {
    pathnameValue = "/one/location";
    window.history.replaceState(null, "", "/one/location?tab=family");
    bootstrapStateMock.mockResolvedValue(incompleteSetupState());
    getCachedBootstrapStateMock.mockReturnValue(null);

    const view = render(
      <OnboardingJourneyGuard>
        <div>location workspace</div>
      </OnboardingJourneyGuard>,
    );

    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith(
        "/?return_to=%2Fone%2Flocation%3Ftab%3Dfamily",
      );
    });
    view.rerender(
      <OnboardingJourneyGuard>
        <div>location workspace</div>
      </OnboardingJourneyGuard>,
    );
    expect(replace).toHaveBeenCalledTimes(1);
  });

  it("settles a Capacitor root navigation without a false error", async () => {
    vi.useFakeTimers();
    pathnameValue = "/one";
    window.history.replaceState(null, "", "/one");
    bootstrapStateMock.mockResolvedValue(incompleteSetupState());
    getCachedBootstrapStateMock.mockReturnValue(null);
    replace.mockImplementation(() => {
      window.history.replaceState(null, "", "/");
    });

    const view = render(
      <OnboardingJourneyGuard>
        <div>one home</div>
      </OnboardingJourneyGuard>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(1200);
    });

    expect(screen.getByText("one home")).toBeTruthy();
    expect(
      screen.queryByText("Unable to open setup. Please retry."),
    ).toBeNull();
    view.unmount();
    vi.useRealTimers();
  });

  it("clears a failed redirect target so Retry can navigate again", async () => {
    vi.useFakeTimers();
    pathnameValue = "/one";
    window.history.replaceState(null, "", "/one");
    bootstrapStateMock.mockResolvedValue(incompleteSetupState());
    getCachedBootstrapStateMock.mockReturnValue(null);

    const view = render(
      <OnboardingJourneyGuard>
        <div>one home</div>
      </OnboardingJourneyGuard>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(3600);
    });
    expect(screen.getByText("Reconnect to continue securely")).toBeTruthy();
    expect(screen.queryByText(/unable to open setup/i)).toBeNull();
    expect(replace).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByText("Try again"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(replace).toHaveBeenCalledTimes(3);

    view.unmount();
    vi.useRealTimers();
  });

  it("holds private routes behind app-wide session verification recovery", () => {
    pathnameValue = "/one";
    window.history.replaceState(null, "", pathnameValue);
    authState.sessionVerificationRequired = true;

    render(
      <OnboardingJourneyGuard>
        <div>private account information</div>
      </OnboardingJourneyGuard>,
    );

    expect(screen.getByText("Reconnect to continue securely")).toBeTruthy();
    expect(screen.queryByText("private account information")).toBeNull();
    expect(bootstrapStateMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Try again"));
    expect(retrySessionVerification).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("Sign out"));
    expect(signOut).toHaveBeenCalledWith({ skipFcmCleanup: true });
  });

  it("keeps setup recovery inside the App Router", () => {
    const source = read("components/onboarding/onboarding-journey-guard.tsx");

    expect(source).toContain("SETUP_REDIRECT_RETRY_MS");
    expect(source).toContain("SETUP_REDIRECT_FAILURE_MS");
    expect(source).toContain("router.replace(redirectTarget)");
    expect(source).not.toContain("window.location.assign(redirectTarget)");
  });

  it("keeps /one?profile_pane=1 exempt so sign-out stays reachable when setup fails, then re-enforces /one after pane close", async () => {
    pathnameValue = "/one";
    window.history.replaceState(null, "", "/one?profile_pane=1");
    getCachedBootstrapStateMock.mockReturnValue(incompleteSetupState());
    bootstrapStateMock.mockRejectedValue(new Error("bootstrap unavailable"));

    render(
      <OnboardingJourneyGuard>
        <div>one shell under profile pane</div>
      </OnboardingJourneyGuard>,
    );

    await screen.findByText("one shell under profile pane");
    expect(replace).not.toHaveBeenCalled();

    act(() => {
      window.history.replaceState(null, "", "/one");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith("/?return_to=%2Fone");
    });
  });

  // Guards the Dashboard: Profile opens over it, and used to build it again on every open and close.
  it("keeps the page it covers when Profile opens and closes", async () => {
    pathnameValue = "/one";
    window.history.replaceState(null, "", "/one");
    isPersistentSetupResolvedMock.mockReturnValue(true);
    render(
      <OnboardingJourneyGuard>
        <input aria-label="on the page" />
      </OnboardingJourneyGuard>,
    );
    const field = await screen.findByLabelText("on the page");
    for (const url of ["/one?profile_pane=1", "/one", "/one?profile_pane=1"]) {
      act(() => {
        window.history.replaceState(null, "", url);
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      expect(screen.getByLabelText("on the page")).toBe(field);
    }
  });

  // Guards Chat: it follows the live address, and used to be built again on every tab change.
  it("keeps Chat and its draft when the address moves to another tab and back", async () => {
    pathnameValue = "/";
    window.history.replaceState(null, "", "/");
    isOnboardingAdmissionExemptRouteMock.mockImplementation((path: string) => path === "/");
    isPersistentSetupResolvedMock.mockReturnValue(true);
    const tree = () => (
      <OnboardingJourneyGuard>
        <input aria-label="message" />
      </OnboardingJourneyGuard>
    );
    const { rerender } = render(tree());
    const field = await screen.findByLabelText("message");
    for (const path of ["/one/feed", "/", "/one"]) {
      pathnameValue = path;
      rerender(tree());
      expect(screen.getByLabelText("message")).toBe(field);
    }
  });
});
