import { act, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
  resolveAfterLogin: vi.fn(),
  getIdToken: vi.fn(),
  getIdTokenWithRetry: vi.fn(),
  user: { uid: "returning_user" } as { uid: string } | null,
  loading: false,
  sessionVerificationRequired: false,
  phoneNumber: "+15555550100" as string | null,
  search: "",
  retrySessionVerification: vi.fn(),
  signOut: vi.fn(),
  isVaultUnlocked: true,
  peekVaultPresence: vi.fn(() => null as boolean | null),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ replace: mocks.replace, push: mocks.push }),
  useSearchParams: () => new URLSearchParams(mocks.search),
}));

vi.mock("@/lib/firebase/auth-context", () => ({
  useAuth: () => ({
    user: mocks.user,
    userId: mocks.user?.uid ?? null,
    loading: mocks.loading,
    phoneNumber: mocks.phoneNumber,
    sessionVerificationRequired: mocks.sessionVerificationRequired,
    retrySessionVerification: mocks.retrySessionVerification,
    signOut: mocks.signOut,
  }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ isVaultUnlocked: mocks.isVaultUnlocked }),
}));

vi.mock("@/lib/services/post-auth-route-service", () => ({
  PostAuthRouteService: { resolveAfterLogin: mocks.resolveAfterLogin },
}));

vi.mock("@/lib/services/auth-service", () => ({
  AuthService: {
    getIdToken: mocks.getIdToken,
    getIdTokenWithRetry: mocks.getIdTokenWithRetry,
  },
}));

vi.mock("@/lib/services/vault-service", () => ({
  VaultService: {
    peekVaultPresence: mocks.peekVaultPresence,
  },
}));

vi.mock("@/components/onboarding/IntroStep", () => ({
  IntroStep: ({ onLogin }: { onLogin: () => void }) => (
    <button onClick={onLogin}>Welcome</button>
  ),
}));
vi.mock("@/components/seo/json-ld", () => ({ JsonLd: () => null }));
vi.mock("@/lib/seo/structured-data", () => ({ buildFaqGraph: () => ({}) }));
vi.mock("@/lib/seo/faq-data", () => ({ HOME_FAQ: [] }));
vi.mock("@/components/app-ui/native-test-beacon", () => ({
  NativeTestBeacon: () => null,
}));
vi.mock("@/components/app-ui/native-route-marker", () => ({
  NativeRouteMarker: () => null,
}));
vi.mock("@/components/vault/vault-lock-guard", () => ({
  VaultLockGuard: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="vault-lock-guard-mounted">{children}</div>
  ),
}));
vi.mock("@/components/auth/phone-mandate-guard", () => ({
  PhoneMandateGuard: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}));
vi.mock("@/components/onboarding/protected-chat-entry", () => ({
  ProtectedChatEntry: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/agent/agent-chat-workspace", () => ({
  AgentChatWorkspace: () => <div>Chat workspace</div>,
}));
vi.mock("@/components/app-ui/hushh-loader", () => ({
  HushhLoader: ({ label, stage }: { label: string; stage?: string }) => (
    <div data-loader-stage={stage ?? ""}>{label}</div>
  ),
}));
vi.mock("@hushh/morphy/ui/button", () => ({
  Button: ({ children }: { children: React.ReactNode }) => (
    <button>{children}</button>
  ),
}));

import Home from "@/app/page";
import { PRIOR_AUTH_SESSION_HINT_KEY, publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { buildWelcomeRoute } from "@/lib/navigation/routes";

describe("authenticated root entry", () => {
  beforeEach(() => {
    window.localStorage.clear();
    publishValidatedAuthSessionOwner(null);
    mocks.replace.mockReset();
    mocks.push.mockReset();
    mocks.resolveAfterLogin.mockReset();
    mocks.getIdToken.mockReset();
    mocks.getIdTokenWithRetry.mockReset();
    mocks.user = { uid: "returning_user" };
    mocks.loading = false;
    mocks.phoneNumber = "+15555550100";
    mocks.sessionVerificationRequired = false;
    mocks.search = "";
    mocks.retrySessionVerification.mockReset();
    mocks.signOut.mockReset();
    mocks.isVaultUnlocked = true;
    mocks.peekVaultPresence.mockReset();
    mocks.peekVaultPresence.mockReturnValue(null);
    mocks.getIdToken.mockResolvedValue("redacted-id-token");
    mocks.getIdTokenWithRetry.mockResolvedValue("redacted-id-token");
    mocks.resolveAfterLogin.mockResolvedValue("/");
  });

  it.each(["", "invite=one"])("hydrates the original welcome when sign-out settles early (%s)", async search => {
    mocks.search = search;
    mocks.user = null;
    mocks.loading = true;
    const container = document.createElement("div");
    container.innerHTML = renderToString(<Home />);
    expect(container.textContent).toBe(search ? "Preparing welcome" : "Welcome");

    mocks.loading = false;
    const onRecoverableError = vi.fn();
    const root = await act(async () => hydrateRoot(container, <Home />, { onRecoverableError }));
    try {
      expect(onRecoverableError).not.toHaveBeenCalled();
      expect(container.textContent).toBe("Welcome");
      await act(async () => container.querySelector("button")!.click());
      expect(mocks.push).toHaveBeenCalledExactlyOnceWith(search ? "/login?redirect=%2F%3Finvite%3Done" : "/login");
      expect(mocks.replace).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("preserves a signed-out One invitation through the public intro and login", async () => {
    mocks.user = null;
    mocks.search = "invite=one";
    render(<Home />);
    screen.getByRole("button", { name: "Welcome" }).click();
    expect(mocks.push).toHaveBeenCalledWith("/login?redirect=%2F%3Finvite%3Done");
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it.each([
    "",
    "invite=other",
    "invite=one&invite=one",
    "redirect=%2Fone%2Fcalendar",
    "invite=one&redirect=%2Fcircle%2Fjoin%3Fcode%3DCIRCLE1",
  ])(
    "keeps the public intro reachable and preserves the sign-in destination (%s)",
    async (search) => {
      mocks.user = null;
      mocks.search = search;
      render(<Home />);
      const redirect = new URLSearchParams(search).get("redirect");
      screen.getByRole("button", { name: "Welcome" }).click();
      expect(mocks.push).toHaveBeenCalledWith(
          redirect
            ? `/login?redirect=${encodeURIComponent(redirect)}`
            : "/login",
      );
      expect(mocks.replace).not.toHaveBeenCalled();
    },
  );

  it("returns from sign-in Back to the public intro without a redirect loop", () => {
    mocks.user = null;
    const backDestination = buildWelcomeRoute("/one/calendar");
    mocks.search = new URL(backDestination, "https://example.test").search.slice(1);
    render(<Home />);
    expect(screen.getByRole("button", { name: "Welcome" })).toBeInTheDocument();
    expect(mocks.replace).not.toHaveBeenCalled();
    screen.getByRole("button", { name: "Welcome" }).click();
    expect(mocks.push).toHaveBeenCalledWith("/login?redirect=%2Fone%2Fcalendar");
  });

  it("does not flash the guest intro while restoring an invited session", () => {
    mocks.user = null;
    mocks.loading = true;
    mocks.search = "invite=one";
    render(<Home />);
    expect(screen.queryByText("Welcome")).toBeNull();
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it("renders the welcome intro immediately for fresh signed-out web visitors while auth initializes", () => {
    mocks.user = null;
    mocks.loading = true;
    mocks.search = "";
    const { rerender } = render(<Home />);
    expect(screen.getByRole("button", { name: "Welcome" })).toBeInTheDocument();
    expect(screen.queryByText("Preparing welcome")).toBeNull();
    const welcome = screen.getByRole("button", { name: "Welcome" });
    welcome.click();
    expect(mocks.push).toHaveBeenCalledWith("/login");

    // A tap may already have advanced the preview before the auth check completes.
    mocks.loading = false;
    rerender(<Home />);
    expect(screen.getByRole("button", { name: "Welcome" })).toBe(welcome);
    expect(welcome.closest("[data-guest-entry-fallback]")).toBeNull();
  });

  it("holds the session boot loader with Opening One copy for returning visitors with a prior session hint", () => {
    window.localStorage.setItem(PRIOR_AUTH_SESSION_HINT_KEY, "1");
    mocks.user = null;
    mocks.loading = true;
    mocks.search = "";
    render(<Home />);
    expect(screen.queryByText("Welcome")).toBeNull();
    expect(screen.getByText("Opening One")).toBeInTheDocument();
    expect(screen.queryByText("Preparing welcome")).toBeNull();
  });

  it("shows Opening One instead of Preparing welcome while a returning signed-in session loads", () => {
    mocks.user = { uid: "returning_user" };
    mocks.loading = true;
    mocks.search = "";
    render(<Home />);
    expect(screen.queryByText("Welcome")).toBeNull();
    expect(screen.getByText("Opening One")).toBeInTheDocument();
    expect(screen.queryByText("Preparing welcome")).toBeNull();
  });

  it("bypasses the guest intro for an already signed-in One invitation", async () => {
    mocks.search = "invite=one";
    render(<Home />);
    await screen.findByText("Chat workspace");
    expect(screen.queryByText("Welcome")).toBeNull();
  });

  it("enters the authenticated Chat workspace at the canonical root", async () => {
    const view = render(<Home />);

    await waitFor(() =>
      expect(screen.getByText("Chat workspace")).toBeTruthy(),
    );
    expect(mocks.resolveAfterLogin).toHaveBeenCalledTimes(1);
    expect(mocks.resolveAfterLogin).toHaveBeenCalledWith({
      userId: "returning_user",
      redirectPath: undefined,
      idToken: "redacted-id-token",
      phoneNumber: "+15555550100",
    });

    expect(mocks.replace).not.toHaveBeenCalled();
    view.rerender(<Home />);
    await Promise.resolve();
    expect(mocks.resolveAfterLogin).toHaveBeenCalledTimes(1);
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it("settles entry when StrictMode replays the admission effect", async () => {
    render(
      <StrictMode>
        <Home />
      </StrictMode>,
    );
    expect(await screen.findByText("Chat workspace")).toBeTruthy();
    expect(screen.queryByText("Opening chat")).toBeNull();
  });

  it("does not overwrite an invitation arrival after the home route unmounts", async () => {
    let settle!: (path: string) => void;
    mocks.resolveAfterLogin.mockReturnValue(
      new Promise((resolve) => {
        settle = resolve;
      }),
    );
    const view = render(<Home />);
    await waitFor(() => expect(mocks.resolveAfterLogin).toHaveBeenCalledOnce());
    // Committing an app-link route removes Home while its account lookup may
    // still be in flight. The old result must not steal the new destination.
    view.unmount();
    await act(async () => settle("/one/setup/connections"));
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it("honors a changed explicit destination for the same owner", async () => {
    const view = render(<Home />);
    await screen.findByText("Chat workspace");
    mocks.search = "redirect=%2Fone%2Fcalendar";
    mocks.resolveAfterLogin.mockResolvedValue("/one/calendar");
    view.rerender(<Home />);
    await waitFor(() =>
      expect(mocks.replace).toHaveBeenCalledWith("/one/calendar"),
    );
  });

  it("uses the bounded-retry token fetch, not a single-shot read, for a deep link (e.g. a referral redirect)", async () => {
    // A Firebase session can still be restoring a frame after a fresh
    // sign-in or a referral redirect lands here with `redirect` set. A
    // single null token read used to fail this resolution outright and
    // show "Unable to verify setup progress." Routing through
    // getIdTokenWithRetry (rather than the bare getIdToken) is what gives
    // that restoration a bounded retry before this screen gives up.
    mocks.search = "redirect=%2Fr%2Ffriend-code";
    mocks.resolveAfterLogin.mockResolvedValue("/r/friend-code");
    mocks.getIdTokenWithRetry.mockResolvedValue("redacted-id-token");

    render(<Home />);

    await waitFor(() =>
      expect(mocks.replace).toHaveBeenCalledWith("/r/friend-code"),
    );
    expect(mocks.getIdTokenWithRetry).toHaveBeenCalledTimes(1);
    expect(mocks.getIdToken).not.toHaveBeenCalled();
    expect(screen.queryByText(/unable to verify setup progress/i)).toBeNull();
  });

  it("uses the secure reconnect recovery when the bounded retry genuinely exhausts", async () => {
    mocks.getIdTokenWithRetry.mockResolvedValue(null);

    render(<Home />);

    expect(
      await screen.findByText(/reconnect to continue securely/i),
    ).toBeTruthy();
    expect(screen.queryByText(/unable to verify setup progress/i)).toBeNull();
    expect(mocks.resolveAfterLogin).not.toHaveBeenCalled();
    screen.getByRole("button", { name: "Sign out" }).click();
    expect(mocks.signOut).toHaveBeenCalledWith({ skipFcmCleanup: true });
  });

  it("holds signed-in routing behind the app-wide session recovery gate", async () => {
    mocks.sessionVerificationRequired = true;

    render(<Home />);

    expect(
      await screen.findByText(/reconnect to continue securely/i),
    ).toBeTruthy();
    expect(mocks.resolveAfterLogin).not.toHaveBeenCalled();
    screen.getByRole("button", { name: "Try again" }).click();
    expect(mocks.retrySessionVerification).toHaveBeenCalledTimes(1);
    screen.getByRole("button", { name: "Sign out" }).click();
    expect(mocks.signOut).toHaveBeenCalledWith({ skipFcmCleanup: true });
  });

  it("offers recovery when a native cold read cannot identify the account", async () => {
    mocks.user = null;
    mocks.sessionVerificationRequired = true;
    mocks.search = "invite=one";
    render(<Home />);
    expect(
      await screen.findByText(/reconnect to continue securely/i),
    ).toBeTruthy();
    expect(screen.queryByText("Welcome")).toBeNull();
    screen.getByRole("button", { name: "Sign out" }).click();
    expect(mocks.signOut).toHaveBeenCalledTimes(1);
    expect(mocks.signOut).toHaveBeenCalledWith({ skipFcmCleanup: true });
    expect(mocks.resolveAfterLogin).not.toHaveBeenCalled();
  });

  it("mounts VaultLockGuard immediately for a locked returning owner with cached vault presence while admission settles in background", async () => {
    let settle!: (path: string) => void;
    mocks.isVaultUnlocked = false;
    mocks.peekVaultPresence.mockReturnValue(true);
    mocks.resolveAfterLogin.mockReturnValue(
      new Promise<string>((resolve) => {
        settle = resolve;
      }),
    );

    render(<Home />);

    expect(screen.getByTestId("vault-lock-guard-mounted")).toBeInTheDocument();
    expect(screen.queryByText("Opening chat")).toBeNull();
    expect(screen.queryByText("Checking vault")).toBeNull();
    await waitFor(() => expect(mocks.resolveAfterLogin).toHaveBeenCalledTimes(1));

    // Background admission stays authoritative: a setup redirect still wins.
    await act(async () => settle("/one/setup/cloud"));
    expect(mocks.replace).toHaveBeenCalledWith("/one/setup/cloud");
  });

  it("holds a cold locked owner on the vault boot stage instead of workspace chat warmup", async () => {
    mocks.isVaultUnlocked = false;
    mocks.peekVaultPresence.mockReturnValue(null);
    mocks.resolveAfterLogin.mockReturnValue(new Promise<string>(() => undefined));

    render(<Home />);

    const loader = screen.getByText("Checking vault");
    expect(loader).toHaveAttribute("data-loader-stage", "vault");
    expect(screen.queryByText("Opening chat")).toBeNull();
  });

  it("still blocks explicit deep links behind admission resolution even when vault presence is cached", async () => {
    mocks.isVaultUnlocked = false;
    mocks.peekVaultPresence.mockReturnValue(true);
    mocks.search = "redirect=%2Fone%2Fcalendar";
    mocks.resolveAfterLogin.mockResolvedValue("/one/calendar");

    render(<Home />);

    await waitFor(() =>
      expect(mocks.replace).toHaveBeenCalledWith("/one/calendar"),
    );
  });

  it.each([
    ["UUID", "0b1f6c1e-3d4a-4c8b-9a51-6f2e7d8c9b0a"],
    ["32-hex", "0b1f6c1e3d4a4c8b9a516f2e7d8c9b0a"],
  ])("preserves a validated %s ?conversation= through the signed-out login redirect", (_shape, targetId) => {
    mocks.user = null;
    mocks.search = `conversation=${targetId}`;
    render(<Home />);
    screen.getByRole("button", { name: "Welcome" }).click();
    expect(mocks.push).toHaveBeenCalledWith(
      `/login?redirect=${encodeURIComponent(`/?conversation=${targetId}`)}`,
    );
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it.each(["../one/profile", "not-a-valid-id", "g".repeat(32)])(
    "drops malformed ?conversation=%s from the signed-out login redirect",
    (invalid) => {
      mocks.user = null;
      mocks.search = `conversation=${encodeURIComponent(invalid)}`;
      render(<Home />);
      screen.getByRole("button", { name: "Welcome" }).click();
      expect(mocks.push).toHaveBeenCalledWith("/login");
    },
  );
});
