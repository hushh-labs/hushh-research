/**
 * A scan that fails is run again quietly. The owner sees "checking" while it retries and
 * "Try again" only when every quiet try has failed, so switching mailbox never lands on an
 * error just because one model call dropped.
 */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MailOverviewError } from "@/lib/mail/mail-overview-client";
import { PrivateMailSessionProvider, useMailOnScreen, usePrivateMailSession } from "@/lib/mail/private-mail-session";
import { CacheService } from "@/lib/services/cache-service";

const hoisted = vi.hoisted(() => ({
  brief: vi.fn(),
  banner: vi.fn(),
  account: vi.fn(),
  accounts: vi.fn(),
  track: vi.fn(),
  promoteMail: vi.fn(),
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
  MailFollowupsService: { track: hoisted.track, brief: hoisted.brief, account: hoisted.account, overviewBanner: hoisted.banner },
}));
vi.mock("@/lib/services/todo-list-pkm-service", () => ({
  TODO_LIST_PKM_DOMAIN: "todo",
  TodoListPkmService: { load: async () => ({ tasks: [] }), promoteMail: hoisted.promoteMail },
}));
vi.mock("@/lib/pkm/pkm-domain-change-events", () => ({ subscribeToPkmDomainChanges: () => () => undefined }));
vi.mock("@/lib/storage/encrypted-owner-ui-cache", () => ({
  settlePendingOwnerUiPurge: async () => true,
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
      {session?.brief ? "brief" : session?.briefError ? session.briefError === "no_credit" ? "no credit" : "error" : session?.briefUpdating ? "checking" : "idle"}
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
  CacheService.getInstance().clear();
  vi.useFakeTimers();
  hoisted.brief.mockReset();
  hoisted.banner.mockReset().mockResolvedValue(null);
  hoisted.account.mockReset();
  hoisted.track.mockReset();
  hoisted.promoteMail.mockReset();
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

describe("a key with no credit left", () => {
  it("is asked once, says so, and is not asked again until the owner tries", async () => {
    hoisted.brief.mockRejectedValue(new MailOverviewError("no_credit"));
    mount();
    await settle(50);
    expect(state()).toBe("no credit");
    await settle(60 * 60_000);
    expect(hoisted.brief).toHaveBeenCalledTimes(1);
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

  it("checks for new requests without a Mail visit, and stops while hidden", async () => {
    hoisted.brief.mockResolvedValueOnce({ ...brief, verification: { threads: 1, recovering: true } })
      .mockResolvedValue(brief);
    render(app(false));
    await settle(50);
    expect(asked()).toBe(1);
    await settle(MINUTE);
    expect(asked()).toBe(2);
    await settle(5 * MINUTE);
    expect(asked()).toBe(3);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      await settle(6 * MINUTE);
      expect(asked()).toBe(3);
    } finally {
      visibility.mockRestore();
    }
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(asked()).toBe(4);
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

  it("keeps decisions and healthy mail ready when another mailbox runs out of credit", async () => {
    hoisted.brief.mockImplementation(async ({ account }) => {
      if (account === second.accountId) throw new MailOverviewError("no_credit");
      return briefOf(mailbox, ["open"]);
    });
    function Readiness() {
      const session = usePrivateMailSession();
      return <button data-testid="readiness" onClick={() => session?.retryMailbox(second.accountId)}>{JSON.stringify([
        session?.decisionsReady, session?.lanes[0]?.brief?.attention.length, session?.lanes[1]?.error,
      ])}</button>;
    }
    render(<PrivateMailSessionProvider><Readiness /></PrivateMailSessionProvider>);
    await settle(50);
    const status = screen.getByTestId("readiness");
    expect(status.textContent).toBe('[true,1,"no_credit"]');
    hoisted.brief.mockClear().mockResolvedValueOnce(briefOf(second, []));
    fireEvent.click(status);
    await settle(50);
    expect(hoisted.brief.mock.calls.map(([box]) => box.account)).toEqual([second.accountId]);
    expect(status.textContent).toBe('[true,1,false]');
  });

  it("discovers verified work in another authorized mailbox while Mail is closed", async () => {
    const rows = Array.from({ length: 30 }, (_, i) => {
      const entry = card(String(i));
      const request = { ...evidence, sourceId: `ms1.${String(i).padStart(24, "x")}`, quote: `Send permit ${i}` };
      return {
        ...entry,
        action: { ...entry.action, sourceId: request.sourceId },
        obligations: [{
          ...entry.obligations[0], evidence: [request], autoTrack: i < 2,
          kind: i === 1 ? "follow_up" : "reply",
        }],
      };
    });
    let arrived = false;
    hoisted.brief.mockImplementation(async ({ account }) => ({
      ...brief, account, attention: arrived && account === second.accountId ? rows : [],
      verification: { recovering: arrived, threads: arrived ? 1 : 0 },
      coverage: { ...brief.coverage, syncComplete: true, mayBePartial: arrived },
    }));
    hoisted.track.mockImplementation(async (box, source, title, _signal, _quotes, known) => ({
      ...box, key: source, title, source, quote: known.quote, waiting_on: known.kind === "reply" ? "owner" : "participant",
    }));
    hoisted.promoteMail.mockResolvedValue({ success: true });
    mountBoth();
    await settle(50);
    await pick("A");
    expect(hoisted.track).not.toHaveBeenCalled();
    arrived = true;
    await settle(5 * 60_000);
    expect(cards()).toBe("none");
    expect(hoisted.track).toHaveBeenCalledTimes(2);
    expect(hoisted.promoteMail).toHaveBeenCalledOnce();
    const [, target, findings] = hoisted.promoteMail.mock.calls[0];
    expect(target).toMatchObject({ account: second.accountId, connection: second.credentialId });
    expect(findings).toMatchObject([{ waiting_on: "owner" }, { waiting_on: "participant" }]);
  });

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

it("changes history for every readable mailbox in All Mail and only the selected grant otherwise", async () => {
  window.localStorage.clear();
  const expired = { ...mailbox, accountId: "expired", status: "needs_reauth", capabilities: { read: false } };
  hoisted.accounts.mockResolvedValue([mailbox, second, expired]);
  hoisted.brief.mockImplementation(async box => ({ ...brief, account: box.account }));
  function History() {
    const session = usePrivateMailSession();
    return <>
      <button onClick={() => session?.extendHistory?.({ days: 30 })}>change</button>
      <button onClick={() => session?.choose(second.accountId)}>one</button>
    </>;
  }
  render(<PrivateMailSessionProvider><History /></PrivateMailSessionProvider>);
  await settle(20);
  await press("change");
  const changed = () => hoisted.brief.mock.calls.filter(call => call[3]?.days === 30)
    .map(([box]) => [box.account, box.connection]);
  expect(changed()).toEqual([[mailbox.accountId, mailbox.credentialId], [second.accountId, second.credentialId]]);
  await press("one");
  hoisted.brief.mockClear();
  await press("change");
  expect(changed()).toEqual([[second.accountId, second.credentialId]]);
});

function Choice() {
  const session = usePrivateMailSession();
  return <>
    <Probe />
    <button onClick={() => session?.extendHistory?.({ days: 3 })}>three</button>
    <button onClick={() => session?.retryBrief()}>resume</button>
  </>;
}
const asked = () => hoisted.brief.mock.calls.map(call => call[3]?.days);

it("goes back to ordinary checks when the agent cannot keep the range the owner chose", async () => {
  window.localStorage.clear();
  hoisted.brief.mockImplementation(async (...call) => {
    if (call[3]) throw Object.assign(new Error("older"), { name: "OlderPodRefusedRequest" });
    return brief;
  });
  render(<PrivateMailSessionProvider><Choice /></PrivateMailSessionProvider>);
  await settle(50);
  await press("three");
  await settle(1_000);
  expect(asked()).toEqual([undefined, 3, undefined]);
  expect(state()).toBe("brief");
});

it("says at once that a silent check stopped, and Resume asks for the same range again", async () => {
  window.localStorage.clear();
  hoisted.brief.mockResolvedValueOnce(brief).mockRejectedValueOnce(new MailOverviewError("retryable")).mockResolvedValue(brief);
  function Failed() {
    const session = usePrivateMailSession();
    return <p data-testid="failed">{String(session?.briefError)}</p>;
  }
  render(<PrivateMailSessionProvider><Choice /><Failed /></PrivateMailSessionProvider>);
  await settle(50);
  await press("three");
  expect(screen.getByTestId("failed").textContent).toBe("true");
  await press("resume");
  expect(asked()).toEqual([undefined, 3, 3]);
  expect(screen.getByTestId("failed").textContent).toBe("false");
});
