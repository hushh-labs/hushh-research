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

// -- several connected mailboxes ---------------------------------------------------------------

const second = { ...mailbox, accountId: "b".repeat(32), credentialId: "22222222-2222-4222-8222-222222222222", email: "other@example.com", isDefault: false };
const evidence = { sourceId: `ms1.${"x".repeat(24)}`, from: "Maya", on: "2026-11-20", direction: "received" as const, quote: "q" };
const card = (id: string) => ({
  id, kind: "reply" as const, title: `Task ${id}`, reason: "r", context: null, person: "Maya", due: null, term: null,
  action: { kind: "draft_reply" as const, sourceId: evidence.sourceId, draft: null }, evidence: [evidence],
  obligations: [{ id: `o_${id}`, kind: "reply" as const, title: `Task ${id}`, reason: "r", due: null, term: null, status: "open" as const, evidence: [evidence], resolution: null }],
});
const briefOf = (box: typeof mailbox, ids: string[]) => ({ ...brief, account: box.accountId, attention: ids.map(card) });

function Switcher() {
  const session = usePrivateMailSession();
  return (
    <>
      <p data-testid="mailbox">{session?.selected?.accountId.slice(0, 1) ?? "none"}</p>
      <p data-testid="cards">{session?.brief ? session.brief.attention.map((item) => item.id).join(",") || "none" : "no brief"}</p>
      <button onClick={() => session?.choose(mailbox.accountId)}>A</button>
      <button onClick={() => session?.choose(second.accountId)}>B</button>
    </>
  );
}
const pick = async (name: "A" | "B") => {
  await act(async () => { screen.getByRole("button", { name }).click(); });
  await settle(0);
};
const cards = () => screen.getByTestId("cards").textContent;
const defer = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

describe("several connected mailboxes", () => {
  beforeEach(() => {
    hoisted.accounts.mockReset().mockResolvedValue([mailbox, second]);
    window.localStorage.clear();
    window.sessionStorage.clear();
  });
  const mountBoth = () => render(<PrivateMailSessionProvider><Switcher /></PrivateMailSessionProvider>);

  it("scans each mailbox with its own grant and shows only that mailbox's findings", async () => {
    hoisted.brief.mockImplementation(async (box: { connection: string }) =>
      box.connection === mailbox.credentialId ? briefOf(mailbox, ["a1", "a2"]) : briefOf(second, []));
    mountBoth();
    await settle(50);
    expect(cards()).toBe("a1,a2");
    await pick("B");
    await settle(50);
    expect(screen.getByTestId("mailbox").textContent).toBe("b");
    expect(cards()).toBe("none");
    // Each scan named the grant of the mailbox being shown, never another.
    const grants = hoisted.brief.mock.calls.map(([box]) => `${box.account.slice(0, 1)}:${box.connection.slice(0, 1)}`);
    expect(new Set(grants)).toEqual(new Set(["a:1", "b:2"]));
  });

  it("never lets a late answer for the mailbox left behind land on the one now shown", async () => {
    const late = defer<ReturnType<typeof briefOf>>();
    hoisted.brief.mockImplementation((box: { connection: string }) =>
      box.connection === mailbox.credentialId ? late.promise : Promise.resolve(briefOf(second, ["b1"])));
    mountBoth();
    await settle(50);
    await pick("B");
    await settle(50);
    expect(cards()).toBe("b1");
    await act(async () => { late.resolve(briefOf(mailbox, ["a-late"])); });
    await settle(50);
    expect(screen.getByTestId("mailbox").textContent).toBe("b");
    expect(cards()).toBe("b1");
  });

  it("shows a mailbox's saved findings at once when switched back, before it is asked again", async () => {
    hoisted.brief.mockImplementation(async (box: { connection: string }) =>
      box.connection === mailbox.credentialId ? briefOf(mailbox, ["a1"]) : briefOf(second, ["b1"]));
    mountBoth();
    await settle(50);
    await pick("B");
    await settle(50);
    expect(cards()).toBe("b1");
    // The next ask for A never answers: what shows is what A already found.
    hoisted.brief.mockImplementation(() => new Promise(() => undefined));
    await pick("A");
    expect(cards()).toBe("a1");
  });

  it("switches back and forth quickly and ends on the mailbox it was left on", async () => {
    hoisted.brief.mockImplementation(async (box: { connection: string }) =>
      box.connection === mailbox.credentialId ? briefOf(mailbox, ["a1"]) : briefOf(second, ["b1", "b2"]));
    mountBoth();
    for (const name of ["B", "A", "B", "A", "B"] as const) await pick(name);
    await settle(100);
    expect(screen.getByTestId("mailbox").textContent).toBe("b");
    expect(cards()).toBe("b1,b2");
  });
});

// -- how far back a new mailbox is read ---------------------------------------------------------

function Chooser() {
  const session = usePrivateMailSession();
  return (
    <>
      <p data-testid="needs">{session?.brief ? (session.brief.window?.needed ? "needs" : `window ${session.brief.window?.days ?? "none"}`) : "no brief"}</p>
      <button onClick={() => session?.chooseScanWindow(30)}>choose</button>
      <button onClick={() => session?.retryBrief()}>refresh</button>
    </>
  );
}
const press = async (name: string) => {
  await act(async () => { screen.getByRole("button", { name }).click(); });
  await settle(0);
};

describe("the one-time scan window", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });
  const asking = { ...brief, window: { days: null, needed: true } };
  const asked = { ...brief, window: { days: 30, needed: false } };

  it("sends nothing about a window until the owner chooses, then sends the choice and forgets it once confirmed", async () => {
    hoisted.brief.mockResolvedValueOnce(asking).mockResolvedValue(asked);
    render(<PrivateMailSessionProvider><Chooser /></PrivateMailSessionProvider>);
    await settle(50);
    expect(screen.getByTestId("needs").textContent).toBe("needs");
    expect(hoisted.brief).toHaveBeenCalledTimes(1);
    expect(hoisted.brief.mock.calls[0]![3]).toBeUndefined();

    await press("choose");
    expect(hoisted.brief).toHaveBeenCalledTimes(2);
    expect(hoisted.brief.mock.calls[1]![3]).toEqual({ scanWindowDays: 30 });
    expect(screen.getByTestId("needs").textContent).toBe("window 30");

    // The pod has it now: the next check carries no window, so it can never reset one.
    await press("refresh");
    expect(hoisted.brief).toHaveBeenCalledTimes(3);
    expect(hoisted.brief.mock.calls[2]![3]).toBeUndefined();
  });

  it("keeps sending the choice until the pod confirms it, so a dropped request never loses it", async () => {
    hoisted.brief.mockResolvedValueOnce(asking).mockRejectedValueOnce(new Error("dropped")).mockResolvedValue(asked);
    render(<PrivateMailSessionProvider><Chooser /></PrivateMailSessionProvider>);
    await settle(50);
    await press("choose");
    // The quiet retry after the dropped call carries the same answer.
    await settle(3_000);
    expect(hoisted.brief.mock.calls.slice(1).map((call) => call[3])).toEqual([{ scanWindowDays: 30 }, { scanWindowDays: 30 }]);
    expect(screen.getByTestId("needs").textContent).toBe("window 30");
  });

  it("never sends a window for a mailbox the owner was not asked about", async () => {
    hoisted.brief.mockResolvedValue({ ...brief, window: { days: 21, needed: false } });
    render(<PrivateMailSessionProvider><Chooser /></PrivateMailSessionProvider>);
    await settle(50);
    await press("refresh");
    for (const call of hoisted.brief.mock.calls) expect(call[3]).toBeUndefined();
  });
});
