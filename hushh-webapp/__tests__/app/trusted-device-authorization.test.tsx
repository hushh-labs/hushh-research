import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  user: null as { uid: string } | null,
  loading: false,
  params: new URLSearchParams(),
  bootstrap: vi.fn(),
  navigate: vi.fn(),
  approve: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useSearchParams: () => mocks.params }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: mocks.user, loading: mocks.loading, sessionVerificationRequired: false }) }));
vi.mock("@/lib/services/pre-vault-user-state-service", () => ({ PreVaultUserStateService: { bootstrapState: mocks.bootstrap, hasExplicitIncompleteSetup: (s: { setupCompleted: boolean }) => s.setupCompleted === false } }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { authorizeTrustedDevice: mocks.approve } }));
vi.mock("@/lib/utils/browser-navigation", () => ({ assignWindowLocation: mocks.navigate }));
vi.mock("@/lib/auth/use-session-chrome-suppression", () => ({ useSessionChromeSuppression: vi.fn() }));
vi.mock("@/lib/vault/trusted-device-passkey-handoff", () => ({ buildTrustedDevicePasskeyHandoff: vi.fn() }));
vi.mock("@/components/app-ui/native-route-marker", () => ({ NativeRouteMarker: () => null }));
import { normalizeInternalRouteHref } from "@/lib/navigation/routes";
import Page from "@/app/one/profile/security/devices/authorize/page";
beforeEach(() => {
  vi.clearAllMocks();
  mocks.user = null;
  mocks.loading = false;
  mocks.params = new URLSearchParams({ redirect_uri: "http://127.0.0.1:55573/callback", code_challenge: "synthetic", device_public_key: "synthetic", device_name: "Test device", state: "synthetic_state_123456" });
});
it("lets a signed-out person sign in and return to the same approval", async () => {
  mocks.params.set("device_name", "Ana's Mac & mini + 50%");
  mocks.params.set("unrelated", "dropped");
  const page = render(<Page />);
  expect(screen.getByText(/come back here to approve this computer/)).toBeTruthy();
  const login = new URL(screen.getByRole("link", { name: "Sign in to One" }).getAttribute("href")!, "https://one.example");
  expect(login.pathname).toBe("/login");
  // The login page accepts this address as it is, so the return cannot fall back to home.
  const returnTo = login.searchParams.get("redirect")!;
  expect(normalizeInternalRouteHref(returnTo)).toBe(returnTo);
  const approval = new URL(returnTo, "https://one.example");
  expect(approval.pathname).toBe("/one/profile/security/devices/authorize");
  mocks.params.delete("unrelated");
  expect(Object.fromEntries(approval.searchParams)).toEqual({
    ...Object.fromEntries(mocks.params), code_challenge_method: "S256", platform: "macos",
  });
  // The computer is still waiting: nothing ended the attempt and nothing was approved.
  expect(mocks.navigate).not.toHaveBeenCalled();
  expect(mocks.approve).not.toHaveBeenCalled();
  page.unmount();

  mocks.user = { uid: "owner" };
  mocks.params = approval.searchParams;
  mocks.bootstrap.mockResolvedValue({ userId: "owner", hasVault: true, phoneVerified: true, setupCompleted: true });
  render(<Page />);
  expect(((await screen.findByRole("button", { name: "Approve device" })) as HTMLButtonElement).disabled).toBe(false);
  expect(screen.getByText("Ana's Mac & mini + 50%")).toBeTruthy();
  expect(screen.getByText(/Profile > Trusted devices/)).toBeTruthy();
  expect(mocks.approve).not.toHaveBeenCalled();
});
it("does not promise a return from an incomplete approval link", () => {
  mocks.params.delete("state");
  render(<Page />);
  expect(screen.getByText("This approval link is incomplete")).toBeTruthy();
  expect(screen.queryByRole("link")).toBeNull();
  expect(mocks.navigate).not.toHaveBeenCalled();
});
it("shows the same first text as the server when sign-in settles before hydration", async () => {
  mocks.loading = true;
  const container = document.createElement("div");
  container.innerHTML = renderToString(<Page />);
  document.body.append(container);
  mocks.loading = false;
  const recovered = vi.fn();
  const page = render(<Page />, { container, hydrate: true, onRecoverableError: recovered });
  expect(await screen.findByRole("link", { name: "Sign in to One" })).toBeTruthy();
  expect(recovered).not.toHaveBeenCalled();
  page.unmount();
  container.remove();
});
it("does not end enrollment before auth restoration completes", () => {
  mocks.loading = true;
  render(<Page />);
  expect(screen.getByText("Checking your account")).toBeTruthy();
  expect(mocks.navigate).not.toHaveBeenCalled();
});
it("does not send a failed enrollment to an external redirect", () => {
  mocks.params.set("redirect_uri", "https://example.com/callback");
  render(<Page />);
  expect(mocks.navigate).not.toHaveBeenCalled();
});
it.each([
  [{ phoneVerified: true, setupCompleted: false }, "Continue setup", "/login"],
  [{ phoneVerified: false, setupCompleted: true }, "Verify phone", "/one/profile/account/phone"],
])("ends incomplete setup without approving the device: %j", async (missing, action, href) => {
  mocks.user = { uid: "owner" };
  mocks.bootstrap.mockResolvedValue({ userId: "owner", hasVault: true, ...missing });
  render(<Page />);
  // A signed-in owner is sent to the missing step, never asked to sign in again.
  expect((await screen.findByRole("link", { name: action })).getAttribute("href")).toBe(href);
  expect(screen.queryByText(/Sign in to One/)).toBeNull();
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1));
  expect(new URL(mocks.navigate.mock.calls[0][0]).searchParams.get("error")).toBe("account_setup_required");
  expect(mocks.approve).not.toHaveBeenCalled();
});
it.each([
  ["windows", "your Windows computer"],
  ["linux", "your Linux computer"],
  ["macos", "your Mac"],
])("names the %s computer and asks for an agent update when it is too old", async (platform, name) => {
  mocks.params.set("platform", platform);
  mocks.user = { uid: "owner" };
  mocks.bootstrap.mockResolvedValue({ userId: "owner", hasVault: true, phoneVerified: true, setupCompleted: true });
  mocks.approve.mockResolvedValue(Response.json(
    { detail: { code: "TRUSTED_DEVICE_UNSUPPORTED_PLATFORM", message: "server words" } }, { status: 409 },
  ));
  render(<Page />);
  fireEvent.click(await screen.findByRole("button", { name: "Approve device" }));
  expect(await screen.findByText("Update your private agent before using a Windows or Linux computer.")).toBeTruthy();
  expect(screen.getByText(`Approve this computer to use One. Your password stays on ${name}.`)).toBeTruthy();
  expect(mocks.navigate).not.toHaveBeenCalled();
});
