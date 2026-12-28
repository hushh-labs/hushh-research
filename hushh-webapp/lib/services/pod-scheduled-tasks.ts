import { resolveAppEnvironment } from "@/lib/app-env";
import { ApiService, type ApiFetchOptions } from "./api-service";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { isScheduledTaskId } from "@/lib/navigation/scheduled-run-link";
import { readComputerUseJson } from "@/lib/computer-use/direct-transport";
import { parseMcpCallPreview, parseMcpCallReviewReference, type McpCallApproval, type McpCallPreview } from "@/lib/agent/mcp-call-review";
import { observeServerDate } from "@/lib/agent/server-clock";

import type { FollowupMailbox, MailFollowup } from "@/lib/mail/mail-followup-model";

export const MAIL_FOLLOWUP_TEMPLATE = "agent_email.send_followup.v1";
export const FILE_ORGANIZATION_TEMPLATE = "agent_files.organize_file.v1";
export const ONE_TASK_TEMPLATE = "agent_one.execute_task.v1";

function isScheduledCapability(value: unknown): boolean {
  return value === FILE_ORGANIZATION_TEMPLATE || value === ONE_TASK_TEMPLATE || value === MAIL_FOLLOWUP_TEMPLATE;
}

export type ScheduleFileSelection = { id: string; name: string } & (
  { revision: number; analysisRevision: number } | { revision?: never; analysisRevision?: never }
);
export { isScheduledTaskId, scheduledTaskHref } from "@/lib/navigation/scheduled-run-link";

/** Product availability only; the pod still enforces execution authority. */
export function areScheduledTasksAvailable(): boolean {
  return resolveAppEnvironment() !== "production";
}

/** Keep the reviewed clock in the same IANA zone as the scheduled run. */
export function formatLocalScheduleDateTime(epochSeconds: number, timeZone?: string): string {
  const date = new Date(epochSeconds * 1000);
  if (!Number.isFinite(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(undefined, {
      timeZone,
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(date);
  } catch {
    return timeZone ? "" : date.toLocaleString();
  }
}

// The Dev Sandbox may still be committing a schedule or resuming an approved run
// after the normal fetch deadline. Wait for its answer without replaying the write.
function scheduleWriteTimeoutMs(): number | undefined {
  return resolveAppEnvironment() === "development" ? 210_000 : undefined;
}

const SCHEDULE_REPEATS = ["once", "daily", "weekly", "monthly"] as const;
export const SCHEDULE_WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;
export type ScheduleRepeat = (typeof SCHEDULE_REPEATS)[number];
export type MonthlyRule = "last_day";
export type MissedRunPolicy = "skip" | "run_latest_once";
export type ScheduleRecurrence = {
  repeat: Exclude<ScheduleRepeat, "once">;
  weekdays?: number[];
  monthlyRule?: MonthlyRule;
  missedRunPolicy?: MissedRunPolicy;
  endsAt: number;
};
export type ScheduledRun = { id?: string; state: string; started_at: number; finished_at?: number };
export type ScheduledRunResult = {
  outcome: "completed" | "blocked";
  summary: string;
  checkpoint_notes?: { id: string; label: string; note: string }[];
};
export type PodActionScheduledPreview = {
  kind: "pod_action_review";
  version: 1;
  reviewKind: "pod_action_v1";
  proposalId: string;
  pendingHandle: string;
  connectorId: string;
  toolName: string;
  connectorLabel: string;
  toolLabel: string;
  expiresAt: string;
  arguments: Record<string, unknown>;
  receipt: string;
  podActionReview: {
    kind: "pod_action_review_v1";
    ownerId: string;
    hushhId: string;
    podKeyId: string;
    environment: string;
    epoch: number;
    conversationId: string;
    connectorId: string;
    toolName: string;
    callId: string;
    proposalId: string;
    proposalKind: "calendar" | "gmail_mailbox" | "drive" | "sandbox_note";
  };
};
export type ScheduledReviewPreview = McpCallPreview | PodActionScheduledPreview;
export type PodActionContinuationApproval = {
  proposalId: string;
  pendingHandle: string;
  connectorId: string;
  toolName: string;
  receipt: string;
};
export type ScheduledRunContinuationApproval = McpCallApproval | PodActionContinuationApproval;
export type ScheduledApprovalReview = {
  scheduleId: string;
  occurrenceId: string;
  revision: number;
  confirmationId: string;
  preview: ScheduledReviewPreview;
};

const SCHEDULED_POD_ACTION_TOOLS = new Set([
  "propose_calendar_event",
  "propose_calendar_reschedule",
  "propose_calendar_cancellation",
  "propose_gmail_mailbox_change",
  "propose_drive_file_share",
  "propose_drive_file_trash",
  "propose_scheduled_checkpoint_note",
  "propose_scheduled_gmail_send",
]);

function parsePodActionScheduledPreview(value: unknown): PodActionScheduledPreview | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (
    raw.status !== "review_required" ||
    raw.reviewKind !== "pod_action_v1" ||
    typeof raw.proposalId !== "string" ||
    !/^(?:gcal|gmod|gdrv|gsbx)_[A-Za-z0-9_-]{16,64}$/.test(raw.proposalId) ||
    typeof raw.pendingHandle !== "string" ||
    !/^one_secret_ref:[A-Za-z0-9_-]{32}$/.test(raw.pendingHandle) ||
    typeof raw.connectorId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(raw.connectorId) ||
    typeof raw.toolName !== "string" ||
    !SCHEDULED_POD_ACTION_TOOLS.has(raw.toolName) ||
    typeof raw.connectorLabel !== "string" ||
    !raw.connectorLabel.trim() ||
    raw.connectorLabel.length > 100 ||
    typeof raw.toolLabel !== "string" ||
    !raw.toolLabel.trim() ||
    raw.toolLabel.length > 256 ||
    typeof raw.expiresAt !== "string" ||
    raw.expiresAt.length > 64 ||
    !Number.isFinite(Date.parse(raw.expiresAt)) ||
    typeof raw.receipt !== "string" ||
    !/^[A-Za-z0-9_-]{32,128}$/.test(raw.receipt) ||
    !raw.arguments ||
    typeof raw.arguments !== "object" ||
    Array.isArray(raw.arguments)
  ) {
    return null;
  }
  try {
    if (new TextEncoder().encode(JSON.stringify(raw.arguments)).length > 32_768) return null;
  } catch {
    return null;
  }
  const binding = raw.podActionReview;
  if (!binding || typeof binding !== "object" || Array.isArray(binding)) return null;
  const terms = binding as Record<string, unknown>;
  if (
    terms.kind !== "pod_action_review_v1" ||
    typeof terms.ownerId !== "string" ||
    !terms.ownerId ||
    typeof terms.hushhId !== "string" ||
    !terms.hushhId ||
    typeof terms.podKeyId !== "string" ||
    !terms.podKeyId ||
    typeof terms.environment !== "string" ||
    !terms.environment ||
    !Number.isSafeInteger(terms.epoch) ||
    Number(terms.epoch) < 1 ||
    typeof terms.conversationId !== "string" ||
    !terms.conversationId ||
    terms.connectorId !== raw.connectorId ||
    terms.toolName !== raw.toolName ||
    typeof terms.callId !== "string" ||
    !terms.callId ||
    terms.proposalId !== raw.proposalId ||
    (raw.toolName === "propose_scheduled_gmail_send" && (
      resolveAppEnvironment() !== "development" || terms.environment !== "dev" ||
      terms.connectorId !== "gmail" || terms.proposalKind !== "gmail_mailbox" ||
      !raw.proposalId.startsWith("gmod_")
    )) ||
    !["calendar", "gmail_mailbox", "drive", "sandbox_note"].includes(String(terms.proposalKind))
  ) {
    return null;
  }
  return {
    kind: "pod_action_review",
    version: 1,
    reviewKind: "pod_action_v1",
    proposalId: raw.proposalId,
    pendingHandle: raw.pendingHandle,
    connectorId: raw.connectorId,
    toolName: raw.toolName,
    connectorLabel: raw.connectorLabel,
    toolLabel: raw.toolLabel,
    expiresAt: raw.expiresAt,
    arguments: raw.arguments as Record<string, unknown>,
    receipt: raw.receipt,
    podActionReview: terms as PodActionScheduledPreview["podActionReview"],
  };
}
type RecentScheduledRun = ScheduledRun & { id: string };
export type ScheduleControl = "pause" | "resume" | "cancel" | "skip_next" | "run_now" |
  "reschedule_next" | "skip_occurrence" | "reschedule_occurrence" | "approve_again";
export type ScheduleOccurrence = { original_at: number; effective_at: number };

export type ScheduledTask = {
  id: string;
  title: string;
  capability: string;
  revision: number;
  state:
    | "pending_delivery"
    | "scheduled"
    | "running"
    | "cancelling"
    | "paused"
    | "cancelled"
    | "completed"
    | "needs_review";
  repeat: ScheduleRepeat;
  weekdays?: number[];
  monthly_rule?: MonthlyRule;
  missed_run_policy?: MissedRunPolicy;
  timezone: string;
  next_run_at: number;
  run_now_pending?: boolean;
  review_available?: boolean;
  /** An agent update ended this approval. Only the owner's own tap restores it. */
  approval_needed?: boolean;
  /** The model it runs on once approved. Older agents do not send it. */
  approval_model?: string;
  authorization_expires_at: number;
  last_run: (ScheduledRun & { sent_source?: string }) | null;
  recent_runs?: RecentScheduledRun[];
};
export type ScheduledTasksStatus = {
  available: boolean;
  code: string | null;
  templates: string[];
  repeat_modes?: ScheduleRepeat[];
  run_now_available?: boolean;
  reschedule_next_available?: boolean;
  recurrence_controls_available?: boolean;
  monthly_last_day_available?: boolean;
  occurrence_options_available?: boolean;
  files_via_schedule?: boolean;
  goal_links_available?: boolean;
  mail_send_later?: boolean;
  /** The agent can keep an email's files until its time. An older one cannot. */
  mail_send_later_files?: boolean;
  tasks: ScheduledTask[];
  authorization_limit_at: number | null;
};

function parseRun(value: unknown): ScheduledRun {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("SCHEDULE_RESPONSE_REFUSED");
  const run = value as ScheduledRun;
  if (
    (run.id !== undefined && (typeof run.id !== "string" || !/^[a-f0-9]{32}$/.test(run.id))) ||
    !["running", "completed", "failed", "needs_review", "cancelled", "outcome_uncertain"].includes(run.state) ||
    !Number.isSafeInteger(run.started_at) || run.started_at < 1 ||
    (run.finished_at != null && (!Number.isSafeInteger(run.finished_at) || run.finished_at < 1))
  ) throw new Error("SCHEDULE_RESPONSE_REFUSED");
  return {
    ...(run.id ? { id: run.id } : {}),
    state: run.state,
    started_at: run.started_at,
    ...(run.finished_at ? { finished_at: run.finished_at } : {}),
  };
}

function parseTask(value: unknown): ScheduledTask {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("SCHEDULE_RESPONSE_REFUSED");
  const row = value as ScheduledTask;
  if (
    !isScheduledTaskId(row.id) ||
    typeof row.title !== "string" ||
    !row.title ||
    row.title.length > 80 ||
    !isScheduledCapability(row.capability) ||
    !Number.isSafeInteger(row.revision) ||
    row.revision < 1 ||
    ![
      "pending_delivery",
      "scheduled",
      "running",
      "cancelling",
      "paused",
      "cancelled",
      "completed",
      "needs_review",
    ].includes(row.state) ||
    !SCHEDULE_REPEATS.includes(row.repeat) ||
    (row.monthly_rule !== undefined && (row.repeat !== "monthly" || row.monthly_rule !== "last_day")) ||
    (row.missed_run_policy !== undefined && (
      row.repeat === "once" || !["skip", "run_latest_once"].includes(row.missed_run_policy)
    )) ||
    (row.weekdays !== undefined && (
      row.repeat !== "weekly" || !Array.isArray(row.weekdays) ||
      row.weekdays.length < 1 || row.weekdays.length > 7 ||
      row.weekdays.some((day, index, days) =>
        !Number.isInteger(day) || day < 0 || day > 6 || day <= (days[index - 1] ?? -1),
      )
    )) ||
    typeof row.timezone !== "string" ||
    !row.timezone ||
    row.timezone.length > 64 ||
    !Number.isSafeInteger(row.next_run_at) ||
    row.next_run_at < 1 ||
    row.next_run_at > 253_402_300_799 ||
    (row.run_now_pending !== undefined && typeof row.run_now_pending !== "boolean") ||
    (row.review_available !== undefined && typeof row.review_available !== "boolean") ||
    (row.approval_needed !== undefined && typeof row.approval_needed !== "boolean") ||
    !Number.isSafeInteger(row.authorization_expires_at) ||
    row.authorization_expires_at < 1 ||
    (row.recent_runs !== undefined && (!Array.isArray(row.recent_runs) || row.recent_runs.length > 5))
  )
    throw new Error("SCHEDULE_RESPONSE_REFUSED");
  const recentRuns = row.recent_runs?.map((run) => {
    const parsed = parseRun(run);
    if (typeof run.id !== "string" || !/^[a-f0-9]{32}$/.test(run.id) || parsed.state === "running")
      throw new Error("SCHEDULE_RESPONSE_REFUSED");
    return { ...parsed, id: run.id };
  });
  if (recentRuns && new Set(recentRuns.map((run) => run.id)).size !== recentRuns.length)
    throw new Error("SCHEDULE_RESPONSE_REFUSED");
  // Keep only display metadata; private terms/grants are never frontend state.
  return {
    id: row.id,
    title: row.title,
    capability: row.capability,
    revision: row.revision,
    state: row.state,
    repeat: row.repeat,
    ...(row.weekdays ? { weekdays: row.weekdays } : {}),
    ...(row.monthly_rule ? { monthly_rule: row.monthly_rule } : {}),
    ...(row.missed_run_policy ? { missed_run_policy: row.missed_run_policy } : {}),
    timezone: row.timezone,
    next_run_at: row.next_run_at,
    ...(row.run_now_pending !== undefined ? { run_now_pending: row.run_now_pending } : {}),
    ...(row.review_available === true ? { review_available: true } : {}),
    ...(row.approval_needed === true ? { approval_needed: true } : {}),
    ...(row.approval_needed === true && typeof row.approval_model === "string" &&
        row.approval_model.trim() && row.approval_model.length <= 128
      ? { approval_model: row.approval_model.trim() } : {}),
    authorization_expires_at: row.authorization_expires_at,
    last_run: row.last_run === null ? null : {
      ...parseRun(row.last_run),
      ...(row.capability === MAIL_FOLLOWUP_TEMPLATE && row.state === "completed" &&
          row.last_run.state === "completed" && typeof row.last_run.sent_source === "string" &&
          /^ms1\.[A-Za-z0-9_-]{16,2044}$/.test(row.last_run.sent_source)
        ? { sent_source: row.last_run.sent_source } : {}),
    },
    ...(recentRuns ? { recent_runs: recentRuns } : {}),
  };
}

async function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  let listener: () => void = () => undefined;
  const interrupted = new Promise<never>((_, reject) => {
    listener = () => reject(new Error("SCHEDULE_RESPONSE_UNCONFIRMED"));
    signal.addEventListener("abort", listener, { once: true });
    if (signal.aborted) listener();
  });
  try {
    return await Promise.race([work, interrupted]);
  } finally {
    signal.removeEventListener("abort", listener);
  }
}

/** The owner's pod refused a schedule request. `scheduleId` is the owner's own schedule, when the refusal is about one. */
export class PodScheduleError extends Error {
  constructor(
    readonly code: string,
    readonly scheduleId?: string,
  ) {
    super(code);
    this.name = "PodScheduleError";
  }
}

export function scheduledRunBlockMessage(code: string | null): string | null {
  switch (code) {
    case "SCHEDULE_GOAL_LINK_UNAVAILABLE":
      return "This goal hasn’t reached your private agent. Open the saved goal and try again.";
    case "SCHEDULE_LOCKDOWN_PAUSED":
      return "Session-only lockdown is on. Background work can resume after lockdown is turned off in Hosting.";
    case "SCHEDULE_TIME_REFUSED":
      return "That time has passed or is outside the allowed period. Choose a new time.";
    case "SCHEDULE_GRANT_REFUSED":
    case "SCHEDULE_GRANT_REVOKED":
    case "SCHEDULE_NEW_APPROVAL_REQUIRED":
      return "This run needs current private-agent access. Check Hosting and review the schedule again.";
    case "SCHEDULE_OWNER_POD_REQUIRED":
    case "SCHEDULE_CALLER_CHANGED":
      return "Connect and unlock your private agent, then try again.";
    case "SCHEDULE_CLOUD_DELIVERY_UNQUALIFIED":
    case "SCHEDULE_DELIVERY_NOT_CONFIGURED":
      return "Background delivery is unavailable on this private agent. Check Hosting before scheduling.";
    case "SCHEDULE_REVISION_CONFLICT":
      return "This run changed since it was reviewed. Check its current state before confirming again.";
    default:
      return null;
  }
}

/** Why the same schedule could not simply be approved again. */
export function approveAgainBlockMessage(code: string): string | null {
  switch (code) {
    case "SCHEDULE_SOURCE_CHANGED":
    case "SCHEDULE_SOURCE_UNAVAILABLE":
    case "SCHEDULE_MODEL_CHANGED":
    case "SCHEDULE_TERMS_CHANGED":
    case "SCHEDULE_GOAL_LINK_UNAVAILABLE":
    case "SCHEDULE_NEW_APPROVAL_REQUIRED":
      return "This work changed since you approved it. Cancel it and set it up again.";
    case "SCHEDULE_AUTHORIZATION_HORIZON_REFUSED":
      return "Your access on this device ends before this schedule does. Cancel it and set it up again.";
    case "SCHEDULE_APPROVAL_CURRENT":
      return "This schedule changed. Refresh to see its current state.";
    default:
      return scheduledRunBlockMessage(code);
  }
}

/** Direct admitted pod only. No hub task contents, local timer, or Shared fallback. */
export class PodScheduledTasksClient {
  private reviewedPodId: string | null = null;

  constructor(private readonly ownerId: string) {}

  private async request(
    path: "tasks" | "tasks/control" | "tasks/review" | "tasks/continue" | `tasks?${string}`,
    init: ApiFetchOptions,
    signal?: AbortSignal,
    oneReview = false,
  ): Promise<unknown> {
    if (!oneReview && !areScheduledTasksAvailable()) throw new Error("SCHEDULE_UNAVAILABLE");
    const request = new AbortController();
    const owner = snapshotValidatedAuthSessionOwner();
    const epoch = snapshotVaultSessionEpoch();
    const current = () =>
      owner?.userId === this.ownerId && isValidatedAuthSessionOwnerCurrent(owner) &&
      isVaultSessionEpochCurrent(epoch) &&
      !request.signal.aborted;
    if (!current()) throw new Error("SCHEDULE_OWNER_CHANGED");
    const abort = () => request.abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const timer = setTimeout(abort, init.timeoutMs ?? 45_000);
    try {
      const admission = await untilAborted(
        ApiService.getComputerUseAdmission(request.signal),
        request.signal,
      );
      if (!current() || !admission || admission.ownerId !== this.ownerId)
        throw new Error("SCHEDULE_OWNER_POD_REQUIRED");
      if (this.reviewedPodId !== null && admission.podId !== this.reviewedPodId)
        throw new Error("SCHEDULE_OWNER_POD_CHANGED");
      this.reviewedPodId = admission.podId;
      const send = () => untilAborted(
        ApiService.ownerPodRequest(
          path,
          { ...init, signal: request.signal, cache: "no-store" },
          false,
          undefined,
          admission.podId,
          current,
        ),
        request.signal,
      );
      let response = await send();
      // A transient object-store failure can interrupt reading a settled result.
      // Reuse this owner's original deadline and pinned Pod. Never replay a write.
      if (response.status === 500 && init.method === "GET" && path.startsWith("tasks?result_for=") &&
          resolveAppEnvironment() === "development" && current()) {
        await response.body?.cancel().catch(() => undefined);
        if (!current()) throw new Error("SCHEDULE_OWNER_CHANGED");
        response = await send();
      }
      // A refusal carries the pod's own code in its body. It is read as a refusal, never as a
      // transport failure, so the caller sees why the pod said no.
      let body: { detail?: { code?: unknown; schedule_id?: unknown } } | undefined;
      try {
        body = (await untilAborted(
          readComputerUseJson(response, true),
          request.signal,
        )) as typeof body;
      } catch (cause) {
        if (response.ok || request.signal.aborted) throw cause;
      }
      if (!current() || request.signal.aborted)
        throw new Error("SCHEDULE_RESPONSE_REFUSED");
      if (!response.ok) {
        const code = body?.detail?.code;
        const named = body?.detail?.schedule_id;
        throw new PodScheduleError(
          typeof code === "string" && /^[A-Z][A-Z_]{0,127}$/.test(code) ? code : "SCHEDULE_REQUEST_FAILED",
          typeof named === "string" && /^schedule_[a-f0-9]{32}$/.test(named) ? named : undefined,
        );
      }
      if (path === "tasks/review") observeServerDate(response.headers.get("date"));
      return body;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  async status(signal?: AbortSignal, capability?: typeof ONE_TASK_TEMPLATE): Promise<ScheduledTasksStatus> {
    // A cold Dev Sandbox can spend over a minute restoring the owner's journal.
    // Bound the same read at both transport layers and preserve caller cancellation.
    const body = (await this.request(
      "tasks",
      { method: "GET", timeoutMs: resolveAppEnvironment() === "development" ? 120_000 : undefined },
      signal,
      capability === ONE_TASK_TEMPLATE,
    )) as ScheduledTasksStatus;
    if (
      !body ||
      !Array.isArray(body.tasks) ||
      body.tasks.length > 50 ||
      typeof body.available !== "boolean" ||
      (body.authorization_limit_at !== null &&
        (!Number.isSafeInteger(body.authorization_limit_at) ||
          body.authorization_limit_at < 1))
    )
      throw new Error("SCHEDULE_RESPONSE_REFUSED");
    const tasks = body.tasks.map(parseTask);
    if (
      new Set(tasks.map((row) => row.id)).size !== tasks.length ||
      !Array.isArray(body.templates) ||
      body.templates.some((value) => !isScheduledCapability(value)) ||
      (body.run_now_available !== undefined && typeof body.run_now_available !== "boolean") ||
      (body.reschedule_next_available !== undefined && typeof body.reschedule_next_available !== "boolean") ||
      (body.recurrence_controls_available !== undefined && typeof body.recurrence_controls_available !== "boolean") ||
      (body.monthly_last_day_available !== undefined && typeof body.monthly_last_day_available !== "boolean") ||
      (body.occurrence_options_available !== undefined && typeof body.occurrence_options_available !== "boolean") ||
      (body.files_via_schedule !== undefined && typeof body.files_via_schedule !== "boolean") ||
      (body.goal_links_available !== undefined && typeof body.goal_links_available !== "boolean") ||
      (body.repeat_modes !== undefined && (!Array.isArray(body.repeat_modes) ||
        body.repeat_modes.length > SCHEDULE_REPEATS.length ||
        body.repeat_modes.some(mode => !SCHEDULE_REPEATS.includes(mode)))) ||
      (body.code !== null &&
        (typeof body.code !== "string" || !/^[A-Z_]{1,128}$/.test(body.code)))
    )
      throw new Error("SCHEDULE_RESPONSE_REFUSED");
    return {
      available: body.available,
      code: body.code,
      templates: body.templates,
      ...(body.repeat_modes !== undefined ? { repeat_modes: body.repeat_modes } : {}),
      ...(body.run_now_available !== undefined ? { run_now_available: body.run_now_available } : {}),
      ...(body.reschedule_next_available !== undefined ? { reschedule_next_available: body.reschedule_next_available } : {}),
      ...(body.recurrence_controls_available !== undefined
        ? { recurrence_controls_available: body.recurrence_controls_available } : {}),
      ...(body.monthly_last_day_available !== undefined
        ? { monthly_last_day_available: body.monthly_last_day_available } : {}),
      ...(body.occurrence_options_available !== undefined
        ? { occurrence_options_available: body.occurrence_options_available } : {}),
      ...(body.files_via_schedule !== undefined ? { files_via_schedule: body.files_via_schedule } : {}),
      ...(body.goal_links_available !== undefined ? { goal_links_available: body.goal_links_available } : {}),
      ...(body.mail_send_later === true ? { mail_send_later: true } : {}),
      ...(body.mail_send_later_files === true ? { mail_send_later_files: true } : {}),
      tasks: capability ? tasks.filter(task => task.capability === capability) : tasks,
      authorization_limit_at: body.authorization_limit_at,
    };
  }

  async listForGoal(goalId: string, signal: AbortSignal): Promise<ScheduledTask[]> {
    const query = new URLSearchParams({ goal_for: goalId });
    const body = await this.request(`tasks?${query}`, { method: "GET" }, signal) as {
      goal_id?: string; tasks?: unknown[];
    } | null;
    if (!body || body.goal_id !== goalId || !Array.isArray(body.tasks) || body.tasks.length > 50) {
      throw new Error("SCHEDULE_GOAL_LINK_UNAVAILABLE");
    }
    const tasks = body.tasks.map(parseTask);
    if (new Set(tasks.map(task => task.id)).size !== tasks.length) {
      throw new Error("SCHEDULE_RESPONSE_REFUSED");
    }
    return tasks;
  }

  async control(
    task: ScheduledTask,
    operation: ScheduleControl,
    signal?: AbortSignal,
    runAt?: number,
    originalRunAt?: number,
  ): Promise<ScheduledTask> {
    const updated = parseTask(
      await this.request(
        "tasks/control",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            schedule_id: task.id,
            revision: task.revision,
            operation,
            confirmed: operation !== "pause" && operation !== "cancel",
            ...(runAt !== undefined ? { run_at: runAt } : {}),
            ...(originalRunAt !== undefined ? { original_run_at: originalRunAt } : {}),
          }),
        },
        signal,
        task.capability === ONE_TASK_TEMPLATE && ["pause", "resume", "cancel"].includes(operation),
      ),
    );
    if (
      updated.id !== task.id ||
      updated.capability !== task.capability ||
      updated.revision <= task.revision
    )
      throw new Error("SCHEDULE_RESPONSE_REFUSED");
    return updated;
  }

  async occurrenceOptions(task: ScheduledTask, signal: AbortSignal): Promise<ScheduleOccurrence[]> {
    if (!isScheduledTaskId(task.id) || task.repeat === "once")
      throw new Error("SCHEDULE_OCCURRENCE_REFUSED");
    const query = new URLSearchParams({ occurrences_for: task.id });
    const body = await this.request(`tasks?${query}`, { method: "GET" }, signal) as {
      occurrence_options?: { schedule_id: string; revision: number; slots: ScheduleOccurrence[] };
    };
    const options = body?.occurrence_options;
    if (options?.schedule_id !== task.id || options.revision !== task.revision ||
        !Array.isArray(options.slots) || options.slots.length > 367) {
      throw new Error("SCHEDULE_REVISION_CONFLICT");
    }
    const slots = options.slots;
    if (slots.some((slot, index) => !slot ||
        !Number.isSafeInteger(slot.original_at) || !Number.isSafeInteger(slot.effective_at) ||
        slot.original_at <= (slots[index - 1]?.original_at ?? 0) ||
        slot.effective_at <= (slots[index - 1]?.effective_at ?? 0) ||
        Math.max(slot.original_at, slot.effective_at) >= task.authorization_expires_at)) {
      throw new Error("SCHEDULE_RESPONSE_REFUSED");
    }
    return slots.map(({ original_at, effective_at }) => ({ original_at, effective_at }));
  }

  async sendMailFollowup(box: FollowupMailbox, item: MailFollowup, draft: NonNullable<MailFollowup["draft"]>,
    due: number, signal: AbortSignal): Promise<ScheduledTask> {
    if (box.account !== item.account || box.connection !== item.connection) throw new Error("Mailbox changed.");
    const files = draft.attachments ?? [];
    const task = parseTask(await this.request("tasks", {method:"POST",...(files.length?{timeoutMs:scheduleWriteTimeoutMs()}:{}),headers:{"Content-Type":"application/json"},
      body:JSON.stringify({request_id:item.key, title:"Approved Mail follow-up", capability:MAIL_FOLLOWUP_TEMPLATE,
        parameters:{account:box.account,connection:box.connection,address:box.address,source:item.source,quote:item.quote,
          fulfilment:item.fulfilment,debtor:item.debtor,document:item.document,
          // Exactly what the owner reviewed: the person replied to, and any Cc or Bcc they chose.
          // Cc, Bcc and Reply all are sent only when the owner chose them, so an older pod that does
          // not know them still accepts an ordinary reply.
          draft:{to:draft.to,subject:draft.subject,body:draft.body,
            ...(draft.cc?.length?{cc:draft.cc}:{}),...(draft.bcc?.length?{bcc:draft.bcc}:{})},
          ...(files.length?{attachments:files.map(({id,size,sha256})=>({id,size,sha256}))}:{}),
          ...(draft.replyAll===true?{reply_all:true}:{}),...(draft.handOver===true?{hand_over:true}:{}),due},
        first_run_at:due,repeat:"once",timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,
        authorization_expires_at:due+300,confirmed:true})},signal));
    if (task.capability !== MAIL_FOLLOWUP_TEMPLATE) throw new Error("SCHEDULE_RESPONSE_REFUSED");
    return task;
  }

  /** Send one already approved email at `due`. Repeating the same request returns the same schedule. */
  async sendMailLater(terms: { proposal: string; reviewHash?: string; title: string; due: number },
    signal?: AbortSignal): Promise<ScheduledTask> {
    const task = parseTask(await this.request("tasks", {
      method: "POST", timeoutMs: scheduleWriteTimeoutMs(), headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        request_id: terms.proposal, title: terms.title, capability: MAIL_FOLLOWUP_TEMPLATE,
        parameters: { proposal: terms.proposal, due: terms.due, ...(terms.reviewHash ? { review_hash: terms.reviewHash } : {}) },
        first_run_at: terms.due, repeat: "once", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        // The agent may send up to an hour late if it was asleep, never later.
        authorization_expires_at: terms.due + 3600, confirmed: true,
      }),
    }, signal));
    if (task.capability !== MAIL_FOLLOWUP_TEMPLATE || task.next_run_at !== terms.due)
      throw new Error("SCHEDULE_RESPONSE_REFUSED");
    return task;
  }

  async scheduleOne(
    terms: {
      title: string; goal: string; goalId?: string; runAt: number; expiresAt: number; requestId: string; timezone: string;
      recurrence?: Omit<ScheduleRecurrence, "endsAt">;
    },
    signal: AbortSignal,
  ): Promise<ScheduledTask> {
    const task = parseTask(await this.request("tasks", {
      method: "POST",
      timeoutMs: scheduleWriteTimeoutMs(),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        request_id: terms.requestId,
        title: terms.title,
        capability: ONE_TASK_TEMPLATE,
        parameters: { goal: terms.goal, ...(terms.goalId ? { goal_id: terms.goalId } : {}) },
        first_run_at: terms.runAt,
        repeat: terms.recurrence?.repeat ?? "once",
        ...(terms.recurrence?.weekdays ? { weekdays: terms.recurrence.weekdays } : {}),
        ...(terms.recurrence?.monthlyRule ? { monthly_rule: terms.recurrence.monthlyRule } : {}),
        ...(terms.recurrence?.missedRunPolicy ? { missed_run_policy: terms.recurrence.missedRunPolicy } : {}),
        timezone: terms.timezone,
        authorization_expires_at: terms.expiresAt,
        confirmed: true,
      }),
    }, signal, true));
    if (task.capability !== ONE_TASK_TEMPLATE || task.monthly_rule !== terms.recurrence?.monthlyRule)
      throw new Error("SCHEDULE_RESPONSE_REFUSED");
    return task;
  }

  async readRunResult(task: ScheduledTask, signal: AbortSignal, occurrenceId = task.last_run?.id): Promise<ScheduledRunResult> {
    const run = occurrenceId === task.last_run?.id ? task.last_run :
      task.recent_runs?.find(entry => entry.id === occurrenceId);
    if (task.capability !== ONE_TASK_TEMPLATE || !isScheduledTaskId(task.id) ||
        !occurrenceId || !/^[a-f0-9]{32}$/.test(occurrenceId) ||
        !run || (run.state !== "completed" && run.state !== "failed")) {
      throw new Error("SCHEDULE_RESULT_UNAVAILABLE");
    }
    const query = new URLSearchParams({ result_for: task.id, occurrence_id: occurrenceId });
    const body = await this.request(`tasks?${query}`, { method: "GET" }, signal) as { result?: ScheduledRunResult };
    const result = body?.result;
    if (!result || !["completed", "blocked"].includes(result.outcome) ||
        typeof result.summary !== "string" || !result.summary.trim() || Array.from(result.summary).length > 2000) {
      throw new Error("SCHEDULE_RESPONSE_REFUSED");
    }
    const notes = result.checkpoint_notes;
    if (notes !== undefined && (!Array.isArray(notes) || notes.some((item) =>
      !item || typeof item.id !== "string" || !/^gsbx_[A-Za-z0-9_-]{32}$/.test(item.id) ||
      typeof item.label !== "string" || !item.label.trim() || Array.from(item.label).length > 80 ||
      typeof item.note !== "string" || !item.note.trim() || Array.from(item.note).length > 500))) {
      throw new Error("SCHEDULE_RESPONSE_REFUSED");
    }
    return { outcome: result.outcome, summary: result.summary, ...(notes ? { checkpoint_notes: notes } : {}) };
  }

  async reviewParkedRun(task: ScheduledTask, signal: AbortSignal): Promise<ScheduledApprovalReview> {
    const occurrenceId = task.last_run?.id;
    if (!areScheduledTasksAvailable() || task.capability !== ONE_TASK_TEMPLATE ||
        task.state !== "needs_review" || task.last_run?.state !== "needs_review" ||
        !task.review_available || !isScheduledTaskId(task.id) ||
        !occurrenceId || !/^[a-f0-9]{32}$/.test(occurrenceId)) {
      throw new Error("SCHEDULE_REVIEW_UNAVAILABLE");
    }
    // Reviewing rotates the approval receipt and persists a new revision.
    const body = await this.request("tasks/review", {
      method: "POST",
      timeoutMs: scheduleWriteTimeoutMs(),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ schedule_id: task.id, revision: task.revision, occurrence_id: occurrenceId }),
    }, signal) as { review?: Record<string, unknown>; revision?: number; confirmation_id?: string } | null;
    if (!body || typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) ||
        body.revision < task.revision || typeof body.confirmation_id !== "string" ||
        !body.confirmation_id || body.confirmation_id.length > 256) {
      throw new Error("SCHEDULE_RESPONSE_REFUSED");
    }
    const podActionPreview = parsePodActionScheduledPreview(body.review);
    if (podActionPreview) {
      if (
        podActionPreview.podActionReview.ownerId !== this.ownerId ||
        podActionPreview.podActionReview.hushhId !== this.reviewedPodId ||
        podActionPreview.podActionReview.conversationId !== `scheduled_${occurrenceId}`
      ) {
        throw new Error("SCHEDULE_RESPONSE_REFUSED");
      }
      return {
        scheduleId: task.id,
        occurrenceId,
        revision: body.revision,
        confirmationId: body.confirmation_id,
        preview: podActionPreview,
      };
    }
    const reference = parseMcpCallReviewReference({ ...body.review, kind: "mcp_call_review", version: 1 });
    const preview = reference && parseMcpCallPreview(body.review, reference);
    if (!preview?.podReview ||
        preview.podReview.ownerId !== this.ownerId || preview.podReview.hushhId !== this.reviewedPodId ||
        preview.podReview.conversationId !== `scheduled_${occurrenceId}`) {
      throw new Error("SCHEDULE_RESPONSE_REFUSED");
    }
    return { scheduleId: task.id, occurrenceId, revision: body.revision, confirmationId: body.confirmation_id, preview };
  }

  async continueParkedRun(review: ScheduledApprovalReview, approval: ScheduledRunContinuationApproval, signal: AbortSignal): Promise<ScheduledTask> {
    const { preview } = review;
    if (!areScheduledTasksAvailable() ||
        approval.pendingHandle !== preview.pendingHandle || approval.connectorId !== preview.connectorId ||
        approval.toolName !== preview.toolName || !/^[A-Za-z0-9_-]{32,128}$/.test(approval.receipt)) {
      throw new Error("SCHEDULE_REVIEW_UNAVAILABLE");
    }
    let approvalPayload: Record<string, string>;
    if (preview.kind === "pod_action_review") {
      if (!("proposalId" in approval) || approval.proposalId !== preview.proposalId) {
        throw new Error("SCHEDULE_REVIEW_UNAVAILABLE");
      }
      approvalPayload = {
        proposalId: approval.proposalId,
        pendingHandle: approval.pendingHandle,
        connectorId: approval.connectorId,
        toolName: approval.toolName,
        receipt: approval.receipt,
      };
    } else {
      if (!("directiveId" in approval) || approval.directiveId !== preview.directiveId) {
        throw new Error("SCHEDULE_REVIEW_UNAVAILABLE");
      }
      approvalPayload = {
        directiveId: approval.directiveId,
        pendingHandle: approval.pendingHandle,
        connectorId: approval.connectorId,
        toolName: approval.toolName,
        receipt: approval.receipt,
      };
    }
    const task = parseTask(await this.request("tasks/continue", {
      method: "POST",
      timeoutMs: scheduleWriteTimeoutMs(),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        schedule_id: review.scheduleId, revision: review.revision, occurrence_id: review.occurrenceId,
        pending_handle: approval.pendingHandle, confirmation_id: review.confirmationId,
        approval: approvalPayload,
      }),
    }, signal));
    if (task.id !== review.scheduleId || task.capability !== ONE_TASK_TEMPLATE ||
        task.revision <= review.revision) throw new Error("SCHEDULE_RESPONSE_REFUSED");
    return task;
  }

  async organizeFile(
    file: ScheduleFileSelection,
    runAt: number,
    requestId: string,
    signal?: AbortSignal,
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone,
    recurrence?: ScheduleRecurrence,
  ): Promise<ScheduledTask> {
    const task = parseTask(
      await this.request(
        "tasks",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            request_id: requestId,
            title: `Organize ${file.name}`.slice(0, 80),
            capability: FILE_ORGANIZATION_TEMPLATE,
            parameters: { file_id: file.id, ...(file.revision !== undefined ? {
              expected_file_revision: file.revision, expected_analysis_revision: file.analysisRevision,
            } : {}) },
            first_run_at: runAt,
            repeat: recurrence?.repeat ?? "once",
            ...(recurrence?.weekdays ? { weekdays: recurrence.weekdays } : {}),
            ...(recurrence?.monthlyRule ? { monthly_rule: recurrence.monthlyRule } : {}),
            ...(recurrence?.missedRunPolicy ? { missed_run_policy: recurrence.missedRunPolicy } : {}),
            timezone,
            authorization_expires_at: recurrence?.endsAt ?? runAt + 86_400,
            confirmed: true,
          }),
        },
        signal,
      ),
    );
    if (task.capability !== FILE_ORGANIZATION_TEMPLATE || task.monthly_rule !== recurrence?.monthlyRule)
      throw new Error("SCHEDULE_RESPONSE_REFUSED");
    return task;
  }
}
