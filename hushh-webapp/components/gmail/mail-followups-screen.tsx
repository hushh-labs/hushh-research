"use client";

import { useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from "react";
import { useUnlockedDisplay } from "@/lib/cache/use-sealed-display";
import { usePathname } from "next/navigation";
import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import mailStyles from "./mail-workspace.module.css";
import ui from "./mail-followup-dialog.module.css";
import { MailFollowupDocument } from "./mail-followup-document";
import { MailFollowupFacts } from "./mail-followup-facts";
import { MailThread } from "./mail-thread";
import reviewStyles from "./mail-review.module.css";
import { MailFollowupNextStep } from "./mail-followup-next-step";
import { MailWritingForm } from "./mail-draft-guidance";
import type { DraftWriting } from "@/lib/services/mail-followups-service";
import { whenLabel } from "./mail-brief-menu";
import { MailTrackDialog } from "./mail-track-dialog";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { normalizeStaticExportPathname } from "@/lib/navigation/routes";
import { dismissWithUndo } from "./mail-undo";
import type { PrivateMailAccount } from "@/lib/services/private-google-connections";
import { MailFollowupsBoard, type FollowupsBoard } from "./mail-followups-board";
import { checkMailFollowup, confirmArrivedMailFollowup, useSettledMailTasks } from "./mail-followups-session-watch";
import {
  type FollowupMailbox,
  type FollowupSend,
  type MailFollowup,
  followupSend,
  mailboxTasks,
} from "@/lib/mail/mail-followup-model";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";
import { keepDraftOnCard, recordSentOnCard, removeDraftFromCard, type MailCardTarget } from "@/lib/mail/mail-card-record";
import { MailComposer, type MailComposerRequest } from "./mail-composer";
import { usableSavedDraft } from "@/lib/mail/mail-draft-text";
import {
  TodoListPkmService as tasks,
  type TodoItem,
  type TodoWriteParams,
} from "@/lib/services/todo-list-pkm-service";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
} from "@/lib/vault/session-epoch";

import {
  MAIL_FOLLOWUP_TEMPLATE,
  PodScheduleError,
  PodScheduledTasksClient,
  type ScheduledTasksStatus,
} from "@/lib/services/pod-scheduled-tasks";
import { base64ToBytes } from "@/lib/vault/base64";
import { sendFailure } from "@/lib/mail/mail-followup-send-error";

export type FollowupAction = "evidence" | "explain" | "plan" | "draft";

/** The scheduled send in the owner's words, not the pod's state names. */
function sendLabel(schedule: Parameters<typeof followupSend>[0]): string {
  const send = followupSend(schedule);
  return !send ? "status unavailable"
    : send.kind === "sending" ? "Scheduled"
    : send.kind === "sent" ? "Sent"
    : send.kind === "stopped" ? "Stopped"
    : "Did not go through";
}

const ALREADY_ON_RECORD = "A follow-up is already on record for this. Its status is on the card.";

type BoardIntent = Pick<FollowupMailbox, "account" | "connection"> & (
  | { action: "track" }
  | { action: FollowupAction; key: string; source: string; revision?: number }
);

type FollowupScreenProps = {
  allMailAccounts?: readonly (PrivateMailAccount & { ownerName?: string })[];
  mail?: typeof MailFollowupsService;
  handoff?: { key: string; action: FollowupAction };
  /** The page the follow-ups are part of. */
  draw: (board: FollowupsBoard) => ReactNode;
  /** The follow-ups already in hand, until the saved ones were read. */
  known?: readonly TodoItem[];
  days?: ReadonlyMap<string, string>;
  session: TodoWriteParams;
  account: string;
  connection: string;
  verifiedAddress?: string;
  savedTasks?: ReturnType<typeof tasks.load>;
};

/** Revoking or replacing a grant closes any in-flight editor tied to the old inventory. */
export function MailFollowupsScreen(props: FollowupScreenProps) {
  const readable = props.allMailAccounts?.filter(row => row.status === "connected" && row.capabilities.read);
  if (readable && !readable.some(row => row.accountId === props.account && row.credentialId === props.connection))
    return <p role="alert">Choose a connected mailbox.</p>;
  const scope = JSON.stringify([props.session.userId, props.account, props.connection,
    readable?.map(row => [row.accountId, row.credentialId])]);
  return <MailboxFollowups key={scope} {...props} allMailAccounts={readable} />;
}

function MailboxFollowups({
  session,
  allMailAccounts,
  account: selectedAccount,
  connection: selectedConnection,
  verifiedAddress: selectedAddress,
  savedTasks,
  handoff,
  draw,
  known,
  days,
  mail = MailFollowupsService,
}: FollowupScreenProps) {
  const [intent, setIntent] = useState<BoardIntent>();
  const account = intent?.account ?? selectedAccount;
  const connection = intent?.connection ?? selectedConnection;
  const grant = allMailAccounts?.find(row => row.accountId === account && row.credentialId === connection);
  const verifiedAddress = allMailAccounts ? grant?.email ?? undefined : selectedAddress;
  const [view, setView] = useState<"board" | "evidence" | "plan" | "write">("board");
  const [trackOpen, setTrackOpen] = useState(false);
  const [request, setRequest] = useState<MailComposerRequest | null>(null);
  const [activeTask, setActiveTask] = useState<TodoItem>();
  const [downloaded, setDownloaded] = useState(false);
  const [notice, setNotice] = useState("");
  const [resolved, setBox] = useState<FollowupMailbox>();
  const box = resolved?.account === account && resolved.connection === connection ? resolved : undefined;
  const boardBoxes = allMailAccounts?.map(row => ({
    account: row.accountId, connection: row.credentialId, address: row.email ?? "",
  })) ?? (box ? [box] : verifiedAddress ? [{ account, connection, address: verifiedAddress }] : []);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  function readable(item?: Pick<FollowupMailbox, "account" | "connection">) {
    return mounted.current && isVaultSessionEpochCurrent(epoch) &&
      boardBoxes.some(row => row.account === item?.account && row.connection === item.connection);
  }
  const [items, setItems] = useState<TodoItem[]>([]);
  const [tasksReady, setTasksReady] = useState(false);
  // Private mail, so the last list is kept in memory only. Changing a row waits for the current one.
  const savedRows = useUnlockedDisplay(session.userId, `mail-followups:${allMailAccounts ? "all" : `${account}:${connection}`}`,
    tasksReady ? items : null);
  const rows = tasksReady ? items : known ?? savedRows ?? [];
  const scheduler = useMemo(
    () => new PodScheduledTasksClient(session.userId),
    [session.userId],
  );
  const [schedules, setSchedules] = useState<ScheduledTasksStatus>();
  const scheduled = schedules?.tasks.find(
    (task) => task.id === activeTask?.mailFollowup?.scheduleId,
  );
  const sends = useMemo(
    () =>
      new Map<string, FollowupSend>(
        (schedules?.tasks ?? []).flatMap((task) => {
          const send = followupSend(task);
          return send ? ([[task.id, send]] as const) : [];
        }),
      ),
    [schedules],
  );
  const planOpen = view === "plan";
  useEffect(() => {
    if (!box || (schedules && !planOpen)) return;
    const controller = new AbortController();
    scheduler
      .status(controller.signal)
      .then((status) => {
        if (!controller.signal.aborted) setSchedules(status);
      })
      .catch(() => {
        // Sending later is an extra: when it cannot be checked it is simply not offered.
        if (!controller.signal.aborted)
          setSchedules((known) => known ?? { available: false, code: null, templates: [], tasks: [], authorization_limit_at: null });
      });
    return () => controller.abort();
    // `schedules` only decides whether to ask again; it must not restart the read it receives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planOpen, box, scheduler]);
  // The board says where each approved send is. While one is waiting for its time or running, ask again.
  const hasScheduled = items.some(
    (row) => row.status === "pending" && row.mailFollowup?.scheduleId,
  );
  const sendActive = [...sends.values()].some((send) => send.kind === "sending");
  // "Sending in about 2 minutes" is only true while the send waits; the card says where it went after.
  useEffect(() => {
    if (!box || !tasksReady || view !== "board" || !hasScheduled) return;
    const controller = new AbortController();
    const read = () =>
      scheduler
        .status(controller.signal)
        .then((status) => {
          if (!controller.signal.aborted) setSchedules(status);
        })
        .catch(() => undefined);
    void read();
    const timer = sendActive ? setInterval(read, 8000) : undefined;
    return () => {
      controller.abort();
      if (timer) clearInterval(timer);
    };
  }, [box, tasksReady, view, hasScheduled, sendActive, scheduler]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const flight = useRef<AbortController | null>(null);
  useEffect(() => () => flight.current?.abort(), []);
  const { userId, vaultKey, vaultOwnerToken } = session;
  const epoch = snapshotVaultSessionEpoch();
  function cancel() {
    flight.current?.abort();
    setBusy(false);
    setError("");
  }
  // The mailbox is resolved once per mailbox. A Task write replaces `savedTasks` and must not
  // reset this screen or cancel the operation that caused it, so Tasks refresh in their own effect.
  useEffect(() => {
    const controller = new AbortController();
    setBox(undefined);
    setError("");
    Promise.resolve(
      verifiedAddress
        ? { account, connection, address: verifiedAddress }
        : mail.account(account, connection, controller.signal),
    )
      .then((mailbox) => {
        if (controller.signal.aborted || !isVaultSessionEpochCurrent(epoch)) return;
        if (mailbox.account !== account || mailbox.connection !== connection)
          throw new Error("Mailbox changed.");
        setBox(mailbox);
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setError("Follow-ups could not load for this connection.");
      });
    return () => controller.abort();
  }, [epoch, revision, account, connection, verifiedAddress, mail]);
  useEffect(() => {
    const controller = new AbortController();
    (savedTasks ?? tasks.load({ userId, vaultOwnerToken, vaultKey }))
      .then((saved) => {
        if (controller.signal.aborted || !isVaultSessionEpochCurrent(epoch)) return;
        setItems(saved.tasks);
        setTasksReady(true);
      })
      .catch(() => {
        // A supplied Tasks read has a single retry in the owning Mail session.
        if (!controller.signal.aborted && !savedTasks)
          setError("Follow-ups could not load for this connection.");
      });
    return () => controller.abort();
  }, [userId, vaultKey, vaultOwnerToken, epoch, revision, savedTasks]);

  async function run<T>(
    read: (signal: AbortSignal) => Promise<T>,
    accept: (value: T) => void,
  ) {
    cancel();
    const controller = new AbortController();
    flight.current = controller;
    setBusy(true);
    try {
      const value = await read(controller.signal);
      if (!controller.signal.aborted && isVaultSessionEpochCurrent(epoch))
        accept(value);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(
          cause instanceof Error
            ? cause.message
            : "Mail could not complete this request.",
        );
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  /** The email on screen, and the follow-up it belongs to. */
  const [shown, setShown] = useState<{ item: MailFollowup; source: string; explain?: boolean; reply?: TodoItem }>();
  function openEvidence(item: MailFollowup, { source = item.source, ...how }: Partial<NonNullable<typeof shown>> = {}) {
    if (
      !box ||
      item.account !== box.account ||
      item.connection !== box.connection
    )
      return;
    cancel();
    setShown({ item, source, ...how });
    setView("evidence");
  }
  // Retain only identity while the source mailbox resolves. Re-read the action and evidence
  // from the current snapshot before opening anything, including after a Tasks refresh.
  function chooseTask(item: MailFollowup | undefined, action: FollowupAction, revision?: number) {
    if (!item || !readable(item)) return;
    cancel();
    setIntent({ account: item.account, connection: item.connection, action,
      key: item.key, source: item.source, revision });
  }
  const openHandoff = useEffectEvent((request: NonNullable<FollowupScreenProps["handoff"]> | BoardIntent) => {
    if (!box || !readable(box)) return;
    if ("account" in request && (request.account !== box.account || request.connection !== box.connection)) return;
    if (request.action === "track") {
      setTrackOpen(true);
      return;
    }
    const card = mailboxTasks(items, [box], sends).find(({ item }) => item.key === request.key);
    if (!card || ("revision" in request && request.revision !== undefined && card.task.revision !== request.revision)) {
      setError("The selected task changed. Choose it again.");
      return;
    }
    const { item, task } = card;
    if (request.action === "evidence" || request.action === "explain") {
      const source = "source" in request ? request.source : item.source;
      if (![item.source, item.sent?.source, item.received?.source].includes(source)) {
        setError("The selected email changed. Choose it again.");
        return;
      }
      openEvidence(item, { source, explain: request.action === "explain", reply: source === item.received?.source ? task : undefined });
    } else if (request.action === "draft") startDraft(task);
    else plan(task);
  });
  const screenRef = useRef<HTMLDivElement>(null);
  const consumed = useRef(false);
  const applied = useRef<BoardIntent | undefined>(undefined);
  useEffect(() => {
    if (!box || !tasksReady) return;
    if (intent && intent !== applied.current) {
      applied.current = intent;
      openHandoff(intent);
    } else if (!intent && handoff && !consumed.current) {
      consumed.current = true;
      openHandoff(handoff);
    }
  }, [box, tasksReady, handoff, intent]);
  function plan(task: TodoItem) {
    cancel();
    setDownloaded(false);
    setActiveTask(task);
    setNotice("");
    const item = task.mailFollowup;
    if (task.status === "done" && item?.received && !item.received.filename) {
      openEvidence(item, { source: item.received.source, reply: task });
      return;
    }
    setView("plan");
  }
  async function check(task: TodoItem, signal: AbortSignal) {
    if (!box) throw new Error("Mailbox changed.");
    return checkMailFollowup(session, task, box, scheduler, signal, mail, true);
  }
  function changeReminder(task: TodoItem, dueAt?: string, announce?: string) {
    if (!box || task.mailFollowup?.account !== box.account ||
        task.mailFollowup.connection !== box.connection) return;
    void run(async (signal) => {
      const current = () => !signal.aborted && isVaultSessionEpochCurrent(epoch);
      const result = dueAt
        ? await tasks.setPersonalReminder(session, task, dueAt, current)
        : await tasks.cancelPersonalReminder(session, task, current);
      if (!result.success) throw new Error("The reminder could not be updated. Try again.");
      return tasks.load(session);
    }, (saved) => {
      setItems(saved.tasks);
      setActiveTask(saved.tasks.find((row) => row.id === task.id));
      if (announce) {
        setView("board");
        setNotice(announce);
      }
    });
  }
  // A failed write must not restore a stale snapshot over a concurrent reply.
  const boardWrites = useRef(new Set<string>());
  useEffect(() => {
    const now = Date.now();
    const until = Math.min(...items.flatMap(({ mailFollowup }) => {
      const due = Date.parse(mailFollowup?.snoozedUntil ?? "");
      return due > now ? [due] : [];
    }));
    if (!Number.isFinite(until)) return;
    const timer = setTimeout(() => setItems(rows => [...rows]), Math.min(until - now + 1, 2147483647));
    return () => clearTimeout(timer);
  }, [items]);

  type BoardChange = "Done" | "Dismiss" | "To Do" | "In Progress" | Date;
  /** Shows at once, saves behind it, and offers Undo. A save that fails puts the row back and says so. */
  function changeBoard(task: TodoItem, change: BoardChange) {
    const current = () => readable(task.mailFollowup);
    if (!current() || (!tasksReady && !known) || boardWrites.current.has(task.id)) return;
    boardWrites.current.add(task.id);
    setError("");
    setNotice("");
    // A change made from inside a dialog closes it: the row it was about has moved on.
    setActiveTask(undefined);
    setView("board");
    // One change is one revision, so the row on screen can be changed again even if the reload is lost.
    const revision = (task.revision ?? 0) + 1;
    const ahead: TodoItem = change === "Done" ? { ...task, revision, status: "done" }
      : change === "Dismiss" ? { ...task, revision, status: "deleted" }
      : { ...task, revision, status: "pending", mailFollowup: { ...task.mailFollowup!,
          ...(change instanceof Date ? { snoozedUntil: change.toISOString() }
            : { manualColumn: change, ...(task.status === "done" && { received: undefined }) }) } };
    // Only the row this change put there is replaced, never a newer one that arrived meanwhile.
    const put = (from: TodoItem, to: TodoItem) => setItems(rows => rows.map(row => row === from ? to : row));
    const save = async (write: () => ReturnType<typeof tasks.remove>) => {
      try {
        const result = await write();
        if (!result.success) throw new Error("Not saved.");
      } catch {
        throw new Error("This follow-up could not be updated. Try again.");
      }
      // Saved. A reload that fails leaves the same row on screen, so it is not a failure to report.
      const saved = await tasks.load(session).catch(() => undefined);
      if (saved && current()) setItems(saved.tasks);
    };
    let back = task;
    const said = change === "Done" ? "Marked done" : change === "Dismiss" ? "Dismissed"
      : change instanceof Date ? `Snoozed until ${whenLabel(change)}`
      : change === "To Do" ? "Moved to needs you" : "Moved to in progress";
    dismissWithUndo(`${said}: ${task.title}`, {
      hide: () => put(task, ahead),
      show: () => put(ahead, back),
      remove: () => save(() => change === "Done" ? tasks.setStatus({ ...session, task, status: "done", isCurrent: current })
        : change === "Dismiss" ? tasks.remove({ ...session, task, isCurrent: current })
        : change instanceof Date ? tasks.setPersonalReminder(session, task, change.toISOString(), current, true)
        : tasks.moveMail(session, task, change, current)).finally(() => boardWrites.current.delete(task.id)),
      restore: async () => {
        await save(() => tasks.restoreMail(session, task, current));
        back = { ...task, revision: revision + 1 };
      },
    });
  }
  /** Tasks tracked before watching became automatic start here, on the owner's say-so. */
  function watch(task: TodoItem) {
    void run(
      async (signal) => {
        const done = await check(task, signal);
        if (!done && !task.mailFollowup?.watching) {
          signal.throwIfAborted();
          const result = await tasks.updateMail(session, task, { watching: true });
          if (!result.success) throw new Error("Couldn’t start watching. Try again.");
        }
        return { done, saved: await tasks.load(session) };
      },
      ({ done, saved }) => {
        setItems(saved.tasks);
        setView("board");
        setNotice(done ? "The reply arrived." : "Watching for the reply.");
      },
    );
  }
  /** Plan a draft for later, or cancel the plan, without leaving the board. */
  function planDraft(task: TodoItem, draftPlan: MailFollowup["draftPlan"]) {
    void run(async signal => {
      const result = await tasks.updateMail(session, task, { draftPlan },
        () => !signal.aborted && isVaultSessionEpochCurrent(epoch));
      if (!result.success) throw new Error("Couldn’t save the draft plan. Try again.");
      return tasks.load(session);
    }, saved => {
      setItems(saved.tasks);
      setView("board");
      setNotice(draftPlan ? "Draft scheduled." : "Draft plan cancelled.");
    });
  }
  function download(filename: string, source: string) {
    if (!box) return;
    void run(
      (signal) => mail.document(box, source, filename, signal),
      ({ content }) => {
        const bytes = base64ToBytes(content);
        const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        setDownloaded(true);
      },
    );
  }
  /** The owner says the file that could not be read here is the right one: that completes the follow-up. */
  function confirmArrived(task: TodoItem) {
    if (!box) return;
    void run(
      async (signal) => {
        await confirmArrivedMailFollowup(session, task, box, scheduler, signal);
        return tasks.load(session);
      },
      (saved) => {
        setItems(saved.tasks);
        setActiveTask(saved.tasks.find((t) => t.id === task.id));
      },
    );
  }
  function markReviewed(task: TodoItem) {
    void run(
      async () => {
        const result = await tasks.updateMail(session, task, { reviewed: true });
        if (!result.success) throw new Error("Review could not be saved.");
        return tasks.load(session);
      },
      (saved) => {
        setItems(saved.tasks);
        setActiveTask(saved.tasks.find((t) => t.id === task.id));
      },
    );
  }
  useSettledMailTasks(session, (rows) => {
    setItems(rows);
    setActiveTask((previous) => previous && rows.find((row) => row.id === previous.id));
  });
  /**
   * Draft for a follow-up. A kept draft opens in the mail window as it was left. Otherwise One first asks
   * what to say, because the owner may have something to decide.
   */
  function startDraft(task: TodoItem, instruction?: string, sendTime?: string, writing?: DraftWriting) {
    const item = task.mailFollowup!;
    if (item.arrived || (item.received?.filename && !item.reviewed)) {
      plan(task);
      setError("Review the received document first.");
      return;
    }
    cancel();
    setNotice("");
    // An explicit choice asks for a new draft. Reopening or scheduling still honors a saved edit.
    const kept = writing?.note?.trim() && !sendTime ? undefined : usableSavedDraft(item.draft);
    if (instruction || sendTime || kept) return openMail(task, { instruction, sendTime, writing, kept });
    setActiveTask(task);
    setView("write");
  }
  /** The mail window for this follow-up: what to write, and where the draft and the send are kept. */
  function openMail(task: TodoItem, { instruction, sendTime, writing, kept }: {
    instruction?: string; sendTime?: string; writing?: DraftWriting; kept?: MailFollowup["draft"];
  }) {
    if (!box) return;
    const item = task.mailFollowup!;
    const source = item.received?.source ?? item.next?.source ?? item.source;
    const expectation = item.received
      ? item.received.filename ? "Prepare a reply after my review of the received document." : "Draft an acknowledgement of the received reply."
      : instruction ?? ((item.next?.waiting_on ?? item.waiting_on) === "owner" ? "Reply to this message: " : "Ask for this outstanding item: ") +
        (item.next?.title ?? item.fulfilment);
    const earlier = item.scheduleId ? sends.get(item.scheduleId)?.kind : undefined;
    const target: MailCardTarget = { source, expectation, task };
    setView("board");
    setActiveTask(undefined);
    setRequest({
      kind: "reply", box, source, subject: "", to: null, ask: { expectation, writing },
      // The row it was started from, wherever it is by then: a saved draft can move it.
      opener: () => screenRef.current?.querySelector<HTMLElement>(`[data-task="${CSS.escape(task.id)}"] button`),
      // A follow-up that is settled has nothing left to keep or record.
      ...(task.status === "pending" && !item.received ? { card: {
        draft: kept,
        note: earlier === "failed" ? "The last send did not go through. Check your Sent mail before sending again." : undefined,
        blocked: !item.scheduleId || earlier === "failed" || earlier === "stopped" ? undefined
          : earlier === "sent" ? "A follow-up was already sent for this."
          : schedules ? "A follow-up is already scheduled for this." : "We could not check the follow-up already scheduled for this. Try again in a moment.",
        canWait: item.waiting_on === "owner",
        check: async (signal) => {
          const arrived = await check(task, signal);
          if (arrived) setItems((await tasks.load(session)).tasks);
          return arrived;
        },
        keep: async (draft, signal) => setItems((await keepDraftOnCard(session, box, target, draft, signal, mail)).saved.tasks),
        remove: kept && (async () => setItems((await removeDraftFromCard(session, box, target, item.draft!)).tasks)),
        sent: async (draft, sent) => {
          // An earlier send still waiting for review must never go out behind this one.
          try {
            const row = item.scheduleId && (await scheduler.status()).tasks.find(({ id }) => id === item.scheduleId);
            if (row && (row.state === "needs_review" || row.state === "paused")) await scheduler.control(row, "cancel");
          } catch { /* The reply is already out; a stale review is cleaned up next time it is opened. */ }
          const saved = await recordSentOnCard(session, box, target, draft, sent, mail);
          if (saved) setItems(saved.tasks);
          return Boolean(saved);
        },
        schedule: canSend ? { at: sendTime, files: schedules?.mail_send_later_files, send: (draft, when, signal) => scheduleSend(box, task, draft, when, signal) } : false,
      } } : {}),
    });
  }
  /** Any email in an open conversation can be answered. It opens empty, over the conversation. */
  const reply = (source: string) => { if (box) setRequest({ kind: "reply", box, source, subject: "", to: null }); };
  async function scheduleSend(mailbox: FollowupMailbox, task: TodoItem, draft: NonNullable<MailFollowup["draft"]>, when: Date, signal: AbortSignal) {
    const current = (await tasks.load(session)).tasks.find((row) => row.id === task.id);
    signal.throwIfAborted();
    const [now, then] = [current?.mailFollowup, task.mailFollowup];
    if (!current || current.status !== "pending" || now?.received || now?.next?.source !== then?.next?.source || now?.scheduleId !== then?.scheduleId)
      throw new Error("The task changed. Reopen Follow-ups.");
    const outcome = await approveSend(mailbox, current, draft, Math.floor(when.getTime() / 1000), signal);
    setItems((await tasks.load(session)).tasks);
    return outcome === "on-record" ? ALREADY_ON_RECORD : "Follow-up scheduled.";
  }
  /**
   * Hand the approved draft to the one-time scheduled send and link it to the follow-up. A send that did
   * not go through is stopped first, so this approval replaces it. A send already on record for the same
   * promise is linked, never doubled, so the card shows where it is.
   */
  async function approveSend(
    mailbox: FollowupMailbox,
    task: TodoItem,
    reviewed: NonNullable<MailFollowup["draft"]>,
    due: number,
    signal: AbortSignal,
  ): Promise<"scheduled" | "on-record"> {
    const item = task.mailFollowup!;
    const link = async (scheduleId: string) => {
      const result = await tasks.updateMail(session, task, { scheduleId, watching: true });
      if (!result.success) throw new Error("Schedule accepted. Check Scheduled Tasks before retrying.");
      await scheduler.status(signal).then(setSchedules, () => undefined);
    };
    try {
      const earlier = item.scheduleId
        ? (await scheduler.status(signal)).tasks.find((row) => row.id === item.scheduleId)
        : undefined;
      if (earlier && (earlier.state === "needs_review" || earlier.state === "paused"))
        await scheduler.control(earlier, "cancel", signal);
      await link((await scheduler.sendMailFollowup(mailbox, item, reviewed, due, signal)).id);
      return "scheduled";
    } catch (cause) {
      if (!(cause instanceof PodScheduleError)) throw new Error(sendFailure(cause));
      if (cause.code === "SCHEDULE_REQUEST_CONFLICT" && cause.scheduleId) {
        await link(cause.scheduleId);
        return "on-record";
      }
      throw new Error(sendFailure(cause, cause.code));
    }
  }
  // The app's own Back closes a detail before it leaves the Overview.
  const pathname = usePathname();
  useBackLayer(normalizeStaticExportPathname(pathname), view === "board" ? 0 : 1, () => {
    cancel();
    setView("board");
    return true;
  });

  const retry = box && tasksReady ? undefined : () => { setTasksReady(false); setRevision((n) => n + 1); };
  const statusText = !(box && tasksReady) ? "Loading follow-ups…" : "Working…";
  const canSend = schedules ? schedules.available && schedules.templates.includes(MAIL_FOLLOWUP_TEMPLATE) : undefined;
  const shownTask = shown && items.find(({ mailFollowup: row }) =>
    row?.key === shown.item.key && row.account === shown.item.account && row.connection === shown.item.connection);
  const focus = activeTask;
  const focusItem = focus?.mailFollowup;
  const answering = Boolean(focusItem && (focusItem.received || (focusItem.next?.waiting_on ?? focusItem.waiting_on) === "owner"));
  const details = (
    <>
      {error && (
        <p role="alert" className={ui.error}>
          {error}{" "}
          {retry && <button type="button" className={ui.link} onClick={retry}>Try again</button>}
        </p>
      )}
      {view === "write" && focus && focusItem && box ? (
        <MailWritingForm
          key={focus.id}
          mailbox={box}
          source={focusItem.received?.source ?? focusItem.next?.source ?? focusItem.source}
          title={focusItem.next?.title ?? focus.title}
          summary={focusItem.reason ?? focusItem.fulfilment}
          from={box.address}
          to={focusItem.participant}
          directions={mail.directions}
          purpose={answering ? "reply" : "follow_up"}
          submitLabel={answering ? "Draft reply" : "Draft follow-up"}
          onWrite={(writing) => openMail(focus, { writing })}
        />
      ) : (busy || (!error && !rows.length && !(box && (tasksReady || savedTasks)))) && view !== "plan" ? (
        <p role="status" className={ui.progress}>{statusText}</p>
      ) : null}
      {box && focus && focusItem && view === "plan" && (
        focus.status === "done" ? (
          focusItem.received?.filename ? (
            <MailFollowupDocument
              title={focus.title}
              item={focusItem}
              address={box.address}
              busy={busy}
              opened={downloaded}
              onOpen={() => download(focusItem.received!.filename!, focusItem.received!.source)}
              onReviewed={() => markReviewed(focus)}
              onDraft={() => startDraft(focus)}
              onEmail={() => openEvidence(focusItem, { source: focusItem.received!.source, reply: focus })}
            />
          ) : null
        ) : focusItem.arrived ? (
          <MailFollowupDocument
            title={focus.title}
            item={focusItem}
            address={box.address}
            busy={busy}
            opened={downloaded}
            onOpen={() => download(focusItem.arrived!.filename, focusItem.arrived!.source)}
            onReviewed={() => confirmArrived(focus)}
            onDraft={() => startDraft(focus)}
            onEmail={() => openEvidence(focusItem, { source: focusItem.arrived!.source, reply: focus })}
          />
        ) : (
          <MailFollowupNextStep
            key={focus.id}
            directions={mail.directions}
            task={focus}
            item={focusItem}
            address={box.address}
            busy={busy}
            canSend={canSend}
            scheduled={focusItem.scheduleId
              ? { state: sendLabel(scheduled), sent: Boolean(scheduled?.last_run?.sent_source) }
              : focusItem.sent ? { state: "Sent", sent: Boolean(focusItem.sent.source) } : undefined}
            onViewSent={() => {
              const sent = focusItem.scheduleId ? scheduled?.last_run?.sent_source : focusItem.sent?.source;
              if (sent) openEvidence(focusItem, { source: sent });
            }}
            watching={Boolean(focusItem.watching)}
            onWatch={() => watch(focus)}
            onRemind={(dueAt) => changeReminder(focus, dueAt, "Reminder set.")}
            onCancelReminder={() => changeReminder(focus)}
            onPlanDraft={(plan) => planDraft(focus, plan)}
            onCancelDraftPlan={() => planDraft(focus, undefined)}
            onDraftNow={(instruction, writing) => startDraft(focus, instruction, undefined, writing)}
            onReviewSend={(when, instruction, writing) => startDraft(focus, instruction, when, writing)}
            onMarkDone={() => changeBoard(focus, "Done")}
            onDismiss={() => changeBoard(focus, "Dismiss")}
          />
        )
      )}
      {view === "evidence" && shown?.explain && (
        <article className={ui.why}>
          <p>{shown.item.reason || shown.item.fulfilment}</p>
          <blockquote className={ui.quote}>{shown.item.quote}</blockquote>
          <div className={ui.footer}>
            <button type="button" className={ui.cta} onClick={() => openEvidence(shown.item)}>View email</button>
          </div>
        </article>
      )}
      {view === "evidence" && shown && !shown.explain && box && (
        <>
          <MailThread box={box} source={shown.source} marked={shown.item.source} mail={mail} onReply={reply} />
          {shownTask?.status === "pending" && (
            <div>
              <MailFollowupFacts item={shown.item} reminder={shownTask.personalReminder} />
              <button type="button" className={ui.link} disabled={busy} onClick={() => changeBoard(shownTask, "Dismiss")}>Stop tracking</button>
            </div>
          )}
        </>
      )}
    </>
  );
  return (
    <div ref={screenRef}>
      <MailFollowupsBoard
        tasks={rows}
        mailboxes={boardBoxes}
        ready={tasksReady && boardBoxes.length > 0}
        days={days}
        draw={draw}
        note={view === "board" ? <>{notice ? <p role="status">{notice}</p> : null}{details}</> : null}
        onTrack={(chosen = boardBoxes[0]) => {
          if (!chosen || !readable(chosen)) return;
          cancel();
          setIntent({ account: chosen.account, connection: chosen.connection, action: "track" });
        }}
        onEvidence={(item, explain) => chooseTask(item, explain ? "explain" : "evidence")}
        onAction={task => chooseTask(task.mailFollowup, "plan", task.revision)}
        onDraft={task => chooseTask(task.mailFollowup, "draft", task.revision)}
        onMarkDone={task => changeBoard(task, "Done")}
        onMove={changeBoard}
        onSnooze={changeBoard}
        onDismiss={task => changeBoard(task, "Dismiss")}
        sends={sends}
      />
      {box && (
        <MailTrackDialog
          key={JSON.stringify([box.account, box.connection])}
          open={trackOpen}
          onClose={() => setTrackOpen(false)}
          mail={mail}
          box={box}
          session={session}
          existing={items.filter(row => row.mailFollowup?.account === box.account && row.mailFollowup.connection === box.connection)}
          onTracked={(saved) => setItems(saved.tasks)}
          onReply={reply}
        />
      )}
      {view === "board" ? null : (
        <AdaptiveDetailSurface open onOpenChange={(open) => {
          if (!open) { cancel(); setView("board"); }
        }} title={view === "plan" ? (activeTask?.status === "done" || activeTask?.mailFollowup?.arrived ? "Review document" : "Next step") : view === "write" ? (answering ? "Draft reply" : "Draft follow-up") : shown?.explain ? "Why am I seeing this?" : "Conversation"}
          mobilePresentation="sheet" desktopMaxWidthClassName="sm:!max-w-[560px]"
          surfaceClassName={`${mailStyles.typography} ${mailStyles.portal} ${reviewStyles.surface}`} bodyClassName={ui.body}
          footer={view === "evidence" && shown?.reply && (
            <button type="button" className={`${ui.cta} w-full`} disabled={busy} onClick={() => startDraft(shown.reply!)}>Draft reply</button>
          )}>
          {details}
        </AdaptiveDetailSurface>
      )}
      <MailComposer request={request} boxes={boardBoxes} onClose={() => setRequest(null)} />
    </div>
  );
}
