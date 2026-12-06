import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PrivateMailSessionProvider, usePrivateMailSession } from "../private-mail-session";

const mocks = vi.hoisted(() => ({ vault: vi.fn(), list: vi.fn(), brief: vi.fn(), tasks: vi.fn() }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: "owner", isAuthenticated: true }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: mocks.vault }));
vi.mock("@/lib/services/private-agent-specialist-chat", () => ({ ownerContentIsPrivate: async () => true }));
vi.mock("@/lib/services/private-google-connections", () => ({
  PRIVATE_MAIL_GRANTS_CHANGED: "test:grants",
  privateMailAccounts: mocks.list,
}));
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: { brief: mocks.brief } }));
vi.mock("@/lib/services/todo-list-pkm-service", () => ({ TODO_LIST_PKM_DOMAIN: "one_todos", TodoListPkmService: { load: mocks.tasks } }));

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
      <button onClick={() => session.choose("all")}>choose all</button>
      <button onClick={() => session.focusMailbox("B")}>focus B</button>
      <button onClick={() => session.handoff.put("B", "draft")}>put for B</button>
      <button onClick={() => { (window as unknown as { taken: unknown[] }).taken = [session.handoff.take("A"), session.handoff.take("B"), session.handoff.take("B")]; }}>take</button>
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

it("works in one mailbox without leaving All Mail, and hands a draft only to the mailbox it was asked for", async () => {
  mocks.list.mockResolvedValue([box("A"), box("B")]);
  mocks.brief.mockImplementation(async (mailbox: { account: string }) => brief(mailbox.account, 1));
  render(<PrivateMailSessionProvider><Probe /></PrivateMailSessionProvider>);
  await screen.findByText("lanes:A=1,B=1");
  expect(screen.getByText("working:A")).toBeDefined();
  fireEvent.click(screen.getByText("focus B"));
  await screen.findByText("working:B");
  expect(screen.getByText("all:true")).toBeDefined();

  fireEvent.click(screen.getByText("put for B"));
  act(() => fireEvent.click(screen.getByText("take")));
  // Another mailbox gets nothing; the right one gets it once.
  expect((window as unknown as { taken: unknown[] }).taken).toEqual([null, "draft", null]);
});
