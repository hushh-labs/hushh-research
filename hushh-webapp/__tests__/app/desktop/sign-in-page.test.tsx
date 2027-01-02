/** Guards that only a click approves a desktop sign-in, and that the code can only go to this computer. */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  user: null as { uid: string; email: string } | null,
  params: new URLSearchParams(),
  approve: vi.fn(),
  pair: vi.fn(),
  navigate: vi.fn(),
  signOut: vi.fn(),
  google: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useSearchParams: () => mocks.params }));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: mocks.user, loading: false, signOut: mocks.signOut }),
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: { authorizeTrustedDevice: mocks.pair, approveDesktopSignIn: mocks.approve },
}));
vi.mock("@/lib/services/auth-service", () => ({ AuthService: {} }));
vi.mock("@/lib/utils/browser-navigation", () => ({ assignWindowLocation: mocks.navigate }));
vi.mock("@/lib/one/google-mail-browser-connect", () => ({ requestHostedBrowserGoogleCode: mocks.google }));
vi.mock("@/lib/auth/use-session-chrome-suppression", () => ({
  useSessionChromeSuppression: vi.fn(),
}));

import Page from "@/app/desktop/sign-in/page";
import { normalizeInternalRouteHref } from "@/lib/navigation/routes";
import { PostAuthRouteService } from "@/lib/services/post-auth-route-service";

const CHALLENGE = "c".repeat(43);
const STATE = "synthetic_state_123456";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.user = { uid: "owner", email: "ana@example.com" };
  mocks.params = new URLSearchParams({
    challenge: CHALLENGE, state: STATE, port: "49152",
  });
  mocks.approve.mockResolvedValue("dsc_code");
});

it("names the account and approves only after a click", async () => {
  render(<Page />);
  expect(await screen.findByText("ana@example.com")).toBeTruthy();
  expect(mocks.approve).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Authorize" }));

  await waitFor(() =>
    expect(mocks.navigate).toHaveBeenCalledWith(
      `http://127.0.0.1:49152/done?code=dsc_code&state=${STATE}`,
    ),
  );
  expect(mocks.approve).toHaveBeenCalledExactlyOnceWith(CHALLENGE);
});

it.each([
  ["port", "80"],
  ["port", "65536"],
  ["port", "49152@evil.example"],
  ["port", "4915.5"],
  ["port", ""],
  ["state", "short"],
  ["state", `${STATE}&code=other`],
  ["challenge", "short"],
])("refuses a link with %s=%s", (name, value) => {
  mocks.params.set(name, value);
  render(<Page />);
  expect(screen.getByText("Link not valid")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

it("sends a signed-out person through One's sign-in and back", async () => {
  mocks.user = null;
  render(<Page />);
  const link = await screen.findByRole("link", { name: "Sign in to One" });
  const login = new URL(link.getAttribute("href")!, "https://one.example");
  const returnTo = login.searchParams.get("redirect")!;

  expect(login.pathname).toBe("/login");
  expect(normalizeInternalRouteHref(returnTo)).toBe(returnTo);
  expect(new URL(returnTo, "https://one.example").searchParams.get("challenge")).toBe(CHALLENGE);
  // No setup or phone step may replace the approval the person is in the middle of.
  await expect(
    PostAuthRouteService.resolveAfterLogin({ userId: "owner", redirectPath: returnTo }),
  ).resolves.toBe(returnTo);
  expect(mocks.approve).not.toHaveBeenCalled();
});

it("shows a refusal and stays on the page", async () => {
  mocks.approve.mockRejectedValue(new Error("Desktop sign-in is not available here."));
  render(<Page />);
  fireEvent.click(await screen.findByRole("button", { name: "Authorize" }));

  expect((await screen.findByRole("alert")).textContent).toBe("Desktop sign-in is not available here.");
  expect(mocks.navigate).not.toHaveBeenCalled();
});

it("hands the app Google's code for its private agent, without a One sign-in", async () => {
  mocks.user = null;
  mocks.google.mockResolvedValue("4/0google_code");
  const client = "1234567890-abcdefgh12345678.apps.googleusercontent.com";
  mocks.params.set("client", client);
  mocks.params.set("scopes", "openid email");
  render(<Page />);
  fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));

  await waitFor(() =>
    expect(mocks.navigate).toHaveBeenCalledWith(
      `http://127.0.0.1:49152/done?code=4%2F0google_code&state=${STATE}`,
    ),
  );
  expect(mocks.google).toHaveBeenCalledWith(client, ["openid", "email"], expect.any(Function));
  expect(mocks.approve).not.toHaveBeenCalled();
});

it("approves a desktop key only after a click and returns the pairing code to loopback", async () => {
  const pair = "A".repeat(122) + "==";
  mocks.params.set("pair", pair);
  mocks.params.set("platform", "windows");
  mocks.pair.mockResolvedValue(new Response(JSON.stringify({
    redirect_url: `http://127.0.0.1:49152/done?code=tdc_synthetic&state=${STATE}`,
  })));
  render(<Page />);
  expect(mocks.pair).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", { name: "Pair computer" }));
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith(
    `http://127.0.0.1:49152/done?code=tdc_synthetic&state=${STATE}`,
  ));
  expect(mocks.pair).toHaveBeenCalledWith(expect.objectContaining({
    device_public_key: pair, platform: "windows", code_challenge: CHALLENGE, state: STATE,
  }));
  expect(mocks.approve).not.toHaveBeenCalled();
});
