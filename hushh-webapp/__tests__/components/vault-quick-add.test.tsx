import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SecretPlaceholderText } from "@/components/secrets/secret-placeholder-text";
import { VaultManualSecretDialog } from "@/components/secrets/vault-manual-secret-dialog";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { vaultAddIntent } from "@/lib/pkm/vault-add-intent";

const save = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: "fixture" }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({
  vaultKey: "fixture", getVaultKey: () => "fixture", getVaultOwnerToken: () => "fixture",
}) }));
vi.mock("@/lib/pkm/secrets-vault-service", () => ({ SecretsVaultService: { saveManualSecret: save } }));
beforeEach(() => { publishValidatedAuthSessionOwner("fixture"); save.mockReset().mockResolvedValue({ ok: true }); });
afterEach(() => { cleanup(); publishValidatedAuthSessionOwner(null); });

it("opens a blank passkey record from chat and only saves from the editor", async () => {
  render(<SecretPlaceholderText text="Save my passkey for example.org" />);
  fireEvent.click(screen.getByRole("button", { name: /Add passkey details/ }));
  const domain = await screen.findByLabelText("Website domain", {}, { timeout: 4000 });
  expect((domain as HTMLInputElement).value).toBe("");
  expect(screen.queryByTestId("vault-secret-value-input")).toBeNull();
  expect(screen.queryByTestId("vault-secret-toggle-shareable")).toBeNull();
  const enter = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  enter("Username", "test-owner");
  enter("Authenticator label", "Phone");
  enter("Recovery note (optional)", "See recovery folder");
  enter("Website domain", "example.org/path");
  const submit = screen.getByTestId("vault-secret-save-button") as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  enter("Website domain", "EXAMPLE.ORG");
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(submit);
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(save.mock.calls[0]![1]).toMatchObject({ kind: "passkey", notes: "See recovery folder",
    value: JSON.stringify({ rpDomain: "example.org", username: "test-owner", authenticator: "Phone" }) });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("opens a blank website editor and retires the draft on lock", async () => {
  render(<SecretPlaceholderText text="Please save my website login for example.org" />);
  fireEvent.click(screen.getByRole("button", { name: /Add website login/ }));
  const site = await screen.findByPlaceholderText("https://portal.example.com", {}, { timeout: 4000 });
  expect((site as HTMLInputElement).value).toBe("");
  act(() => { advanceVaultSessionEpoch(); });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(save).not.toHaveBeenCalled();
});

it("clears a previous secret when switching to Passkey and back", () => {
  render(<VaultManualSecretDialog open initial={null} onSave={save} onOpenChange={vi.fn()} />);
  fireEvent.change(screen.getByTestId("vault-secret-value-input"), { target: { value: "draft" } });
  fireEvent.click(screen.getByRole("radio", { name: "Passkey" }));
  expect(screen.queryByDisplayValue("draft")).toBeNull();
  fireEvent.click(screen.getByRole("radio", { name: "API Key / Token" }));
  expect((screen.getByTestId("vault-secret-value-input") as HTMLInputElement).value).toBe("");
});

it.each([
  "What is a passkey?",
  "Add a login button",
  "Don't save my password",
  "Remember to reset my password",
  "Add a reminder to change my password",
  "Add password rotation to my calendar tomorrow",
  "Schedule a login review tomorrow",
  "Add my login to my reminders",
  "Add password to my task list",
  "Save login as an email draft",
  "Add my password to my todo",
])(
  "leaves unrelated requests alone: %s", text => expect(vaultAddIntent(text)).toBeNull());

it.each([
  ["Save my passkey for example.org", "passkey"],
  ["Add my password to my vault", "login"],
  ["Store my passkey in my vault", "passkey"],
  ["Please save my website login for example.org", "login"],
])("routes direct vault add requests to the blank editor: %s", (text, expected) => {
  expect(vaultAddIntent(text)).toBe(expected);
});

it("re-enables the website login quick-add form after an unconfirmed save", async () => {
  const saveLogin = vi.fn().mockRejectedValueOnce(new Error("network")).mockResolvedValueOnce(true);
  const { SecretsVaultService } = await import("@/lib/pkm/secrets-vault-service");
  Object.assign(SecretsVaultService, { saveWebsiteLogin: saveLogin });
  render(<SecretPlaceholderText text="Please save my website login for example.org" />);
  fireEvent.click(screen.getByRole("button", { name: /Add website login/ }));
  const site = await screen.findByPlaceholderText("https://portal.example.com", {}, { timeout: 4000 });
  fireEvent.change(screen.getByLabelText("Login name"), { target: { value: "Example" } });
  fireEvent.change(site, { target: { value: "https://example.org" } });
  fireEvent.change(screen.getByLabelText(/Username/i), { target: { value: "alice" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "synthetic-pass" } });
  const submit = screen.getByRole("button", { name: "Save login" }) as HTMLButtonElement;
  fireEvent.click(submit);
  await waitFor(() => expect(saveLogin).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(submit.disabled).toBe(false));
  expect(submit.closest("fieldset")?.disabled).toBeFalsy();
  fireEvent.click(submit);
  await waitFor(() => expect(saveLogin).toHaveBeenCalledTimes(2));
});
