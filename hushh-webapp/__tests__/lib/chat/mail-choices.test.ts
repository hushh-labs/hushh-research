import { afterEach, describe, expect, it, vi } from "vitest";

import { loadMailChoices, mailChoices } from "@/lib/chat/mail-choices";
import type { MailReminder } from "@/lib/mail/mail-reminder-model";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import type { TodoItem } from "@/lib/todos/todo-list-model";

const NOW = new Date("2026-12-22T12:00:00Z");
const source = (id: string) => `ms1.${id.padEnd(20, "x")}`;
const box = { account: "account", connection: "grant" };

const task = (over: Partial<TodoItem>): TodoItem => ({
  id: crypto.randomUUID(), title: "Task", type: "manual", date: null, time: null, status: "pending", sourceAgent: "gmail",
  sourceId: null, link: null, notes: null, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(),
  completedAt: null, deletedAt: null, ...over,
} as TodoItem);
const decision = (item: string, state: MailReminder["state"], over: Partial<TodoItem> = {}, subject: MailReminder["subject"] = "attention") =>
  task({ mailReminder: { ...box, subject, item, state, stamp: source(item), source: source(item) }, ...over });
const snoozedUntil = (dueAt: string) => ({ personalReminder: { state: "pending", dueAt } }) as Partial<TodoItem>;
const followup = (id: string, over: Record<string, unknown> = {}, rest: Partial<TodoItem> = {}) => task({
  mailFollowup: {
    ...box, source_kind: "mail_thread", key: "a".repeat(64), thread: source(id), source: source(id), title: `Follow ${id}`,
    participant: "Priya Nair", debtor: "owner@example.test", waiting_on: "owner", fulfilment: "Send it", quote: "Please send it",
    due_date: "2026-12-24", promised_wording: null, document: null, ...over,
  } as TodoItem["mailFollowup"], ...rest,
});

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("what the owner decided about their mail, for one chat turn", () => {
  it("names only what the Mail page itself keeps off the list right now", () => {
    const sent = mailChoices([
      decision("dismissed", "dismissed", { status: "deleted" }),
      decision("restored", "dismissed"),
      decision("snoozed", "snoozed", snoozedUntil("2026-12-23T09:00:00Z")),
      decision("back", "snoozed", snoozedUntil("2026-12-21T09:00:00Z")),
      decision("reminded", "set"),
      decision("notice", "dismissed", { status: "deleted" }, "update"),
    ], NOW);
    expect(sent.hidden.map(({ item }) => item)).toEqual(["dismissed", "snoozed", "notice"]);
    expect(sent.hidden[0]).toEqual({ connection: "grant", item: "dismissed", stamp: source("dismissed") });
  });

  it("lists the open follow-ups and who has the next move", () => {
    const sent = mailChoices([
      followup("owner"),
      followup("theirs", { waiting_on: "participant", automatic: true }),
      followup("done", {}, { status: "done" }),
      followup("removed", {}, { status: "deleted" }),
    ], NOW);
    expect(Object.fromEntries(sent.followups.map(({ title, owed }) => [title, owed]))).toEqual({
      "Follow owner": true, "Follow theirs": false,
    });
    expect(sent.followups[0]).toMatchObject({ person: "Priya Nair", due: "2026-12-24" });
    expect(sent.followed.map((item) => item.source)).toEqual([source("owner"), source("done")]);
  });

  it("gives the request back when a follow-up the owner made is deleted", () => {
    const settled = (automatic: boolean, status: TodoItem["status"]) =>
      mailChoices([followup("one", { automatic }, { status })], NOW).tracked.map((ask) => ask.settled);
    expect(settled(false, "deleted")).toEqual([]);
    // One that Mail made itself is how the owner says the request needs nothing more.
    expect(settled(true, "deleted")).toEqual([true]);
    expect(settled(true, "done")).toEqual([true]);
    expect(settled(false, "done")).toEqual([false]);
  });

  it.each([[200, false], [201, true]])("says so when %i open follow-ups do not all fit", async (open, cut) => {
    const tasks = Array.from({ length: open }, (_, n) => followup(`item${n}`));
    const finished = Array.from({ length: 5 }, (_, n) => followup(`done${n}`, {}, { status: "done" }));
    const sent = mailChoices([...tasks, ...finished], NOW);
    expect(sent.followups).toHaveLength(200);
    expect(sent.moreFollowups).toBe(cut);
    const session = { userId: "u", vaultKey: "k", vaultOwnerToken: "t" };
    vi.spyOn(PersonalKnowledgeModelService, "loadDomainData").mockResolvedValue({ _private: { tasks } } as never);
    expect((await loadMailChoices(session, { threads: true, moreFollowups: true }))?.moreFollowups).toBe(cut);
    // An agent from before it refuses all the choices when it is there, also one that reads `thread`.
    expect(await loadMailChoices(session)).not.toHaveProperty("moreFollowups");
    expect(await loadMailChoices(session, { threads: true })).not.toHaveProperty("moreFollowups");
  });

  it("keeps the newest decisions within what the agent accepts, and cuts long quotes by character", () => {
    const many = Array.from({ length: 260 }, (_, n) => decision(`item${n}`, "dismissed", {
      status: "deleted", updatedAt: new Date(NOW.getTime() - n * 1000).toISOString(),
    })).reverse();
    const sent = mailChoices([...many, followup("long", { quote: "é".repeat(90) })], NOW);
    expect(sent.hidden).toHaveLength(200);
    expect(sent.hidden[0]!.item).toBe("item0");
    expect(sent.tracked[0]!.quote).toBe("é".repeat(80));
  });

  it("names a follow-up's conversation only to an agent that reads it", async () => {
    const session = { userId: "u", vaultKey: "k", vaultOwnerToken: "t" };
    vi.spyOn(PersonalKnowledgeModelService, "loadDomainData").mockResolvedValue({ _private: { tasks: [followup("one")] } } as never);
    expect((await loadMailChoices(session))?.followups[0]).not.toHaveProperty("thread");
    expect((await loadMailChoices(session, { threads: true }))?.followups[0]).toMatchObject({ thread: source("one") });
  });

  it("never holds a message up", async () => {
    const session = { userId: "u", vaultKey: "k", vaultOwnerToken: "t" };
    const load = vi.spyOn(PersonalKnowledgeModelService, "loadDomainData");
    load.mockRejectedValueOnce(new Error("offline"));
    await expect(loadMailChoices(session)).resolves.toBeNull();
    vi.useFakeTimers();
    load.mockReturnValueOnce(new Promise(() => {}));
    const late = loadMailChoices(session);
    await vi.advanceTimersByTimeAsync(800);
    await expect(late).resolves.toBeNull();
  });
});
