"use client";

/**
 * Private To-do List persistence.
 *
 * Tasks are stored inside the owner's encrypted `one_todos` PKM domain. The
 * Calendar provider remains the source of truth for an event; automatic task
 * records only carry the owner's completion or dismissal state and a safe
 * presentation snapshot. This gives other private-agent integrations one
 * common creation seam without introducing a second plaintext task database.
 */

import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import {
  PkmWriteCoordinator,
  PkmWriteReviewConflict,
  type PkmWriteCoordinatorResult,
} from "@/lib/services/pkm-write-coordinator";
import { normalizeInternalRouteHref } from "@/lib/navigation/routes";
import { taskCapabilitySchema, type TaskCapability } from "@/lib/todos/task-suggestion-model";

import { appendFindings, applyReply, type ReplyDecision } from "@/lib/mail/mail-followup-transitions";
import { followupSchema, type MailFollowup } from "@/lib/mail/mail-followup-model";
import { readMailboxNames, withMailboxName, type SavedMailboxName } from "@/lib/mail/mailbox-names";
import { attentionAllowed, mailItemTaskId, mailReminderSchema, type MailReminder } from "@/lib/mail/mail-reminder-model";

export const TODO_LIST_PKM_DOMAIN = "one_todos" as const;

import {
  TODO_SOURCE_LABELS,
  normalizeTodoDate as normalizeDate,
  isReminderInstant,
  type PersonalTaskReminder,
  type FocusBlock,
  type MeetingFollowup,
  type TodoType,
  type TodoStatus,
  type TodoSourceAgent,
  type TodoItem,
} from "@/lib/todos/todo-list-model";
export {
  TODO_SOURCE_LABELS,
  openTodoItems,
  completedTodoItems,
} from "@/lib/todos/todo-list-model";
export type {
  TodoType,
  TodoStatus,
  TodoSourceAgent,
  TodoItem,
} from "@/lib/todos/todo-list-model";

/** Explicit follow-up metadata supplied by a live agent/domain publisher. */
export type AgentTodo = {
  /** A publisher may distinguish a new run or a newly required follow-up. */
  key?: string;
  source: Exclude<TodoSourceAgent, null>;
  title: string;
  href: string;
};

export type CreateTodoInput = {
  id?: string;
  title: string;
  type?: TodoType;
  date?: string | null;
  time?: string | null;
  source?: TodoSourceAgent;
  sourceId?: string | null;
  link?: string | null;
  notes?: string | null;
};

export type CalendarTodoEvent = {
  id?: string | null;
  title?: string | null;
  start?: { dateTime?: string | null; date?: string | null } | null;
  conference_url?: string | null;
  conferenceUrl?: string | null;
};

export type GmailTodoEvent = {
  id?: string | null;
  title?: string | null;
};

export type LocalMigrationVerificationReceipt = {
  migrationId: string;
  sourceDeviceId: string;
  completedAt: string;
  verifiedByDeviceId?: string;
  verifiedAt?: string;
};

export type TodoListState = {
  tasks: TodoItem[];
  selectedCapabilities?: TaskCapability[];
  /** What the owner calls their mailboxes. Kept here because the Overview's decisions already are, sealed and on every device. */
  mailboxNames?: SavedMailboxName[];
  /** Cross-device non-sensitive receipt confirming local-to-cloud migration arrived on another device. */
  localMigrationReceipt?: LocalMigrationVerificationReceipt;
};

/** What the owner chose that is not a task. */
type OwnerChoices = Omit<TodoListState, "tasks">;

export type TodoWriteParams = {
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
  allowCloudDuringLocalWorkspace?: boolean;
};

type PrivateTodoData = {
  tasks?: unknown;
  updatedAt?: unknown;
  selectedCapabilities?: unknown;
  mailboxNames?: unknown;
  localMigrationReceipt?: unknown;
};

type MutableTodoFields = Pick<TodoItem, "title" | "date" | "time" | "notes">;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown, maximum: number): string {
  return String(value ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, maximum);
}

function normalizeTime(value: unknown): string | null {
  const time = text(value, 5);
  return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) ? time : null;
}

function hasInternalTaskLink(id: string, sourceId: string | null): boolean {
  return Boolean(sourceId) && (
    (id.startsWith("feed_") && sourceId!.startsWith("feed:")) ||
    /^suggested_[a-f0-9]{64}$/.test(id)
  );
}

function normalizeLink(value: unknown, allowInternal = false): string | null {
  const candidate = text(value, 1_500);
  if (!candidate) return null;
  const internal = allowInternal ? normalizeInternalRouteHref(candidate) : null;
  if (internal) return internal;
  try {
    const url = new URL(candidate);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function normalizeType(value: unknown): TodoType {
  return value === "automatic" ? "automatic" : "manual";
}

function normalizeStatus(
  value: unknown,
  completedAt: string | null,
  deletedAt: string | null,
): TodoStatus {
  if (value === "deleted" || deletedAt) return "deleted";
  if (value === "done" || completedAt) return "done";
  return "pending";
}

function normalizeSource(value: unknown, type: TodoType): TodoSourceAgent {
  if (typeof value === "string" && Object.hasOwn(TODO_SOURCE_LABELS, value)) {
    return value as Exclude<TodoSourceAgent, null>;
  }
  // Original automatic records omitted their Calendar source. Keep that
  // compatibility without mislabelling an unknown, explicitly named agent.
  return type === "automatic" ? (value ? "agent" : "calendar") : null;
}

function privateTodoData(
  domainData: Record<string, unknown> | null | undefined,
): PrivateTodoData {
  const candidate = domainData?._private;
  return isRecord(candidate) ? candidate : {};
}

function readReminder(value: unknown): PersonalTaskReminder | undefined {
  if (!isRecord(value) ||
    typeof value.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.id) ||
    !isReminderInstant(value.dueAt) ||
    (value.state !== "pending" && value.state !== "delivered" && value.state !== "cancelled")
  ) return undefined;
  return { id: value.id, dueAt: value.dueAt, state: value.state };
}

function readFocusBlock(value: unknown): FocusBlock | undefined {
  if (!isRecord(value) || value.status !== "confirmed") return undefined;
  const eventRef = text(value.eventRef, 240), account = text(value.account, 128);
  const start = Date.parse(String(value.start)), end = Date.parse(String(value.end)), bookedAt = text(value.bookedAt, 64);
  if (!eventRef || !account || !Number.isFinite(start) || !Number.isFinite(end) || end <= start || !bookedAt) return undefined;
  return { eventRef, account, start: new Date(start).toISOString(), end: new Date(end).toISOString(), status: "confirmed", bookedAt };
}

function readMeetingFollowup(value: unknown): MeetingFollowup | undefined {
  if (!isRecord(value)) return undefined;
  const series = text(value.series, 240), occurrenceRef = text(value.occurrenceRef, 80), artifactRef = text(value.artifactRef, 80);
  const passageId = text(value.passageId, 80), quote = text(value.quote, 400), ownerQuote = text(value.ownerQuote, 200);
  const date = normalizeDate(value.date);
  if (!series || !occurrenceRef || !artifactRef || !passageId || !quote || !ownerQuote || !date) return undefined;
  if (!Number.isSafeInteger(value.start) || !Number.isSafeInteger(value.end) || Number(value.end) < Number(value.start)) return undefined;
  return {
    series, occurrenceRef, artifactRef, passageId, quote, ownerQuote, date, start: Number(value.start), end: Number(value.end),
    revision: text(value.revision, 96) || null, dueWording: text(value.dueWording, 200) || null,
  };
}

function normalizeItem(value: unknown): TodoItem | null {
  if (!isRecord(value)) return null;
  const id = text(value.id, 240);
  const title = String(value.title ?? "");
  const createdAt = text(value.createdAt, 64);
  const updatedAt = text(value.updatedAt, 64);
  if (!id || !title || !createdAt || !updatedAt) return null;

  const completedAt = text(value.completedAt, 64) || null;
  const deletedAt = text(value.deletedAt, 64) || null;
  const type = normalizeType(value.type);
  const sourceId = text(value.sourceId ?? value.calendarEventId, 240) || null;

  const personalReminder = readReminder(value.personalReminder);
  const mail = value.mailFollowup ? followupSchema.safeParse(value.mailFollowup) : null;
  const decision = value.mailReminder ? mailReminderSchema.safeParse(value.mailReminder) : null;
  const focusBlock = readFocusBlock(value.focusBlock), meetingFollowup = readMeetingFollowup(value.meetingFollowup);
  return {
    ...(mail?.success ? { mailFollowup: mail.data } : {}),
    ...(decision?.success ? { mailReminder: decision.data } : {}),
    ...(focusBlock && { focusBlock }),
    ...(meetingFollowup && { meetingFollowup }),
    ...(personalReminder && { personalReminder }),
    id,
    title,
    type,
    date: normalizeDate(value.date ?? value.dueOn),
    time: normalizeTime(value.time),
    status: normalizeStatus(value.status, completedAt, deletedAt),
    sourceAgent: normalizeSource(value.sourceAgent ?? value.source, type),
    sourceId,
    link: normalizeLink(
      value.link,
      hasInternalTaskLink(id, sourceId),
    ),
    notes: value.notes ? String(value.notes) : null,
    revision:
      Number.isSafeInteger(value.revision) && Number(value.revision) >= 0
        ? Number(value.revision)
        : 0,
    createdAt,
    updatedAt,
    completedAt,
    deletedAt,
  };
}

function privateDomainData(
  current: Record<string, unknown>,
  tasks: TodoItem[],
  updatedAt: string,
  choices?: OwnerChoices,
): Record<string, unknown> {
  const privateData = privateTodoData(current);
  if (choices !== undefined) {
    return { ...current, _private: { ...privateData, ...choices, updatedAt } };
  }
  if (privateData.tasks != null && !Array.isArray(privateData.tasks)) {
    throw new Error("unsupported_task_records");
  }
  // Display normalization must not erase unknown fields or future saved records.
  const originalById = new Map<string, { raw: Record<string, unknown>; normalized: TodoItem }>();
  const identities = new Set<string>();
  const opaque: unknown[] = [];
  for (const raw of Array.isArray(privateData.tasks) ? privateData.tasks : []) {
    const id = isRecord(raw) ? text(raw.id, 240) : "";
    if (id && identities.has(id)) throw new Error("ambiguous_task_identity");
    if (id) identities.add(id);
    const normalized = normalizeItem(raw);
    if (!normalized || !isRecord(raw)) {
      opaque.push(raw);
      continue;
    }
    originalById.set(normalized.id, { raw, normalized });
  }
  const written = new Set<string>();
  const storedTasks = tasks.map(task => {
    if (written.has(task.id)) throw new Error("ambiguous_task_identity");
    written.add(task.id);
    const original = originalById.get(task.id);
    if (!original) {
      if (identities.has(task.id)) throw new Error("unsupported_task_identity");
      return task;
    }
    return JSON.stringify(original.normalized) === JSON.stringify(task)
      ? original.raw : { ...original.raw, ...task };
  });
  return {
    ...current,
    _private: {
      ...privateData,
      tasks: [...storedTasks, ...opaque],
      updatedAt,
    },
  };
}

function nowTodoId(): string {
  return `todo_${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}_${Math.random().toString(36).slice(2)}`}`;
}

function automaticTodoId(
  source: Exclude<TodoSourceAgent, null>,
  sourceId: string,
): string {
  return `${source}_${sourceId}`.slice(0, 240);
}

/** Build a normalized task before it enters the encrypted write coordinator. */
export function buildTodo(
  input: CreateTodoInput,
  now = new Date().toISOString(),
): TodoItem {
  const type = input.type === "automatic" ? "automatic" : "manual";
  const sourceId = text(input.sourceId, 240) || null;
  const source = normalizeSource(input.source, type);
  const id =
    text(input.id, 240) ||
    (type === "automatic" && sourceId && source
      ? automaticTodoId(source, sourceId)
      : nowTodoId());

  return {
    id,
    title: text(input.title, 240),
    type,
    date: normalizeDate(input.date),
    time: normalizeTime(input.time),
    status: "pending",
    sourceAgent: source,
    sourceId,
    link: normalizeLink(
      input.link,
      hasInternalTaskLink(id, sourceId),
    ),
    notes: text(input.notes, 1_200) || null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    deletedAt: null,
  };
}

/** Share Calendar identity normalization with cancellation tombstones. */
export function calendarTodoSourceId(id: CalendarTodoEvent["id"]): string | null {
  return text(id, 240) || null;
}

/**
 * Converts a confirmed Calendar event into the common private-agent To-do
 * input. It deliberately accepts only the presentation fields used by the
 * list; attendees, descriptions, locations, and Calendar HTML links never
 * move into the task record.
 */
export function calendarTodoInput(
  event: CalendarTodoEvent,
): CreateTodoInput | null {
  const sourceId = calendarTodoSourceId(event.id);
  if (!sourceId) return null;
  const title = text(event.title, 240) || "Scheduled meeting";
  const link = event.conference_url ?? event.conferenceUrl ?? null;
  const allDayDate = normalizeDate(event.start?.date);
  if (allDayDate) {
    return {
      id: automaticTodoId("calendar", sourceId),
      title,
      type: "automatic",
      date: allDayDate,
      time: null,
      source: "calendar",
      sourceId,
      link,
    };
  }

  const startText = event.start?.dateTime;
  if (!startText) return null;
  const start = new Date(startText);
  if (Number.isNaN(start.getTime())) return null;
  const date = [
    start.getFullYear(),
    String(start.getMonth() + 1).padStart(2, "0"),
    String(start.getDate()).padStart(2, "0"),
  ].join("-");
  const time = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(start);
  return {
    id: automaticTodoId("calendar", sourceId),
    title,
    type: "automatic",
    date,
    time,
    source: "calendar",
    sourceId,
    link,
  };
}

/**
 * Converts an owner-confirmed Gmail follow-up into the same encrypted task
 * record. Gmail message identifiers never enter the browser or this record;
 * the server supplies a short-lived opaque proposal item id instead.
 */
export function gmailTodoInput(event: GmailTodoEvent): CreateTodoInput | null {
  const sourceId = text(event.id, 240);
  const title = text(event.title, 240);
  if (!sourceId || !title) return null;
  return {
    id: automaticTodoId("gmail", sourceId),
    title,
    type: "automatic",
    source: "gmail",
    sourceId,
  };
}

/** Live Feed tasks are projections; only owner completion/dismissal is saved. */
export function agentTodoInput(
  id: string,
  item: AgentTodo,
): CreateTodoInput | null {
  if (typeof id !== "string" || !item || typeof item.title !== "string")
    return null;
  const sourceId = typeof item.key === "string" ? item.key.trim() : id.trim();
  const title = text(item.title, 240);
  const link = normalizeInternalRouteHref(item.href);
  if (
    !sourceId ||
    sourceId.length > 220 ||
    !title ||
    !link ||
    !Object.hasOwn(TODO_SOURCE_LABELS, item.source)
  )
    return null;
  return {
    id: `feed_${sourceId}`,
    sourceId: `feed:${sourceId}`,
    title,
    type: "automatic",
    source: item.source,
    link,
  };
}

export function isLiveAgentTodo(task: TodoItem): boolean {
  return (
    task.id.startsWith("feed_") && Boolean(task.sourceId?.startsWith("feed:"))
  );
}

export function readLocalMigrationReceipt(
  domainData: Record<string, unknown> | null | undefined,
): LocalMigrationVerificationReceipt | null {
  const raw = privateTodoData(domainData).localMigrationReceipt;
  if (!isRecord(raw)) return null;
  const migrationId = text(raw.migrationId, 128);
  const sourceDeviceId = text(raw.sourceDeviceId, 128);
  const completedAt = text(raw.completedAt, 64);
  if (!migrationId || !sourceDeviceId || !completedAt) return null;
  const verifiedByDeviceId = text(raw.verifiedByDeviceId, 128) || undefined;
  const verifiedAt = text(raw.verifiedAt, 64) || undefined;
  return {
    migrationId,
    sourceDeviceId,
    completedAt,
    ...(verifiedByDeviceId ? { verifiedByDeviceId } : {}),
    ...(verifiedAt ? { verifiedAt } : {}),
  };
}

export function readTodoListState(
  domainData: Record<string, unknown> | null | undefined,
): TodoListState {
  const privateData = privateTodoData(domainData);
  const tasks = Array.isArray(privateData.tasks)
    ? privateData.tasks
        .map(normalizeItem)
        .filter((item): item is TodoItem => item !== null)
    : [];
  const localMigrationReceipt = readLocalMigrationReceipt(domainData);

  return {
    tasks: tasks.sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt),
    ),
    ...(Array.isArray(privateData.selectedCapabilities) ? {
      selectedCapabilities: [...new Set(privateData.selectedCapabilities.filter(
        (value): value is TaskCapability => taskCapabilitySchema.safeParse(value).success,
      ))],
    } : {}),
    ...(privateData.mailboxNames ? { mailboxNames: readMailboxNames(privateData.mailboxNames) } : {}),
    ...(localMigrationReceipt ? { localMigrationReceipt } : {}),
  };
}

async function write(
  params: TodoWriteParams,
  source: string,
  idempotencyScope: string,
  update: (current: TodoListState) => TodoItem[],
  choose?: (current: TodoListState) => OwnerChoices,
  isCurrent?: () => boolean,
  verifyAuthority?: () => Promise<void>,
): Promise<PkmWriteCoordinatorResult> {
  let projectedDomain: Record<string, unknown> | null = null;
  const saved = await PkmWriteCoordinator.saveMergedDomain({
    userId: params.userId,
    domain: TODO_LIST_PKM_DOMAIN,
    vaultKey: params.vaultKey,
    vaultOwnerToken: params.vaultOwnerToken,
    confirmation: source === "one_todo_list_mail_watch"
      ? { authorizationMode: "owner_mail_watch", surface: "web", source }
      : source === "one_todo_list_task_reminder"
        ? { authorizationMode: "owner_task_reminder", surface: "web", source }
        : { confirmedByUser: true, surface: "web", source },
    idempotencyScope,
    allowCloudDuringLocalWorkspace: params.allowCloudDuringLocalWorkspace,
    ...(isCurrent && {
      beforeEffect: async () => {
        await verifyAuthority?.();
        if (!isCurrent()) throw new DOMException("Session changed", "AbortError");
      },
      mayPublish: isCurrent,
    }),
    build: (context) => {
      const currentDomain = (context.currentDomainData ?? {}) as Record<
        string,
        unknown
      >;
      const state = readTodoListState(currentDomain);
      const updatedAt = new Date().toISOString();
      const updatedTasks = update(state);
      // Nothing to write: a reminder already in place, or an email that is already tracked.
      // Writing again under the same plan id would be refused as a different request.
      if (updatedTasks === state.tasks && (source === "one_todo_list_mail_watch" || source === "one_todo_list_task_reminder" || source === "one_todo_list_owner_reminder" ||
        source === "one_todo_list_focus_block" || source === "one_todo_list_meeting_followup" ||
        (source === "one_todo_list_gmail_follow_up" && choose === undefined))) {
        // A prior attempt may have lost a race. Never sync its abandoned snapshot.
        projectedDomain = null;
        return { unchanged: true, domainData: currentDomain, summary: {} };
      }
      const tasks = updatedTasks.map((task) => {
        const previous = state.tasks.find((item) => item.id === task.id);
        if (previous && JSON.stringify(previous) === JSON.stringify(task))
          return task;
        // Completion/dismissal and cancellation share one encrypted revision.
        if (task.status !== "pending" && task.personalReminder?.state === "pending") {
          return { ...task, personalReminder: { ...task.personalReminder, state: "cancelled" as const },
            revision: (previous?.revision ?? 0) + 1 };
        }
        return { ...task, revision: (previous?.revision ?? 0) + 1 };
      });
      const completedCount = tasks.filter(
        (task) => task.status === "done",
      ).length;

      const nextDomainData = privateDomainData(currentDomain, tasks, updatedAt, choose?.(state));
      projectedDomain = nextDomainData;
      return {
        domainData: nextDomainData,
        ...(source === "one_todo_list_mail_watch" && { operation: "merge" as const }),
        // Consumer details stay entirely under `_private`; the discovery
        // projection carries counters only.
        summary: {
          item_count: tasks.length,
          completed_item_count: completedCount,
          open_item_count: tasks.filter((task) => task.status === "pending")
            .length,
          last_updated: updatedAt,
        },
      };
    },
  });
  if (projectedDomain && saved.success) {
    const snapshot = projectedDomain;
    void import("@/lib/services/pod-goals-plan-sync")
      .then(({ syncGoalsPlanToPodCustodyBestEffort }) => {
        if (!isCurrent || isCurrent()) {
          return syncGoalsPlanToPodCustodyBestEffort({ userId: params.userId, domainData: snapshot });
        }
      })
      .catch(() => undefined);
  }
  return saved;
}

/**
 * Common private-agent creation seam for Calendar today and other agents
 * later. Call this only after the originating action succeeded.
 */
export async function createTodo(
  input: CreateTodoInput,
  persistence: TodoWriteParams,
): Promise<{ task: TodoItem; result: PkmWriteCoordinatorResult }> {
  const task = buildTodo(input);
  const result = await write(
    persistence,
    task.sourceAgent === "calendar" && task.type === "automatic"
      ? "one_todo_list_calendar_booking"
      : task.sourceAgent === "gmail" && task.type === "automatic"
        ? "one_todo_list_gmail_follow_up"
        : "one_todo_list_owner_confirmed_add",
    `one_todo_list:create:${task.id}`,
    (current) => {
      const existingIndex = current.tasks.findIndex(
        (item) => item.id === task.id,
      );
      if (existingIndex < 0) return [task, ...current.tasks];
      const existing = current.tasks[existingIndex]!;
      // Calendar retries are idempotent and must not revive an item the owner
      // already completed or removed.
      const updated = {
        ...task,
        status: existing.status,
        completedAt: existing.completedAt,
        deletedAt: existing.deletedAt,
        createdAt: existing.createdAt,
        ...(existing.personalReminder && { personalReminder: existing.personalReminder }),
      };
      return current.tasks.map((item) =>
        item.id === task.id ? updated : item,
      );
    },
  );
  return { task, result };
}

function mailTask(item: MailFollowup) {
  return buildTodo({ source: "gmail", type: "automatic", sourceId: `mail_thread:${item.key}`,
    title: item.title, date: item.due_date ?? null, time: item.due_time ?? null, notes: item.fulfilment });
}

type MailItemDecision = {
  meta: MailReminder;
  title: string;
  /** `YYYY-MM-DD` the item is about. */
  date?: string | null;
  time?: string | null;
  notes?: string | null;
  remindAt?: string | null;
  status: "pending" | "deleted";
};

/** One checked decision: the Task it belongs to, and that Task as it will be saved. */
function mailItemDecision(input: MailItemDecision, now: string) {
  const meta = mailReminderSchema.parse(input.meta);
  const title = text(input.title, 240);
  if (!title) throw new Error("Give the reminder a title.");
  const remindAt = input.remindAt ?? null;
  if (remindAt !== null && (!isReminderInstant(remindAt) || Date.parse(remindAt) <= Date.now()))
    throw new Error("Choose a future reminder time.");
  const id = mailItemTaskId(meta);
  return {
    id,
    task(existing: TodoItem | undefined): TodoItem {
      const built = buildTodo({
        id, title, type: meta.manual ? "manual" : "automatic", source: "gmail",
        sourceId: `mail_item:${meta.subject}:${meta.item}`.slice(0, 240),
        date: input.date ?? null, time: input.time ?? null, notes: input.notes ?? null,
      }, now);
      // A new time replaces the reminder. Without one the earlier reminder is carried on as it is,
      // so a dismissal reaches the shared write below, which cancels it; leaving it out would let
      // the merge with the saved record keep it pending.
      const reminder = remindAt && input.status === "pending"
        ? { id: crypto.randomUUID(), dueAt: remindAt, state: "pending" as const }
        : existing?.personalReminder;
      return {
        ...built,
        createdAt: existing?.createdAt ?? now,
        status: input.status,
        deletedAt: input.status === "deleted" ? now : null,
        mailReminder: meta,
        ...(reminder ? { personalReminder: reminder } : {}),
      };
    },
  };
}

export const TodoListPkmService = {
  promoteMail(persistence: TodoWriteParams, box: Pick<MailFollowup, "account" | "connection">,
    findings: MailFollowup[], isCurrent: () => boolean, verifyAuthority: () => Promise<void>,
    origins?: ReadonlyMap<string, { id: string; stamp: string }>) {
    return write(persistence, "one_todo_list_mail_watch", `one_todo_list:promote:${crypto.randomUUID()}`,
      current => {
        // The owner may have dismissed a card while its source was being verified.
        const allowed = attentionAllowed(current.tasks, box, new Date());
        const live = origins ? findings.filter(item => {
          const origin = origins.get(item.key);
          return origin && allowed(origin.id, origin.stamp);
        }) : findings;
        return appendFindings(current.tasks, box, live, mailTask);
      }, undefined, isCurrent, verifyAuthority);
  },

  applyMailReply(persistence: TodoWriteParams, expected: TodoItem, decision: ReplyDecision,
    isCurrent: () => boolean, verifyAuthority: () => Promise<void>) {
    return write(persistence, "one_todo_list_mail_watch", `one_todo_list:reply:${crypto.randomUUID()}`,
      current => applyReply(current.tasks, expected, decision, new Date().toISOString(), mailTask),
      undefined, isCurrent, verifyAuthority);
  },

  moveMail(persistence: TodoWriteParams, task: TodoItem, column: "To Do" | "In Progress", isCurrent: () => boolean) {
    return write(persistence, "one_todo_list_gmail_follow_up", `one_todo_list:move:${crypto.randomUUID()}`,
      current => {
        const row = current.tasks.find(value => value.id === task.id);
        if (!row?.mailFollowup || row.status === "deleted" || row.revision !== task.revision ||
          row.mailFollowup.key !== task.mailFollowup?.key) throw new Error("This follow-up changed.");
        return current.tasks.map(candidate => candidate !== row ? candidate : {
          ...row, status: "pending", completedAt: null, updatedAt: new Date().toISOString(),
          mailFollowup: { ...row.mailFollowup!, manualColumn: column, snoozedUntil: undefined,
            ...(row.status === "done" && { received: undefined, watching: false }) },
        });
      }, undefined, isCurrent);
  },

  /**
   * Undo of the owner's last change to a follow-up: the row goes back as it was. One change is one revision,
   * so a row that anything else has touched since is left alone.
   */
  restoreMail(persistence: TodoWriteParams, before: TodoItem, isCurrent: () => boolean) {
    return write(persistence, "one_todo_list_gmail_follow_up", `one_todo_list:restore:${crypto.randomUUID()}`,
      current => {
        const row = current.tasks.find(value => value.id === before.id);
        if (!row?.mailFollowup || row.mailFollowup.key !== before.mailFollowup?.key || row.revision !== (before.revision ?? 0) + 1)
          throw new Error("This follow-up changed since, so it was left as it is.");
        // Named even when absent, so a reminder the change added is taken away again.
        return current.tasks.map(candidate => candidate !== row ? candidate
          : { ...before, personalReminder: before.personalReminder, updatedAt: new Date().toISOString() });
      }, undefined, isCurrent);
  },

  async load(params: TodoWriteParams): Promise<TodoListState> {
    const domainData = await PersonalKnowledgeModelService.loadDomainData({
      userId: params.userId,
      domain: TODO_LIST_PKM_DOMAIN,
      vaultKey: params.vaultKey,
      vaultOwnerToken: params.vaultOwnerToken,
    });
    void import("@/lib/services/pod-goals-plan-sync")
      .then(({ syncGoalsPlanToPodCustodyBestEffort }) =>
        syncGoalsPlanToPodCustodyBestEffort({ userId: params.userId, domainData }),
      )
      .catch(() => undefined);
    return readTodoListState(domainData);
  },

  create: createTodo,

  /**
   * Remember which confirmed Calendar event a task's Focus time became. Call only after the
   * provider acknowledged the booking. A task the owner has since completed or removed is left alone.
   */
  recordFocusBlock(persistence: TodoWriteParams, taskId: string, block: FocusBlock) {
    const stored = readFocusBlock(block);
    if (!stored) throw new Error("Focus block is invalid.");
    return write(persistence, "one_todo_list_focus_block", `one_todo_list:focus:${taskId}:${stored.eventRef}`, current => {
      const row = current.tasks.find(task => task.id === taskId);
      if (!row || row.status !== "pending" || row.focusBlock?.eventRef === stored.eventRef) return current.tasks;
      return current.tasks.map(task => task.id === taskId ? { ...task, focusBlock: stored, updatedAt: new Date().toISOString() } : task);
    });
  },

  /**
   * Keep a follow-up the notes assigned to the owner as one task. The identity is the obligation's
   * own, so the same obligation restated by a later meeting is the same task, and a task the owner
   * already completed is never reopened or recreated.
   */
  trackMeetingFollowup(persistence: TodoWriteParams, input: { id: string; title: string; followup: MeetingFollowup }) {
    const evidence = readMeetingFollowup(input.followup);
    if (!evidence) throw new Error("Follow-up evidence is invalid.");
    const task = { ...buildTodo({ id: input.id, title: input.title, type: "automatic", source: "calendar", sourceId: `meeting_followup:${input.id}`, notes: evidence.dueWording ? `Due: ${evidence.dueWording}` : null }), meetingFollowup: evidence };
    return write(persistence, "one_todo_list_meeting_followup", `one_todo_list:followup:${task.id}`,
      current => current.tasks.some(existing => existing.id === task.id) ? current.tasks : [task, ...current.tasks]);
  },

  addGmailFollowups(
    persistence: TodoWriteParams,
    proposalId: string,
    items: readonly { id: string; title: string }[],
  ) {
    const tasks = items.map((item) => {
      const input = gmailTodoInput(item);
      // Reject normalized or truncated identities before admitting any of the selection.
      if (!input || input.id !== `gmail_${item.id}`) {
        throw new Error("That Gmail follow-up is no longer available.");
      }
      return buildTodo(input);
    });
    return write(persistence, "one_todo_list_gmail_follow_up", `one_todo_list:gmail:${proposalId}`, (current) => {
      // Older clients could save a prefix. Preserve edits, completions and deletions on replay.
      const missing = tasks.filter((task) => !current.tasks.some((row) => row.id === task.id));
      return missing.length ? [...missing, ...current.tasks] : current.tasks;
    });
  },

  trackMail(persistence: TodoWriteParams, finding: MailFollowup) {
    const item = followupSchema.parse(finding);
    const task = mailTask(item);
    return write(persistence, "one_todo_list_gmail_follow_up", `one_todo_list:create:${task.id}:${crypto.randomUUID()}`,
      current => {
        // One the owner took off earlier and tracks again starts over. Any other is left as it is.
        const existing = current.tasks.find(row => row.id === task.id);
        return existing && existing.status !== "deleted" ? current.tasks
          : [{ ...task, mailFollowup: { ...item, watching: item.watching ?? true } }, ...current.tasks.filter(row => row !== existing)];
      });
  },

  updateMail(persistence: TodoWriteParams, task: TodoItem, change:
    | { received: NonNullable<MailFollowup["received"]> }
    | { scheduleId: string; watching: true }
    | { watching: true }
    | { draftPlan: MailFollowup["draftPlan"] }
    | { reviewed: true }
    | { arrived: NonNullable<MailFollowup["arrived"]> }
    | { confirmArrived: true }
    | { due: { due: string; source: string } }
    | { sent: NonNullable<MailFollowup["sent"]>; keepOpen?: boolean }
    /** Undefined removes the draft. */
    | { draft: MailFollowup["draft"] }, isCurrent?: () => boolean, verifyAuthority?: () => Promise<void>) {
    const expected = task.mailFollowup;
    if (!expected) throw new Error("Missing mail obligation.");
    const now = new Date().toISOString();
    const autoSettle = "received" in change && (expected.watching === true || !!expected.draftPlan) && !!verifyAuthority;
    const autoDraft = "draft" in change && !!verifyAuthority;
    // A file the watch found but could not read is recorded by the watch. Confirming it is the owner's.
    const autoArrive = ("arrived" in change || "due" in change) && !!verifyAuthority;
    return write(persistence, autoSettle || autoDraft || autoArrive ? "one_todo_list_mail_watch" : "one_todo_list_gmail_follow_up", `one_todo_list:mail:${task.id}:${crypto.randomUUID()}`,
      current => {
        if (!current.tasks.some(row => row.id === task.id)) throw new Error("This task no longer exists.");
        return current.tasks.map(row => {
        if (row.id !== task.id) return row;
        const item = row.mailFollowup;
        if (!item || item.key !== expected.key || row.status === "deleted" ||
          row.revision !== task.revision || ((autoSettle || autoArrive) && !item.watching && !item.draftPlan)) throw new Error("This task changed. Reopen Follow-ups.");
        if ("received" in change && row.status !== "pending") return row;
        if ("arrived" in change) {
          // Idempotent: a task already settled, or already holding this file, is left as it is.
          if (row.status !== "pending" || item.received || item.arrived?.source === change.arrived.source) return row;
          return { ...row, mailFollowup: followupSchema.parse({ ...item, arrived: change.arrived }), updatedAt: now };
        }
        if ("due" in change) {
          // A later email moved the date: the same task takes it, once. A settled task is left alone.
          if (row.status !== "pending" || item.received || item.due_date === change.due.due) return row;
          return { ...row, date: change.due.due, mailFollowup: followupSchema.parse({ ...item, due_date: change.due.due }), updatedAt: now };
        }
        if ("sent" in change) {
          // Only a send Gmail confirmed gets here. A reply to something the owner owed settles that
          // obligation: the card goes straight to Done, unless the owner chose to wait for an answer.
          // A follow-up asking someone for something keeps waiting for them. Idempotent.
          if (row.status !== "pending" || (item.sent && !item.next)) return row;
          const settles = item.waiting_on === "owner" && !change.keepOpen;
          return { ...row, mailFollowup: followupSchema.parse({ ...item, sent: change.sent, draft: undefined, draftPlan: undefined, next: undefined, manualColumn: undefined, snoozedUntil: undefined,
            watching: !settles }), ...(settles ? { status: "done" as const, completedAt: now } : {}), updatedAt: now };
        }
        if ("confirmArrived" in change) {
          if (row.status !== "pending" || item.received || !item.arrived) throw new Error("Document unavailable.");
          return { ...row, mailFollowup: followupSchema.parse({ ...item, arrived: undefined, reviewed: true, watching: false,
            draft: undefined, draftPlan: undefined, received: { source: item.arrived.source, filename: item.arrived.filename, review: true } }),
            status: "done" as const, completedAt: now, updatedAt: now };
        }
        if (autoDraft && (row.status !== "pending" || item.account !== expected.account || item.connection !== expected.connection ||
          item.source !== expected.source || item.thread !== expected.thread || !expected.draftPlan || !item.draftPlan ||
          item.draftPlan.dueAt !== expected.draftPlan.dueAt || item.draftPlan.instruction !== expected.draftPlan.instruction ||
          item.draftPlan.tone !== expected.draftPlan.tone ||
          Date.parse(item.draftPlan.dueAt) > Date.now() || item.received || item.draft)) throw new Error("The draft plan changed.");
        if ("draftPlan" in change && (row.status !== "pending" || item.received || item.draft ||
          (change.draftPlan && !(Date.parse(change.draftPlan.dueAt) > Date.now())))) throw new Error("Choose a future time for an open follow-up.");
        if ("reviewed" in change && !item.received?.filename) throw new Error("Document unavailable.");
        return { ...row, mailFollowup: followupSchema.parse({ ...item, ...change, ...("draft" in change ? { draftPlan: undefined } : {}), ...("received" in change ? { watching: false, draft: undefined, draftPlan: undefined } : {}) }),
          ...("received" in change ? { status: "done" as const, completedAt: now } : {}), updatedAt: now };
      }); }, undefined, isCurrent, verifyAuthority);
  },

  setPersonalReminder(persistence: TodoWriteParams, task: TodoItem, dueAt: string, isCurrent?: () => boolean, snooze = false) {
    if (!isReminderInstant(dueAt) || Date.parse(dueAt) <= Date.now())
      throw new Error("Choose a future reminder time.");
    const id = task.personalReminder?.state === "pending" ? task.personalReminder.id : crypto.randomUUID();
    return write(persistence, "one_todo_list_owner_reminder", `one_todo_list:remind:${id}:${dueAt}:${task.revision}`,
      current => {
        const row = current.tasks.find(item => item.id === task.id);
        if (!row || row.status !== "pending") throw new Error("This task is no longer open.");
        if (row.personalReminder?.state === "pending" && row.personalReminder.dueAt === dueAt) return current.tasks;
        if (row.revision !== task.revision) throw new Error("This task changed. Reopen it.");
        return current.tasks.map(item => item.id !== row.id ? item : {
          ...row, personalReminder: { id, dueAt, state: "pending" },
          ...(row.mailFollowup && { mailFollowup: { ...row.mailFollowup, watching: true, snoozedUntil: snooze ? dueAt : undefined } }),
          updatedAt: new Date().toISOString(),
        });
      }, undefined, isCurrent);
  },

  cancelPersonalReminder(persistence: TodoWriteParams, task: TodoItem, isCurrent?: () => boolean) {
    const expected = task.personalReminder;
    if (!expected) throw new Error("This task has no reminder.");
    return write(persistence, "one_todo_list_owner_reminder", `one_todo_list:unremind:${expected.id}:${task.revision}`,
      current => {
        const row = current.tasks.find(item => item.id === task.id);
        const reminder = row?.personalReminder;
        if (!row || !reminder || reminder.id !== expected.id) throw new Error("This reminder changed. Reopen it.");
        if (reminder.state === "cancelled") return current.tasks;
        if (row.revision !== task.revision || reminder.state !== "pending") throw new Error("This reminder changed. Reopen it.");
        return current.tasks.map(item => item.id !== row.id ? item : {
          ...row, personalReminder: { ...reminder, state: "cancelled" }, updatedAt: new Date().toISOString(),
        });
      }, undefined, isCurrent);
  },

  /** Claim once through the encrypted domain's cross-device CAS. A retry that
   * sees another device's claim, replacement or completion has no effect. */
  async claimReminder(persistence: TodoWriteParams, task: TodoItem, nowIso: string,
    isCurrent: () => boolean, verifyAuthority?: () => Promise<void>): Promise<boolean> {
    const expected = task.personalReminder;
    if (!expected || expected.state !== "pending" || !isReminderInstant(nowIso) ||
      Date.parse(nowIso) > Date.now() || expected.dueAt > nowIso || !isCurrent()) return false;
    const result = await write(persistence, "one_todo_list_task_reminder",
      `one_todo_list:reminder_due:${expected.id}:${task.revision}:${crypto.randomUUID()}`, current => {
        const row = current.tasks.find(item => item.id === task.id);
        const reminder = row?.personalReminder;
        const expectedMail = task.mailFollowup;
        if ((expectedMail || row?.mailFollowup) && (!expectedMail || !verifyAuthority || !expectedMail.watching || !row?.mailFollowup?.watching ||
          row.mailFollowup.key !== expectedMail.key || row.mailFollowup.account !== expectedMail.account ||
          row.mailFollowup.connection !== expectedMail.connection || row.mailFollowup.thread !== expectedMail.thread ||
          row.mailFollowup.source !== expectedMail.source)) return current.tasks;
        if (!row || row.status !== "pending" || row.revision !== task.revision ||
          !reminder || reminder.id !== expected.id || reminder.dueAt !== expected.dueAt ||
          reminder.state !== "pending" || !isCurrent()) return current.tasks;
        return current.tasks.map(item => item.id !== row.id ? item : {
          ...row, personalReminder: { ...reminder, state: "delivered" }, updatedAt: nowIso,
        });
      }, undefined, isCurrent, verifyAuthority);
    return result.success && !result.idempotentReplay && isCurrent();
  },

  /**
   * Record the owner's decision about one Mail Overview item as a Task: a reminder they set or
   * wrote, a card they snoozed, an item they dismissed. Deciding again about the same item replaces
   * the earlier decision, so there is never more than one. `remindAt` is the instant the owner is
   * reminded (the Tasks reminder, delivered by the same machinery as every other); a `deleted`
   * decision keeps a private tombstone so a dismissal stays dismissed. Nothing here touches the
   * email it is about.
   */
  decideMailItem(persistence: TodoWriteParams, input: MailItemDecision, isCurrent?: () => boolean) {
    return TodoListPkmService.decideMailItems(persistence, [input], isCurrent);
  },

  /** The same for several items in one save, so they are all recorded or none is. */
  decideMailItems(persistence: TodoWriteParams, inputs: readonly MailItemDecision[], isCurrent?: () => boolean) {
    const now = new Date().toISOString();
    const decisions = inputs.map(input => mailItemDecision(input, now));
    const [first] = decisions;
    if (!first) throw new Error("Choose something to save.");
    return write(persistence, "one_todo_list_owner_confirmed_add",
      `one_todo_list:mail_item:${first.id}:${inputs[0]!.status}:${now}${decisions.length > 1 ? `:${decisions.length}` : ""}`,
      current => decisions.reduce((tasks, decision) => {
        const existing = tasks.find(item => item.id === decision.id);
        const task = decision.task(existing);
        return existing ? tasks.map(item => item.id === decision.id ? task : item) : [task, ...tasks];
      }, current.tasks), undefined, isCurrent);
  },

  saveSourceChoices(params: TodoWriteParams & { selectedCapabilities: TaskCapability[] }) {
    const selected = [...new Set(params.selectedCapabilities.map(value => taskCapabilitySchema.parse(value)))];
    return write(params, "one_todo_list_owner_source_choices",
      `one_todo_list:sources:${nowTodoId()}`, current => current.tasks, () => ({ selectedCapabilities: selected }));
  },

  /** An empty name gives the mailbox its starting one back. */
  saveMailboxName(params: TodoWriteParams, address: string, name: string, isCurrent?: () => boolean) {
    return write(params, "one_todo_list_owner_mailbox_name", `one_todo_list:mailbox_name:${nowTodoId()}`,
      current => current.tasks, current => ({ mailboxNames: withMailboxName(current.mailboxNames ?? [], address, name) }), isCurrent);
  },

  /** Persist a non-sensitive cross-device migration verification receipt inside sealed one_todos state. */
  saveLocalMigrationReceipt(
    params: TodoWriteParams,
    receipt: LocalMigrationVerificationReceipt,
    isCurrent?: () => boolean,
  ) {
    const scope = `one_todo_list:migration_receipt:${receipt.migrationId}:${receipt.verifiedByDeviceId ?? "pending"}`;
    return write(
      params,
      "one_todo_list_owner_confirmed_update",
      scope,
      (current) => current.tasks,
      () => ({ localMigrationReceipt: receipt }),
      isCurrent,
    );
  },

  update(
    params: TodoWriteParams & {
      taskId: string;
      update: Partial<MutableTodoFields>;
      expectedRevision?: number;
      isCurrent?: () => boolean;
    },
  ) {
    const updatedAt = new Date().toISOString();
    return write(
      params,
      "one_todo_list_owner_confirmed_update",
      `one_todo_list:update:${params.taskId}:${updatedAt}`,
      (current) => {
        const persisted = current.tasks.find(task => task.id === params.taskId);
        if (params.expectedRevision !== undefined && (!persisted || persisted.status === "deleted" || persisted.revision !== params.expectedRevision)) {
          throw new PkmWriteReviewConflict("This task changed. Refresh it before trying again.");
        }
        return current.tasks.map((task) =>
          task.id === params.taskId
            ? {
                ...task,
                ...(params.update.title === undefined
                  ? {}
                  : { title: text(params.update.title, 240) || task.title }),
                ...(params.update.date === undefined
                  ? {}
                  : { date: normalizeDate(params.update.date) }),
                ...(params.update.time === undefined
                  ? {}
                  : { time: normalizeTime(params.update.time) }),
                ...(params.update.notes === undefined
                  ? {}
                  : { notes: text(params.update.notes, 1_200) || null }),
                updatedAt,
              }
            : task,
        );
      },
      undefined,
      params.isCurrent,
    );
  },

  setStatus(
    params: TodoWriteParams & {
      task: TodoItem;
      status: Exclude<TodoStatus, "deleted">;
      expectedRevision?: number;
      isCurrent?: () => boolean;
    },
  ) {
    const updatedAt = new Date().toISOString();
    return write(
      params,
      "one_todo_list_owner_confirmed_status",
      `one_todo_list:status:${params.task.id}:${params.status}:${updatedAt}`,
      (current) => {
        const persisted = current.tasks.find((task) => task.id === params.task.id);
        if (params.task.mailFollowup && persisted?.revision !== params.task.revision) throw new PkmWriteReviewConflict("This follow-up changed.");
        if (params.expectedRevision !== undefined && (
          !persisted || persisted.status === "deleted" || persisted.revision !== params.expectedRevision
        )) {
          throw new PkmWriteReviewConflict("This task changed. Refresh it before trying again.");
        }
        const latest = persisted ?? (params.task.type === "automatic" ? params.task : null);
        if (!latest || latest.status === "deleted") return current.tasks;
        const next = {
          ...latest,
          status: params.status,
          completedAt: params.status === "done" ? updatedAt : null,
          deletedAt: null,
          updatedAt,
        };
        const found = current.tasks.some((task) => task.id === params.task.id);
        return found
          ? current.tasks.map((task) =>
              task.id === params.task.id ? next : task,
            )
          : [next, ...current.tasks];
      },
      undefined,
      params.isCurrent,
    );
  },

  remove(params: TodoWriteParams & { task: TodoItem; isCurrent?: () => boolean }) {
    const updatedAt = new Date().toISOString();
    return write(
      params,
      "one_todo_list_owner_confirmed_remove",
      `one_todo_list:remove:${params.task.id}:${updatedAt}`,
      (current) => {
        const persisted = current.tasks.find((task) => task.id === params.task.id);
        if (params.task.mailFollowup && persisted?.revision !== params.task.revision) throw new PkmWriteReviewConflict("This follow-up changed.");
        if (!persisted && params.task.type === "automatic") {
          return [
            {
              ...params.task,
              status: "deleted" as const,
              deletedAt: updatedAt,
              updatedAt,
            },
            ...current.tasks,
          ];
        }
        return current.tasks.flatMap((task) => {
          if (task.id !== params.task.id) return [task];
          // A provider-backed automatic row needs a private tombstone or it
          // would reappear on the next Calendar refresh. Manual rows retain
          // the same deletion receipt for memory freshness.
          return [
            {
              ...task,
              status: "deleted" as const,
              deletedAt: updatedAt,
              updatedAt,
            },
          ];
        });
      },
      undefined,
      params.isCurrent,
    );
  },
};
