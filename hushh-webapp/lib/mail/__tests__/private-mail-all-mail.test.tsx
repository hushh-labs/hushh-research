import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { announceMailAccounts } from "../mail-accounts-read";
import { PrivateMailSessionProvider, usePrivateMailSession } from "../private-mail-session";

const mocks = vi.hoisted(() => ({ vault: vi.fn(), list: vi.fn(), brief: vi.fn(), tasks: vi.fn(), rename: vi.fn() }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: "owner", isAuthenticated: true }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: mocks.vault }));
vi.mock("@/lib/services/private-agent-specialist-chat", () => ({ ownerContentIsPrivate: async () => true }));
vi.mock("@/lib/services/private-google-connections", () => ({
  PRIVATE_MAIL_GRANTS_CHANGED: "test:grants",
  privateMailAccounts: mocks.list,
}));
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: { brief: mocks.brief } }));
vi.mock("@/lib/services/todo-list-pkm-service", () => ({ TODO_LIST_PKM_DOMAIN: "one_todos", TodoListPkmService: { load: mocks.tasks, saveMailboxName: mocks.rename } }));

const box = (id: string) => ({ accountId: id, credentialId: `grant-${id}`, email: `${id}@example.test`, status: "connected", capabilities: { read: true } });
const brief = (account: string, messages: number) => ({
  account, generatedAt: "2026-12-06T08:00:00.000Z", coverage: { messages, windowDays: 7, mayBePartial: false },
  attention: [], updates: [], reminders: [],
});

beforeEach(() => {
  localStorage.clear();
  mocks.vault.mockReturnValue({ isVaultUnlocked: true, ownerTokenStatus: "valid", vaultKey: "fixture", vaultOwnerToken: "fixture" });
  mocks.tasks.mockResolvedValue({ tasks: [] });
  mocks.brief.mockReset();
});
afterEach(cleanup);

function Probe() {
  const session = usePrivateMailSession()!;
  return (
    <>
      <p>{`all:${String(session.viewAll)}`}</p>
      <p>{`working:${session.selected?.accountId ?? "none"}`}</p>
      <p>{`lanes:${session.lanes.map((lane) => `${lane.mailbox.accountId}=${lane.error ? "error" : lane.brief?.coverage.messages ?? "waiting"}`).join(",")}`}</p>
      <button onClick={() => session.choose("A")}>choose A</button>
      <p>{`shown:${session.shown.join(",")}`}</p>
      <p>{`unavailable:${session.unavailable.map((row) => row.accountId).join(",")}`}</p>
      <p>{`sign in:${session.reconnectMailbox?.accountId ?? "none"}`}</p>
      <button onClick={() => session.choose(["B"])}>switch to B</button>
      <button onClick={() => session.include("C")}>add C</button>
      <button onClick={() => session.choose(["A", "C"])}>choose A and C</button>
      <button onClick={() => session.choose(["A", "B", "C"])}>choose every one</button>
      <button onClick={() => session.choose([])}>choose none</button>
      <button onClick={() => session.choose("all")}>choose all</button>
      <button onClick={session.readNow}>check now</button>
    </>
  );
}

it("opens several mailboxes together, reads each on its own, and lets one fail without the others", async () => {
  mocks.list.mockResolvedValue([box("A"), box("B")]);
  mocks.brief.mockImplementation(async (mailbox: { account: string }) => {
    if (mailbox.account === "B") throw new Error("409 conflict");
    return brief("A", 4);
  });
  render(<PrivateMailSessionProvider><Probe /></PrivateMailSessionProvider>);
  await screen.findByText("all:true");
  // Each mailbox is read with its own account and grant, never with another's.
  await waitFor(() => expect(mocks.brief.mock.calls.map(([mailbox]) => `${mailbox.account}/${mailbox.connection}`).sort())
    .toEqual(expect.arrayContaining(["A/grant-A", "B/grant-B"])));
  await screen.findByText(/lanes:A=4,B=/);
  // B keeps trying quietly, then says so; A is unaffected.
  await waitFor(() => expect(screen.getByText(/lanes:A=4,B=(error|waiting)/)).toBeDefined());
});

it("shows one mailbox on its own when chosen, and All Mail again when asked", async () => {
  mocks.list.mockResolvedValue([box("A"), box("B")]);
  mocks.brief.mockImplementation(async (mailbox: { account: string }) => brief(mailbox.account, mailbox.account === "A" ? 4 : 9));
  render(<PrivateMailSessionProvider><Probe /></PrivateMailSessionProvider>);
  await screen.findByText("lanes:A=4,B=9");
  fireEvent.click(screen.getByText("choose A"));
  await screen.findByText("all:false");
  expect(screen.getByText("lanes:")).toBeDefined();
  expect(screen.getByText("working:A")).toBeDefined();
  // The choice is remembered for next time.
  expect(Object.values({ ...localStorage })).toContain("A");
  fireEvent.click(screen.getByText("choose all"));
  await screen.findByText("all:true");
  expect(Object.values({ ...localStorage })).toContain("all");
});

it("a single mailbox is never All Mail", async () => {
  mocks.list.mockResolvedValue([box("A")]);
  mocks.brief.mockResolvedValue(brief("A", 2));
  render(<PrivateMailSessionProvider><Probe /></PrivateMailSessionProvider>);
  await screen.findByText("working:A");
  expect(screen.getByText("all:false")).toBeDefined();
  expect(screen.getByText("lanes:")).toBeDefined();
});

it("shows any mix of mailboxes together, remembers it, and drops one that is gone", async () => {
  mocks.list.mockResolvedValue([box("A"), box("B"), box("C")]);
  mocks.brief.mockImplementation(async (mailbox: { account: string }) => brief(mailbox.account, 1));
  const { unmount } = render(<PrivateMailSessionProvider><Probe /></PrivateMailSessionProvider>);
  await screen.findByText("lanes:A=1,B=1,C=1");
  fireEvent.click(screen.getByText("choose A and C"));
  await screen.findByText("lanes:A=1,C=1");
  expect(screen.getByText("shown:A,C")).toBeDefined();
  // Mail always shows at least one.
  fireEvent.click(screen.getByText("choose none"));
  expect(screen.getByText("shown:A,C")).toBeDefined();
  unmount();
  mocks.list.mockResolvedValue([box("A"), box("B")]);
  const again = render(<PrivateMailSessionProvider><Probe /></PrivateMailSessionProvider>);
  await screen.findByText("shown:A");
  expect(screen.getByText("all:false")).toBeDefined();
  expect(screen.getByText("working:A")).toBeDefined();
  again.unmount();
  // With none of them left, every mailbox is shown rather than nothing.
  mocks.list.mockResolvedValue([box("B"), box("D")]);
  render(<PrivateMailSessionProvider><Probe /></PrivateMailSessionProvider>);
  await screen.findByText("shown:B,D");
});

it("checks only the mailboxes on screen when the owner asks for the waiting mail", async () => {
  mocks.list.mockResolvedValue([box("A"), box("B"), box("C")]);
  mocks.brief.mockImplementation(async (mailbox: { account: string }) => brief(mailbox.account, 1));
  render(<PrivateMailSessionProvider><Probe /></PrivateMailSessionProvider>);
  await screen.findByText("lanes:A=1,B=1,C=1");
  const asked = () => mocks.brief.mock.calls.map(([mailbox, , , , options]) => `${mailbox.account}:${Boolean(options?.readNow)}`).sort();
  fireEvent.click(screen.getByText("choose A and C"));
  await screen.findByText("shown:A,C");
  mocks.brief.mockClear();
  fireEvent.click(screen.getByText("check now"));
  await waitFor(() => expect(asked()).toEqual(["A:true", "C:true"]));
  fireEvent.click(screen.getByText("choose A"));
  await screen.findByText("shown:A");
  mocks.brief.mockClear();
  fireEvent.click(screen.getByText("check now"));
  await waitFor(() => expect(asked()).toEqual(["A:true"]));
});

it("saves every mailbox as all, so one connected later is shown too", async () => {
  mocks.list.mockResolvedValue([box("A"), box("B"), box("C")]);
  mocks.brief.mockImplementation(async (mailbox: { account: string }) => brief(mailbox.account, 1));
  render(<PrivateMailSessionProvider><Probe /></PrivateMailSessionProvider>);
  await screen.findByText("shown:A,B,C");
  fireEvent.click(screen.getByText("choose every one"));
  await waitFor(() => expect(Object.values({ ...localStorage })).toContain("all"));
});

const lapsed = (id: string) => ({ ...box(id), status: "needs_reauth", capabilities: { read: false } });

it("keeps a chosen mailbox that cannot be read, and never shows another in its place", async () => {
  mocks.brief.mockImplementation(async (mailbox: { account: string }) => brief(mailbox.account, 1));
  localStorage.setItem("one.mail.slot.v1:owner", JSON.stringify(["A", "C"]));
  mocks.list.mockResolvedValue([lapsed("A"), box("B"), box("C")]);
  const some = render(<PrivateMailSessionProvider><Probe /></PrivateMailSessionProvider>);
  await screen.findByText("unavailable:A");
  expect(screen.getByText("shown:C")).toBeDefined();
  expect(screen.getByText("sign in:none")).toBeDefined();
  // Switching the others keeps it chosen, so it comes back by itself once it can be read.
  fireEvent.click(screen.getByText("switch to B"));
  await screen.findByText("shown:B");
  expect(JSON.parse(localStorage.getItem("one.mail.slot.v1:owner")!)).toEqual(["B", "A"]);
  some.unmount();
  mocks.list.mockResolvedValue([box("A"), box("B"), box("C")]);
  const back = render(<PrivateMailSessionProvider><Probe /></PrivateMailSessionProvider>);
  await screen.findByText("shown:A,B");
  back.unmount();
  // With all of them unreadable, Mail asks for sign-in instead of quietly showing C.
  mocks.list.mockResolvedValue([lapsed("A"), lapsed("B"), box("C")]);
  render(<PrivateMailSessionProvider><Probe /></PrivateMailSessionProvider>);
  await screen.findByText("sign in:A");
  expect(screen.getByText("shown:")).toBeDefined();
});

it("adds a mailbox to the ones shown, and leaves All mailboxes as it is", async () => {
  mocks.brief.mockImplementation(async (mailbox: { account: string }) => brief(mailbox.account, 1));
  mocks.list.mockResolvedValue([box("A"), box("B"), box("C")]);
  render(<PrivateMailSessionProvider><Probe /></PrivateMailSessionProvider>);
  await screen.findByText("shown:A,B,C");
  fireEvent.click(screen.getByText("add C"));
  expect(screen.getByText("shown:A,B,C")).toBeDefined();
  fireEvent.click(screen.getByText("switch to B"));
  await screen.findByText("shown:B");
  fireEvent.click(screen.getByText("add C"));
  await screen.findByText("shown:B,C");
});

it("reads its mailboxes again only when Connected accounts read something else", async () => {
  mocks.brief.mockImplementation(async (mailbox: { account: string }) => brief(mailbox.account, 1));
  mocks.list.mockReset().mockResolvedValue([box("A"), box("B")]);
  render(<PrivateMailSessionProvider><Probe /></PrivateMailSessionProvider>);
  await screen.findByText("shown:A,B");
  const reads = mocks.list.mock.calls.length;
  type Read = Parameters<typeof announceMailAccounts>[0];
  act(() => announceMailAccounts([box("B"), box("A")] as unknown as Read));
  expect(mocks.list).toHaveBeenCalledTimes(reads);
  mocks.list.mockResolvedValue([box("A"), lapsed("B")]);
  act(() => announceMailAccounts([box("A"), lapsed("B")] as unknown as Read));
  await screen.findByText("unavailable:B");
  expect(mocks.list).toHaveBeenCalledTimes(reads + 1);
});

it("keeps a mailbox's own name by its address, shows a new one at once, and takes it back when it was not saved", async () => {
  mocks.brief.mockImplementation(async (mailbox: { account: string }) => brief(mailbox.account, 1));
  // Connected again: another account id and grant, the same address.
  mocks.list.mockResolvedValue([{ ...box("C"), email: "A@example.test" }, { ...box("B"), capabilities: { read: false }, status: "needs_reauth" }]);
  mocks.tasks.mockResolvedValue({ tasks: [], mailboxNames: [{ address: "a@example.test", name: "Studio" }] });
  const failed = vi.fn();
  function Names() {
    const { accounts, mailboxNames, renameMailbox } = usePrivateMailSession()!;
    return (
      <>
        <p>{`names:${accounts.map((row) => mailboxNames.nameOf(row.email!)).join(",")}`}</p>
        <button onClick={() => void renameMailbox("A@example.test", "Shop").catch((error: Error) => failed(error.message))}>rename</button>
      </>
    );
  }
  render(<PrivateMailSessionProvider><Names /></PrivateMailSessionProvider>);
  await screen.findByText("names:Studio,Work");
  let settle!: (result: { success: boolean }) => void;
  mocks.rename.mockReturnValue(new Promise((resolve) => { settle = resolve; }));
  fireEvent.click(screen.getByText("rename"));
  expect(screen.getByText("names:Shop,Work")).toBeDefined();
  expect(mocks.rename).toHaveBeenCalledWith(expect.objectContaining({ userId: "owner" }), "A@example.test", "Shop", expect.any(Function));
  await act(async () => settle({ success: false }));
  expect(screen.getByText("names:Studio,Work")).toBeDefined();
  expect(failed).toHaveBeenCalledWith("That didn’t save. Try again.");
});

it("knows the names when every mailbox needs sign-in", async () => {
  mocks.list.mockResolvedValue([{ ...box("A"), capabilities: { read: false }, status: "needs_reauth" }]);
  mocks.tasks.mockResolvedValue({ tasks: [], mailboxNames: [{ address: "a@example.test", name: "Studio" }] });
  function Name() {
    const session = usePrivateMailSession()!;
    return <p>{`name:${session.mailboxNames.nameOf("a@example.test")} ready:${session.decisionsReady}`}</p>;
  }
  render(<PrivateMailSessionProvider><Name /></PrivateMailSessionProvider>);
  await screen.findByText("name:Studio ready:false");
});

it("hears what Connected accounts read as soon as its own list is on screen", async () => {
  mocks.brief.mockImplementation(async (mailbox: { account: string }) => brief(mailbox.account, 1));
  mocks.list.mockReset().mockResolvedValueOnce([box("A"), box("B")]).mockResolvedValue([box("A"), lapsed("B")]);
  // Announces right after the list is drawn, before anything React leaves for later.
  function Announcer() {
    const listed = usePrivateMailSession()!.accounts.length > 0;
    useLayoutEffect(() => {
      if (listed) queueMicrotask(() => announceMailAccounts([box("A"), lapsed("B")] as unknown as Parameters<typeof announceMailAccounts>[0]));
    }, [listed]);
    return null;
  }
  render(<PrivateMailSessionProvider><Probe /><Announcer /></PrivateMailSessionProvider>);
  await screen.findByText("unavailable:B");
});
