/**
 * A scan that fails is run again quietly. The owner sees "checking" while it retries and
 * "Try again" only when every quiet try has failed, so switching mailbox never lands on an
 * error just because one model call dropped.
 */

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PrivateMailSessionProvider, usePrivateMailSession } from "@/lib/mail/private-mail-session";

const hoisted = vi.hoisted(() => ({
  brief: vi.fn(),
  account: vi.fn(),
  accounts: vi.fn(),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ userId: "owner", isAuthenticated: true, sessionVerificationRequired: false }),
}));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ isVaultUnlocked: true, ownerTokenStatus: "valid", vaultOwnerToken: "token", vaultKey: "key" }),
}));
vi.mock("@/lib/services/private-agent-specialist-chat", () => ({ ownerContentIsPrivate: async () => true }));
vi.mock("@/lib/services/private-google-connections", () => ({
  PRIVATE_MAIL_GRANTS_CHANGED: "grants-changed",
  privateMailAccounts: hoisted.accounts,
}));
vi.mock("@/lib/services/mail-followups-service", () => ({
  MailFollowupsService: { brief: hoisted.brief, account: hoisted.account },
}));
vi.mock("@/lib/services/todo-list-pkm-service", () => ({
  TODO_LIST_PKM_DOMAIN: "todo",
  TodoListPkmService: { load: async () => ({ tasks: [] }) },
}));
vi.mock("@/lib/pkm/pkm-domain-change-events", () => ({ subscribeToPkmDomainChanges: () => () => undefined }));
vi.mock("@/lib/storage/encrypted-owner-ui-cache", () => ({
  readEncryptedOwnerUiRecord: async () => null,
  writeEncryptedOwnerUiRecord: async () => undefined,
  deleteEncryptedOwnerUiRecords: async () => undefined,
}));

const mailbox = {
  accountId: "a".repeat(32),
  credentialId: "11111111-1111-4111-8111-111111111111",
  email: "me@example.com",
  provider: "google",
  status: "connected",
  isDefault: true,
  capabilities: { read: true },
};
const brief = {
  account: mailbox.accountId,
  generatedAt: "2026-11-30T04:00:00.000Z",
  coverage: { messages: 6, windowDays: 21, mayBePartial: false },
  attention: [],
  updates: [],
};

function Probe() {
  const session = usePrivateMailSession();
  return (
    <p data-testid="state">
      {session?.brief ? "brief" : session?.briefError ? "error" : session?.briefUpdating ? "checking" : "idle"}
    </p>
  );
}

const state = () => screen.getByTestId("state").textContent;
async function settle(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  hoisted.brief.mockReset();
  hoisted.account.mockReset();
  hoisted.accounts.mockReset().mockResolvedValue([mailbox]);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function mount() {
  return render(
    <PrivateMailSessionProvider>
      <Probe />
    </PrivateMailSessionProvider>,
  );
}

describe("a mailbox scan", () => {
  it("is run again by itself after one dropped call, with no error shown", async () => {
    hoisted.brief.mockRejectedValueOnce(new Error("scan stopped")).mockResolvedValue(brief);
    mount();
    await settle(50);
    expect(hoisted.brief).toHaveBeenCalledTimes(1);
    expect(state()).toBe("checking");

    await settle(3_000);
    expect(hoisted.brief).toHaveBeenCalledTimes(2);
    expect(state()).toBe("brief");
  });

  it("keeps saying it is checking through the quiet tries, then asks the owner", async () => {
    hoisted.brief.mockRejectedValue(new Error("scan stopped"));
    mount();
    await settle(50);
    for (const wait of [2_600, 6_100, 14_100]) {
      expect(state()).toBe("checking");
      await settle(wait);
    }
    expect(hoisted.brief).toHaveBeenCalledTimes(4);
    expect(state()).toBe("error");
  });
});
