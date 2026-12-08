"use client";

import { useEffect, useEffectEvent, useSyncExternalStore } from "react";
import { subscribeToPkmDomainChanges } from "@/lib/pkm/pkm-domain-change-events";
import { nativeFeedbackToast } from "@/lib/capacitor/native-feedback";
import { ROUTES } from "@/lib/navigation/routes";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { localDay } from "@/lib/mail/mail-reminder-model";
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
  if (!found.source && found.due) {
    // A later email moved the date. The task keeps its place and takes the new day; nothing is made twice.
    if (item.watching || item.draftPlan) {
      await ensureGrant();
      const moved = await tasks.updateMail(session, task, { due: found.due }, current, ensureGrant);
      ensureCurrent();
      if (!moved.success) throw new Error("The task changed. Reopen Follow-ups.");
    }
    return false;
  }
  if (!found.source) {
    // A file arrived that could not be read here: the promise is not settled. It is noted on the
    // task, still open, for the owner to review. Only a task that is being watched is written to.
    if (found.arrived && (item.watching || item.draftPlan)) {
      await ensureGrant();
      const noted = await tasks.updateMail(session, task, { arrived: found.arrived }, current, ensureGrant);
      ensureCurrent();
      if (!noted.success) throw new Error("The task changed. Reopen Follow-ups.");
    }
    return false;
  }
  await ensureGrant();

  // A scheduled outgoing email, if there is one, belongs to this exact watch.
  await cancelScheduledSend(session, task, scheduler, signal, ensureCurrent, ensureGrant);

  const result = await tasks.updateMail(session, task, {
    received: {
      source: found.source,
      filename: found.filename,
      ...(found.review ? { review: true } : {}),
      ...(found.outcome ? { outcome: found.outcome } : {}),
    },
  }, current, ensureGrant);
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

/** Reminders delivered within this long of each other are one notice. */
const REMINDER_BURST_MS = 20_000;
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
  const claimed = await tasks.claimReminder(session, task, now.toISOString(), current,
    () => requireCurrentGrant(box, sessionSignal));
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
  const claimed = await tasks.claimReminder(session, task, now.toISOString(), current);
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
  const draft = await mail.draft(box, item.source, item.draftPlan.instruction, signal);
  if (current()) await tasks.updateMail(session, task, { draft }, current, verify);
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

  const { hostingMode } = await ApiService.getPersonalAgentStatusForRouting({ signal });
  signal.throwIfAborted();
  if (hostingMode !== "byoc" && hostingMode !== "hussh_pods") return true;
  const accounts = await privateMailAccounts(signal);
  signal.throwIfAborted();
  const scheduler = new PodScheduledTasksClient(session.userId);

  for (const account of accounts) {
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
    for (const task of pending) {
      signal.throwIfAborted();
      try {
        const fulfilled = await checkMailFollowup(session, task, box, scheduler, signal);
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

/** Mounted for an unlocked owner session, independent of the current One route. */
export function MailFollowupsSessionWatch({ session }: { session: TodoWriteParams }) {
  const { userId, vaultKey, vaultOwnerToken } = session;
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, snapshotVaultSessionEpoch);
  useEffect(() => {
    let disposed = false;
    let noWatches = false;
    let changeVersion = 0;
    let flight: AbortController | undefined;
    let sessionScope = new AbortController();
    type Announced = { taskId: string; reminderId: string; title: string };
    const notices = new Map<string | number, Announced[]>();
    // Reminders that come due one after another (several that came due while the vault was locked) are
    // one notice that grows, never a stack of notices.
    let burst: { toast: string | number; items: Announced[]; at: number } | undefined;
    const notify: ReminderNotice = (task, scope) => {
      const reminder = task.personalReminder;
      if (!reminder || disposed || scope.aborted || !isVaultSessionEpochCurrent(epoch)) return;
      const now = Date.now();
      const items: Announced[] = burst && now - burst.at < REMINDER_BURST_MS ? [...burst.items] : [];
      if (burst && items.length) {
        nativeFeedbackToast.dismiss(burst.toast);
        notices.delete(burst.toast);
      }
      if (!items.some((item) => item.taskId === task.id && item.reminderId === reminder.id))
        items.push({ taskId: task.id, reminderId: reminder.id, title: task.title });
      const many = items.length > 1;
      const toastId = nativeFeedbackToast.info(many ? "Task reminders" : "Task reminder", {
        description: many ? `${items.length} reminders: ${items.map((item) => item.title).join(", ")}` : task.title,
        action: { label: "Open Tasks", onClick: () => {
          if (!disposed && !scope.aborted && isVaultSessionEpochCurrent(epoch))
            requestInternalAppNavigation({ href: ROUTES.ONE_TASKS, source: "tap" });
        } },
        onDismiss: (notice) => { notices.delete(notice.id); if (burst?.toast === notice.id) burst = undefined; },
        onAutoClose: (notice) => { notices.delete(notice.id); if (burst?.toast === notice.id) burst = undefined; },
      });
      notices.set(toastId, items);
      burst = { toast: toastId, items, at: now };
    };
    async function dismissObsoleteNotices(scope: AbortSignal) {
      const visibleNotices = [...notices.entries()];
      if (!visibleNotices.length) return;
      const saved = await tasks.load({ userId, vaultKey, vaultOwnerToken }).catch(() => null);
      if (disposed || scope.aborted || !isVaultSessionEpochCurrent(epoch)) return;
      for (const [toastId, announced] of visibleNotices) {
        if (notices.get(toastId) !== announced) continue;
        if (announced.some((notice) => saved?.tasks.some((item) => item.id === notice.taskId && item.status === "pending" &&
          item.personalReminder?.id === notice.reminderId && item.personalReminder.state === "delivered"))) continue;
        nativeFeedbackToast.dismiss(toastId);
        notices.delete(toastId);
        if (burst?.toast === toastId) burst = undefined;
      }
    }
    let dueTimer: number | undefined;
    let lastPass = 0;
    // Wake for the next reminder when it is due, so it arrives on time and not up to a minute late.
    const wakeAt = (at: number) => {
      window.clearTimeout(dueTimer);
      dueTimer = window.setTimeout(wake, Math.min(Math.max(at - Date.now() + 250, 250), MAX_DUE_WAIT_MS));
    };
    function refresh(idleCheck = false) {
      if (disposed || flight || (noWatches && !idleCheck) || document.visibilityState === "hidden" || !isVaultSessionEpochCurrent(epoch)) return;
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
      sessionScope.abort();
      sessionScope = new AbortController();
      interrupt();
      for (const id of notices.keys()) nativeFeedbackToast.dismiss(id);
      notices.clear();
    }
    function wake() {
      changeVersion += 1;
      noWatches = false;
      refresh();
    }
    function onVisibility() {
      if (document.visibilityState === "hidden") retireSessionScope();
      else wake();
    }
    const stopTaskChanges = subscribeToPkmDomainChanges(({ userId: owner, domain }) => {
      if (owner === userId && (domain === TODO_LIST_PKM_DOMAIN || domain === "*")) {
        interrupt();
        void dismissObsoleteNotices(sessionScope.signal);
        wake();
      }
    });
    const unsubscribe = subscribeVaultSessionEpoch(retireSessionScope);
    // Every minute while there is something to watch. With nothing to watch the watch rests, but still looks
    // every few minutes, so a reminder set on another device reaches this one too.
    const timer = window.setInterval(() => refresh(noWatches && Date.now() - lastPass >= IDLE_RECHECK_MS), 60_000);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener(PRIVATE_MAIL_GRANTS_CHANGED, retireSessionScope);
    window.addEventListener("pageshow", wake);
    window.addEventListener("pagehide", retireSessionScope);
    refresh();
    return () => {
      disposed = true;
      retireSessionScope();
      unsubscribe();
      stopTaskChanges();
      window.clearInterval(timer);
      window.clearTimeout(dueTimer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener(PRIVATE_MAIL_GRANTS_CHANGED, retireSessionScope);
      window.removeEventListener("pageshow", wake);
      window.removeEventListener("pagehide", retireSessionScope);
    };
  }, [userId, vaultKey, vaultOwnerToken, epoch]);
  return null;
}
