/** Test-only stand-ins for the Tasks write and the mailbox reads behind the Overview. */
import { mailItemTaskId, type MailReminder } from "@/lib/mail/mail-reminder-model";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { setItems } from "./mail-overview-next-session";

export const TODO_LIST_PKM_DOMAIN = "one_todos";

export const TodoListPkmService = {
  decideMailItem: async (
    _persistence: unknown,
    input: { meta: MailReminder; title: string; date?: string | null; time?: string | null; notes?: string | null; remindAt?: string | null; status: "pending" | "deleted" },
  ) => {
    const now = new Date().toISOString();
    const task: TodoItem = {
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
    };
    setItems((items) => [task, ...items.filter((item) => item.id !== task.id)]);
    return { success: true };
  },
};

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
  open: async () => ({
    subject: "Estimate for shelving",
    sender: "Maya Rao",
    body: "Hello,\n\nCould you confirm this by Friday? Thanks, Maya",
    body_truncated: false,
    files: [],
  }),
  summary: async () => ({ summary: "Maya needs a confirmation by Friday." }),
};
