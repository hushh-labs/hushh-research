import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { SecretShareOpenPanel } from "@/components/secrets/secret-share-open-panel";
import {
  InformationExchangeError,
  InformationExchangeService,
  createFragmentSecretSharePayload,
} from "@/lib/services/information-exchange-service";

const getIdTokenMock = vi.fn(async () => "firebase-jwt-token");
let mockUser: { getIdToken: () => Promise<string> } | null = { getIdToken: getIdTokenMock };

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: mockUser, userId: mockUser ? "recipient-1" : null }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ getVaultOwnerToken: () => null }),
}));

const TEST_SHARE_ID = `secsh_${"a".repeat(24)}`;
const TEST_SECRET_ID = `sec_${"a".repeat(16)}`;

describe("SecretShareOpenPanel", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockUser = { getIdToken: getIdTokenMock };
    window.history.replaceState(null, "", `/one/documents/open?secret=${TEST_SHARE_ID}`);
  });

  it("extracts #k= from hash, scrubs URL history, decrypts client-side, and logs copied event", async () => {
    const sealed = await createFragmentSecretSharePayload({
      secretId: TEST_SECRET_ID,
      plaintext: "schwab-demo-passphrase",
      labelHint: "Schwab brokerage login",
      maxViews: 3,
    });
    window.history.replaceState(
      null,
      "",
      `/one/documents/open?secret=${TEST_SHARE_ID}#k=${encodeURIComponent(sealed.fragmentKey)}`,
    );

    const accessSpy = vi
      .spyOn(InformationExchangeService, "accessSecretShare")
      .mockResolvedValueOnce({
        share_id: TEST_SHARE_ID,
        secret_id: TEST_SECRET_ID,
        share_mode: "fragment_link",
        status: "active",
        label_hint: "Schwab brokerage login",
        view_count: 1,
        max_views: 3,
        expires_at: "2026-12-01T00:00:00Z",
        ciphertext_b64: sealed.upload.ciphertext_b64,
        iv_b64: sealed.upload.iv_b64,
        aad_b64: sealed.upload.aad_b64,
        ciphertext_sha256: sealed.upload.ciphertext_sha256,
      })
      .mockResolvedValueOnce({
        share_id: TEST_SHARE_ID,
        secret_id: TEST_SECRET_ID,
        share_mode: "fragment_link",
        status: "active",
        label_hint: "Schwab brokerage login",
        view_count: 1,
        max_views: 3,
        expires_at: "2026-12-01T00:00:00Z",
      });

    const writeTextMock = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    render(<SecretShareOpenPanel shareId={TEST_SHARE_ID} />);

    await waitFor(() => expect(window.location.hash).toBe(""));
    fireEvent.click(screen.getByRole("button", { name: "Reveal shared secret" }));

    expect(await screen.findByText("schwab-demo-passphrase")).toBeInTheDocument();
    expect(screen.getByText(/Remaining views: 2\./)).toBeInTheDocument();
    expect(accessSpy).toHaveBeenCalledWith(
      TEST_SHARE_ID,
      "revealed",
      "firebase-jwt-token",
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy secret" }));
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith("schwab-demo-passphrase"));
    expect(accessSpy).toHaveBeenCalledWith(
      TEST_SHARE_ID,
      "copied",
      "firebase-jwt-token",
    );
  });

  it("reports revoked secret links clearly", async () => {
    window.history.replaceState(
      null,
      "",
      `/one/documents/open?secret=${TEST_SHARE_ID}#k=${"a".repeat(24)}`,
    );
    vi.spyOn(InformationExchangeService, "accessSecretShare").mockRejectedValueOnce(
      new InformationExchangeError("secret_share_revoked", 410),
    );

    render(<SecretShareOpenPanel shareId={TEST_SHARE_ID} />);
    fireEvent.click(screen.getByRole("button", { name: "Reveal shared secret" }));

    expect(
      await screen.findByText("The owner revoked access to this secret."),
    ).toBeInTheDocument();
  });

  it("refuses decrypt when #k= fragment key is absent", async () => {
    render(<SecretShareOpenPanel shareId={TEST_SHARE_ID} />);
    expect(
      await screen.findByText(/missing its decryption key fragment/i),
    ).toBeInTheDocument();
  });

  it("allows unauthenticated recipients to decrypt #k= fragment links", async () => {
    mockUser = null;
    const sealed = await createFragmentSecretSharePayload({
      secretId: TEST_SECRET_ID,
      plaintext: "anon-demo-secret",
      labelHint: "Shared staging login",
      maxViews: 5,
    });
    window.history.replaceState(
      null,
      "",
      `/one/documents/open?secret=${TEST_SHARE_ID}#k=${encodeURIComponent(sealed.fragmentKey)}`,
    );
    const accessSpy = vi
      .spyOn(InformationExchangeService, "accessSecretShare")
      .mockResolvedValueOnce({
        share_id: TEST_SHARE_ID,
        owner_user_id: "owner-1",
        secret_id: TEST_SECRET_ID,
        scope: `attr.secrets.items.${TEST_SECRET_ID}`,
        share_mode: "fragment_link",
        status: "active",
        label_hint: "Shared staging login",
        view_count: 1,
        max_views: 5,
        expires_at: "2026-12-01T00:00:00Z",
        ciphertext_b64: sealed.upload.ciphertext_b64,
        iv_b64: sealed.upload.iv_b64,
        aad_b64: sealed.upload.aad_b64,
        ciphertext_sha256: sealed.upload.ciphertext_sha256,
      });

    render(<SecretShareOpenPanel shareId={TEST_SHARE_ID} />);
    fireEvent.click(screen.getByRole("button", { name: "Reveal shared secret" }));

    expect(await screen.findByText("anon-demo-secret")).toBeInTheDocument();
    expect(accessSpy).toHaveBeenCalledWith(TEST_SHARE_ID, "revealed", null);
  });
});
