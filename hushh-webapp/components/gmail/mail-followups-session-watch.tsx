"use client";

import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { subscribeToPkmDomainChanges } from "@/lib/pkm/pkm-domain-change-events";
import { ROUTES } from "@/lib/navigation/routes";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { localDay } from "@/lib/mail/mail-reminder-model";
import { MailReminderPrompt, type DueReminder } from "./mail-reminder-prompt";
import { primeReminderAudio } from "@/lib/mail/mail-reminder-sound";
import { ApiService } from "@/lib/services/api-service";
import { MailFollowupsService as mail } from "@/lib/services/mail-followups-service";
import { PRIVATE_MAIL_GRANTS_CHANGED, privateMailAccounts } from "@/lib/services/private-google-connections";
import {
  MAIL_FOLLOWUP_TEMPLATE,
  PodScheduledTasksClient,
} from "@/lib/services/pod-scheduled-tasks";
import {
  TODO_LIST_PKM_DOMAIN,
  TodoListPkmService as tasks,
  type TodoItem,
  type TodoWriteParams,
} from "@/lib/services/todo-list-pkm-service";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";

/** Refresh open boards without reopening the conversation or touching the editor. */
const SELF_WRITE_SUPPRESS_MS = 1_500;
const PKM_WAKE_DEBOUNCE_MS = 1_000;
const WATCH_PASS_MIN_COOLDOWN_MS = 60_000;
const TASK_CHECK_MIN_COOLDOWN_MS = 60_000;
const MAX_WATCHED_TASKS_PER_PASS = 10;

let selfTaskWriteDepth = 0;
let lastSelfTaskWriteAt = 0;
const lastTaskCheckedAt = new Map<string, number>();

async function withSelfTaskWrite<T>(work: () => Promise<T>): Promise<T> {
  selfTaskWriteDepth += 1;
  try {
    return await work();
  } finally {
    lastSelfTaskWriteAt = Date.now();
    selfTaskWriteDepth = Math.max(0, selfTaskWriteDepth - 1);
  }
}

function isSelfOriginatedTaskChange(now = Date.now()): boolean {
  return selfTaskWriteDepth > 0 || now - lastSelfTaskWriteAt < SELF_WRITE_SUPPRESS_MS;
}

function isCalendarPathname(): boolean {
  if (typeof window === "undefined") return false;
  const pathname = window.location?.pathname ?? "";
  return pathname === ROUTES.CALENDAR || pathname.startsWith(`${ROUTES.CALENDAR}/`) || pathname.startsWith("/one/setup/calendar");
}

function watchedTaskCooldownKey(userId: string, box: FollowupMailbox, task: TodoItem): string {
  return `${userId}:${box.account}:${box.connection}:${task.id}:${task.revision ?? 0}`;
}

export function resetMailFollowupsWatchStateForTest(): void {
  selfTaskWriteDepth = 0;
  lastSelfTaskWriteAt = 0;
  lastTaskCheckedAt.clear();
}

export function useSettledMailTasks(session: TodoWriteParams, onChange: (rows: TodoItem[]) => void) {
  const publish = useEffectEvent(onChange);
  const { userId, vaultKey, vaultOwnerToken } = session;
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, snapshotVaultSessionEpoch);
  useEffect(() => {
    let sequence = 0;
    function refresh() {
      const request = ++sequence;
      void tasks.load({ userId, vaultKey, vaultOwnerToken })
        .then(({ tasks: rows }) => {
          if (request === sequence && isVaultSessionEpochCurrent(epoch)) publish(rows);
        })
        .catch(() => { /* Leave the last authorized task snapshot on screen. */ });
    }
    const unsubscribe = subscribeToPkmDomainChanges(({ userId: owner, domain }) => {
      if (owner === userId && (domain === TODO_LIST_PKM_DOMAIN || domain === "*")) refresh();
    });
    return () => {
      ++sequence;
      unsubscribe();
    };
  }, [userId, vaultKey, vaultOwnerToken, epoch]);
}

async function requireCurrentGrant(box: FollowupMailbox, signal: AbortSignal) {
  const accounts = await privateMailAccounts(signal);
  signal.throwIfAborted();
  if (!accounts.some((grant) => grant.capabilities.read &&
    grant.accountId === box.account && grant.credentialId === box.connection))
    throw new Error("Mailbox access changed.");
}

/** The scheduled email that belongs to this exact follow-up is cancelled, once, before it is settled. */
async function cancelScheduledSend(
  session: TodoWriteParams,
  task: TodoItem,
  scheduler: PodScheduledTasksClient,
  signal: AbortSignal,
  ensureCurrent: () => void,
  ensureGrant: () => Promise<void>,
) {
  const item = task.mailFollowup;
  if (!item?.scheduleId) return;
  const saved = await tasks.load(session);
  ensureCurrent();
  if (!saved.tasks.some((row) => row.id === task.id && row.revision === task.revision &&
    row.status === "pending" && row.mailFollowup?.scheduleId === item.scheduleId))
    throw new Error("The task changed. Reopen Follow-ups.");
  const status = await scheduler.status(signal);
  ensureCurrent();
  const scheduled = status.tasks.find(
    (row) => row.id === item.scheduleId && row.capability === MAIL_FOLLOWUP_TEMPLATE,
  );
  if (!scheduled) throw new Error("Could not verify the scheduled follow-up.");
  if (scheduled.state === "cancelling")
    throw new Error("Mail is waiting for cancellation to finish.");
  if (scheduled.state !== "completed" && scheduled.state !== "cancelled") {
    await ensureGrant();
    const updated = await scheduler.control(scheduled, "cancel", signal);
    ensureCurrent();
    if (updated.state !== "cancelled")
      throw new Error("Mail is waiting for cancellation to finish.");
  }
}

function sessionGuards(box: FollowupMailbox, signal: AbortSignal) {
  const epoch = snapshotVaultSessionEpoch();
  const current = () => !signal.aborted && isVaultSessionEpochCurrent(epoch);
  const ensureCurrent = () => {
    if (!current()) throw new DOMException("Session changed", "AbortError");
  };
  async function ensureGrant() {
    ensureCurrent();
    await requireCurrentGrant(box, signal);
    ensureCurrent();
  }
  return { current, ensureCurrent, ensureGrant };
}

export async function checkMailFollowup(
  session: TodoWriteParams,
  task: TodoItem,
  box: FollowupMailbox,
  scheduler: PodScheduledTasksClient,
  signal: AbortSignal,
  client: typeof mail = mail,
) {
  const item = task.mailFollowup;
  if (!item || task.status !== "pending") return false;
  if (item.account !== box.account || item.connection !== box.connection)
    throw new Error("Mailbox changed.");
  // A file already waiting for the owner's review is not read again. The owner decides.
  if (item.arrived) return false;

  const { current, ensureCurrent, ensureGrant } = sessionGuards(box, signal);
  ensureCurrent();
  const found = await client.check(box, item, signal);
  ensureCurrent();
  if ((found.next || found.asks?.length) && (item.watching || item.draftPlan)) {
    if (!found.source && !found.asks?.length && found.next?.source === item.lastReplySource) return false;
    await ensureGrant();
    if (found.source || found.next?.waiting_on === "owner") {
      await cancelScheduledSend(session, task, scheduler, signal, ensureCurrent, ensureGrant);
    }
    const result = await withSelfTaskWrite(() => tasks.applyMailReply(session, task, {
      next: found.next, asks: found.asks ?? [],
      ...(found.source && { received: {
        source: found.source, filename: found.filename, review: found.review, outcome: found.outcome,
      } }),
    }, current, ensureGrant));
    ensureCurrent();
    if (!result.success) throw new Error("The task changed. Reopen Follow-ups.");
    return Boolean(found.source);
  }
  if (!found.source && found.due) {
    // A later email moved the date. The task keeps its place and takes the new day; nothing is made twice.
    if (item.watching || item.draftPlan) {
      const due = found.due;
      await ensureGrant();
      const moved = await withSelfTaskWrite(() => tasks.updateMail(session, task, { due }, current, ensureGrant));
      ensureCurrent();
      if (!moved.success) throw new Error("The task changed. Reopen Follow-ups.");
    }
    return false;
  }
  if (!found.source) {
    // A file arrived that could not be read here: the promise is not settled. It is noted on the
    // task, still open, for the owner to review. Only a task that is being watched is written to.
    if (found.arrived && (item.watching || item.draftPlan)) {
      const arrived = found.arrived;
      await ensureGrant();
      const noted = await withSelfTaskWrite(() => tasks.updateMail(session, task, { arrived }, current, ensureGrant));
      ensureCurrent();
      if (!noted.success) throw new Error("The task changed. Reopen Follow-ups.");
    }
    return false;
  }
  await ensureGrant();

  // A scheduled outgoing email, if there is one, belongs to this exact watch.
  await cancelScheduledSend(session, task, scheduler, signal, ensureCurrent, ensureGrant);

  const receivedSource = found.source;
  const result = await withSelfTaskWrite(() => tasks.updateMail(session, task, {
    received: {
      source: receivedSource,
      filename: found.filename,
      ...(found.review ? { review: true } : {}),
      ...(found.outcome ? { outcome: found.outcome } : {}),
    },
  }, current, ensureGrant));
  ensureCurrent();
  if (!result.success) throw new Error("The task changed. Reopen Follow-ups.");
  return true;
}

/**
 * The owner opened the file that could not be read here and says it is the right one. That
 * confirmation, and nothing else, completes the follow-up. Its scheduled email is cancelled first.
 */
export async function confirmArrivedMailFollowup(
  session: TodoWriteParams,
  task: TodoItem,
  box: FollowupMailbox,
  scheduler: PodScheduledTasksClient,
  signal: AbortSignal,
) {
  const item = task.mailFollowup;
  if (!item?.arrived || task.status !== "pending") throw new Error("Document unavailable.");
  if (item.account !== box.account || item.connection !== box.connection)
    throw new Error("Mailbox changed.");
  const { current, ensureCurrent, ensureGrant } = sessionGuards(box, signal);
  await ensureGrant();
  await cancelScheduledSend(session, task, scheduler, signal, ensureCurrent, ensureGrant);
  const result = await tasks.updateMail(session, task, { confirmArrived: true }, current, ensureGrant);
  ensureCurrent();
  if (!result.success) throw new Error("The task changed. Reopen Follow-ups.");
}

type ReminderNotice = (task: TodoItem, sessionSignal: AbortSignal) => void;

/** With nothing to watch, look again this often (another device may have set a reminder). */
const IDLE_RECHECK_MS = 5 * 60_000;
/** Never wait longer than this for a due reminder before looking again. */
const MAX_DUE_WAIT_MS = 6 * 3_600_000;

async function deliverDueReminder(
  session: TodoWriteParams, task: TodoItem, box: FollowupMailbox,
  signal: AbortSignal, sessionSignal: AbortSignal, notify: ReminderNotice,
) {
  const reminder = task.personalReminder;
  const now = new Date();
  if (reminder?.state !== "pending" || Date.parse(reminder.dueAt) > now.getTime()) return;
  signal.throwIfAborted();
  const epoch = snapshotVaultSessionEpoch();
  const current = () => !sessionSignal.aborted && isVaultSessionEpochCurrent(epoch);
  if (!current()) return;
  // The canonical Task revision rejects concurrent edits. Its own successful write
  // invalidates the poll, so the claim uses the separate owner-session lifetime.
  const claimed = await withSelfTaskWrite(() => tasks.claimReminder(session, task, now.toISOString(), current,
    () => requireCurrentGrant(box, sessionSignal)));
  // Writing the claim invalidates the PKM snapshot and interrupts its own polling pass.
  // Keep using the distinct session/visibility/grant lifetime to confirm the winning result.
  if (!claimed || sessionSignal.aborted || !isVaultSessionEpochCurrent(epoch)) return;
  const saved = await tasks.load(session);
  await requireCurrentGrant(box, sessionSignal);
  if (sessionSignal.aborted || !isVaultSessionEpochCurrent(epoch)) return;
  const pending = saved.tasks.find((row) => row.id === task.id && row.status === "pending" &&
    row.mailFollowup?.watching && row.mailFollowup.account === box.account &&
    row.mailFollowup.connection === box.connection && row.personalReminder?.id === reminder.id &&
    row.personalReminder.state === "delivered");
  if (pending) notify(pending, sessionSignal);
}

/**
 * A reminder the owner set on the Mail Overview, or a snooze of theirs, that has come due. It is the
 * owner's own Task, so no mailbox is read and no model is asked: it is claimed once through the same
 * cross-device claim as every other reminder, and announced only after that claim is confirmed. A
 * snooze that ended is not announced: its card is simply back on the Overview.
 *
 * One item per pass. The claim publishes a Tasks change, which starts the next pass at once.
 */
async function deliverDueMailItems(
  session: TodoWriteParams, items: TodoItem[],
  signal: AbortSignal, sessionSignal: AbortSignal, notify: ReminderNotice,
) {
  const now = new Date();
  const task = items.find((row) => Date.parse(row.personalReminder?.dueAt ?? "") <= now.getTime());
  const reminder = task?.personalReminder;
  if (!task || !reminder) return;
  signal.throwIfAborted();
  const epoch = snapshotVaultSessionEpoch();
  const current = () => !sessionSignal.aborted && isVaultSessionEpochCurrent(epoch);
  if (!current()) return;
  const claimed = await withSelfTaskWrite(() => tasks.claimReminder(session, task, now.toISOString(), current));
  // The claim's own write interrupts this pass, so only the session's lifetime is checked from here.
  if (!claimed || !current() || task.mailReminder?.subject !== "reminder") return;
  const saved = await tasks.load(session);
  if (!current()) return;
  const delivered = saved.tasks.find((row) => row.id === task.id && row.status === "pending" &&
    row.personalReminder?.id === reminder.id && row.personalReminder.state === "delivered");
  // A reminder that came due while the vault was locked is still delivered on unlock, but only while the
  // day it is about has not passed: a reminder for a day already over is settled quietly, not announced.
  if (delivered && !(delivered.date && delivered.date < localDay(now))) notify(delivered, sessionSignal);
}

async function prepareDueDraft(
  session: TodoWriteParams, task: TodoItem, box: FollowupMailbox, signal: AbortSignal,
) {
  const item = task.mailFollowup;
  if (!item?.draftPlan || item.draft || item.received || item.arrived || Date.parse(item.draftPlan.dueAt) > Date.now()) return;
  const epoch = snapshotVaultSessionEpoch();
  const current = () => !signal.aborted && isVaultSessionEpochCurrent(epoch);
  const verify = () => requireCurrentGrant(box, signal);
  await verify();
  const source = item.next?.source ?? item.source;
  const { tone, instruction } = item.draftPlan;
  const draft = tone
    ? await mail.draft(box, source, item.next?.title ?? item.title, signal, {
        writing: { tone, note: instruction, purpose: (item.next?.waiting_on ?? item.waiting_on) === "owner" ? "reply" : "follow_up" },
      })
    : await mail.draft(box, source, instruction, signal);
  if (current()) await withSelfTaskWrite(() => tasks.updateMail(session, task, { draft }, current, verify));
}

async function checkWatchedTasks(
  session: TodoWriteParams, signal: AbortSignal, sessionSignal: AbortSignal, notify: ReminderNotice,
  onNextDue: (at: number) => void = () => {},
) {
  signal.throwIfAborted();
  const { tasks: saved } = await tasks.load(session);
  signal.throwIfAborted();
  const watched = saved.filter((task) =>
    task.sourceAgent === "gmail" && task.status === "pending" && (task.mailFollowup?.watching || task.mailFollowup?.draftPlan),
  );
  const overviewItems = saved.filter((task) =>
    task.sourceAgent === "gmail" && task.status === "pending" && task.mailReminder && task.personalReminder?.state === "pending",
  );
  if (!watched.length && !overviewItems.length) return false;
  // The next reminder still ahead, so the watch can wake for it on time instead of at its next tick.
  const ahead = [...watched, ...overviewItems]
    .map((row) => Date.parse(row.personalReminder?.state === "pending" ? row.personalReminder.dueAt : ""))
    .filter((at) => Number.isFinite(at) && at > Date.now());
  if (ahead.length) onNextDue(Math.min(...ahead));
  if (overviewItems.length) await deliverDueMailItems(session, overviewItems, signal, sessionSignal, notify);
  if (!watched.length) return true;
  // Calendar route activity must never trigger background Gmail follow-up polling.
  if (isCalendarPathname()) return true;

  const { hostingMode } = await ApiService.getPersonalAgentStatusForRouting({ signal });
  signal.throwIfAborted();
  if (hostingMode !== "byoc" && hostingMode !== "hussh_pods") return true;
  const accounts = await privateMailAccounts(signal);
  signal.throwIfAborted();
  const scheduler = new PodScheduledTasksClient(session.userId);
  let checkedThisPass = 0;

  for (const account of accounts) {
    if (checkedThisPass >= MAX_WATCHED_TASKS_PER_PASS) break;
    if (!account.capabilities.read) continue;
    const pending = watched.filter(({ mailFollowup }) =>
      mailFollowup?.account === account.accountId && mailFollowup.connection === account.credentialId,
    );
    if (!pending.length) continue;
    let box: FollowupMailbox;
    try {
      box = await mail.account(account.accountId, account.credentialId, signal);
      signal.throwIfAborted();
      if (box.account !== account.accountId || box.connection !== account.credentialId) continue;
    } catch {
      signal.throwIfAborted();
      continue; // A disconnected mailbox must not block other authorized watches.
    }
    const nowMs = Date.now();
    const eligible = pending
      .map((task) => ({
        task,
        cooldownKey: watchedTaskCooldownKey(session.userId, box, task),
        lastAt: lastTaskCheckedAt.get(watchedTaskCooldownKey(session.userId, box, task)) ?? 0,
      }))
      .sort((left, right) => left.lastAt - right.lastAt);
    for (const { task, cooldownKey, lastAt } of eligible) {
      if (checkedThisPass >= MAX_WATCHED_TASKS_PER_PASS) break;
      signal.throwIfAborted();
      try {
        let fulfilled = false;
        if (nowMs - lastAt >= TASK_CHECK_MIN_COOLDOWN_MS) {
          lastTaskCheckedAt.set(cooldownKey, Date.now());
          checkedThisPass += 1;
          fulfilled = await checkMailFollowup(session, task, box, scheduler, signal);
        }
        if (!fulfilled) {
          await deliverDueReminder(session, task, box, signal, sessionSignal, notify);
          signal.throwIfAborted();
          await prepareDueDraft(session, task, box, signal);
        }
      } catch {
        signal.throwIfAborted();
        // Leave the task pending: grant, revision or provider errors can be retried.
      }
    }
  }
  return true;
}

/** A reminder that came due and is waiting for the owner, with the task it belongs to. */
type DuePrompt = DueReminder & { taskId: string; reminderId: string; task: TodoItem };

/**
 * Mounted for an unlocked owner session, independent of the current One route. A reminder that comes
 * due is shown as one prompt at the top of the screen that stays until the owner chooses Open, Snooze or
 * Dismiss. It survives the tab being hidden and shown again; it goes when the vault locks (the reminder's
 * words are only readable while it is unlocked) and, being claimed once, is never shown a second time.
 */
export function MailFollowupsSessionWatch({ session }: { session: TodoWriteParams }) {
  const { userId, vaultKey, vaultOwnerToken } = session;
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, snapshotVaultSessionEpoch);
  // What is waiting belongs to this owner's unlocked session: a new session (another owner, or the vault
  // locked and unlocked again) starts with nothing waiting.
  const scope = `${userId}:${epoch}`;
  // The rows live in a ref that every change writes at once, so a Tasks change that arrives right after a
  // reminder appears sees it; React state only mirrors it for rendering.
  const heldRef = useRef<{ scope: string; rows: DuePrompt[] }>({ scope, rows: [] });
  const [held, setHeld] = useState<{ scope: string; rows: DuePrompt[] }>({ scope, rows: [] });
  const due = useMemo(() => (held.scope === scope ? held.rows : []), [held, scope]);
  const rowsNow = useCallback(
    () => (heldRef.current.scope === scope ? heldRef.current.rows : []),
    [scope],
  );
  const setDue = useCallback(
    (update: (rows: DuePrompt[]) => DuePrompt[]) => {
      heldRef.current = { scope, rows: update(rowsNow()) };
      setHeld(heldRef.current);
    },
    [rowsNow, scope],
  );
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  // Audio starts only after a touch of the page: ready it now (the unlock was one) and on every tap or key.
  useEffect(() => primeReminderAudio(), []);
  const remove = useCallback((key: string) => setDue((rows) => rows.filter((row) => row.key !== key)), [setDue]);
  const open = useCallback((item: DueReminder) => {
    if (!live.current || !isVaultSessionEpochCurrent(epoch)) return;
    remove(item.key);
    requestInternalAppNavigation({ href: ROUTES.ONE_TASKS, source: "tap" });
  }, [epoch, remove]);
  const snooze = useCallback(async (item: DueReminder, when: Date) => {
    const row = rowsNow().find((candidate) => candidate.key === item.key);
    if (!row) return;
    const isCurrent = () => live.current && isVaultSessionEpochCurrent(epoch);
    const write = { userId, vaultKey, vaultOwnerToken };
    const dueAt = when.toISOString();
    // The owner's own reminder from the Overview is decided again with the new time; a reminder on a
    // follow-up they are tracking gets a new time on that task. Neither touches an email.
    const result = row.task.mailReminder
      ? await tasks.decideMailItem(write, {
        meta: row.task.mailReminder, title: row.task.title, date: row.task.date ?? null,
        time: row.task.time ?? null, notes: row.task.notes ?? null, remindAt: dueAt, status: "pending",
      }, isCurrent)
      : await tasks.setPersonalReminder(write, row.task, dueAt, isCurrent);
    if (!result.success) throw new Error("That did not save. Try again.");
    if (isCurrent()) remove(item.key);
  }, [epoch, remove, rowsNow, userId, vaultKey, vaultOwnerToken]);
  useEffect(() => {
    let disposed = false;
    let noWatches = false;
    let changeVersion = 0;
    let flight: AbortController | undefined;
    let sessionScope = new AbortController();
    // A reminder that comes due is added to the prompt; several together are one prompt with one row each.
    const notify: ReminderNotice = (task, scope) => {
      const reminder = task.personalReminder;
      if (!reminder || disposed || scope.aborted || !isVaultSessionEpochCurrent(epoch)) return;
      const key = `${task.id}:${reminder.id}`;
      setDue((rows) => (rows.some((row) => row.key === key) ? rows : [...rows, { key, title: task.title, taskId: task.id, reminderId: reminder.id, task }]));
    };
    // A reminder the owner changed on another screen or device is no longer waiting here.
    async function dismissObsoleteNotices(scope: AbortSignal) {
      const waiting = rowsNow();
      if (!waiting.length) return;
      const saved = await tasks.load({ userId, vaultKey, vaultOwnerToken }).catch(() => null);
      if (disposed || scope.aborted || !isVaultSessionEpochCurrent(epoch) || !saved) return;
      const stale = waiting.filter((row) => !saved.tasks.some((item) => item.id === row.taskId && item.status === "pending" &&
        item.personalReminder?.id === row.reminderId && item.personalReminder.state === "delivered"));
      if (stale.length) setDue((rows) => rows.filter((row) => !stale.some((gone) => gone.key === row.key)));
    }
    let dueTimer: number | undefined;
    let wakeDebounceTimer: number | undefined;
    let lastPass = 0;
    // Wake for the next reminder when it is due, so it arrives on time and not up to a minute late.
    const wakeAt = (at: number) => {
      window.clearTimeout(dueTimer);
      dueTimer = window.setTimeout(() => wake(true), Math.min(Math.max(at - Date.now() + 250, 250), MAX_DUE_WAIT_MS));
    };
    function refresh(idleCheck = false, bypassCooldown = false) {
      if (disposed || flight || (noWatches && !idleCheck) || document.visibilityState === "hidden" || !isVaultSessionEpochCurrent(epoch)) return;
      if (!bypassCooldown && !idleCheck && lastPass > 0 && Date.now() - lastPass < WATCH_PASS_MIN_COOLDOWN_MS) return;
      const controller = new AbortController();
      flight = controller;
      const started = changeVersion;
      lastPass = Date.now();
      void checkWatchedTasks({ userId, vaultKey, vaultOwnerToken }, controller.signal, sessionScope.signal, notify, wakeAt)
        .then((hasWatches) => {
          if (!controller.signal.aborted && started === changeVersion) noWatches = !hasWatches;
        })
        .catch(() => { /* No side effects on read failure. Retry on next tick. */ })
        .finally(() => { if (flight === controller) flight = undefined; });
    }
    function interrupt() {
      flight?.abort();
      flight = undefined;
    }
    function retireSessionScope() {
      window.clearTimeout(wakeDebounceTimer);
      wakeDebounceTimer = undefined;
      lastTaskCheckedAt.clear();
      sessionScope.abort();
      sessionScope = new AbortController();
      interrupt();
    }
    function wake(bypassCooldown = false) {
      changeVersion += 1;
      noWatches = false;
      refresh(false, bypassCooldown);
    }
    function scheduleDebouncedWake() {
      window.clearTimeout(wakeDebounceTimer);
      wakeDebounceTimer = window.setTimeout(() => {
        wakeDebounceTimer = undefined;
        wake(false);
      }, PKM_WAKE_DEBOUNCE_MS);
    }
    function onVisibility() {
      if (document.visibilityState === "hidden") retireSessionScope();
      else wake(false);
    }
    const stopTaskChanges = subscribeToPkmDomainChanges(({ userId: owner, domain }) => {
      if (owner === userId && (domain === TODO_LIST_PKM_DOMAIN || domain === "*")) {
        // Ignore PKM change events caused by our own follow-up writes so checks cannot self-loop.
        if (isSelfOriginatedTaskChange()) return;
        void dismissObsoleteNotices(sessionScope.signal);
        scheduleDebouncedWake();
      }
    });
    const unsubscribe = subscribeVaultSessionEpoch(retireSessionScope);
    // Every minute while there is something to watch. With nothing to watch the watch rests, but still looks
    // every few minutes, so a reminder set on another device reaches this one too.
    const timer = window.setInterval(() => refresh(noWatches && Date.now() - lastPass >= IDLE_RECHECK_MS), 60_000);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener(PRIVATE_MAIL_GRANTS_CHANGED, retireSessionScope);
    const onPageShow = () => wake(false);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("pagehide", retireSessionScope);
    refresh(false, true);
    return () => {
      disposed = true;
      retireSessionScope();
      unsubscribe();
      stopTaskChanges();
      window.clearInterval(timer);
      window.clearTimeout(dueTimer);
      window.clearTimeout(wakeDebounceTimer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener(PRIVATE_MAIL_GRANTS_CHANGED, retireSessionScope);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("pagehide", retireSessionScope);
    };
  }, [userId, vaultKey, vaultOwnerToken, epoch, rowsNow, setDue]);
  return <MailReminderPrompt items={due} onOpen={open} onSnooze={snooze} onDismiss={(item) => remove(item.key)} />;
}
