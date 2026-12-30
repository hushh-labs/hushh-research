// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  locked: false,
  hasContext: true,
  findRecipients: vi.fn(),
  sendShare: vi.fn(),
  revokeShare: vi.fn(),
  listReceived: vi.fn(),
  listSent: vi.fn(),
  openShare: vi.fn(),
}));

vi.mock("@/components/vault/vault-unlock-dialog", () => ({ VaultUnlockDialog: () => null }));
vi.mock("@/lib/utils/browser-navigation", () => ({ requestInternalAppNavigation: vi.fn() }));
vi.mock("@/components/secrets/use-website-logins", () => ({
  useWebsiteLogins: () => ({
    locked: mocks.locked,
    loading: false,
    items: [
      {
        id: "sec_login_1",
        label: "netflix.com",
        username: "owner@example.com",
        boundOrigins: ["https://netflix.com"],
        revision: 1,
        updatedAt: "2026-12-30T00:00:00Z",
        staySignedInEnabled: false,
      },
    ],
  }),
}));
vi.mock("@/components/secrets/login-cards/use-login-share-context", async () => {
  const React = await import("react");
  const memoryMod = await import("@/lib/secrets/login-card-memory");
  return {
    cardMemory: memoryMod.cardMemory,
    useNow: () => Date.parse("2026-12-30T10:00:00Z"),
    useLatest: <T,>(value: T) => {
      const ref = React.useRef(value);
      ref.current = value;
      return ref;
    },
    useLoginShareContext: () => ({
      context: mocks.hasContext
        ? { userId: "uid-1", vaultKey: "vk", vaultOwnerToken: "vt" }
        : null,
      user: { uid: "uid-1" },
    }),
  };
});
vi.mock("@/lib/services/login-share-service", () => ({
  findLoginShareRecipients: mocks.findRecipients,
  sendLoginShare: mocks.sendShare,
  revokeLoginShare: mocks.revokeShare,
  listReceivedLoginShares: mocks.listReceived,
  listSentLoginShares: mocks.listSent,
  openReceivedLoginShare: mocks.openShare,
  loginShareErrorMessage: () => "Error",
}));

import { VaultLoginShareView } from "@/components/secrets/login-cards/login-card-views";
import { VaultLoginShareCard } from "@/components/secrets/login-cards/vault-login-share-card";
import { VaultSharedLoginsSection } from "@/components/secrets/login-cards/vault-shared-logins-section";

describe("VaultLoginShareCard privacy, controls and copy", () => {
  beforeEach(() => {
    window.localStorage.clear();
    mocks.locked = false;
    mocks.hasContext = true;
    mocks.findRecipients.mockReset().mockResolvedValue({
      ready: [{ userId: "uid-ana", displayName: "Ana Private", publicKey: "pk" }],
      waiting: [],
    });
    mocks.sendShare.mockReset().mockResolvedValue({
      share: { share_id: "lsh_1", expires_at: "2026-12-30T10:15:00Z" },
      recipientName: "Ana Private",
      notified: true,
    });
    mocks.revokeShare.mockReset().mockResolvedValue(undefined);
    mocks.listReceived.mockReset().mockResolvedValue([]);
    mocks.listSent.mockReset().mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  it("never writes recipientName to localStorage and falls back generically while locked", async () => {
    const { rerender } = render(
      <VaultLoginShareCard offerId="offer-share-1" person="Ana" website="netflix.com" minutes={10} live />,
    );

    const sendButton = await screen.findByRole("button", { name: /Send to Ana/i }, { timeout: 2000 });
    fireEvent.click(sendButton);

    await screen.findByText("Sent to Ana Private");
    const serializedStorage = Object.entries(window.localStorage)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
    expect(serializedStorage).not.toContain("Ana Private");

    // Lock the vault: recipient name must clear from screen and show generic confirmation.
    mocks.locked = true;
    mocks.hasContext = false;
    rerender(<VaultLoginShareCard offerId="offer-share-1" person="Ana" website="netflix.com" minutes={10} live />);
    expect(await screen.findByText("Login sent")).toBeInTheDocument();
    expect(screen.queryByText(/Ana Private/)).toBeNull();
  });

  it("uses the house searchable Select control instead of a raw HTML select and avoids ellipsis/truncate", () => {
    const { container, rerender } = render(
      <VaultLoginShareView
        state={{ kind: "compose", busy: false, error: null }}
        query=""
        people={[{ id: "u1", name: "Ana", ready: false }]}
        selectedPersonId="u1"
        logins={[{ id: "l1", name: "netflix.com", username: "a@b.com" }]}
        selectedLoginId="l1"
        minutes={10}
        now={Date.parse("2026-12-30T10:00:00Z")}
        onQuery={vi.fn()}
        onSelectPerson={vi.fn()}
        onSelectLogin={vi.fn()}
        onMinutes={vi.fn()}
        onSend={vi.fn()}
        onRevoke={vi.fn()}
        onUnlock={vi.fn()}
        onAddLogin={vi.fn()}
      />,
    );

    expect(container.querySelector("select")).toBeNull();
    expect(container.querySelector('[data-slot="select-trigger"]')).not.toBeNull();
    expect(screen.getByText("Needs to unlock their vault once").className).toContain("break-words");
    expect(screen.getByText("Needs to unlock their vault once").className).not.toContain("truncate");

    rerender(
      <VaultLoginShareView
        state={{ kind: "loading" }}
        query=""
        people={[]}
        selectedPersonId={null}
        logins={[]}
        selectedLoginId={null}
        minutes={10}
        now={Date.parse("2026-12-30T10:00:00Z")}
        onQuery={vi.fn()}
        onSelectPerson={vi.fn()}
        onSelectLogin={vi.fn()}
        onMinutes={vi.fn()}
        onSend={vi.fn()}
        onRevoke={vi.fn()}
        onUnlock={vi.fn()}
        onAddLogin={vi.fn()}
      />,
    );
    expect(screen.getByText("Getting your logins and connections ready")).toBeInTheDocument();
  });

  it("avoids N+1 share list fetches when VaultSharedLoginsSection mounts multiple SharedLoginCards", async () => {
    const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    mocks.listReceived.mockResolvedValue([
      { share_id: "r1", owner_user_id: "uid-ana", label_hint: "Netflix", status: "active", max_views: 1, view_count: 0, views_left: 1, expires_at: expiresAt },
      { share_id: "r2", owner_user_id: "uid-ana", label_hint: "Hulu", status: "active", max_views: 1, view_count: 0, views_left: 1, expires_at: expiresAt },
    ]);
    mocks.listSent.mockResolvedValue([
      { share_id: "s1", owner_user_id: "uid-1", label_hint: "Spotify", status: "active", max_views: 1, view_count: 0, views_left: 1, expires_at: expiresAt },
      { share_id: "s2", owner_user_id: "uid-1", label_hint: "Disney", status: "active", max_views: 1, view_count: 0, views_left: 1, expires_at: expiresAt },
    ]);

    render(<VaultSharedLoginsSection />);
    await screen.findByTestId("vault-shared-logins");
    await waitFor(() => expect(screen.getAllByTestId("shared-login-card")).toHaveLength(4));

    expect(mocks.listReceived).toHaveBeenCalledTimes(1);
    expect(mocks.listSent).toHaveBeenCalledTimes(1);
  });
});
