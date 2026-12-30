"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useSealedDisplay } from "@/lib/cache/use-sealed-display";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  approveAgainBlockMessage,
  areScheduledTasksAvailable,
  FILE_ORGANIZATION_TEMPLATE,
  MAIL_FOLLOWUP_TEMPLATE,
  ONE_TASK_TEMPLATE,
  PodScheduledTasksClient,
  PodScheduleError,
  scheduledRunBlockMessage,
  SCHEDULE_WEEKDAYS,
  formatLocalScheduleDateTime,
  type ScheduleControl,
  type ScheduledRun,
  type ScheduledTask,
  type ScheduledTasksStatus,
} from "@/lib/services/pod-scheduled-tasks";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { localScheduleInput } from "@/lib/agent/file-schedule-proposal";
import { withAbortDeadline } from "@/lib/utils/request-timeouts";
import { ROUTES } from "@/lib/navigation/routes";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { oneTypeClass } from "@hushh/morphy/tokens/one-typography";
import { ApiService } from "@/lib/services/api-service";
import { snapshotValidatedAuthSessionOwner, snapshotValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { isFirebaseSessionOwnerCurrent } from "@/lib/auth/firebase-session-owner";
import { LongListEnd, useLongList } from "@/components/app-ui/long-list";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { SurfaceInset } from "@/components/app-ui/surfaces";
import { MediumRowLabel, SectionLabel } from "@/components/app-ui/typography";
import { CalendarClock, ChevronRight, RefreshCw } from "@/components/icons";
import { ScheduleAgentRunDialog } from "./schedule-agent-run-dialog";
import { ScheduleOccurrenceDialog } from "./schedule-occurrence-dialog";

const SCHEDULED_WORK_READ_DEADLINE_MS = 12_000;

export const scheduledTaskLabels: Record<ScheduledTask["state"], string> = {
  pending_delivery: "Scheduling",
  scheduled: "Scheduled",
  running: "Working",
  cancelling: "Stopping current work",
  paused: "Paused",
  cancelled: "Cancelled",
  completed: "Complete",
  needs_review: "Needs review",
};

const runLabels: Record<string, string> = {
  running: "Running", completed: "Completed", failed: "Failed", needs_review: "Needs review",
  cancelled: "Cancelled", outcome_uncertain: "Outcome uncertain",
};

const repeatLabels: Record<ScheduledTask["repeat"], string> = {
  once: "Once", daily: "Daily", weekly: "Weekly", monthly: "Monthly",
};

const controlLabels: Record<ScheduleControl, { pending: string; success: string }> = {
  pause: { pending: "Pausing task", success: "Task paused" },
  resume: { pending: "Scheduling task", success: "Task scheduled" },
  cancel: { pending: "Cancelling task", success: "Task cancelled" },
  skip_next: { pending: "Skipping next run", success: "Next run skipped" },
  run_now: { pending: "Requesting a run", success: "Run requested" },
  reschedule_next: { pending: "Changing the next run", success: "Next run time updated" },
  skip_occurrence: { pending: "Skipping the selected run", success: "Run skipped" },
  reschedule_occurrence: { pending: "Moving the selected run", success: "Run time updated" },
  approve_again: { pending: "Approving", success: "Approved" },
};

export function runSummary(run: ScheduledRun): string {
  const when = formatLocalScheduleDateTime(run.finished_at ?? run.started_at);
  return `${runLabels[run.state] ?? "Unavailable"} · ${when}`;
}

export function scheduledRunSummary(task: ScheduledTask): string {
  const run = task.last_run;
  if (!run) return "No run recorded yet";
  return `Latest run: ${runSummary(run)}`;
}

export function preferredScheduledTasks(tasks: ScheduledTask[], selectedId?: string | null) {
  const selected = selectedId ? tasks.find(task => task.id === selectedId) : undefined;
  return selected ? [selected, ...tasks.filter(task => task.id !== selected.id)] : tasks;
}

/** Owner opens this view explicitly. No polling keeps a sleeping pod awake. */
export function ScheduledTasksPanel({ ownerId }: { ownerId: string }) {
  if (!areScheduledTasksAvailable()) return null;
  const generation = snapshotValidatedAuthSessionOwner()?.generation;
  return <OwnerScheduledTasksPanel key={`${ownerId}:${generation}`} ownerId={ownerId} />;
}

export function useScheduledTasksModel(
  ownerId: string, route: string = ROUTES.ONE_HOME, inline = false, occurrenceLink: string | null = null,
) {
  const [open, setOpen] = useState(false);
  const visible = open || inline;
  const [review, setReview] = useState<{
    client: PodScheduledTasksClient;
    status: ScheduledTasksStatus;
  } | null>(null);
  const [message, setMessage] = useState("");
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState("");
  const [placementMessage, setPlacementMessage] = useState("");
  const [readRevision, setReadRevision] = useState(0);
  // The last list stays while a new read runs. Its controls wait for the live client.
  const savedStatus = useSealedDisplay(visible ? ownerId : null, "scheduled-work", review?.status);
  const active = useRef(false);
  const work = useRef<AbortController | null>(null);
  const close = () => {
    if (!busy) setOpen(false);
    return true;
  };
  useBackLayer(route, open ? 2 : 0, close);
  // Query-only navigation keeps Tasks mounted. A new occurrence needs a fresh read,
  // but the first load already covers cold links and controls must finish undisturbed.
  const observedLink = useRef<string | null>(null);
  useEffect(() => {
    if (!visible || !occurrenceLink) {
      observedLink.current = null;
      return;
    }
    if (busy || active.current || observedLink.current === occurrenceLink) return;
    observedLink.current = occurrenceLink;
    if (work.current) setReadRevision(value => value + 1);
  }, [visible, occurrenceLink, busy]);
  useEffect(() => {
    if (!areScheduledTasksAvailable() || !visible) return;
    const owner = snapshotValidatedAuthSessionPrincipal();
    if (owner?.userId !== ownerId) return;
    const client = new PodScheduledTasksClient(ownerId);
    const request = new AbortController();
    work.current = request;
    setReview(null);
    setChecking(true);
    setMessage("");
    setPlacementMessage("");
    const current = () => !request.signal.aborted && isFirebaseSessionOwnerCurrent(owner);
    void withAbortDeadline(async (signal) => {
      const hosting = await ApiService.getPersonalAgentStatus({ signal });
      signal.throwIfAborted();
      if (!current()) return null;
      if (hosting.hostingMode !== "byoc" && hosting.hostingMode !== "hussh_pods") {
        setPlacementMessage("Finish setting up Agent One to schedule work.");
        return null;
      }
      return client.status(signal);
    }, SCHEDULED_WORK_READ_DEADLINE_MS, () => undefined, request.signal)
      .then((value) => {
        if (!current()) return;
        if (value === undefined) setMessage("Scheduled work could not load. Try again.");
        else if (value) setReview({ client, status: value });
      })
      .catch((error: unknown) => {
        if (current()) {
          setMessage(error instanceof Error && error.message === "PRIVATE_AGENT_UNLOCK_REQUIRED"
            ? "Unlock your private agent to view scheduled work."
            : error instanceof PodScheduleError
              ? scheduledRunBlockMessage(error.code) ?? "Scheduled work could not load. Try again."
              : "Scheduled work could not load. Try again.");
        }
      })
      .finally(() => {
        if (current()) setChecking(false);
      });
    return () => {
      request.abort();
      work.current = null;
    };
  }, [visible, ownerId, readRevision]);

  const control = async (
    task: ScheduledTask,
    operation: ScheduleControl,
    runAt?: number,
    originalRunAt?: number,
  ) => {
    const client = review?.client;
    const signal = work.current?.signal;
    if (!client || !signal || active.current) return;
    const owner = snapshotValidatedAuthSessionPrincipal();
    const current = () =>
      !signal.aborted &&
      owner?.userId === ownerId && isFirebaseSessionOwnerCurrent(owner);
    if (!current()) return;
    active.current = true;
    setBusy(task.id);
    let settledState: ScheduledTask["state"] | null = null;
    const action = originalRunAt !== undefined
      ? client.control(task, operation, signal, runAt, originalRunAt)
      : runAt === undefined
      ? client.control(task, operation, signal)
      : client.control(task, operation, signal, runAt);
    let refusal = "Could not confirm the change. Refresh scheduled work to check.";
    const request = action.then((updated) => {
      settledState = updated.state;
      return updated;
    }, (error: unknown) => {
      if (error instanceof PodScheduleError && error.code === "SCHEDULE_RESCHEDULE_OUTSIDE_OCCURRENCE") {
        refusal = originalRunAt === undefined
          ? "Choose a time that keeps the next regular run on its schedule."
          : "Choose a time between the neighboring runs and within your approved access.";
      }
      if (error instanceof PodScheduleError && operation === "approve_again")
        refusal = approveAgainBlockMessage(error.code) ?? refusal;
      throw error;
    });
    const notification = morphyToast.promise(request, {
      loading: controlLabels[operation].pending,
      get success() {
        return settledState === "cancelling"
          ? "Stopping current work"
          : controlLabels[operation].success;
      },
      get error() {
        return refusal;
      },
      isCurrent: current,
    });
    const retire = () => {
      if (typeof notification === "string" || typeof notification === "number")
        morphyToast.dismiss(notification);
    };
    signal.addEventListener("abort", retire, { once: true });
    try {
      const updated = await request;
      if (!current()) return;
      setReview(
        (previous) =>
          previous?.client === client ? {
            ...previous,
            status: {
              ...previous.status,
              tasks: previous.status.tasks.map((item) =>
                // Flags the answer no longer carries are settled, not unknown.
                item.id === updated.id
                  ? { ...item, approval_needed: undefined, approval_model: undefined, review_available: undefined, ...updated }
                  : item,
              ),
            },
          } : previous,
      );
      return true;
    } catch {
      // The promise toast owns transient action feedback; retain the last observation.
      return false;
    } finally {
      signal.removeEventListener("abort", retire);
      active.current = false;
      setBusy("");
    }
  };

  const changeOpen = (value: boolean) => { if (!busy && (!value || areScheduledTasksAvailable())) setOpen(value); };
  const refresh = () => {
    if (active.current || checking || !visible) return;
    work.current?.abort();
    setReview(null);
    setReadRevision(value => value + 1);
  };
  return { open, changeOpen, close, client: review?.client, status: review?.status ?? (message || placementMessage ? null : savedStatus), message, checking, busy, placementMessage, control, refresh };
}

function OwnerScheduledTasksPanel({ ownerId }: { ownerId: string }) {
  return <ScheduledTasksPanelBody model={useScheduledTasksModel(ownerId)} />;
}

export function scheduledStateLabel(task: Pick<ScheduledTask, "state" | "run_now_pending" | "approval_needed">) {
  if (task.approval_needed) return "Needs your approval again";
  return task.run_now_pending ? "Run requested" : scheduledTaskLabels[task.state];
}

export function ScheduledRunInformation({ task, renderResult }: {
  task: ScheduledTask;
  renderResult?: (run: ScheduledRun) => ReactNode;
}) {
  const earlierRuns = task.recent_runs?.filter(run => run.id !== task.last_run?.id);
  const repeat = task.monthly_rule === "last_day" ? "Last day of each month" :
    task.weekdays?.map(day => SCHEDULE_WEEKDAYS[day]).join(", ") ?? repeatLabels[task.repeat];
  return (
    <div className="space-y-1">
      <p role="status">{scheduledStateLabel(task)}</p>
      {task.state === "scheduled" && (
        <p>Next run: {formatLocalScheduleDateTime(task.next_run_at, task.timezone)}</p>
      )}
      {task.approval_needed && (
        <p>
          Your agent was updated, so this is on hold.{" "}
          {task.repeat === "once" && task.next_run_at < Date.now() / 1000
            ? "It runs about a minute after you approve."
            : "Approve it to keep the same work and times."}
        </p>
      )}
      {task.approval_needed && task.approval_model && <p>Runs with {task.approval_model}</p>}
      <p>{repeat}</p>
      {task.approval_needed && (
        <p>Ends {formatLocalScheduleDateTime(task.authorization_expires_at, task.timezone)}</p>
      )}
      {task.missed_run_policy && (
        <p>Missed runs · {task.missed_run_policy === "skip" ? "Skip" : "Run latest once"}</p>
      )}
      <p>{scheduledRunSummary(task)}</p>
      {task.last_run && renderResult?.(task.last_run)}
      {task.last_run?.state === "outcome_uncertain" && <p>Check the result before scheduling again.</p>}
      {earlierRuns?.length ? (
        <details>
          <summary className="min-h-8 w-fit cursor-pointer content-center">Run history</summary>
          <ul className="space-y-1 ps-3">
            {earlierRuns.map(run => <li key={run.id}>{runSummary(run)}{renderResult?.(run)}</li>)}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

export function ScheduledRunActions({ task, model }: {
  task: ScheduledTask;
  model: ReturnType<typeof useScheduledTasksModel>;
}) {
  const { busy, checking, client, control, status } = model;
  const disabled = checking || Boolean(busy) || !client;
  const scheduled = task.state === "scheduled" && !task.run_now_pending;
  const recurring = scheduled && task.repeat !== "once" &&
    (task.capability === FILE_ORGANIZATION_TEMPLATE || task.capability === ONE_TASK_TEMPLATE);
  const canManageOccurrence = recurring && status?.occurrence_options_available === true;
  const canReschedule = recurring && !canManageOccurrence && status?.reschedule_next_available === true;
  const [manageOpen, setManageOpen] = useState(false);
  const [newRunTime, setNewRunTime] = useState<string | null>(null);
  const closeReschedule = () => {
    if (!busy) setNewRunTime(null);
    return true;
  };
  useBackLayer(ROUTES.ONE_TASKS, canReschedule && newRunTime !== null ? 3 : 0, closeReschedule);
  const newRunAt = Math.floor(Date.parse(newRunTime ?? "") / 1000);
  const validNewTime = newRunAt >= Date.now() / 1000 + 60 && newRunAt < task.authorization_expires_at &&
    newRunAt !== task.next_run_at && localScheduleInput(newRunAt * 1000) === newRunTime;
  return (
    <div className="flex max-w-full flex-wrap items-center gap-1 empty:hidden">
      {task.approval_needed && (
        <Button size="compact" disabled={disabled || !status?.available} onClick={() => void control(task, "approve_again")}>Approve again</Button>
      )}
      {["scheduled", "pending_delivery"].includes(task.state) && (
        <Button variant="ghost" size="compact" disabled={disabled} onClick={() => void control(task, "pause")}>Pause</Button>
      )}
      {task.state === "paused" && (
        <Button variant="ghost" size="compact" disabled={disabled || !status?.available} onClick={() => void control(task, "resume")}>Resume</Button>
      )}
      {scheduled && status?.run_now_available && task.capability !== MAIL_FOLLOWUP_TEMPLATE && (
        <Button variant="ghost" size="compact" disabled={disabled || task.next_run_at < Date.now() / 1000 + 60} onClick={() => void control(task, "run_now")}>Run now</Button>
      )}
      {canManageOccurrence && client && (
        <ScheduleOccurrenceDialog task={task} client={client} busy={disabled}
          open={manageOpen} onOpenChange={setManageOpen}
          onConfirm={(operation, originalAt, runAt) => control(task, operation, runAt, originalAt)} />
      )}
      {canReschedule && (
        <Dialog modal open={newRunTime !== null} onOpenChange={(open) => {
          if (open) setNewRunTime(localScheduleInput(task.next_run_at * 1000));
          else closeReschedule();
        }}>
          <DialogTrigger asChild>
            <Button variant="ghost" size="compact" disabled={disabled}>Change next run time</Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Change next run time</DialogTitle>
              <DialogDescription>Choose a time for this run within the current recurrence. The series keeps its regular schedule.</DialogDescription>
            </DialogHeader>
            <form className="grid gap-4" onSubmit={async (event) => {
              event.preventDefault();
              if (!disabled && validNewTime && await control(task, "reschedule_next", newRunAt)) {
                setNewRunTime(null);
              }
            }}>
              <label className="grid gap-1.5 text-sm">
                Run at ({Intl.DateTimeFormat().resolvedOptions().timeZone})
                <Input type="datetime-local" required value={newRunTime ?? ""} disabled={disabled}
                  onChange={(event) => setNewRunTime(event.target.value)} />
              </label>
              <DialogFooter>
                <Button type="button" variant="ghost" disabled={disabled} onClick={closeReschedule}>Cancel</Button>
                <Button type="submit" disabled={disabled || !validNewTime}>Confirm new time</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
      {!canManageOccurrence && scheduled && task.repeat !== "once" && status?.repeat_modes?.includes("monthly") && (
        <Button variant="ghost" size="compact" disabled={disabled || !status?.available} onClick={() => void control(task, "skip_next")}>Skip next run</Button>
      )}
      {!["cancelled", "completed", "cancelling"].includes(task.state) && (
        <Button variant="ghost" size="compact" disabled={disabled} onClick={() => void control(task, "cancel")}>Cancel</Button>
      )}
    </div>
  );
}

export function ScheduledTasksPanelBody({ model, selectedId, inTasks = false, inline = false, onOpen }: {
  model: ReturnType<typeof useScheduledTasksModel>;
  selectedId?: string | null;
  inTasks?: boolean;
  inline?: boolean;
  onOpen?: (id: string) => void;
}) {
  const [creating, setCreating] = useState(false);
  const { open, changeOpen, close, client, status, message, checking, busy, placementMessage, refresh } = model;
  const ordered = [...(status?.tasks ?? [])].sort((a, b) => a.next_run_at - b.next_run_at);
  const tasks = preferredScheduledTasks(ordered, selectedId);
  const list = useLongList(tasks.length, `${inline ? "inline" : open ? "open" : "closed"}:${selectedId ?? ""}`);
  if (!areScheduledTasksAvailable()) return null;
  const title = inTasks ? "Scheduled work" : "Scheduled tasks";
  const canScheduleFile = inline && status?.available && status.templates.includes(FILE_ORGANIZATION_TEMPLATE);
  const canScheduleAgent = areScheduledTasksAvailable() &&
    status?.available && status.templates.includes(ONE_TASK_TEMPLATE);

  const actions = (
    <div className="flex flex-wrap items-center gap-1.5">
      {canScheduleAgent && (
        <Button size="compact" disabled={checking || Boolean(busy) || !client} onClick={() => setCreating(true)}>
          Schedule a run
        </Button>
      )}
      <Button
        variant={inline ? "secondary" : "outline"}
        size={inline ? "icon" : "default"}
        className={inline ? "size-8 [@media(pointer:coarse)]:size-9" : undefined}
        aria-label={inline ? "Refresh scheduled runs" : undefined}
        title={inline ? "Refresh scheduled runs" : undefined}
        disabled={checking || Boolean(busy)}
        onClick={refresh}
      >
        {inline ? <RefreshCw className="size-3.5" aria-hidden="true" /> : "Refresh"}
      </Button>
      <Button
        variant={inline ? "secondary" : "outline"}
        size={inline ? "compact" : "default"}
        className={inline ? "px-3" : undefined}
        asChild
      >
        <Link
          href={placementMessage || status && !status.available ? ROUTES.PROFILE_HOSTING : ROUTES.ONE_FILES}
          onClick={close}
          aria-disabled={Boolean(busy)}
          onClickCapture={(event) => {
            if (busy) event.preventDefault();
          }}
        >
          {placementMessage || status && !status.available ? "Hosting" : canScheduleFile ? "Schedule in Files" : "Open Files"}
        </Link>
      </Button>
    </div>
  );

  const rows = tasks.length > 0 && (
    <ul className="divide-y divide-border/60" aria-busy={checking}>
      {tasks.slice(0, list.count).map(task => (
        <li key={task.id}>
          {onOpen ? (
            <button
              type="button"
              className="grid min-h-11 w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 px-3 py-2.5 text-left"
              onClick={() => onOpen(task.id)}
            >
              <span className="min-w-0">
                <MediumRowLabel as="span" className="block break-words [overflow-wrap:anywhere]">{task.title}</MediumRowLabel>
                <span className="block text-xs text-muted-foreground">Scheduled run · {scheduledStateLabel(task)}</span>
              </span>
              <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />
            </button>
          ) : (
            <div className="flex min-w-0 flex-wrap items-center gap-3 py-3">
              <div className="min-w-0 flex-1 basis-48">
                <MediumRowLabel as="h3" className="break-words [overflow-wrap:anywhere]">{task.title}</MediumRowLabel>
                <div className="text-xs text-muted-foreground"><ScheduledRunInformation task={task} /></div>
              </div>
              <ScheduledRunActions task={task} model={model} />
            </div>
          )}
        </li>
      ))}
    </ul>
  );

  const content = (
    <>
      {message && (
        <p role="alert" className="text-sm text-destructive">
          {message}
        </p>
      )}
      {placementMessage && <p role="status" className="text-sm text-muted-foreground">{placementMessage}</p>}
      {checking && !status && (
        <p role="status" className="text-sm text-muted-foreground">
          Loading scheduled work
        </p>
      )}
      {status && !status.available && (
        <p className="text-sm text-muted-foreground">
          {scheduledRunBlockMessage(status.code) ?? "Scheduled work is not available yet. Check Hosting to continue."}
        </p>
      )}
      {status?.available && status.tasks.length === 0 && (
        <p className="text-sm text-muted-foreground">
          {inTasks ? "No scheduled work yet." : "No scheduled tasks. Choose a file in Files to schedule organization."}
        </p>
      )}
      {selectedId && status && !status.tasks.some(task => task.id === selectedId) ? (
        <p role="status" className="text-sm text-muted-foreground">This scheduled task wasn’t found.</p>
      ) : null}
      {inline && rows ? <SurfaceInset className="p-0">{rows}</SurfaceInset> : rows}
      <LongListEnd shown={list.count} hasMore={list.hasMore} onMore={list.showMore} />
    </>
  );
  const creationDialog = (creating && canScheduleAgent && client && status && (
          <ScheduleAgentRunDialog
            client={client}
            status={status}
            onClose={() => setCreating(false)}
            onSaved={task => {
              setCreating(false);
              refresh();
              onOpen?.(task.id);
            }}
          />
        ));
  if (inline) {
    return (
      <section aria-labelledby="scheduled-runs-heading" className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <SectionLabel as="h2" id="scheduled-runs-heading" compact>{title}</SectionLabel>
          {actions}
        </div>
        {content}
        {creationDialog}
      </section>
    );
  }
  return (
    <Dialog modal open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <ShellActionSurface
          variant="pill"
          aria-label={title}
          title={title}
          className="h-auto min-h-11 min-w-11 shrink-0 !border-transparent !bg-transparent !p-0 !shadow-none hover:!bg-transparent"
          contentClassName="h-auto min-h-8 min-w-8 gap-1.5 rounded-full border border-black/[0.06] bg-black/[0.04] px-0 text-foreground/85 backdrop-blur-md shadow-[inset_0_1px_2px_rgba(0,0,0,0.02)] transition-colors duration-[120ms] ease-[var(--ease-out)] motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:group-hover/shell-action:bg-black/[0.07] [@media(hover:hover)_and_(pointer:fine)]:group-hover/shell-action:text-foreground dark:border-white/[0.08] dark:bg-white/[0.06] dark:[@media(hover:hover)_and_(pointer:fine)]:group-hover/shell-action:bg-white/[0.11] min-[520px]:px-3"
          rippleClassName="inset-[6px] rounded-full min-[520px]:inset-x-0"
          data-voice-control-id={inTasks ? undefined : "one_scheduled_tasks"}
        >
          <CalendarClock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span
            data-profile-role="action"
            className={`hidden min-[520px]:inline leading-4 ${oneTypeClass("action")}`}
          >
            {title}
          </span>
        </ShellActionSurface>
      </DialogTrigger>
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            Your private agent runs approved work. Results appear here when recorded.
          </DialogDescription>
        </DialogHeader>
        {content}
        {actions}
        {creationDialog}
      </DialogContent>
    </Dialog>
  );
}
