import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VaultLoginSaveCard } from "@/components/secrets/login-cards/vault-login-save-card";
import { cardMemory } from "@/lib/secrets/login-card-memory";
import { stageLoginCardPrefill, takeLoginCardPrefill } from "@/lib/secrets/login-chat-offer";
import type { WebsiteLoginInput, WebsiteLoginSummary } from "@/lib/pkm/website-credential";

const fixture = vi.hoisted(() => ({
  locked: false,
  save: vi.fn(async () => true),
  remove: vi.fn(async () => true),
  list: vi.fn(),
  read: vi.fn(),
}));

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { uid: "uid-1" }, userId: "uid-1" }) }));
vi.mock("@/components/vault/vault-unlock-dialog", () => ({ VaultUnlockDialog: () => null }));
vi.mock("@/lib/utils/browser-navigation", () => ({ requestInternalAppNavigation: vi.fn() }));
vi.mock("@/components/secrets/use-website-logins", () => ({
  useWebsiteLogins: () => ({
    locked: fixture.locked,
    message: null,
    shareContext: () => ({}),
    save: fixture.save,
    remove: fixture.remove,
  }),
}));
vi.mock("@/lib/pkm/secrets-vault-service", () => ({
  SecretsVaultService: { listWebsiteLogins: fixture.list, readWebsiteLogin: fixture.read },
}));

const SECRET_ID = "sec_00000000000000a1";
const summary = (revision: number): WebsiteLoginSummary => ({
  id: SECRET_ID, label: "netflix.com", username: "manish@example.com", boundOrigins: ["https://netflix.com"],
  revision, updatedAt: "2026-12-30T00:00:00Z", staySignedInEnabled: true,
});
const stored: WebsiteLoginInput = {
  label: "netflix.com", boundOrigins: ["https://netflix.com"], username: "manish@example.com", password: "old-pass",
  notes: "recovery answer: blue whale", totpSecret: "A".repeat(16), staySignedInEnabled: true,
};

function rememberSaved(revision: number) {
  cardMemory("uid-1", "offer-1").write({ state: "saved", secretId: SECRET_ID, revision });
}

describe("VaultLoginSaveCard", () => {
  beforeEach(() => {
    fixture.locked = false;
    fixture.save.mockClear();
    fixture.remove.mockClear();
    fixture.list.mockReset().mockResolvedValue([summary(2)]);
    fixture.read.mockReset().mockResolvedValue(stored);
  });
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  it("keeps notes, the authenticator key and settings when a login is edited from the card", async () => {
    rememberSaved(2);
    render(<VaultLoginSaveCard offerId="offer-1" website="netflix.com" live />);

    fireEvent.click(await screen.findByRole("button", { name: /edit/i }));
    fireEvent.click(await screen.findByRole("button", { name: /save changes/i }));

    await waitFor(() => expect(fixture.save).toHaveBeenCalledTimes(1));
    const [input, existing] = fixture.save.mock.calls[0] as unknown as [WebsiteLoginInput, WebsiteLoginSummary];
    expect(input).toMatchObject({
      notes: "recovery answer: blue whale",
      totpSecret: "A".repeat(16),
      staySignedInEnabled: true,
      password: "old-pass",
      username: "manish@example.com",
    });
    expect(existing.id).toBe(SECRET_ID);
  });

  it("keeps only the outcome and record id on the device", async () => {
    rememberSaved(2);
    render(<VaultLoginSaveCard offerId="offer-1" website="netflix.com" live />);
    await screen.findByText(/manish@example\.com · Password saved/);
    const kept = Object.entries(window.localStorage).map(([, value]) => value).join("\n");
    expect(kept).not.toContain("manish@example.com");
    expect(kept).not.toContain("netflix");
  });

  it("shows no username while Vault is locked", async () => {
    fixture.locked = true;
    rememberSaved(2);
    render(<VaultLoginSaveCard offerId="offer-1" website="netflix.com" live />);
    expect(await screen.findByText("Password saved")).toBeTruthy();
    expect(screen.queryByText(/manish@example\.com/)).toBeNull();
    expect(fixture.list).not.toHaveBeenCalled();
  });

  it("will not undo a login that changed in Vault after the card saved it", async () => {
    rememberSaved(2);
    fixture.list.mockResolvedValue([summary(5)]);
    render(<VaultLoginSaveCard offerId="offer-1" website="netflix.com" live />);

    fireEvent.click(await screen.findByRole("button", { name: /undo/i }));

    expect(await screen.findByText(/changed in Vault after it was saved here/)).toBeTruthy();
    expect(fixture.remove).not.toHaveBeenCalled();
  });

  it("clears username, password and editingInput from memory when Vault locks mid-edit", async () => {
    rememberSaved(2);
    const { rerender } = render(<VaultLoginSaveCard offerId="offer-1" website="netflix.com" live />);

    fireEvent.click(await screen.findByRole("button", { name: /edit/i }));
    const userField = (await screen.findByLabelText("Username or email")) as HTMLInputElement;
    const passField = screen.getByLabelText("Password") as HTMLInputElement;
    expect(userField.value).toBe("manish@example.com");
    expect(passField.value).toBe("old-pass");

    fixture.locked = true;
    rerender(<VaultLoginSaveCard offerId="offer-1" website="netflix.com" live />);
    expect(screen.queryByLabelText("Username or email")).toBeNull();
    expect(screen.getByText("Password saved")).toBeTruthy();

    fixture.locked = false;
    rerender(<VaultLoginSaveCard offerId="offer-1" website="netflix.com" live />);
    // Must stay out of edit mode after lock/unlock rather than retaining editingInput in state.
    expect(screen.queryByRole("button", { name: /save changes/i })).toBeNull();
    expect(screen.getByTestId("vault-login-saved-name").className).toContain("break-words");
    expect(screen.getByTestId("vault-login-saved-name").className).not.toContain("truncate");
  });

  it("fills in a password typed into chat only once Vault is unlocked", async () => {
    fixture.locked = true;
    const typed = ["pass", "word", "-42"].join("");
    stageLoginCardPrefill("offer-typed", { ownerUserId: "uid-1", username: "manish@example.com", password: typed });
    const { container, rerender } = render(<VaultLoginSaveCard offerId="offer-typed" website="netflix.com" live />);
    expect(container.querySelector<HTMLInputElement>('input[type="password"]')?.value ?? "").toBe("");

    fixture.locked = false;
    rerender(<VaultLoginSaveCard offerId="offer-typed" website="netflix.com" live />);
    await waitFor(() => expect(container.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe(typed));
    expect(window.localStorage.getItem("hussh:vault-login-cards:uid-1") ?? "").not.toContain(typed);
  });

  it("drops a staged password when the locked card leaves, so a later unlock cannot bring it back", () => {
    fixture.locked = true;
    stageLoginCardPrefill("offer-gone", { ownerUserId: "uid-1", username: "", password: "pw-gone-1" });
    const { unmount } = render(<VaultLoginSaveCard offerId="offer-gone" website="netflix.com" live />);
    unmount();
    expect(takeLoginCardPrefill("offer-gone", "uid-1")).toBeNull();
  });

  it("drops staged passwords when Vault locks again or the app is hidden", () => {
    const { rerender } = render(<VaultLoginSaveCard offerId="offer-a" website="netflix.com" live />);
    stageLoginCardPrefill("offer-other", { ownerUserId: "uid-1", username: "", password: "pw-other-1" });
    fixture.locked = true;
    rerender(<VaultLoginSaveCard offerId="offer-a" website="netflix.com" live />);
    expect(takeLoginCardPrefill("offer-other", "uid-1")).toBeNull();

    stageLoginCardPrefill("offer-other", { ownerUserId: "uid-1", username: "", password: "pw-other-2" });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      document.dispatchEvent(new Event("visibilitychange"));
    } finally {
      visibility.mockRestore();
    }
    expect(takeLoginCardPrefill("offer-other", "uid-1")).toBeNull();
  });

  it("fills in instagram.com for a bare site name and saves it", async () => {
    const { container } = render(<VaultLoginSaveCard offerId="offer-site" website="instagram" live />);
    const site = screen.getByLabelText("Website") as HTMLInputElement;
    expect(site.value).toBe("instagram.com");
    expect(screen.getByTestId("vault-login-save-why").textContent).toBe("Add the password.");
    fireEvent.change(container.querySelector('input[type="password"]')!, { target: { value: "pw-site-1" } });
    expect(screen.queryByTestId("vault-login-save-why")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /save to vault/i }));
    await waitFor(() => expect(fixture.save).toHaveBeenCalledTimes(1));
    const [input] = fixture.save.mock.calls[0] as unknown as [WebsiteLoginInput];
    expect(input.boundOrigins).toEqual(["https://instagram.com"]);
  });

  it("tells the owner how to fix a website it can't save", () => {
    const { container } = render(<VaultLoginSaveCard offerId="offer-bad" website="netflix.com" live />);
    fireEvent.change(container.querySelector('input[type="password"]')!, { target: { value: "pw-bad-1" } });
    const site = screen.getByLabelText("Website");
    fireEvent.change(site, { target: { value: "my bank" } });
    expect(screen.getByTestId("vault-login-save-why").textContent).toBe("Use the full website, like netflix.com.");
    expect(site.getAttribute("aria-invalid")).toBe("true");
    expect((screen.getByRole("button", { name: /save to vault/i }) as HTMLButtonElement).disabled).toBe(true);
  });
});
