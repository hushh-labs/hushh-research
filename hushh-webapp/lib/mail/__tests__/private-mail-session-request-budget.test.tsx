import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PrivateMailSessionProvider, usePrivateMailSession } from "../private-mail-session";
import { MailAccessChangedError } from "../mail-access-changed";

// Every brief read is a request to the owner's private agent and resets its idle timer.
// These tests count those reads over simulated time.
const mocks = vi.hoisted(() => ({ vault: vi.fn(), list: vi.fn(), brief: vi.fn(), tasks: vi.fn(), user: { current: "owner-a" } }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: mocks.user.current, isAuthenticated: true }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: mocks.vault }));
vi.mock("@/lib/services/private-agent-specialist-chat", () => ({ ownerContentIsPrivate: async () => true }));
vi.mock("@/lib/services/private-google-connections", () => ({
  PRIVATE_MAIL_GRANTS_CHANGED: "test:grants", privateMailAccounts: mocks.list,
}));
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: { brief: mocks.brief } }));
vi.mock("@/lib/services/todo-list-pkm-service", () => ({ TODO_LIST_PKM_DOMAIN: "one_todos", TodoListPkmService: { load: mocks.tasks } }));

const HOUR = 60 * 60_000;
let visibility: DocumentVisibilityState = "visible";

function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  mocks.user.current = "owner-a";
  mocks.vault.mockReturnValue({ isVaultUnlocked: true, ownerTokenStatus: "valid", vaultKey: "fixture", vaultOwnerToken: "fixture" });
  mocks.list.mockReset().mockResolvedValue([
    { accountId: "A", credentialId: "grant-A", email: "A@example.test", status: "connected", capabilities: { read: true } },
  ]);
  mocks.tasks.mockReset().mockResolvedValue({ tasks: [] });
  mocks.brief.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function Watch() {
  const session = usePrivateMailSession()!;
  return <>
    <p>{"brief:" + String(session.brief?.account ?? "none")}</p>
    <p>{"read:" + String(session.brief?.coverage.messages ?? "none")}</p>
    <p>{"error:" + String(session.briefError)}</p>
    <button onClick={() => session.retryBrief()}>retry</button>
  </>;
}

async function settle(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

it("backs off a failing brief read instead of asking again on every poll", async () => {
  mocks.brief.mockRejectedValue(new Error("service unavailable"));
  render(<PrivateMailSessionProvider><Watch /></PrivateMailSessionProvider>);
  await settle(10);
  expect(mocks.brief).toHaveBeenCalledTimes(1);
  // 30 s, then doubling: no second read before the first pause is over.
  await settle(29_000);
  expect(mocks.brief).toHaveBeenCalledTimes(1);
  await settle(2_000);
  expect(mocks.brief).toHaveBeenCalledTimes(2);
  await settle(HOUR);
  // 0, 30 s, 1.5 m, 3.5 m, 7.5 m, 15.5 m, then every 10 m: about 11 reads in the hour, not hundreds.
  expect(mocks.brief.mock.calls.length).toBeLessThanOrEqual(12);
  expect(screen.getByText("error:true")).toBeDefined();
});

it("stops asking when the mailbox must be reconnected, and reads again once the connection changes", async () => {
  mocks.brief.mockRejectedValue(new MailAccessChangedError("MAIL_RECONNECT_REQUIRED"));
  render(<PrivateMailSessionProvider><Watch /></PrivateMailSessionProvider>);
  await settle(10);
  expect(mocks.brief).toHaveBeenCalledTimes(1);
  await settle(HOUR);
  act(() => { window.dispatchEvent(new Event("focus")); });
  await settle(10);
  expect(mocks.brief).toHaveBeenCalledTimes(1);
  expect(screen.getByText("error:true")).toBeDefined();

  // Negative control: the owner reconnects Gmail, so a fresh read starts at once.
  mocks.brief.mockResolvedValue({ account: "A", attention: [], updates: [], coverage: { messages: 1 } });
  act(() => { window.dispatchEvent(new CustomEvent("test:grants", { detail: "changed" })); });
  await settle(10);
  expect(mocks.brief).toHaveBeenCalledTimes(2);
  expect(screen.getByText("brief:A")).toBeDefined();
  expect(screen.getByText("error:false")).toBeDefined();
});

it("a connection that only changed mid-read is read again by itself", async () => {
  mocks.brief.mockRejectedValueOnce(new MailAccessChangedError("MAIL_CONNECTION_CHANGED"));
  mocks.brief.mockResolvedValue({ account: "A", attention: [], updates: [], coverage: { messages: 1 } });
  render(<PrivateMailSessionProvider><Watch /></PrivateMailSessionProvider>);
  await settle(10);
  expect(mocks.brief).toHaveBeenCalledTimes(1);
  await settle(31_000);
  expect(mocks.brief).toHaveBeenCalledTimes(2);
  expect(screen.getByText("brief:A")).toBeDefined();
});

it("a reconnect with a new grant reads the new connection at once", async () => {
  mocks.brief.mockRejectedValue(new MailAccessChangedError("MAIL_RECONNECT_REQUIRED"));
  render(<PrivateMailSessionProvider><Watch /></PrivateMailSessionProvider>);
  await settle(10);
  expect(mocks.brief).toHaveBeenCalledTimes(1);
  mocks.list.mockResolvedValue([
    { accountId: "A", credentialId: "grant-A2", email: "A@example.test", status: "connected", capabilities: { read: true } },
  ]);
  mocks.brief.mockResolvedValue({ account: "A", attention: [], updates: [], coverage: { messages: 1 } });
  act(() => { window.dispatchEvent(new CustomEvent("test:grants", { detail: "recheck" })); });
  await settle(10);
  expect(mocks.brief).toHaveBeenCalledTimes(2);
  expect(mocks.brief.mock.calls[1][0]).toMatchObject({ connection: "grant-A2" });
});

it("a manual refresh during a back-off reads at once", async () => {
  mocks.brief.mockRejectedValue(new Error("service unavailable"));
  render(<PrivateMailSessionProvider><Watch /></PrivateMailSessionProvider>);
  await settle(10);
  await settle(31_000);
  expect(mocks.brief).toHaveBeenCalledTimes(2);
  mocks.brief.mockResolvedValue({ account: "A", attention: [], updates: [], coverage: { messages: 1 } });
  fireEvent.click(screen.getByRole("button", { name: "retry" }));
  await settle(10);
  expect(mocks.brief).toHaveBeenCalledTimes(3);
  expect(screen.getByText("brief:A")).toBeDefined();
  // The manual read succeeded, so the back-off is over and the ordinary minute cadence resumes.
  await settle(61_000);
  expect(mocks.brief).toHaveBeenCalledTimes(4);
});

it("never polls while the tab is hidden, and catches up once it shows", async () => {
  mocks.brief.mockResolvedValue({ account: "A", attention: [], updates: [], coverage: { messages: 1 } });
  render(<PrivateMailSessionProvider><Watch /></PrivateMailSessionProvider>);
  await settle(10);
  expect(mocks.brief).toHaveBeenCalledTimes(1);
  act(() => { setVisibility("hidden"); });
  await settle(HOUR);
  expect(mocks.brief).toHaveBeenCalledTimes(1);
  act(() => { setVisibility("visible"); });
  await settle(10);
  expect(mocks.brief).toHaveBeenCalledTimes(2);
});

it("a scan that paused while the tab hid carries on only when it shows again", async () => {
  const paused = { account: "A", attention: [], updates: [], coverage: { messages: 100 }, scanInProgress: true, scanPaused: true, scanProgress: { checked: 100, total: 900 } };
  mocks.brief.mockResolvedValueOnce(paused).mockResolvedValue({ account: "A", attention: [], updates: [], coverage: { messages: 300 } });
  act(() => { visibility = "hidden"; });
  render(<PrivateMailSessionProvider><Watch /></PrivateMailSessionProvider>);
  await settle(10);
  // Unlock warms the brief even outside Mail; a hidden tab does not.
  expect(mocks.brief).toHaveBeenCalledTimes(0);
  act(() => { setVisibility("visible"); });
  await settle(10);
  expect(mocks.brief).toHaveBeenCalledTimes(1);
  act(() => { setVisibility("hidden"); });
  await settle(HOUR);
  expect(mocks.brief).toHaveBeenCalledTimes(1);
  act(() => { setVisibility("visible"); });
  await settle(10);
  expect(mocks.brief).toHaveBeenCalledTimes(2);
});

it("a new owner never sees or reuses the last owner's brief or back-off", async () => {
  mocks.brief.mockResolvedValue({ account: "A", attention: [], updates: [], coverage: { messages: 7 } });
  const view = render(<PrivateMailSessionProvider><Watch /></PrivateMailSessionProvider>);
  await settle(10);
  expect(mocks.brief).toHaveBeenCalledTimes(1);
  expect(screen.getByText("read:7")).toBeDefined();

  // Owner B signs in on the same device: A's brief is gone at once and B's own read runs.
  mocks.user.current = "owner-b";
  mocks.brief.mockRejectedValue(new MailAccessChangedError("MAIL_RECONNECT_REQUIRED"));
  view.rerender(<PrivateMailSessionProvider><Watch /></PrivateMailSessionProvider>);
  expect(screen.getByText("read:none")).toBeDefined();
  await settle(10);
  expect(mocks.brief).toHaveBeenCalledTimes(2);
  expect(screen.getByText("read:none")).toBeDefined();
  expect(screen.getByText("error:true")).toBeDefined();
  await settle(HOUR);
  expect(mocks.brief).toHaveBeenCalledTimes(2);

  // Back to owner A: B's hold does not apply to A, and A reads its own mail again.
  mocks.user.current = "owner-a";
  mocks.brief.mockResolvedValue({ account: "A", attention: [], updates: [], coverage: { messages: 9 } });
  view.rerender(<PrivateMailSessionProvider><Watch /></PrivateMailSessionProvider>);
  await settle(10);
  expect(mocks.brief).toHaveBeenCalledTimes(3);
  expect(screen.getByText("read:9")).toBeDefined();
});
