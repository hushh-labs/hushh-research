/**
 * A scan that fails is run again quietly. The owner sees "checking" while it retries and
 * "Try again" only when every quiet try has failed, so switching mailbox never lands on an
 * error just because one model call dropped.
 */

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PrivateMailSessionProvider, useMailOnScreen, usePrivateMailSession } from "@/lib/mail/private-mail-session";

const hoisted = vi.hoisted(() => ({
  brief: vi.fn(),
  banner: vi.fn(),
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
  MailFollowupsService: { brief: hoisted.brief, account: hoisted.account, overviewBanner: hoisted.banner },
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
  hoisted.banner.mockReset().mockResolvedValue(null);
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

describe("how often the private agent is asked", () => {
  const MINUTE = 60_000;
  function Mail() {
    useMailOnScreen(true);
    return null;
  }
  const app = (onMail: boolean) => (
    <PrivateMailSessionProvider>
      <Probe />
      {onMail ? <Mail /> : null}
    </PrivateMailSessionProvider>
  );
  const asked = () => hoisted.brief.mock.calls.length;

  it("is once after unlock while the owner is elsewhere, and again as soon as Mail opens", async () => {
    hoisted.brief.mockResolvedValue({ ...brief, verification: { threads: 1, recovering: true } });
    const view = render(app(false));
    await settle(50);
    expect(asked()).toBe(1);
    await settle(30 * MINUTE);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(asked()).toBe(1);

    hoisted.brief.mockResolvedValue(brief);
    view.rerender(app(true));
    await settle(50);
    expect(asked()).toBe(2);
    await settle(5 * MINUTE);
    expect(asked()).toBeGreaterThanOrEqual(5);

    view.rerender(app(false));
    const left = asked();
    await settle(30 * MINUTE);
    expect(asked()).toBe(left);
  });

  it("rests longer after each failure instead of asking on every poll", async () => {
    hoisted.brief.mockRejectedValue(new Error("scan stopped"));
    render(app(true));
    await settle(50);
    await settle(30_000);
    expect(asked()).toBe(4);
    expect(state()).toBe("error");
    await settle(60 * MINUTE);
    // 1, 2, 5, then every 15 minutes: 240 polls used to mean 240 requests.
    expect(asked()).toBeGreaterThanOrEqual(7);
    expect(asked()).toBeLessThanOrEqual(10);
  });

  it("goes back to every minute once a check works", async () => {
    hoisted.brief.mockRejectedValue(new Error("scan stopped"));
    render(app(true));
    await settle(50);
    await settle(30_000);
    hoisted.brief.mockResolvedValue(brief);
    await settle(80_000);
    expect(state()).toBe("brief");
    const before = asked();
    await settle(5 * MINUTE);
    expect(asked() - before).toBeGreaterThanOrEqual(3);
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

// -- how far back a new mailbox is read --------------------------------------------------------

function Refresher() {
  const session = usePrivateMailSession();
  return <button onClick={() => session?.retryBrief()}>refresh</button>;
}
const press = async (name: string) => {
  await act(async () => { screen.getByRole("button", { name }).click(); });
  await settle(0);
};

describe("a newly connected mailbox", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it("is scanned at once with nothing to answer first, and no check ever carries a window", async () => {
    hoisted.brief.mockResolvedValue(brief);
    render(<PrivateMailSessionProvider><Refresher /></PrivateMailSessionProvider>);
    await settle(50);
    expect(hoisted.brief).toHaveBeenCalledTimes(1);

    // An owner's refresh asks the same way: it is a check, not a second first scan with a choice.
    await press("refresh");
    expect(hoisted.brief).toHaveBeenCalledTimes(2);
    for (const call of hoisted.brief.mock.calls) expect(call).toHaveLength(3);
  });
});

it("shows the sealed overview count while loading and queues one extension behind a live update", async () => {
  window.localStorage.clear();
  const first = defer<typeof brief>();
  hoisted.banner.mockResolvedValue({ needsInput: 9, initialBootstrapCompleted: true, coveredSince: 100 });
  hoisted.brief.mockReturnValueOnce(first.promise).mockResolvedValueOnce({
    ...brief, scanPaused: true, coverage: { ...brief.coverage, extendingSince: 50 },
  }).mockResolvedValue(brief);
  function Coverage() {
    const session = usePrivateMailSession();
    return <button onClick={() => session?.extendHistory?.(50)}>{session?.overviewBanner?.needsInput}</button>;
  }
  render(<PrivateMailSessionProvider><Coverage /></PrivateMailSessionProvider>);
  await settle(50);
  await press("9");
  expect(hoisted.brief).toHaveBeenCalledTimes(1);
  await act(async () => { first.resolve(brief); });
  await settle(500);
  expect(hoisted.brief.mock.calls.map(call => call[3])).toEqual([undefined, 50, undefined]);
  expect(hoisted.brief.mock.calls.every(call => call[0].connection === mailbox.credentialId)).toBe(true);
});
