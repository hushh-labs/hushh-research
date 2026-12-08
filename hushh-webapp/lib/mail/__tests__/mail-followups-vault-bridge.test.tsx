import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { confirmArrivedMailFollowup } from "@/components/gmail/mail-followups-session-watch";
import { MailFollowupsVaultBridge } from "@/lib/mail/mail-followups-vault-bridge";
import { dispatchLocalPkmDomainChanged } from "@/lib/pkm/pkm-domain-change-events";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  vault: vi.fn(),
  load: vi.fn(),
  update: vi.fn(),
  routing: vi.fn(),
  grants: vi.fn(),
  account: vi.fn(),
  check: vi.fn(),
  draft: vi.fn(),
  claim: vi.fn(),
  alert: vi.fn(),
  dismiss: vi.fn(),
  navigate: vi.fn(),
  schedulerStatus: vi.fn(),
  schedulerControl: vi.fn(),
}));

vi.mock("@/lib/capacitor/native-feedback", () => ({
  nativeFeedbackToast: { info: mocks.alert, dismiss: mocks.dismiss },
}));
vi.mock("@/lib/utils/browser-navigation", () => ({ requestInternalAppNavigation: mocks.navigate }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: mocks.auth }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: mocks.vault }));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: { getPersonalAgentStatusForRouting: mocks.routing },
}));
vi.mock("@/lib/services/todo-list-pkm-service", () => ({
  TODO_LIST_PKM_DOMAIN: "one_todos",
  TodoListPkmService: { load: mocks.load, updateMail: mocks.update, claimReminder: mocks.claim },
}));
vi.mock("@/lib/services/personal-knowledge-model-service", () => ({
  PersonalKnowledgeModelService: { loadDomainData: vi.fn() },
}));
vi.mock("@/lib/services/pkm-write-coordinator", () => ({
  PkmWriteCoordinator: { saveMergedDomain: vi.fn() },
}));
vi.mock("@/lib/services/private-google-connections", () => ({
  privateMailAccounts: mocks.grants,
  PRIVATE_MAIL_GRANTS_CHANGED: "one:private-mail-grants-changed",
}));
vi.mock("@/lib/services/mail-followups-service", () => ({
  MailFollowupsService: { account: mocks.account, check: mocks.check, draft: mocks.draft },
}));
vi.mock("@/lib/services/pod-scheduled-tasks", () => ({
  MAIL_FOLLOWUP_TEMPLATE: "agent_email.send_followup.v1",
  PodScheduledTasksClient: class {
    status = mocks.schedulerStatus;
    control = mocks.schedulerControl;
  },
}));

const session = { userId: "owner-b", vaultKey: "test-key", vaultOwnerToken: "test-token" };
const unlocked = { ...session, isVaultUnlocked: true, ownerTokenStatus: "valid" };
const grant = {
  accountId: "b".repeat(32),
  credentialId: "55555555-5555-4555-8555-555555555555",
  email: "reader@example.test",
  status: "connected",
  capabilities: { read: true },
};
const box = { account: grant.accountId, connection: grant.credentialId, address: grant.email };
const promise = {
  account: box.account, connection: box.connection, source_kind: "mail_thread",
  source: "ms1.original-message-source", thread: "ms1.original-thread-source",
  key: "1".repeat(64), watching: true, document: "signed report",
  title: "Get the signed report", participant: "Professor", debtor: "professor@example.test",
  waiting_on: "participant", fulfilment: "Professor sends the signed report.",
  quote: "I will send the signed report on the 29th.", promised_wording: "on the 29th",
};
const task = { id: "task-report", sourceAgent: "gmail", status: "pending", revision: 2, mailFollowup: promise };
const reminder = { id: "8c8cfb1f-9e69-4443-91ae-abe8b858f3cc", dueAt: "2020-01-01T10:00:00.000Z", state: "pending" as const };
const received = { source: "ms1.verified-message-source", filename: "signed-report.pdf" };

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  window.history.replaceState(null, "", "/one/chat");
  mocks.auth.mockReturnValue({
    userId: session.userId, loading: false, isAuthenticated: true, sessionVerificationRequired: false,
  });
  mocks.vault.mockReturnValue(unlocked);
  mocks.load.mockResolvedValue({ tasks: [task] });
  mocks.grants.mockResolvedValue([grant]);
  mocks.routing.mockResolvedValue({ hostingMode: "hussh_pods" });
  mocks.account.mockResolvedValue(box);
  mocks.check.mockResolvedValue(received);
  mocks.update.mockResolvedValue({ success: true });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

it("starts on vault unlock in Chat and writes only the opted-in task from its current grant", async () => {
  const { TodoListPkmService, buildTodo } =
    await vi.importActual<typeof import("@/lib/services/todo-list-pkm-service")>(
      "@/lib/services/todo-list-pkm-service",
    );
  const watched = {
    ...buildTodo({ id: task.id, title: promise.title, source: "gmail", type: "automatic" }),
    ...task, personalReminder: reminder,
  };
  let stored: Record<string, unknown> = { _private: { tasks: [
    { ...watched, id: "wrong-grant", mailFollowup: { ...promise, connection: "former-connection" } },
    { ...watched, id: "opted-out", mailFollowup: { ...promise, watching: false } },
    { ...watched, id: "already-done", status: "done" },
    watched,
  ] } };
  vi.mocked(PersonalKnowledgeModelService.loadDomainData).mockImplementation(async () => stored);
  vi.mocked(PkmWriteCoordinator.saveMergedDomain).mockImplementation(async (write) => {
    expect(write.confirmation.authorizationMode).toBe("owner_mail_watch");
    const plan = await write.build({
      currentDomainData: stored, currentManifest: null, currentEncryptedDomain: null,
      baseFullBlob: {}, attempt: 0, upgradedInSession: false,
    });
    await write.beforeEffect?.();
    stored = plan.domainData;
    return { success: true, saveState: "saved", fullBlob: {} };
  });
  mocks.load.mockImplementation(TodoListPkmService.load);
  mocks.update.mockImplementation(TodoListPkmService.updateMail);
  mocks.vault.mockReturnValue({ ...unlocked, isVaultUnlocked: false });
  const view = render(<MailFollowupsVaultBridge />);
  expect(mocks.load).not.toHaveBeenCalled();

  mocks.vault.mockReturnValue(unlocked);
  view.rerender(<MailFollowupsVaultBridge />);
  await waitFor(() => expect(mocks.update).toHaveBeenCalledOnce());
  expect(mocks.check).toHaveBeenCalledOnce();
  expect(mocks.check.mock.calls[0].slice(0, 2)).toEqual([box, promise]);
  const { tasks: saved } = await TodoListPkmService.load(session);
  expect(saved.find((item) => item.id === task.id)).toMatchObject({
    status: "done", revision: 3, mailFollowup: { watching: false, received },
    personalReminder: { ...reminder, state: "cancelled" },
  });
  expect(saved.filter((item) => item.status === "pending").map((item) => item.id).sort())
    .toEqual(["opted-out", "wrong-grant"]);
  expect(mocks.claim).not.toHaveBeenCalled();
  expect(mocks.alert).not.toHaveBeenCalled();
  expect(mocks.schedulerStatus).not.toHaveBeenCalled();
  expect(mocks.schedulerControl).not.toHaveBeenCalled();
});

async function runWatch(answer: Record<string, unknown>) {
  const { TodoListPkmService, buildTodo } =
    await vi.importActual<typeof import("@/lib/services/todo-list-pkm-service")>(
      "@/lib/services/todo-list-pkm-service",
    );
  const watched = {
    ...buildTodo({ id: task.id, title: promise.title, source: "gmail", type: "automatic" }),
    ...task, personalReminder: reminder,
  };
  let stored: Record<string, unknown> = { _private: { tasks: [watched] } };
  vi.mocked(PersonalKnowledgeModelService.loadDomainData).mockImplementation(async () => stored);
  vi.mocked(PkmWriteCoordinator.saveMergedDomain).mockImplementation(async (write) => {
    const plan = await write.build({
      currentDomainData: stored, currentManifest: null, currentEncryptedDomain: null,
      baseFullBlob: {}, attempt: 0, upgradedInSession: false,
    });
    await write.beforeEffect?.();
    stored = plan.domainData;
    return { success: true, saveState: "saved", fullBlob: {} };
  });
  mocks.load.mockImplementation(TodoListPkmService.load);
  mocks.update.mockImplementation(TodoListPkmService.updateMail);
  mocks.check.mockResolvedValue(answer);
  render(<MailFollowupsVaultBridge />);
  await waitFor(() => expect(mocks.update).toHaveBeenCalledOnce());
  const { tasks: saved } = await TodoListPkmService.load(session);
  return saved.find((item) => item.id === task.id);
}

it("closes a follow-up whose request a later email withdrew and cancels its reminder", async () => {
  const later = "ms1.withdrawing-message-source";
  expect(await runWatch({ source: later, filename: null, outcome: "cancelled" })).toMatchObject({
    status: "done",
    mailFollowup: { watching: false, received: { source: later, filename: null, outcome: "cancelled" } },
    personalReminder: { ...reminder, state: "cancelled" },
  });
});

it("moves the date of a follow-up a later email changed, on the same task and with its reminder kept", async () => {
  const later = "ms1.moving-message-source-xx";
  expect(await runWatch({ source: null, filename: null, due: { due: "2026-12-20", source: later } })).toMatchObject({
    status: "pending",
    date: "2026-12-20",
    mailFollowup: { due_date: "2026-12-20", watching: true },
    personalReminder: reminder,
  });
});

it("keeps a promise open when the file that arrived cannot be read, and completes it only when the owner confirms", async () => {
  const { TodoListPkmService, buildTodo } =
    await vi.importActual<typeof import("@/lib/services/todo-list-pkm-service")>(
      "@/lib/services/todo-list-pkm-service",
    );
  const watched = {
    ...buildTodo({ id: task.id, title: promise.title, source: "gmail", type: "automatic" }),
    ...task, personalReminder: reminder,
  };
  let stored: Record<string, unknown> = { _private: { tasks: [watched] } };
  vi.mocked(PersonalKnowledgeModelService.loadDomainData).mockImplementation(async () => stored);
  const writers: string[] = [];
  vi.mocked(PkmWriteCoordinator.saveMergedDomain).mockImplementation(async (write) => {
    writers.push(write.confirmation.authorizationMode);
    const plan = await write.build({
      currentDomainData: stored, currentManifest: null, currentEncryptedDomain: null,
      baseFullBlob: {}, attempt: 0, upgradedInSession: false,
    });
    await write.beforeEffect?.();
    stored = plan.domainData;
    return { success: true, saveState: "saved", fullBlob: {} };
  });
  mocks.load.mockImplementation(TodoListPkmService.load);
  mocks.update.mockImplementation(TodoListPkmService.updateMail);
  const arrived = { source: "ms1.unreadable-file-message", filename: "signed-report.pdf" };
  mocks.check.mockResolvedValue({ source: null, filename: null, arrived });

  render(<MailFollowupsVaultBridge />);
  await waitFor(() => expect(mocks.update).toHaveBeenCalledOnce());
  const waiting = (await TodoListPkmService.load(session)).tasks.find((item) => item.id === task.id)!;
  // Not done, not marked received, its reminder still due, and the file is on the task for the owner.
  expect(waiting).toMatchObject({ status: "pending", mailFollowup: { arrived, watching: true } });
  expect(waiting.mailFollowup).not.toHaveProperty("received");
  expect(waiting.personalReminder).toMatchObject({ state: "pending" });
  expect(writers).toEqual(["owner_mail_watch"]);

  await confirmArrivedMailFollowup(session, waiting, box, {} as never, new AbortController().signal);
  const settled = (await TodoListPkmService.load(session)).tasks.find((item) => item.id === task.id)!;
  expect(settled).toMatchObject({
    status: "done",
    mailFollowup: { watching: false, reviewed: true, received: { ...arrived, review: true } },
    personalReminder: { state: "cancelled" },
  });
  expect(settled.mailFollowup?.arrived).toBeUndefined();
  // The watch wrote the first as its own authority. The completion is the owner's own write, not the watch's.
  expect(writers[0]).toBe("owner_mail_watch");
  expect(writers[1]).not.toBe("owner_mail_watch");
});

it("discards evidence arriving after the vault locks even if the transport ignores cancellation", async () => {
  let finish!: (value: typeof received) => void;
  mocks.check.mockReturnValue(new Promise<typeof received>((resolve) => { finish = resolve; }));
  const view = render(<MailFollowupsVaultBridge />);
  await waitFor(() => expect(mocks.check).toHaveBeenCalledOnce());
  const signal: AbortSignal = mocks.check.mock.calls[0][2];

  act(() => {
    advanceVaultSessionEpoch();
    mocks.vault.mockReturnValue({ ...unlocked, isVaultUnlocked: false });
    view.rerender(<MailFollowupsVaultBridge />);
  });
  expect(signal.aborted).toBe(true);
  await act(async () => { finish(received); });
  expect(mocks.update).not.toHaveBeenCalled();
  expect(mocks.schedulerControl).not.toHaveBeenCalled();
});

it("rechecks on return after signing out during a pending read", async () => {
  let finish!: (value: typeof received) => void;
  mocks.check.mockReturnValueOnce(new Promise<typeof received>((resolve) => { finish = resolve; }));
  const view = render(<MailFollowupsVaultBridge />);
  await waitFor(() => expect(mocks.check).toHaveBeenCalledOnce());
  const owner = mocks.auth.mock.results[0].value;
  mocks.auth.mockReturnValue({ ...owner, userId: null, isAuthenticated: false });
  view.rerender(<MailFollowupsVaultBridge />);
  await act(async () => { finish(received); });
  expect(mocks.update).not.toHaveBeenCalled();
  mocks.auth.mockReturnValue(owner);
  view.rerender(<MailFollowupsVaultBridge />);
  await waitFor(() => expect(mocks.update).toHaveBeenCalledOnce());
});

it("does not start a second check when page and visibility events overlap a pending check", async () => {
  let finish!: (value: typeof received) => void;
  mocks.check.mockReturnValue(new Promise<typeof received>((resolve) => { finish = resolve; }));
  render(<MailFollowupsVaultBridge />);
  await waitFor(() => expect(mocks.check).toHaveBeenCalledOnce());

  await act(async () => {
    window.dispatchEvent(new Event("pageshow"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(mocks.check).toHaveBeenCalledOnce();
  await act(async () => { finish(received); });
  await waitFor(() => expect(mocks.update).toHaveBeenCalledOnce());
});

it("discards a match when the mailbox grant was revoked during the Gmail read", async () => {
  mocks.grants.mockResolvedValueOnce([grant]).mockResolvedValue([]);
  render(<MailFollowupsVaultBridge />);
  await waitFor(() => expect(mocks.grants).toHaveBeenCalledTimes(2));
  expect(mocks.check).toHaveBeenCalledOnce();
  expect(mocks.update).not.toHaveBeenCalled();
  expect(mocks.schedulerControl).not.toHaveBeenCalled();
});

it("leaves an empty vault idle until this owner's Tasks change", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  mocks.load.mockResolvedValueOnce({ tasks: [] });
  await act(async () => {
    render(<MailFollowupsVaultBridge />);
    await vi.dynamicImportSettled();
  });
  expect(mocks.load).toHaveBeenCalledOnce();
  const change = { domain: "one_todos", operation: "stored" as const, updatedAt: null, dataVersion: null };
  await act(async () => {
    await vi.advanceTimersByTimeAsync(180_000);
    dispatchLocalPkmDomainChanged({ ...change, userId: "other-owner" });
    dispatchLocalPkmDomainChanged({ ...change, userId: session.userId, domain: "wallet" });
  });
  expect(mocks.load).toHaveBeenCalledOnce();
  expect(mocks.grants).not.toHaveBeenCalled();
  await act(async () => {
    dispatchLocalPkmDomainChanged({ ...change, userId: session.userId });
  });
  expect(mocks.load).toHaveBeenCalledTimes(2);
  expect(mocks.update).toHaveBeenCalledOnce();
});

it("shows the due reminder in Chat only after confirming the winning claim, and clears it on lock", async () => {
  const { TodoListPkmService, buildTodo } =
    await vi.importActual<typeof import("@/lib/services/todo-list-pkm-service")>(
      "@/lib/services/todo-list-pkm-service",
    );
  const pending = { ...buildTodo({ id: task.id, title: promise.title, source: "gmail", type: "automatic" }),
    ...task, personalReminder: reminder };
  let stored: Record<string, unknown> = { _private: { tasks: [pending] } };
  vi.mocked(PersonalKnowledgeModelService.loadDomainData).mockImplementation(async () => stored);
  vi.mocked(PkmWriteCoordinator.saveMergedDomain).mockImplementation(async (write) => {
    expect(write.confirmation.authorizationMode).toBe("owner_task_reminder");
    const plan = await write.build({ currentDomainData: stored, currentManifest: null,
      currentEncryptedDomain: null, baseFullBlob: {}, attempt: 0, upgradedInSession: false });
    expect(plan.unchanged).not.toBe(true);
    await write.beforeEffect?.();
    stored = plan.domainData;
    // Real writes publish this event before the owning claim call resolves.
    dispatchLocalPkmDomainChanged({ domain: "one_todos", userId: session.userId,
      operation: "stored", updatedAt: null, dataVersion: null });
    return { success: true, saveState: "saved", fullBlob: {} };
  });
  mocks.load.mockImplementation(TodoListPkmService.load);
  mocks.claim.mockImplementation(TodoListPkmService.claimReminder);
  mocks.check.mockResolvedValue({ source: null });
  mocks.alert.mockReturnValue(71);
  const view = render(<MailFollowupsVaultBridge />);
  await waitFor(() => expect(mocks.alert).toHaveBeenCalledOnce());
  const snapshot = await TodoListPkmService.load(session);
  expect(snapshot.tasks[0]).toMatchObject({ id: task.id, status: "pending", revision: 3,
    personalReminder: { ...reminder, state: "delivered" } });
  const [message, options] = mocks.alert.mock.calls[0];
  expect(message).toBe("Task reminder");
  expect(options.description).toBe(promise.title);
  expect(options.action.label).toBe("Open Tasks");
  options.action.onClick();
  expect(mocks.navigate).toHaveBeenCalledWith({ href: "/one/tasks", source: "tap" });
  expect(mocks.claim).toHaveBeenCalledOnce();
  expect(mocks.schedulerControl).not.toHaveBeenCalled();
  act(() => {
    advanceVaultSessionEpoch();
    mocks.vault.mockReturnValue({ ...unlocked, isVaultUnlocked: false });
    view.rerender(<MailFollowupsVaultBridge />);
  });
  expect(mocks.dismiss).toHaveBeenCalledWith(71);
  options.action.onClick();
  expect(mocks.navigate).toHaveBeenCalledTimes(1);
});

it("keeps a due reminder pending on a mail read failure and retries on resume", async () => {
  mocks.load.mockResolvedValue({ tasks: [{ ...task, personalReminder: reminder }] });
  mocks.check.mockRejectedValueOnce(new Error("mail unavailable")).mockResolvedValue({ source: null });
  mocks.claim.mockResolvedValue(false); // A different tab won the subsequent claim.
  render(<MailFollowupsVaultBridge />);
  await waitFor(() => expect(mocks.check).toHaveBeenCalledOnce());
  expect(mocks.claim).not.toHaveBeenCalled();
  expect(mocks.alert).not.toHaveBeenCalled();
  await act(async () => { window.dispatchEvent(new Event("pageshow")); });
  await waitFor(() => expect(mocks.claim).toHaveBeenCalledOnce());
  expect(mocks.alert).not.toHaveBeenCalled();
});

it.each(["open", "fulfilled", "future", "revoked"] as const)(
  "prepares only a due, outstanding draft on its authorized mailbox (%s)", async state => {
    const draftPlan = { dueAt: state === "future" ? "2099-06-01T08:00:00Z" : "2020-06-01T08:00:00Z", instruction: "Ask for the signed copy" };
    const watched = { ...task, mailFollowup: { ...promise, watching: false, draftPlan } };
    const draft = { to: promise.debtor, subject: "Re: Report", body: "Could you send the signed copy?" };
    mocks.load.mockResolvedValue({ tasks: [watched] });
    mocks.check.mockResolvedValue(state === "fulfilled" ? received : { source: null });
    mocks.draft.mockResolvedValue(draft);
    if (state === "revoked") mocks.grants.mockResolvedValueOnce([grant]).mockResolvedValue([]);
    render(<MailFollowupsVaultBridge />);
    await waitFor(() => expect(mocks.check).toHaveBeenCalledOnce());
    if (state === "open") {
      await waitFor(() => expect(mocks.update).toHaveBeenCalledWith(session, watched, { draft }, expect.any(Function), expect.any(Function)));
      expect(mocks.draft).toHaveBeenCalledWith(box, promise.source, draftPlan.instruction, expect.anything());
    } else {
      expect(mocks.draft).not.toHaveBeenCalled();
    }
  },
);

const overview = (subject: "reminder" | "attention", over: Record<string, unknown> = {}) => ({
  id: `mail_item:${subject}`, title: subject === "reminder" ? "Passport expires" : "Reply to Maya", sourceAgent: "gmail", status: "pending", revision: 4,
  mailReminder: { account: box.account, connection: box.connection, subject, item: "item_1", state: subject === "reminder" ? "set" : "snoozed", stamp: null, source: null },
  personalReminder: reminder, ...over,
});

it("announces a due Overview reminder after the claim is confirmed, and reads no mailbox for it", async () => {
  const pending = overview("reminder");
  const delivered = { ...pending, personalReminder: { ...reminder, state: "delivered" } };
  mocks.load.mockResolvedValueOnce({ tasks: [pending] }).mockResolvedValue({ tasks: [delivered] });
  mocks.claim.mockResolvedValue(true);
  mocks.alert.mockReturnValue(72);
  render(<MailFollowupsVaultBridge />);
  await waitFor(() => expect(mocks.alert).toHaveBeenCalledOnce());
  expect(mocks.claim).toHaveBeenCalledOnce();
  // No mailbox, no model, no scheduler: this is the owner's own reminder.
  expect(mocks.claim.mock.calls[0]!.length).toBe(4);
  expect(mocks.routing).not.toHaveBeenCalled();
  expect(mocks.grants).not.toHaveBeenCalled();
  expect(mocks.account).not.toHaveBeenCalled();
  expect(mocks.check).not.toHaveBeenCalled();
  expect(mocks.alert.mock.calls[0]![0]).toBe("Task reminder");
  expect(mocks.alert.mock.calls[0]![1].description).toBe("Passport expires");
});

it("says nothing when another device already claimed the Overview reminder", async () => {
  mocks.load.mockResolvedValue({ tasks: [overview("reminder")] });
  mocks.claim.mockResolvedValue(false);
  render(<MailFollowupsVaultBridge />);
  await waitFor(() => expect(mocks.claim).toHaveBeenCalledOnce());
  expect(mocks.alert).not.toHaveBeenCalled();
});

it("claims a snooze that ended without announcing it: its card is just back on the Overview", async () => {
  mocks.load.mockResolvedValue({ tasks: [overview("attention")] });
  mocks.claim.mockResolvedValue(true);
  render(<MailFollowupsVaultBridge />);
  await waitFor(() => expect(mocks.claim).toHaveBeenCalledOnce());
  expect(mocks.alert).not.toHaveBeenCalled();
  expect(mocks.grants).not.toHaveBeenCalled();
});

it("leaves a reminder that is not due yet alone, and a finished or deleted one", async () => {
  const future = { ...reminder, dueAt: "2099-01-01T10:00:00.000Z" };
  mocks.load.mockResolvedValue({ tasks: [
    overview("reminder", { personalReminder: future }),
    overview("attention", { id: "gone", status: "deleted" }),
    overview("attention", { id: "done", status: "done" }),
  ] });
  render(<MailFollowupsVaultBridge />);
  await waitFor(() => expect(mocks.load).toHaveBeenCalled());
  await act(async () => { await Promise.resolve(); });
  expect(mocks.claim).not.toHaveBeenCalled();
  expect(mocks.alert).not.toHaveBeenCalled();
});

it("tells the owner once when several reminders came due while the vault was locked, and never twice for the same one", async () => {
  const a = overview("reminder", { id: "mail_item:a", title: "Passport expires", personalReminder: { ...reminder, id: "rem-a" } });
  const b = overview("reminder", { id: "mail_item:b", title: "Offer reply due", personalReminder: { ...reminder, id: "rem-b" } });
  const done = (row: typeof a) => ({ ...row, personalReminder: { ...row.personalReminder, state: "delivered" } });
  const world = { a: "pending", b: "pending" } as Record<"a" | "b", "pending" | "delivered">;
  const snapshot = () => ({ tasks: [world.a === "pending" ? a : done(a), world.b === "pending" ? b : done(b)] });
  mocks.load.mockImplementation(async () => snapshot());
  mocks.claim.mockImplementation(async (_session: unknown, row: { id: string }) => {
    world[row.id === a.id ? "a" : "b"] = "delivered";
    // A real claim publishes a Tasks change, which starts the next pass.
    dispatchLocalPkmDomainChanged({ domain: "one_todos", userId: session.userId, operation: "stored", updatedAt: null, dataVersion: null });
    return true;
  });
  let toast = 0;
  mocks.alert.mockImplementation(() => ++toast);
  render(<MailFollowupsVaultBridge />);
  await waitFor(() => expect(mocks.alert).toHaveBeenCalledTimes(2));
  expect(mocks.claim).toHaveBeenCalledTimes(2);
  // The first notice is replaced by one that holds both; one notice is on screen, not two.
  expect(mocks.dismiss).toHaveBeenCalledWith(1);
  expect(mocks.alert.mock.calls[1]![0]).toBe("Task reminders");
  expect(mocks.alert.mock.calls[1]![1].description).toBe("2 reminders: Passport expires, Offer reply due");
});

it("settles a reminder for a day that is already over without announcing it", async () => {
  const stale = overview("reminder", { date: "2020-01-02" });
  const delivered = { ...stale, personalReminder: { ...reminder, state: "delivered" } };
  mocks.load.mockResolvedValueOnce({ tasks: [stale] }).mockResolvedValue({ tasks: [delivered] });
  mocks.claim.mockResolvedValue(true);
  render(<MailFollowupsVaultBridge />);
  await waitFor(() => expect(mocks.claim).toHaveBeenCalledOnce());
  await act(async () => { await Promise.resolve(); });
  expect(mocks.alert).not.toHaveBeenCalled();
});

it("looks again every few minutes with nothing to watch, so a reminder set on another device is found", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
  mocks.load.mockResolvedValue({ tasks: [] });
  await act(async () => {
    render(<MailFollowupsVaultBridge />);
    await vi.dynamicImportSettled();
  });
  expect(mocks.load).toHaveBeenCalledOnce();
  await act(async () => { await vi.advanceTimersByTimeAsync(240_000); });
  expect(mocks.load).toHaveBeenCalledOnce();
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
  expect(mocks.load).toHaveBeenCalledTimes(2);
});

it("wakes for the next reminder when it is due, not at the next tick", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-12-06T08:00:00.000Z"));
  const soon = overview("reminder", { personalReminder: { ...reminder, dueAt: "2026-12-06T08:00:20.000Z" } });
  const delivered = { ...soon, personalReminder: { ...soon.personalReminder, state: "delivered" } };
  let claimed = false;
  mocks.load.mockImplementation(async () => ({ tasks: [claimed ? delivered : soon] }));
  mocks.claim.mockImplementation(async () => { claimed = true; return true; });
  await act(async () => {
    render(<MailFollowupsVaultBridge />);
    await vi.dynamicImportSettled();
  });
  expect(mocks.claim).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(21_000); });
  expect(mocks.claim).toHaveBeenCalledOnce();
  expect(mocks.alert).toHaveBeenCalledOnce();
});
