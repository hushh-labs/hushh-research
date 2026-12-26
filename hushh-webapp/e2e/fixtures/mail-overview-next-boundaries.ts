/** Test-only stand-ins for the Tasks write and the mailbox reads behind the Overview. */
import { mailItemTaskId, type MailReminder } from "@/lib/mail/mail-reminder-model";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { currentItems, setItems } from "./mail-overview-next-session";

export const TODO_LIST_PKM_DOMAIN = "one_todos";
export const readTodoListState = () => ({ tasks: [] });

type Decision = { meta: MailReminder; title: string; date?: string | null; time?: string | null; notes?: string | null; remindAt?: string | null; status: "pending" | "deleted" };

export const useOneDisplayName = () => document.documentElement.dataset.agent || "One";

export const TodoListPkmService = {
  load: async () => ({ tasks: currentItems() }),
  decideMailItem: (_persistence: unknown, input: Decision) => TodoListPkmService.decideMailItems(_persistence, [input]),
  decideMailItems: async (_persistence: unknown, inputs: Decision[]) => {
    const now = new Date().toISOString();
    const tasks = inputs.map((input): TodoItem => ({
      id: mailItemTaskId(input.meta),
      title: input.title,
      type: input.meta.manual ? "manual" : "automatic",
      date: input.date ?? null,
      time: input.time ?? null,
      status: input.status,
      sourceAgent: "gmail",
      sourceId: `mail_item:${input.meta.subject}:${input.meta.item}`,
      link: null,
      notes: input.notes ?? null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      deletedAt: input.status === "deleted" ? now : null,
      mailReminder: input.meta,
      ...(input.remindAt && input.status === "pending"
        ? { personalReminder: { id: crypto.randomUUID(), dueAt: input.remindAt, state: "pending" as const } }
        : {}),
    }));
    setItems((items) => [...tasks, ...items.filter((item) => !tasks.some((task) => task.id === item.id))]);
    return { success: true };
  },
};

export class ReplyRefused extends Error {}
export class SendRefused extends Error {}
export class SendUnconfirmed extends Error {}
export const MailFollowupsService = {
  folderCounts: async ({ windowDays = 7, historySince }: {windowDays?: number; historySince?: number}) => ({
    inbox: windowDays === 30 ? 39 : 14, drafts: 3,
    inbox_after: historySince ?? Math.floor(Date.now() / 1000) - windowDays * 86400,
    inbox_days: historySince ? null : windowDays,
  }),
  search: async (_box: unknown, query: string) => ({
    items: query === "shelving"
      ? [{ subject: "Estimate for shelving", source: "ms1.abcdefghijklmnop", sender: "Maya Rao" }]
      : [],
  }),
  conversationAhead: () => undefined,
  conversation: async (_box: unknown, source: string) => ({
    truncated: false,
    items: [
      { source, subject: "Estimate for shelving", sender: "Maya Rao", to: "neha@hushh.ai", received_at: "2026-11-03T09:00:00Z",
        body: "Hello,\n\nCould you confirm this by Friday? Thanks, Maya", body_truncated: false, files: ["Estimate.pdf"] },
      { source: `${source}_reply`, subject: "Re: Estimate for shelving", sender: "Neha", to: "Maya Rao <maya@example.com>", received_at: "2026-11-04T09:00:00Z",
        body: "Thanks Maya, I will look today.", body_truncated: false, files: [] },
    ],
  }),
};
