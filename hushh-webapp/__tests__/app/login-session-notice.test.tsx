import { Capacitor } from "@capacitor/core";
import { StrictMode, type ReactElement } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  routeReplace: vi.fn(),
  historyReplace: vi.fn(),
  search: "",
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  toastSuccess: vi.fn(),
  optionalAuth: null as { user?: unknown; accountRegistration?: unknown } | null,
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => {
    if (!mocks.optionalAuth) {
      throw new Error("useAuth must be used within an AuthProvider");
    }
    return mocks.optionalAuth;
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mocks.routeReplace }),
  useSearchParams: () => new URLSearchParams(mocks.search),
}));

vi.mock("sonner", () => ({
  toast: { error: mocks.toastError, info: mocks.toastInfo, success: mocks.toastSuccess },
}));

vi.mock("@/components/onboarding/AuthStep", () => ({
  // Like the real screen, the notice renders inside the sign-in surface.
  AuthStep: ({ redirectPath, browserHandoff, notice }: { redirectPath: string; browserHandoff?: ReactElement; notice?: ReactElement | null }) => browserHandoff ?? (
    <>{notice}<div data-testid="redirect-path">{redirectPath || "organic"}</div></>
  ),
}));

vi.mock("@/components/app-ui/native-route-marker", () => ({
  NativeRouteMarker: () => null,
}));

vi.mock("@/lib/agent/local-onboarding-actions", () => ({ useLocalOnboardingActionHandler: vi.fn() }));

import { clearPendingAttribution, readPendingAttribution } from "@/lib/referral/pending-attribution";
import LoginPage from "@/app/login/page";

describe("login terminal-session notice", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mocks.historyReplace.mockReset();
    vi.spyOn(window.history, "replaceState").mockImplementation(
      mocks.historyReplace,
    );
    mocks.toastError.mockReset();
    mocks.toastInfo.mockReset();
    mocks.toastSuccess.mockReset();
    mocks.search = "";
    mocks.optionalAuth = null;
  });

  it("offers a clean handoff on mobile web but never intercepts Capacitor", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (iPhone) Mobile Instagram 332");
    const native = vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    mocks.search = "redirect=%2Fone%2Ffiles&code=private&state=transient";
    const view = render(<LoginPage />);
    expect(screen.getByTestId("redirect-path")).toHaveTextContent("/one/files");
    expect(screen.queryByRole("link", { name: "Open in Safari" })).toBeNull();

    native.mockReturnValue(false);
    view.rerender(<LoginPage />);
    const link = window.location.origin + "/login?redirect=%2Fone%2Ffiles";
    expect(screen.getByRole("link", { name: "Open in Safari" })).toHaveAttribute("href", "x-safari-" + link);
    // Embedded browsers may have no clipboard permission.
    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
    expect(await screen.findByRole("textbox")).toHaveValue(link);
  });

  it("restores the pending referral in a fresh browser and removes only its fragment", () => {
    const id = "896515a9-4daf-4355-87c7-b3c1a4d15689";
    mocks.search = "redirect=%2Fone";
    const path = "/login?" + mocks.search;
    window.history.pushState(null, "", path + "#referral=" + id);
    try {
      render(<LoginPage />);
      expect(readPendingAttribution()).toBe(id);
      expect(mocks.historyReplace).toHaveBeenCalledExactlyOnceWith(window.history.state, "", path);
    } finally {
      clearPendingAttribution();
      window.history.pushState(null, "", "/");
    }
  });

  it("shows account-not-found once and consumes only its query parameter", async () => {
    mocks.search = "redirect=%2Fone%2Ffeed&auth_notice=account_not_found";

    render(
      <StrictMode>
        <LoginPage />
      </StrictMode>,
    );

    expect(screen.getByTestId("redirect-path").textContent).toBe("/one/feed");
    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledTimes(1);
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Account not found. Redirecting you to login screen.",
        { id: "auth-session-account-not-found" },
      );
      expect(mocks.historyReplace).toHaveBeenCalledTimes(1);
      expect(mocks.historyReplace).toHaveBeenCalledWith(
        window.history.state,
        "",
        "/login?redirect=%2Fone%2Ffeed",
      );
    });
  });

  it("uses neutral copy for a generic invalid session", async () => {
    mocks.search = "auth_notice=session_invalid";

    render(<LoginPage />);

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Your session is no longer valid. Please sign in again.",
        { id: "auth-session-invalid" },
      ),
    );
    expect(mocks.historyReplace).toHaveBeenCalledWith(
      window.history.state,
      "",
      "/login",
    );
  });

  it("confirms deletion to the initiating client after secure sign-out", async () => {
    mocks.search = "auth_notice=account_deleted";

    render(<LoginPage />);

    // One message, in one place: the in-flow banner above sign-in, never a floating toast too.
    expect(screen.getByRole("status")).toHaveTextContent("Account deleted. You can now start fresh.");
    expect(screen.getAllByRole("status")).toHaveLength(1);
    await waitFor(() => expect(mocks.historyReplace).toHaveBeenCalled());
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(screen.getByRole("status")).not.toHaveTextContent("Contact support");
    expect(mocks.historyReplace).toHaveBeenCalledWith(
      window.history.state,
      "",
      "/login",
    );
  });

  it("labels accepted cleanup as pending after sign-out", async () => {
    mocks.search = "auth_notice=account_deletion_requested";
    render(<LoginPage />);

    expect(screen.getByRole("status")).toHaveTextContent("Deleting your account…");
    await waitFor(() => expect(mocks.historyReplace).toHaveBeenCalled());
    expect(mocks.toastInfo).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it("keeps confirmed fresh start visible as one in-flow message", async () => {
    mocks.search = "auth_notice=account_deleted_ready_to_start_fresh";
    render(<LoginPage />);

    expect(screen.getByRole("status")).toHaveTextContent("Account deleted. You can now start fresh.");
    await waitFor(() => expect(mocks.historyReplace).toHaveBeenCalled());
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it("shows pending identity cleanup without inviting a new account", async () => {
    mocks.search = "auth_notice=account_deletion_finishing";
    render(<LoginPage />);

    expect(screen.getByRole("status")).toHaveTextContent("Account removal still needs attention");
    expect(screen.getByRole("status")).not.toHaveTextContent("start fresh");
    await waitFor(() => expect(mocks.historyReplace).toHaveBeenCalled());
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("explains a fail-closed sign-out without claiming uncertain deletion succeeded", async () => {
    mocks.search = "auth_notice=account_deletion_uncertain";

    render(<LoginPage />);

    expect(screen.getByRole("status")).toHaveTextContent(
      "We couldn't confirm whether account deletion finished. For your security, we signed you out and won't retry it automatically. Please check your connection before signing in again.",
    );
    await waitFor(() => expect(mocks.historyReplace).toHaveBeenCalled());
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.historyReplace).toHaveBeenCalledWith(
      window.history.state,
      "",
      "/login",
    );
  });

  it("silently scrubs an untrusted notice value", async () => {
    mocks.search = "auth_notice=raw+backend+failure";

    render(<LoginPage />);

    await waitFor(() =>
      expect(mocks.historyReplace).toHaveBeenCalledWith(
        window.history.state,
        "",
        "/login",
      ),
    );
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("leaves an organic login URL alone", () => {
    render(<LoginPage />);

    expect(screen.getByTestId("redirect-path").textContent).toBe("organic");
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.historyReplace).not.toHaveBeenCalled();
  });
  it.each(["account_deletion_identity_retained", "account_deletion_finishing", "account_deletion_uncertain"])("preserves a visible %s notice after the deletion panel is gone", async code => {
    mocks.search = `auth_notice=${code}`;
    render(<LoginPage />);
    expect(screen.getByRole("status")).toBeVisible();
    if (code === "account_deletion_identity_retained") expect(screen.getByRole("status")).toHaveTextContent("will not be removed automatically");
    await waitFor(() => expect(mocks.historyReplace).toHaveBeenCalledWith(window.history.state, "", "/login"));
    expect(screen.getByRole("status")).toBeVisible();
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(screen.queryByText("Create a new account")).toBeNull();
  });

});

it("separates deleted account from pending cloud erasure and requires deliberate fresh sign-in", () => {
  mocks.search = "auth_notice=account_deleted_cloud_pending";
  render(<LoginPage />);
  expect(screen.getByRole("status")).toHaveTextContent("Account deleted. Some cloud cleanup is still finishing.");
  expect(screen.queryByTestId("redirect-path")).toBeNull();
  fireEvent.click(screen.getByRole("button", {name: "Start fresh"}));
  expect(screen.getByTestId("redirect-path")).toHaveTextContent("organic");
});
it("lets a deleted account leave without starting signup or claiming cloud erasure", () => {
  mocks.search = "auth_notice=account_deleted_cloud_pending";
  render(<LoginPage />);
  fireEvent.click(screen.getByRole("button", {name: "Done"}));
  expect(mocks.routeReplace).toHaveBeenCalledWith("/");
  expect(screen.queryByTestId("redirect-path")).toBeNull();
});
it("retires the outer deletion notice once signed-in recovery or Start fresh mounts", () => {
  mocks.optionalAuth = null;
  mocks.search = "auth_notice=account_deletion_requested";
  const view = render(<LoginPage />);
  expect(screen.getByRole("status")).toHaveTextContent("Deleting your account…");
  mocks.optionalAuth = { user: { uid: "fresh-user" }, accountRegistration: { status: "deleted_ready_to_start_fresh" } };
  view.rerender(<LoginPage />);
  expect(screen.queryByRole("status")).toBeNull();
});
