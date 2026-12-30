import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { dispatchLocalPkmDomainChanged } from "@/lib/pkm/pkm-domain-change-events";
import { PrivateMailSessionProvider, useMailOnScreen, usePrivateMailSession } from "../private-mail-session";
import { readEncryptedOwnerUiRecord, writeEncryptedOwnerUiRecord } from "@/lib/storage/encrypted-owner-ui-cache";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

import { PrivateMailCustodyUpgradeRequiredError } from "@/lib/services/private-google-connections";

const mocks = vi.hoisted(() => ({ vault: vi.fn(), list: vi.fn(), overviewBanner: vi.fn().mockResolvedValue(null), brief: vi.fn(), tasks: vi.fn() }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({userId: "owner", isAuthenticated: true}) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: mocks.vault }));
vi.mock("@/lib/services/private-agent-specialist-chat", () => ({ ownerContentIsPrivate: async () => true }));
vi.mock("@/lib/services/private-google-connections", async (original) => ({
  ...(await original<typeof import("@/lib/services/private-google-connections")>()),
  PRIVATE_MAIL_GRANTS_CHANGED: "test:grants",
  privateMailAccounts: mocks.list,
}));
vi.mock("@/lib/services/mail-followups-service", () => ({MailFollowupsService: {brief: mocks.brief, overviewBanner: mocks.overviewBanner}}));
vi.mock("@/lib/services/todo-list-pkm-service", () => ({TODO_LIST_PKM_DOMAIN: "one_todos", TodoListPkmService: {load: mocks.tasks}}));
afterEach(cleanup);
function Probe() {
  const workspace = usePrivateMailSession()!;
  return <><p>{workspace.selected?.email ?? "No mailbox"}</p><p>{workspace.brief?.account ?? workspace.displayBrief?.account}</p>
    {workspace.accounts.map(box => <button key={box.accountId} onClick={() => workspace.choose(box.accountId)}>{box.accountId}</button>)}</>;
}
it("warms from unlock outside Mail, restores the last slot, and hides late or revoked mail", async () => {
  const unlocked = {isVaultUnlocked: true, ownerTokenStatus: "valid", vaultKey: "fixture", vaultOwnerToken: "fixture"};
  mocks.vault.mockReturnValue(unlocked);
  const boxes = ["A","B","C"].map(accountId => ({accountId, credentialId: "grant-"+accountId, email: accountId+"@example.test", status: "connected", capabilities: {read: true}}));
  mocks.list.mockResolvedValue(boxes);
  mocks.tasks.mockResolvedValue({tasks: []});
  let finish!: (value: {account: string; attention: unknown[]}) => void;
  mocks.brief.mockImplementation(async (box: {account: string}) => box.account === "B"
    ? new Promise(resolve => { finish = resolve; }) : {account: "summary-"+box.account, attention: []});
  const tree = <PrivateMailSessionProvider><Probe /></PrivateMailSessionProvider>;
  const first = render(tree);
  await screen.findByText("summary-A");
  fireEvent.click(screen.getByRole("button", {name:"B"}));
  await screen.findByText("B@example.test");
  expect(screen.queryByText("summary-A")).toBeNull();
  fireEvent.click(screen.getByRole("button", {name:"C"}));
  await screen.findByText("summary-C");
  await act(async () => finish({account:"summary-B", attention: []}));
  expect(screen.queryByText("summary-B")).toBeNull();
  first.unmount();
  const restarted = render(tree);
  await screen.findByText("C@example.test");
  mocks.vault.mockReturnValue({...unlocked, isVaultUnlocked: false});
  act(() => { advanceVaultSessionEpoch(); });
  await screen.findByText("No mailbox");
  expect(screen.queryByText("summary-C")).toBeNull();
  mocks.vault.mockReturnValue(unlocked);
  restarted.rerender(<PrivateMailSessionProvider><Probe /></PrivateMailSessionProvider>);
  await screen.findByText("summary-C");
  mocks.list.mockResolvedValue(boxes.slice(0,2));
  act(() => { window.dispatchEvent(new Event("test:grants")); });
  await waitFor(() => expect(screen.queryByRole("button",{name:"C"})).toBeNull());
  expect(screen.getByText("No mailbox")).toBeDefined();
  expect(screen.queryByText("summary-C")).toBeNull();
});

it("lists a mailbox whose permission lapsed as expired and never selects it", async () => {
  mocks.vault.mockReturnValue({isVaultUnlocked: true, ownerTokenStatus: "valid", vaultKey: "fixture", vaultOwnerToken: "fixture"});
  mocks.list.mockResolvedValue([
    {accountId: "L", credentialId: "grant-L", email: "lapsed@example.test", status: "needs_reauth", capabilities: {read: false}, isDefault: true},
    {accountId: "B", credentialId: "grant-B", email: "B@example.test", status: "connected", capabilities: {read: true}},
  ]);
  mocks.tasks.mockResolvedValue({tasks: []});
  mocks.brief.mockResolvedValue({account: "summary", attention: []});
  function Expired() {
    const session = usePrivateMailSession()!;
    return <><p>{"selected:" + (session.selected?.accountId ?? "none")}</p><p>{"expired:" + session.expired.map(row => row.email).join(",")}</p></>;
  }
  localStorage.clear();
  render(<PrivateMailSessionProvider><Expired /></PrivateMailSessionProvider>);
  await screen.findByText("expired:lapsed@example.test");
  expect(screen.getByText("selected:B")).toBeDefined();
});

it("tries a failed mailbox check again by itself, with growing pauses, and stops after three", async () => {
  vi.useFakeTimers();
  try {
    mocks.vault.mockReturnValue({isVaultUnlocked: true, ownerTokenStatus: "valid", vaultKey: "fixture", vaultOwnerToken: "fixture"});
    mocks.list.mockRejectedValue(new Error("the private agent is waking"));
    function Failed() { return <p>{"failed:" + String(usePrivateMailSession()!.inventoryFailed)}</p>; }
    render(<PrivateMailSessionProvider><Failed /></PrivateMailSessionProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(mocks.list).toHaveBeenCalledTimes(1);
    for (const [pause, calls] of [[2_000, 2], [6_000, 3], [15_000, 4]] as const) {
      await act(async () => { await vi.advanceTimersByTimeAsync(pause); });
      expect(mocks.list).toHaveBeenCalledTimes(calls);
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(mocks.list).toHaveBeenCalledTimes(4);
    expect(screen.getByText("failed:true")).toBeDefined();
  } finally {
    vi.useRealTimers();
  }
});

it("treats a legacy hub-bridged mailbox as custody upgrade required without triggering retries", async () => {
  vi.useFakeTimers();
  try {
    mocks.list.mockReset();
    mocks.vault.mockReturnValue({isVaultUnlocked: true, ownerTokenStatus: "valid", vaultKey: "fixture", vaultOwnerToken: "fixture"});
    mocks.tasks.mockResolvedValue({tasks: []});
    mocks.brief.mockResolvedValue({account: "summary", attention: []});
    mocks.list.mockRejectedValue(new PrivateMailCustodyUpgradeRequiredError([{
      accountId: "a".repeat(32),
      connectorId: "gmail",
      credentialId: null,
      custody: "hub",
      email: "legacy@example.test",
      provider: "google",
      status: "connected",
      isDefault: true,
      accessLevel: "manage",
      capabilities: { read: true, manage: true },
    }]));
    function UpgradeState() {
      const session = usePrivateMailSession()!;
      return (
        <>
          <p>{"failed:" + String(session.inventoryFailed)}</p>
          <p>{"upgrade:" + String(session.custodyUpgradeRequired)}</p>
          <p>{"email:" + String(session.custodyUpgradeEmail ?? "none")}</p>
        </>
      );
    }
    render(<PrivateMailSessionProvider><UpgradeState /></PrivateMailSessionProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(screen.getByText("failed:false")).toBeDefined();
    expect(screen.getByText("upgrade:true")).toBeDefined();
    expect(screen.getByText("email:legacy@example.test")).toBeDefined();
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(mocks.list).toHaveBeenCalledTimes(1);

    // After reconnecting onto the private agent, the upgrade state clears cleanly.
    mocks.list.mockResolvedValue([{
      accountId: "a".repeat(32),
      credentialId: "12345678-1234-4abc-8abc-123456789abc",
      email: "legacy@example.test",
      status: "connected",
      capabilities: { read: true, manage: true },
    }]);
    act(() => { window.dispatchEvent(new Event("test:grants")); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText("upgrade:false")).toBeDefined();
    expect(screen.getByText("email:none")).toBeDefined();
  } finally {
    vi.useRealTimers();
  }
});


it("shows A's last brief while a new read for A and a superseded read for B are pending", async () => {
  localStorage.clear();
  mocks.vault.mockReturnValue({isVaultUnlocked: true, ownerTokenStatus: "valid", vaultKey: "fixture", vaultOwnerToken: "fixture"});
  mocks.list.mockResolvedValue(["A", "B"].map(accountId => ({
    accountId, credentialId: "grant-" + accountId, email: accountId + "@example.test", status: "connected", capabilities: {read: true},
  })));
  mocks.tasks.mockResolvedValue({tasks: []});
  let resolveB!: (brief: object) => void;
  mocks.brief.mockResolvedValueOnce({account: "A saved", attention: []})
    .mockImplementationOnce(() => new Promise(resolve => { resolveB = resolve; }))
    .mockImplementationOnce(() => new Promise(() => {}));
  render(<PrivateMailSessionProvider><Probe /></PrivateMailSessionProvider>);
  await screen.findByText("A saved");
  fireEvent.click(screen.getByRole("button", {name: "B"}));
  await screen.findByText("B@example.test");
  expect(screen.queryByText("A saved")).toBeNull();
  fireEvent.click(screen.getByRole("button", {name: "A"}));
  expect(screen.getByText("A saved")).toBeDefined();
  await act(async () => resolveB({account: "B stale", attention: []}));
  expect(screen.queryByText("B stale")).toBeNull();
  expect(screen.getByText("A saved")).toBeDefined();
});

it("restores the authorized mailbox after a reload while one live refresh is pending", async () => {
  localStorage.clear();
  const vaultKey = "ab".repeat(32);
  const account = "cache-test";
  const connection = "current-grant";
  mocks.vault.mockReturnValue({isVaultUnlocked: true, ownerTokenStatus: "valid", vaultKey, vaultOwnerToken: "token"});
  mocks.list.mockResolvedValue([{accountId: account, credentialId: connection, email: "me@example.test",
    status: "connected", capabilities: {read: true}}]);
  mocks.tasks.mockResolvedValue({tasks: []});
  await writeEncryptedOwnerUiRecord({ownerId: "owner", vaultKey, namespace: `mail.brief.v1/${account}/${connection}/`,
    value: {account, generated_at: new Date().toISOString(), coverage: {messages: 24, window_days: 21, may_be_partial: true},
      attention: [], updates: []}});
  let finish!: (value: object) => void;
  mocks.brief.mockReset().mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  render(<PrivateMailSessionProvider><Probe /></PrivateMailSessionProvider>);
  await screen.findByText(account, {selector: "p"});
  act(() => { window.dispatchEvent(new Event("focus")); });
  expect(mocks.brief).toHaveBeenCalledTimes(1);
  let finishInventory!: (rows: unknown[]) => void;
  mocks.list.mockImplementationOnce(() => new Promise(resolve => { finishInventory = resolve; }));
  const attempts = mocks.list.mock.calls.length;
  const recheck = () => window.dispatchEvent(new CustomEvent("test:grants", {detail: "recheck"}));
  act(() => { recheck(); });
  expect(screen.getByText(account, {selector: "p"})).toBeDefined();
  await waitFor(() => expect(finishInventory).toBeTypeOf("function"));
  act(() => { recheck(); });
  expect(mocks.list).toHaveBeenCalledTimes(attempts + 1);
  await act(async () => finishInventory([{accountId: account, credentialId: connection, email: "me@example.test",
    status: "connected", capabilities: {read: true}}]));
  expect(mocks.brief).toHaveBeenCalledTimes(1);
  mocks.tasks.mockResolvedValueOnce({tasks: [{mailReminder: {account, connection, state: "dismissed"}}]});
  await act(async () => dispatchLocalPkmDomainChanged({userId: "owner", domain: "one_todos", dataVersion: null, updatedAt: null, operation: "stored"}));
  expect(screen.queryByText(account, {selector: "p"})).toBeNull();
  await act(async () => finish({account: "updated", attention: []}));
  expect(screen.getByText("updated")).toBeDefined();
});

it("purges an old grant on cold start and preserves other encrypted resources", async () => {
  const vaultKey = "cd".repeat(32);
  mocks.vault.mockReturnValue({isVaultUnlocked: true, ownerTokenStatus: "valid", vaultKey, vaultOwnerToken: "token"});
  mocks.list.mockResolvedValue([]);
  const revoked = {ownerId: "owner", vaultKey, namespace: "mail.brief.v1/old/revoked/"};
  const other = {...revoked, namespace: "another-resource"};
  await writeEncryptedOwnerUiRecord({...revoked, value: "old"});
  await writeEncryptedOwnerUiRecord({...other, value: "keep"});
  render(<PrivateMailSessionProvider><Probe /></PrivateMailSessionProvider>);
  await waitFor(async () => expect(await readEncryptedOwnerUiRecord(revoked)).toBeNull());
  expect((await readEncryptedOwnerUiRecord(other))?.value).toBe("keep");
});

it("bounds automatic grant rechecks with cooldown and circuit breaker while keeping manual retry open", async () => {
  vi.useFakeTimers();
  try {
    localStorage.clear();
    mocks.vault.mockReturnValue({isVaultUnlocked: true, ownerTokenStatus: "valid", vaultKey: "fixture", vaultOwnerToken: "fixture"});
    mocks.list.mockReset().mockResolvedValue([
      {accountId: "A", credentialId: "grant-A", email: "A@example.test", status: "connected", capabilities: {read: true}},
    ]);
    mocks.tasks.mockResolvedValue({tasks: []});
    mocks.brief.mockReset().mockRejectedValue(new Error("409 conflict"));
    function ManualRetry() {
      const session = usePrivateMailSession()!;
      return <button onClick={() => session.refresh()}>retry</button>;
    }
    render(<PrivateMailSessionProvider><ManualRetry /></PrivateMailSessionProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(mocks.list).toHaveBeenCalledTimes(1);

    const recheck = () => window.dispatchEvent(new CustomEvent("test:grants", {detail: "recheck"}));
    // First recheck executes; immediate burst within 15s cooldown is ignored.
    act(() => { recheck(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(mocks.list).toHaveBeenCalledTimes(2);
    act(() => { recheck(); recheck(); recheck(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(mocks.list).toHaveBeenCalledTimes(2);

    // After cooldown, second auto-recheck runs; third is stopped by the circuit breaker.
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    act(() => { recheck(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(mocks.list).toHaveBeenCalledTimes(3);

    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    act(() => { recheck(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(mocks.list).toHaveBeenCalledTimes(3);

    // Manual owner retry resets the circuit breaker cleanly.
    fireEvent.click(screen.getByRole("button", {name: "retry"}));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(mocks.list).toHaveBeenCalledTimes(4);
  } finally {
    vi.useRealTimers();
  }
});


it("carries on by itself when a scan pauses to save its place, and calls repeated pauses with nothing read a stall", async () => {
  vi.useFakeTimers();
  try {
    localStorage.clear();
    mocks.brief.mockReset();
    mocks.vault.mockReturnValue({isVaultUnlocked: true, ownerTokenStatus: "valid", vaultKey: "fixture", vaultOwnerToken: "fixture"});
    mocks.list.mockResolvedValue([{accountId: "A", credentialId: "grant-A", email: "A@example.test", status: "connected", capabilities: {read: true}}]);
    mocks.tasks.mockResolvedValue({tasks: []});
    const paused = (read: number) => ({account: "A", attention: [], updates: [], coverage: {messages: read}, scanInProgress: true, scanPaused: true, scanProgress: {checked: read, total: 900}});
    function Watch() {
      const session = usePrivateMailSession()!;
      return <><p>{"updating:" + String(session.briefUpdating)}</p><p>{"error:" + String(session.briefError)}</p><p>{"read:" + String(session.brief?.coverage.messages ?? "none")}</p></>;
    }
    mocks.brief.mockResolvedValueOnce(paused(100)).mockResolvedValueOnce(paused(200))
      .mockResolvedValueOnce({account: "A", attention: [], updates: [], coverage: {messages: 300}});
    render(<PrivateMailSessionProvider><Watch /></PrivateMailSessionProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    // The first pause keeps what it found on screen and does not look like a failure.
    expect(mocks.brief).toHaveBeenCalledTimes(1);
    expect(screen.getByText("read:100")).toBeDefined();
    expect(screen.getByText("updating:true")).toBeDefined();
    expect(screen.getByText("error:false")).toBeDefined();
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(mocks.brief).toHaveBeenCalledTimes(3);
    expect(screen.getByText("read:300")).toBeDefined();
    expect(screen.getByText("updating:false")).toBeDefined();

    // Pauses that read nothing new are a stall, not progress.
    cleanup();
    mocks.brief.mockReset();
    mocks.brief.mockResolvedValue(paused(100));
    render(<PrivateMailSessionProvider><Watch /></PrivateMailSessionProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    for (let pause = 0; pause < 6; pause += 1) await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(mocks.brief).toHaveBeenCalledTimes(4);
    expect(screen.getByText("error:true")).toBeDefined();
  } finally {
    vi.useRealTimers();
  }
});

it("looks again soon when a conversation is still being verified, and not before the scheduled check otherwise", async () => {
  vi.useFakeTimers();
  try {
    localStorage.clear();
    mocks.brief.mockReset();
    mocks.vault.mockReturnValue({isVaultUnlocked: true, ownerTokenStatus: "valid", vaultKey: "fixture", vaultOwnerToken: "fixture"});
    mocks.list.mockResolvedValue([{accountId: "A", credentialId: "grant-A", email: "A@example.test", status: "connected", capabilities: {read: true}}]);
    mocks.tasks.mockResolvedValue({tasks: []});
    const answer = (recovering: boolean) => ({account: "A", attention: [], updates: [], coverage: {messages: 1}, verification: {threads: 1, recovering}});
    mocks.brief.mockResolvedValueOnce(answer(true)).mockResolvedValueOnce(answer(false)).mockResolvedValue(answer(false));
    function Watch() { useMailOnScreen(true); return <p>{"read:" + String(usePrivateMailSession()!.brief?.coverage.messages ?? "none")}</p>; }
    render(<PrivateMailSessionProvider><Watch /></PrivateMailSessionProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(mocks.brief).toHaveBeenCalledTimes(1);
    // The card that was rejected once is read again by the pod after 45 seconds; the screen asks just after.
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000); });
    expect(mocks.brief).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(mocks.brief).toHaveBeenCalledTimes(2);
    // Nothing is being verified now: the next check is the ordinary one, a minute after the last.
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000); });
    expect(mocks.brief).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(mocks.brief).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it("counts only what is waiting on the owner: a snoozed or dismissed card is not counted", async () => {
  localStorage.clear();
  mocks.vault.mockReturnValue({isVaultUnlocked: true, ownerTokenStatus: "valid", vaultKey: "fixture", vaultOwnerToken: "fixture"});
  mocks.list.mockResolvedValue([{accountId: "A", credentialId: "grant-A", email: "A@example.test", status: "connected", capabilities: {read: true}}]);
  const card = (id: string) => ({id, kind: "reply", obligations: [], person: "Maya", action: {kind: "draft_reply", sourceId: "ms1." + id, draft: null}});
  const decision = (item: string, state: string, over: object) => ({
    id: "t_" + item, status: "pending", sourceAgent: "gmail",
    mailReminder: {account: "A", connection: "grant-A", subject: "attention", item, state, stamp: "ms1." + item, source: null}, ...over,
  });
  const later = new Date(Date.now() + 3_600_000).toISOString();
  mocks.tasks.mockResolvedValue({tasks: [
    decision("b", "snoozed", {personalReminder: {id: "r", dueAt: later, state: "pending"}}),
    decision("c", "dismissed", {status: "deleted"}),
    // Another mailbox's decision about a card with the same id changes nothing here.
    {...decision("a", "dismissed", {status: "deleted"}), mailReminder: {account: "other", connection: "grant-A", subject: "attention", item: "a", state: "dismissed", stamp: "ms1.a", source: null}},
  ]});
  mocks.brief.mockResolvedValue({account: "A", attention: [card("a"), card("b"), card("c")], updates: [], reminders: []});
  function Count() {
    const session = usePrivateMailSession()!;
    return <p>{"count:" + (session.attentionCounts.A ?? "none") + " items:" + session.mailItems.length}</p>;
  }
  render(<PrivateMailSessionProvider><Count /></PrivateMailSessionProvider>);
  await screen.findByText("count:1 items:3");
});

it("gives no count until the owner's own decisions are read", async () => {
  localStorage.clear();
  mocks.vault.mockReturnValue({isVaultUnlocked: true, ownerTokenStatus: "valid", vaultKey: "fixture", vaultOwnerToken: "fixture"});
  mocks.list.mockResolvedValue([{accountId: "A", credentialId: "grant-A", email: "A@example.test", status: "connected", capabilities: {read: true}}]);
  mocks.brief.mockResolvedValue({account: "A", updates: [], reminders: [], attention: ["a", "b"].map(id => (
    {id, kind: "reply", obligations: [], person: "Alex Example", action: {kind: "draft_reply", sourceId: "ms1." + id, draft: null}}))});
  let answer = (_: unknown) => {};
  mocks.tasks.mockReturnValue(new Promise(resolve => { answer = resolve; }));
  const seen: unknown[] = [];
  function Count() {
    const session = usePrivateMailSession()!;
    seen.push(session.attentionCounts.A);
    return <p>{"count:" + (session.attentionCounts.A ?? "none") + (session.brief ? " read" : "")}</p>;
  }
  render(<PrivateMailSessionProvider><Count /></PrivateMailSessionProvider>);
  await screen.findByText("count:none read");
  await act(async () => answer({tasks: [{id: "t", status: "deleted", sourceAgent: "gmail",
    mailReminder: {account: "A", connection: "grant-A", subject: "attention", item: "b", state: "dismissed", stamp: "ms1.b", source: null}}]}));
  await screen.findByText("count:1 read");
  // It never showed the 2 that included the dismissed one.
  expect(new Set(seen)).toEqual(new Set([undefined, 1]));
});

it("gives no count when the owner's own decisions cannot be read again, and counts once they can", async () => {
  localStorage.clear();
  mocks.vault.mockReturnValue({isVaultUnlocked: true, ownerTokenStatus: "valid", vaultKey: "fixture", vaultOwnerToken: "fixture"});
  mocks.list.mockResolvedValue([{accountId: "A", credentialId: "grant-A", email: "A@example.test", status: "connected", capabilities: {read: true}}]);
  mocks.brief.mockResolvedValue({account: "A", updates: [], reminders: [], attention: ["a", "b"].map(id => (
    {id, kind: "reply", obligations: [], person: "Alex Example", action: {kind: "draft_reply", sourceId: "ms1." + id, draft: null}}))});
  const dismissed = {tasks: [{id: "t", status: "deleted", sourceAgent: "gmail",
    mailReminder: {account: "A", connection: "grant-A", subject: "attention", item: "b", state: "dismissed", stamp: "ms1.b", source: null}}]};
  mocks.tasks.mockReset().mockResolvedValue(dismissed);
  function Count() {
    const session = usePrivateMailSession()!;
    return <>
      <p>{"count:" + (session.attentionCounts.A ?? "none") + " ready:" + session.decisionsReady + " failed:" + session.decisionsFailed}</p>
      <button onClick={session.retryChoices}>{session.decisionsRetrying ? "Retrying" : "Retry"}</button>
    </>;
  }
  render(<PrivateMailSessionProvider><Count /></PrivateMailSessionProvider>);
  await screen.findByText("count:1 ready:true failed:false");
  const changed = () => act(async () => dispatchLocalPkmDomainChanged({userId: "owner", domain: "one_todos", dataVersion: null, updatedAt: null, operation: "stored"}));
  mocks.tasks.mockRejectedValueOnce(new Error("offline"));
  await changed();
  await screen.findByText("count:none ready:false failed:true");
  const scans = mocks.brief.mock.calls.length;
  let finish!: () => void;
  mocks.tasks.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(dismissed); }));
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(screen.getByRole("button", { name: "Retrying" })).toBeVisible();
  await act(async () => finish());
  expect(mocks.brief).toHaveBeenCalledTimes(scans);
  await screen.findByText("count:1 ready:true failed:false");
});

it("derives All Mail and single mailbox Follow-ups from one read, excluding replaced and unreadable grants", async () => {
  localStorage.clear();
  mocks.vault.mockReturnValue({isVaultUnlocked: true, ownerTokenStatus: "valid", vaultKey: "fixture", vaultOwnerToken: "fixture"});
  mocks.list.mockResolvedValue(["A", "B", "C"].map(accountId => ({
    accountId, credentialId: "grant-" + accountId, email: accountId + "@example.test",
    status: "connected", capabilities: { read: accountId !== "C" },
  })));
  mocks.brief.mockImplementation(async (mailbox: { account: string }) => ({ account: mailbox.account, attention: [] }));
  const items = ["A", "B", "C"].map(account => ({ id: account, mailFollowup: { account, connection: "grant-" + account } }));
  mocks.tasks.mockClear().mockResolvedValue({ tasks: [
    ...items, { id: "old", mailFollowup: { account: "B", connection: "grant-old" } },
    { id: "cross", mailFollowup: { account: "A", connection: "grant-B" } },
    // What the owner put away on the Overview, so Follow-ups can put it away too.
    ...["A", "B", "C"].map(account => ({ id: "decided-" + account, mailReminder: { account, connection: "grant-" + account } })),
    { id: "groceries" },
  ] });
  const { result } = renderHook(() => usePrivateMailSession(), { wrapper: PrivateMailSessionProvider });
  await waitFor(() => expect(result.current?.allMailTasks).toBeDefined());
  const all = await result.current!.allMailTasks!;
  const selected = await result.current!.savedTasks!;
  expect(all.tasks.map(row => row.id)).toEqual(["A", "B", "decided-A", "decided-B"]);
  expect(selected.tasks.map(row => row.id)).toEqual(["A", "decided-A"]);
  expect(mocks.tasks).toHaveBeenCalledOnce();
});

it("starts no model scan by itself in a read-only review, and still runs the one the owner asks for", async () => {
  vi.useFakeTimers();
  try {
    localStorage.clear();
    mocks.brief.mockReset();
    mocks.vault.mockReturnValue({isVaultUnlocked: true, ownerTokenStatus: "valid", vaultKey: "fixture", vaultOwnerToken: null});
    mocks.list.mockReset();
    mocks.list.mockResolvedValue([{accountId: "R", credentialId: "grant-R", email: "R@example.test", status: "connected", capabilities: {read: true}}]);
    mocks.tasks.mockResolvedValue({tasks: []});
    mocks.brief.mockResolvedValue({account: "summary-R", attention: []});
    mocks.overviewBanner.mockClear();
    function Review({ visible }: { visible: boolean }) {
      const session = usePrivateMailSession()!;
      useMailOnScreen(visible);
      return <><p>{"updating:" + String(session.briefUpdating) + " error:" + String(session.briefError)}</p>
        <p>{session.brief?.account}</p><button onClick={session.retryBrief}>Try again</button></>;
    }
    const settle = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    window.__HUSHH_NATIVE_TEST__ = { enabled: true, autoReviewerLogin: true, reviewerMutationPolicy: "read_only" };
    const tree = (visible: boolean) => <PrivateMailSessionProvider><Review visible={visible} /></PrivateMailSessionProvider>;
    const review = render(tree(false));
    await settle(1_000);
    expect(mocks.overviewBanner).not.toHaveBeenCalled();
    review.rerender(tree(true));
    await settle(1_000);
    expect(mocks.overviewBanner).toHaveBeenCalledTimes(1);
    await settle(10 * 60_000);
    act(() => { window.dispatchEvent(new Event("focus")); });
    await settle(1_000);
    expect(mocks.brief).not.toHaveBeenCalled();
    expect(mocks.overviewBanner).toHaveBeenCalledTimes(1);
    // Nothing is saved on this device, so the screen offers Try again instead of loading forever.
    expect(screen.getByText("updating:false error:true")).toBeDefined();

    fireEvent.click(screen.getByRole("button", {name: "Try again"}));
    await settle(1_000);
    expect(mocks.brief).toHaveBeenCalledTimes(1);
    expect(screen.getByText("summary-R")).toBeDefined();
    await settle(10 * 60_000);
    expect(mocks.brief).toHaveBeenCalledTimes(1);
    expect(screen.getByText("updating:false error:false")).toBeDefined();
    review.unmount();

    window.__HUSHH_NATIVE_TEST__ = undefined;
    mocks.brief.mockClear();
    mocks.overviewBanner.mockClear();
    render(tree(false));
    await settle(1_000);
    expect(mocks.overviewBanner).toHaveBeenCalledTimes(1);
    expect(mocks.brief).toHaveBeenCalledTimes(1);
  } finally {
    window.__HUSHH_NATIVE_TEST__ = undefined;
    vi.useRealTimers();
  }
});
