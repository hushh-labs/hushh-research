/** Guards that the browser step runs only for the app's own account, and returns only "done" to this computer. */
import { createHash } from "node:crypto";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: {} as Record<string, unknown>,
  params: new URLSearchParams(),
  navigate: vi.fn(),
  signOut: vi.fn(),
  sync: vi.fn(),
  unlocked: true,
}));
vi.mock("next/navigation", () => ({ useSearchParams: () => mocks.params }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => mocks.auth }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ isVaultUnlocked: mocks.unlocked }) }));
vi.mock("@/lib/utils/browser-navigation", () => ({ assignWindowLocation: mocks.navigate }));
vi.mock("@/lib/auth/use-session-chrome-suppression", () => ({ useSessionChromeSuppression: vi.fn() }));
vi.mock("@/lib/services/account-identity-service", () => ({
  AccountIdentityService: { syncCurrentUser: mocks.sync },
}));
vi.mock("@/components/auth/use-phone-recovery-handoff", () => ({ usePhoneRecoveryHandoff: () => ({}) }));
vi.mock("@/components/profile/use-account-phone-binding", () => ({
  useAccountPhoneBinding: () => ({ status: "missing", providerPhone: null, linkedPhone: null }),
}));
vi.mock("@/components/auth/phone-verification-flow", () => ({
  PhoneVerificationFlow: ({ mode, onCompleted }: { mode: string; onCompleted: () => Promise<void> }) => (
    <button onClick={() => void onCompleted()}>Verified {mode}</button>
  ),
}));
vi.mock("@/components/consent/hosted-document-panel", () => ({
  HostedDocumentPanel: ({ requestId, onChanged }: { requestId: string; onChanged: () => void }) => (
    <button onClick={onChanged}>Prepared {requestId}</button>
  ),
}));
vi.mock("@/components/vault/vault-unlock-dialog", () => ({
  VaultUnlockDialog: ({ open }: { open: boolean }) => (open ? <p>Vault password</p> : null),
}));

import Page from "@/app/desktop/continue/page";
import { normalizeInternalRouteHref } from "@/lib/navigation/routes";

const SALT = "s".repeat(43);
const STATE = "synthetic_state_123456";
const REQUEST = "11111111-1111-4111-8111-111111111111";
const DONE = `http://127.0.0.1:49152/done?code=done&state=${STATE}`;
const mark = (userId: string) =>
  `${SALT}.${createHash("sha256").update(`${SALT}:${userId}`).digest("base64url")}`;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.unlocked = true;
  mocks.auth = { user: { uid: "firebase-ana" }, userId: "ana", loading: false, signOut: mocks.signOut };
  mocks.params = new URLSearchParams({
    task: "phone", account: mark("ana"), challenge: "c".repeat(43), state: STATE, port: "49152",
  });
});

it("returns only done after the phone check reached the server", async () => {
  render(<Page />);
  fireEvent.click(await screen.findByRole("button", { name: "Verified link" }));
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(DONE));
  expect(mocks.sync).toHaveBeenCalledBefore(mocks.navigate);
});

it("prepares documents with the browser's own vault", async () => {
  mocks.params.set("task", "documents");
  mocks.params.set("request", REQUEST);
  mocks.unlocked = false;
  const view = render(<Page />);
  fireEvent.click(await screen.findByRole("button", { name: "Unlock vault" }));
  expect(screen.getByText("Vault password")).toBeTruthy();
  mocks.unlocked = true;
  view.rerender(<Page />);
  fireEvent.click(screen.getByRole("button", { name: `Prepared ${REQUEST}` }));
  expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(DONE);
});

it("lets the person go back without finishing", async () => {
  render(<Page />);
  fireEvent.click(await screen.findByRole("button", { name: "Back to the One app" }));
  expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(DONE);
});

it("stops when the browser has another account, and doesn't say whose", async () => {
  mocks.params.set("account", mark("ben"));
  render(<Page />);
  expect(await screen.findByText("This is a different account")).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/ana|ben\b/);
  expect(screen.queryByRole("button", { name: /Verified|Back to/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Use another account" }));
  const { redirectTo } = mocks.signOut.mock.calls[0]![0] as { redirectTo: string };
  const back = new URL(redirectTo, "https://one.example").searchParams.get("redirect")!;
  expect(normalizeInternalRouteHref(back)).toBe(back);
  expect(back).toContain("/desktop/continue?");
});

it("checks the account again when it changes", async () => {
  const view = render(<Page />);
  await screen.findByRole("button", { name: "Verified link" });
  mocks.auth = { ...mocks.auth, userId: "ben" };
  view.rerender(<Page />);
  expect(screen.queryByRole("button", { name: "Verified link" })).toBeNull();
  expect(await screen.findByText("This is a different account")).toBeTruthy();
});

it("asks a signed-out person to sign in first", async () => {
  mocks.auth = { user: null, userId: null, loading: false, signOut: mocks.signOut };
  render(<Page />);
  expect(await screen.findByRole("link", { name: "Sign in to One" })).toBeTruthy();
});

it.each([
  ["port", "80"],
  ["port", "49152@evil.example"],
  ["state", "short"],
  ["account", "ana"],
  ["task", "other"],
  ["task", "documents"],
])("refuses a link with %s=%s", (name, value) => {
  mocks.params.set(name, value);
  render(<Page />);
  expect(screen.getByText("Link not valid")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});
