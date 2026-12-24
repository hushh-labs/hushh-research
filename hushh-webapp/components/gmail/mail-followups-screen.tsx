"use client";

import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import mailStyles from "./mail-workspace.module.css";
import styles from "./mail-brief.module.css";
import ui from "./mail-followup-dialog.module.css";
import { MailFollowupDocument } from "./mail-followup-document";
import { MailConversation } from "./mail-conversation";
import reviewStyles from "./mail-review.module.css";
import { MailFollowupNextStep } from "./mail-followup-next-step";
import { MailWritingForm } from "./mail-draft-guidance";
import type { DraftWriting } from "@/lib/services/mail-followups-service";
import { MailDraftRecipients } from "./mail-draft-recipients";
import { MailDraftWait } from "./mail-draft-wait";
import { MailDraftAttachments } from "./mail-draft-attachments";
import { MailSmartReplies } from "./mail-smart-replies";
import { MailTrackDialog } from "./mail-track-dialog";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { normalizeStaticExportPathname } from "@/lib/navigation/routes";
import { CacheService } from "@/lib/services/cache-service";
import { MailHero } from "./mail-hero";
import type { PrivateMailAccount } from "@/lib/services/private-google-connections";
import { MailFollowupsBoard } from "./mail-followups-board";
import { checkMailFollowup, confirmArrivedMailFollowup, useSettledMailTasks } from "./mail-followups-session-watch";
import {
  type FollowupMailbox,
  type FollowupSend,
  type MailAttachment,
  type MailFollowup,
  followupSend,
  mailboxTasks,
} from "@/lib/mail/mail-followup-model";
import { MailFollowupsService, SendRefused, SendUnconfirmed, type DraftNotes, type DraftObligation, type DraftProgress, type KnownPromise } from "@/lib/services/mail-followups-service";
import { usableSavedDraft } from "@/lib/mail/mail-draft-text";
import { forgetAttempt, recallAttempt, rememberAttempt } from "@/lib/mail/mail-send-attempts";
import { replyReviewHash, chosenFiles, sentFiles } from "@/lib/mail/mail-attachments";
import {
  TodoListPkmService as tasks,
  type TodoItem,
  type TodoWriteParams,
} from "@/lib/services/todo-list-pkm-service";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";

import {
  MAIL_FOLLOWUP_TEMPLATE,
  PodScheduleError,
  PodScheduledTasksClient,
  type ScheduledTasksStatus,
} from "@/lib/services/pod-scheduled-tasks";
import { sendFailure } from "@/lib/mail/mail-followup-send-error";

export type FollowupAction = "evidence" | "explain" | "plan" | "draft";

type Evidence = Awaited<ReturnType<typeof MailFollowupsService.conversation>>;

/** A draft the Overview asked for on one email. It becomes a Task only when the owner saves it. */
export type MailDraftRequest = {
  writing?: DraftWriting;
  id: string;
  sourceId: string;
  title: string;
  expectation: string;
  /** What One already worked out about this email, so the reply is written from it. */
  obligations?: DraftObligation[];
  /** The card's own verified finding, so the follow-up can be recorded without asking a model. */
  known?: KnownPromise;
};

/** The one open Task already tracking this exact email, so a draft is attached to it and nothing is created twice. */
function trackedFor(rows: readonly TodoItem[], box: FollowupMailbox, source: string, quote?: string) {
  return rows.find(
    (row) =>
      row.status === "pending" &&
      row.mailFollowup &&
      ((row.mailFollowup.source === source && (!quote || row.mailFollowup.quote === quote)) ||
        (row.mailFollowup.next?.source === source && (!quote || row.mailFollowup.next.quote === quote))) &&
      row.mailFollowup.connection === box.connection &&
      row.mailFollowup.account === box.account,
  );
}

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

const EDIT_PREFIX = "mail_followup_draft_edit:";
subscribeVaultSessionEpoch(() => CacheService.getInstance().invalidatePattern(EDIT_PREFIX));

type BoardIntent = Pick<FollowupMailbox, "account" | "connection"> & (
  | { action: "track" }
  | { action: FollowupAction; key: string; source: string; revision?: number }
);

type FollowupScreenProps = {
  allMailAccounts?: readonly (PrivateMailAccount & { ownerName?: string })[];
  mail?: typeof MailFollowupsService;
  handoff?: { key: string; action: FollowupAction };
  /** One draft the Overview asked for; it is consumed once. */
  draftRequest?: MailDraftRequest;
  /** Called once the draft is stored or sent, with the one line saying which, for the surface that opened this. */
  onDraftSaved?: (message: string) => void;
  onDraftSavingChange?: (saving: boolean) => void;
  /** Open attention items currently waiting in Overview, shown when Follow-ups has 0 tracked conversations. */
  overviewAttentionCount?: number;
  /** Opens the Overview tab to review or track open attention items. */
  onOpenOverview?: () => void;
  session: TodoWriteParams;
  account: string;
  connection: string;
  verifiedAddress?: string;
  /** The owner's own name from their One account, used to sign replies. Never taken from mail. */
  ownerName?: string;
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
  ownerName: selectedName,
  savedTasks,
  handoff,
  draftRequest,
  onDraftSaved,
  onDraftSavingChange,
  overviewAttentionCount = 0,
  onOpenOverview,
  mail = MailFollowupsService,
}: FollowupScreenProps) {
  const [intent, setIntent] = useState<BoardIntent>();
  const account = intent?.account ?? selectedAccount;
  const connection = intent?.connection ?? selectedConnection;
  const grant = allMailAccounts?.find(row => row.accountId === account && row.credentialId === connection);
  const verifiedAddress = allMailAccounts ? grant?.email ?? undefined : selectedAddress;
  const ownerName = allMailAccounts ? grant?.ownerName : selectedName;
  const [view, setView] = useState<"board" | "evidence" | "plan" | "draft">("board");
  const [trackOpen, setTrackOpen] = useState(false);
  const [pendingDraft, setPendingDraft] = useState<Omit<MailDraftRequest, "id">>();
  const [activeTask, setActiveTask] = useState<TodoItem>();
  const [downloaded, setDownloaded] = useState(false);
  const [draft, setDraft] = useState<MailFollowup["draft"]>();
  // Files still on their way to the pod: nothing is sent or saved until they have arrived.
  const [attaching, setAttaching] = useState(false);
  const onScreen = useRef<string[]>([]);
  // What the writer asks the owner beside the draft. It belongs to this screen, never to a stored draft.
  // The message as the writer produced it, so a suggestion never silently replaces the owner's edits.
  const generatedBody = useRef("");
  const [draftNotes, setDraftNotes] = useState<DraftNotes>({ missing: [], replyAllCc: [], suggestions: [] });
  // What the pod really reports while a draft is written (stage and words so far), and whether the
  // mailbox check that runs beside the writer is still out. Both only inform the wait.
  const [draftProgress, setDraftProgress] = useState<DraftProgress>();
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState("");
  const [resolved, setBox] = useState<FollowupMailbox>();
  const box = resolved?.account === account && resolved.connection === connection ? resolved : undefined;
  const boardBoxes = allMailAccounts?.map(row => ({
    account: row.accountId, connection: row.credentialId, address: row.email ?? "",
  })) ?? (box ? [box] : []);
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
  const [evidence, setEvidence] = useState<Evidence>();
  const scheduler = useMemo(
    () => new PodScheduledTasksClient(session.userId),
    [session.userId],
  );
  const [schedules, setSchedules] = useState<ScheduledTasksStatus>();
  const [scheduleMode, setScheduleMode] = useState(false);
  const [sendAt, setSendAt] = useState("");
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
  const hasDraft = Boolean(draft);
  useEffect(() => {
    // Beside an Overview draft, sending is asked about only once there is a draft to send, so opening
    // it never waits on the scheduler.
    if (!box || (onDraftSaved && !hasDraft) || (schedules && !planOpen)) return;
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
  }, [planOpen, box, scheduler, onDraftSaved, hasDraft]);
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
  const [sendingNow, setSendingNow] = useState(false);
  // One send at a time, whatever is clicked, refreshed or switched meanwhile.
  const sendLock = useRef(false);
  // The owner chose to wait for an answer: the card stays open instead of going to Done.
  const [keepOpen, setKeepOpen] = useState(false);
  // A reply Gmail confirmed whose card could not be updated yet. It is never sent again.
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
        if (!controller.signal.aborted)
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
  const [explanation, setExplanation] = useState<MailFollowup>();
  const [replyTask, setReplyTask] = useState<TodoItem>();
  const [sourceItem, setSourceItem] = useState<MailFollowup>();
  function openEvidence(item: MailFollowup, explain = false, reply?: TodoItem) {
    if (
      !box ||
      item.account !== box.account ||
      item.connection !== box.connection
    )
      return;
    cancel();
    setReplyTask(reply);
    setSourceItem(item);
    setExplanation(explain ? item : undefined);
    setView("evidence");
    setEvidence(undefined);
    if (!explain) void run(async (signal): Promise<Evidence> => {
      if (mail.conversation) return mail.conversation(box, item.source, signal);
      // Single-message adapters can only prove the selected email.
      const selected = await mail.open(box, item.source, signal);
      return { truncated: true, items: [{ ...selected, source: item.source }] };
    }, setEvidence);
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
      if (source !== item.source && source !== item.sent?.source) {
        setError("The selected email changed. Choose it again.");
        return;
      }
      openEvidence({ ...item, source }, request.action === "explain");
    } else if (request.action === "draft") startDraft(task);
    else plan(task);
  });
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
    setScheduleMode(false);
    setSendAt("");
    setDownloaded(false);
    setActiveTask(task);
    setNotice("");
    setDraft(task.mailFollowup?.draft);
    const item = task.mailFollowup;
    if (task.status === "done" && item?.received && !item.received.filename) {
      openEvidence({ ...item, source: item.received.source }, false, task);
      return;
    }
    setView("plan");
  }
  async function check(task: TodoItem, signal: AbortSignal) {
    if (!box) throw new Error("Mailbox changed.");
    return checkMailFollowup(session, task, box, scheduler, signal, mail);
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

  async function changeBoard(task: TodoItem, target: "Done" | "Dismiss" | "To Do" | "In Progress" | "Snooze") {
    const current = () => readable(task.mailFollowup);
    if (!current() || boardWrites.current.has(task.id)) return;
    boardWrites.current.add(task.id);
    setError("");
    setNotice("");
    let committed = false;
    try {
      const result = target === "Done" ? await tasks.setStatus({ ...session, task, status: "done", isCurrent: current })
        : target === "Dismiss" ? await tasks.remove({ ...session, task, isCurrent: current })
        : target === "Snooze" ? await tasks.setPersonalReminder(
          session, task, new Date(Date.now() + 3600000).toISOString(), current, true,
        )
        : await tasks.moveMail(session, task, target, current);
      if (!result.success) throw new Error("This follow-up could not be updated. Try again.");
      committed = true;
      const saved = await tasks.load(session);
      if (!current()) return;
      setItems(saved.tasks);
      if (activeTask?.id === task.id) {
        setActiveTask(undefined);
        setView("board");
      }
      setNotice(target === "Done" ? "Marked done." : target === "Dismiss" ? "Follow-up dismissed."
        : target === "Snooze" ? "Snoozed for one hour." : `Moved to ${target}.`);
    } catch {
      if (current()) setError(committed ? "Saved. Reopen Follow-ups to see the change."
        : "This follow-up could not be updated. Try again.");
    } finally {
      boardWrites.current.delete(task.id);
    }
  }
  const markDone = (task: TodoItem) => changeBoard(task, "Done");
  const dismissFollowup = (task: TodoItem) => changeBoard(task, "Dismiss");
  async function removeDone(task: TodoItem) {
    const current = () => readable(task.mailFollowup);
    if (task.status !== "done" || !current()) return;
    const result = await tasks.remove({ ...session, task, isCurrent: current });
    if (!result.success) throw new Error("The conversation could not be removed.");
    const saved = await tasks.load(session);
    if (!current()) return;
    setItems(saved.tasks);
    setActiveTask((previous) => (previous?.id === task.id ? undefined : previous));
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
        const bytes = Uint8Array.from(atob(content), (c) => c.charCodeAt(0));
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
  function editKey(task: TodoItem, to: string) {
    return EDIT_PREFIX + JSON.stringify([epoch, userId, account, connection, task.id, task.revision, to]);
  }

  function editDraft(next: NonNullable<MailFollowup["draft"]>) {
    if (sendLock.current || !isVaultSessionEpochCurrent(epoch)) return;
    // A draft with no Task yet is held only in this view; it is stored once it is saved.
    if (activeTask) CacheService.getInstance().set(editKey(activeTask, next.to), { subject: next.subject, body: next.body });
    setDraft(next);
  }

  /**
   * A saved draft is shown exactly as it was left, edits included, and never rewritten behind the
   * owner's back. When it was written on an earlier day it says so, and offers a fresh one.
   */
  function writeNewDraft() {
    if (!box || !draft) return;
    const item = activeTask?.mailFollowup;
    const source = item?.received?.source ?? item?.next?.source ?? item?.source ?? pendingDraft?.sourceId;
    const expectation =
      pendingDraft?.expectation ??
      (item ? ((item.next?.waiting_on ?? item.waiting_on) === "owner" ? "Reply to this message: " : "Ask for this outstanding item: ") + (item.next?.title ?? item.fulfilment) : undefined);
    if (!source || !expectation) return;
    void run(
      (signal) => mail.draft(box, source, expectation, signal, { obligations: draftRequest?.obligations, onNotes: setDraftNotes, signer: ownerName, fresh: true, writing: draftRequest?.writing }),
      (fresh) => {
        generatedBody.current = fresh.body;
        // The owner's files stay on the reply: a new text is never a reason to lose an attachment.
        editDraft({ ...fresh, draftedAt: new Date().toISOString(), ...(draft?.attachments?.length ? { attachments: draft.attachments } : {}) });
      },
    );
  }
  const lastPrepare = useRef<{ task: TodoItem; instruction?: string; writing?: DraftWriting }>(undefined);
  const [asking, setAsking] = useState(false);
  /**
   * Open the draft dialog at once; the draft fills in while the mailbox answers. When the owner
   * must decide something, One asks for that one line first rather than inventing the answer.
   */
  function startDraft(task: TodoItem, instruction?: string, sendTime?: string, writing?: DraftWriting) {
    cancel();
    setActiveTask(task);
    setNotice("");
    setDraftNotes({ missing: [], replyAllCc: [], suggestions: [] });
    setScheduleMode(Boolean(sendTime));
    setSendAt(sendTime ?? "");
    // An explicit choice asks for a new draft. Reopening or scheduling still honors a saved edit.
    const saved = writing?.note?.trim() && !sendTime ? undefined : usableSavedDraft(task.mailFollowup?.draft);
    setDraft(saved);
    setView("draft");
    const item = task.mailFollowup!;
    const decides = !instruction && !sendTime && !saved && !item.arrived &&
      !(item.received?.filename && !item.reviewed);
    setAsking(decides);
    if (!decides) prepare(task, instruction, writing, saved);
  }
  function prepare(task: TodoItem, instruction?: string, writing?: DraftWriting, kept?: MailFollowup["draft"]) {
    const item = task.mailFollowup!;
    if (!box) return;
    setAsking(false);
    lastPrepare.current = { task, instruction, writing };
    setDraftProgress(undefined);
    void run(
      async (signal) => {
        const next = item.received;
        const mustReview = Boolean(item.arrived || (next?.filename && !item.reviewed));
        // The writer starts at once instead of after the mailbox check, so the owner waits for the
        // slower of the two, not both. It only prepares text and saves nothing; when the check finds
        // the reply already arrived, the draft is cancelled and thrown away.
        const writer = new AbortController();
        const stop = () => writer.abort();
        signal.addEventListener("abort", stop, { once: true });
        const drafting =
          mustReview || kept
            ? null
            : mail.draft(
                box,
                next?.source ?? item.next?.source ?? item.source,
                next?.filename
                  ? "Prepare a reply after my review of the received document."
                  : next ? "Draft an acknowledgement of the received reply."
                  : instruction ??
                    ((item.next?.waiting_on ?? item.waiting_on) === "owner" ? "Reply to this message: " : "Ask for this outstanding item: ") +
                      (item.next?.title ?? item.fulfilment),
                writer.signal,
                {
                  writing,
                  onNotes: (notes) => { if (!writer.signal.aborted) setDraftNotes(notes); },
                  signer: ownerName,
                  onProgress: (progress) => { if (!signal.aborted) setDraftProgress(progress); },
                },
              );
        // A cancelled or failed writer is reported only if its answer is the one being waited for.
        drafting?.catch(() => undefined);
        setChecking(true);
        try {
          const arrived = await check(task, signal);
          signal.throwIfAborted();
          setChecking(false);
          if (arrived) {
            writer.abort();
            setDraftNotes({ missing: [], replyAllCc: [], suggestions: [] });
            return { saved: await tasks.load(session) };
          }
          if (mustReview) throw new Error("Review the received document first.");
          // Keep Back and Close wired to the writer even after a fast mailbox check.
          return { draft: kept ?? (await drafting!) };
        } catch (error) {
          writer.abort();
          if (!signal.aborted) setChecking(false);
          throw error;
        } finally {
          signal.removeEventListener("abort", stop);
        }
      },
      (result) => {
        if (result.saved) {
          setItems(result.saved.tasks);
          setView("board");
          setNotice("The requested reply arrived.");
        } else {
          const edits = writing ? undefined : CacheService.getInstance().peek<Pick<NonNullable<MailFollowup["draft"]>, "subject" | "body">>(
            editKey(task, result.draft.to),
          )?.data;
          generatedBody.current = result.draft.body;
          setDraft({ ...result.draft, draftedAt: new Date().toISOString(), ...edits });
          setView("draft");
        }
      },
    );
  }
  /**
   * Keep the reviewed draft on the follow-up for this email. Saving is the confirmation: an open Task
   * for this exact email takes the draft, otherwise one is created from the promise One already
   * worked out. Returns that Task as it is stored now, so its revision is the live one.
   */
  async function persistDraft(mailbox: FollowupMailbox, reviewed: NonNullable<MailFollowup["draft"]>, signal: AbortSignal) {
    let task = activeTask;
    if (!task && pendingDraft) {
      const known = trackedFor(items, mailbox, pendingDraft.sourceId, pendingDraft.known?.quote);
      if (known) task = (await tasks.load(session)).tasks.find((row) => row.id === known.id && row.status === "pending");
      signal.throwIfAborted();
    }
    if (!task && pendingDraft) {
      const ahead = trackAhead.current;
      const usable = ahead && !ahead.controller.signal.aborted && ahead.key.endsWith(`\u0000${pendingDraft.sourceId}\u0000${pendingDraft.expectation}`);
      const found = await (usable
        ? ahead.promise
        : mail.track(
            mailbox,
            pendingDraft.sourceId,
            pendingDraft.expectation,
            signal,
            items.flatMap((row) =>
              row.mailFollowup?.source === pendingDraft.sourceId && row.mailFollowup.connection === mailbox.connection
                ? [row.mailFollowup.quote]
                : [],
            ),
            pendingDraft.known,
          ));
      signal.throwIfAborted();
      if (found.account !== mailbox.account || found.connection !== mailbox.connection || found.source !== pendingDraft.sourceId)
        throw new Error("The mailbox changed. Open the email again.");
      const tracked = await tasks.trackMail(session, { ...found, draft: reviewed });
      if (!tracked.success) throw new Error("The shared task could not be saved.");
      signal.throwIfAborted();
      const saved = await tasks.load(session);
      task = saved.tasks.find(({ mailFollowup: link }) => link?.key === found.key &&
        link.account === mailbox.account && link.connection === mailbox.connection && link.source === found.source);
      const stored = task?.mailFollowup?.draft;
      if (task && stored && stored.to === reviewed.to && stored.subject === reviewed.subject && stored.body === reviewed.body)
        return { task, saved };
    }
    if (!task) throw new Error("Your draft could not be saved.");
    const result = await tasks.updateMail(session, task, { draft: reviewed });
    if (!result.success) throw new Error("Your draft could not be saved.");
    const saved = await tasks.load(session);
    const stored = saved.tasks.find((row) => row.id === task.id);
    if (!stored) throw new Error("Your draft could not be saved.");
    return { task: stored, saved };
  }
  /** Back to the board with what was stored, and one line saying what happened. */
  function settled(saved: Awaited<ReturnType<typeof tasks.load>> | null, reviewed: NonNullable<MailFollowup["draft"]>, message: string) {
    if (saved) setItems(saved.tasks);
    setPendingDraft(undefined);
    setView("board");
    if (activeTask) CacheService.getInstance().invalidate(editKey(activeTask, reviewed.to));
    setNotice(message);
    onDraftSaved?.(message);
  }
  /**
   * Put a confirmed send on the card: the owner's reply settles what they owed (straight to Done), a
   * follow-up asking someone waits for them, and a reply the owner chose to wait on stays open.
   * Only called once Gmail has confirmed the email. The saved draft goes with it.
   */
  async function recordSent(
    mailbox: FollowupMailbox,
    reviewed: NonNullable<MailFollowup["draft"]>,
    sent: { source: string | null; at: string; keepOpen: boolean },
    signal: AbortSignal,
  ) {
    const change = { sent: { ...(sent.source ? { source: sent.source } : {}), at: sent.at }, ...(sent.keepOpen ? { keepOpen: true as const } : {}) };
    let task = activeTask;
    if (task) {
      // The current row, not the one on screen: saving a draft or a refresh may have moved its revision.
      task = (await tasks.load(session)).tasks.find((row) => row.id === task!.id) ?? task;
    } else {
      task = (await persistDraft(mailbox, reviewed, signal)).task;
    }
    const result = await tasks.updateMail(session, task, change);
    if (!result.success) throw new Error("The reply went out, but the follow-up could not be updated.");
    return tasks.load(session);
  }
  /**
   * Put a confirmed send on its card. A reply to something that is not a follow-up (a thank-you) has
   * nothing to record. Otherwise a few quiet tries cover a busy moment in storage; the owner is never
   * told "did not finish" about bookkeeping, because the reply they wrote has gone out.
   */
  async function recordQuietly(
    mailbox: FollowupMailbox,
    reviewed: NonNullable<MailFollowup["draft"]>,
    sent: { source: string | null; at: string; keepOpen: boolean },
    signal: AbortSignal,
  ): Promise<{ saved: Awaited<ReturnType<typeof tasks.load>> | null; done: boolean }> {
    if (!activeTask && !pendingDraft?.known) return { saved: null, done: true };
    for (const pause of [0, 600, 1500]) {
      if (pause) await new Promise((resolve) => window.setTimeout(resolve, pause));
      try {
        return { saved: await recordSent(mailbox, reviewed, sent, signal), done: true };
      } catch {
        if (signal.aborted) break;
      }
    }
    return { saved: null, done: false };
  }
  /**
   * Send the reviewed draft now. Clicking is the owner's approval of exactly this text, so it goes
   * out at once through the pod's own authorized send, with no schedule and no waiting period. The
   * card moves only after Gmail confirms. A refusal keeps the draft and can be retried safely; an
   * answer that never arrived is settled against the owner's sent mail before anything is sent again.
   */
  async function sendNow() {
    if (!box || !draft || sendLock.current) return;
    const source = activeTask?.mailFollowup?.next?.source ?? activeTask?.mailFollowup?.source ?? pendingDraft?.sourceId;
    if (!source) return;
    const mailbox = box, reviewed = draft, owner = session.userId, wait = keepOpen;
    const controller = new AbortController();
    sendLock.current = true;
    setSendingNow(true);
    setError("");
    setNotice("");
    onDraftSavingChange?.(true);
    const lost = "We could not confirm this reply went out. Check your Sent mail before sending again.";
    try {
      let outcome: { source: string | null } | null = null;
      // Words sent before whose outcome was never learned: settled first, never sent over.
      const reviewHash = await replyReviewHash(owner, mailbox, source, reviewed);
      const files = sentFiles(reviewed.attachments);
      // A message for the person who must act is not in the original conversation: only the pod's own
      // receipt can settle it, never that conversation's sent mail, and it is never put on the card.
      const forSomeoneElse = reviewed.delegate === true;
      const settle = (attempt: { since: number; proposalId?: string }, signal: AbortSignal) =>
        mail.settleSend(mailbox, { ...attempt, reviewHash, source, body: reviewed.body, files, inThread: !forSomeoneElse }, signal)
          .catch(() => ({ state: "open" as const }));
      const earlier = recallAttempt(owner, mailbox.connection, source, reviewHash);
      let resume: typeof earlier = null;
      if (earlier) {
        const found = await settle(earlier, controller.signal);
        if (found.state === "open") throw new SendUnconfirmed(lost);
        if (found.state === "sent") outcome = { source: found.source };
        if (found.state === "waiting") resume = earlier;
      }
      if (!outcome) {
        const attempt: { since: number; proposalId?: string } = resume ?? { since: Math.floor(Date.now() / 1000) };
        const remember = () => rememberAttempt(owner, mailbox.connection, source, reviewHash, attempt.since, attempt.proposalId);
        try {
          const delivered = await mail.sendReply(mailbox, {
            owner, source,
            draft: reviewed,
            // The pod had lost the files and they were put back: the draft carries the new ones.
            onRestaged: (files) => setDraft((current) => (current ? { ...current, attachments: files } : current)),
            resume: resume?.proposalId,
            onPrepared: (proposalId) => {
              if (!isVaultSessionEpochCurrent(epoch)) throw new SendRefused("Unlock Mail and review the reply again.");
              attempt.proposalId = proposalId;
              remember();
            },
          }, controller.signal);
          outcome = delivered;
          attempt.proposalId = delivered.proposalId;
          remember();
        } catch (cause) {
          if (cause instanceof SendRefused) {
            forgetAttempt(owner, mailbox.connection, source, reviewHash);
            throw cause;
          }
          if (!(cause instanceof SendUnconfirmed)) {
            // Nothing was asked of Gmail: an abort or a failure before confirmation.
            forgetAttempt(owner, mailbox.connection, source, reviewHash);
            throw cause;
          }
          remember();
          const found = await settle(attempt, new AbortController().signal);
          if (found.state === "sent") outcome = { source: found.source };
          else if (found.state === "not_sent") {
            forgetAttempt(owner, mailbox.connection, source, reviewHash);
            throw new SendRefused("This took too long, so it was not sent. You can send it again.");
          } else throw new SendUnconfirmed(lost);
        }
      }
      // An earlier send that did not go through could still be waiting for review: it must never go
      // out behind this one.
      const earlierSchedule = activeTask?.mailFollowup?.scheduleId;
      if (earlierSchedule) {
        try {
          const row = (await scheduler.status(controller.signal)).tasks.find((item) => item.id === earlierSchedule);
          if (row && (row.state === "needs_review" || row.state === "paused")) await scheduler.control(row, "cancel", controller.signal);
        } catch { /* The reply is already out; a stale review is cleaned up next time it is opened. */ }
      }
      mail.forgetDrafts(source);
      chosenFiles.forget((reviewed.attachments ?? []).map((file) => file.id));
      const sent = { source: outcome.source, at: new Date().toISOString(), keepOpen: wait };
      // The email is out. Putting it on the card is bookkeeping, built from what is already known (no
      // model) and retried quietly. If it still cannot be saved the attempt stays on record, so the next
      // Send now finds the delivered email, records it and never sends it again.
      // A message for someone else leaves the card as it was: the sender's request is not answered by it.
      const recorded = forSomeoneElse ? { saved: null, done: true } : await recordQuietly(mailbox, reviewed, sent, controller.signal);
      if (recorded.done) forgetAttempt(owner, mailbox.connection, source, reviewHash);
      if (isVaultSessionEpochCurrent(epoch))
        settled(recorded.saved, reviewed, forSomeoneElse ? "Sent. This request stays open until you have what you need." : wait ? "Sent. Waiting for their reply." : "Sent.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "This reply could not be sent. Nothing was sent. Try again.");
    } finally {
      sendLock.current = false;
      setSendingNow(false);
      onDraftSavingChange?.(false);
    }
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
  // The app's own Back returns from a detail to the board before it leaves Mail; the board has no Back of its own.
  const pathname = usePathname();
  useBackLayer(normalizeStaticExportPathname(pathname), onDraftSaved || view === "board" ? 0 : 1, () => {
    cancel();
    setPendingDraft(undefined);
    setView("board");
    return true;
  });

  // Files held for a draft the owner leaves without saving are let go; saved ones stay for the Task.
  useEffect(() => {
    if (view === "draft") {
      onScreen.current = (draft?.attachments ?? []).map((file) => file.id);
      return;
    }
    const kept = new Set(items.flatMap((row) => row.mailFollowup?.draft?.attachments ?? []).map((file) => file.id));
    const left = onScreen.current.filter((id) => !kept.has(id));
    onScreen.current = [];
    chosenFiles.forget(left);
    if (left.length) void mail.discardAttachments(left);
  }, [view, draft, items, mail]);

  // A draft the Overview asked for opens for review here. It creates nothing until it is saved.
  const [draftAttempt, setDraftAttempt] = useState(0);
  const draftConsumed = useRef<string>("");
  useEffect(() => {
    if (!box || !draftRequest || draftConsumed.current === `${draftRequest.id}:${draftAttempt}`) return;
    draftConsumed.current = `${draftRequest.id}:${draftAttempt}`;
    cancel();
    setActiveTask(undefined);
    setScheduleMode(false);
    setSendAt("");
    setNotice("");
    setPendingDraft({ sourceId: draftRequest.sourceId, title: draftRequest.title, expectation: draftRequest.expectation, known: draftRequest.known });
    setDraft(undefined);
    setDraftProgress(undefined);
    setDraftNotes({ missing: [], replyAllCc: [], suggestions: [] });
    if (!onDraftSaved) setView("draft");
    // A draft already saved for this email is shown at once, with no model call.
    const saved = tasksReady && !draftRequest.writing ? usableSavedDraft(trackedFor(items, box, draftRequest.sourceId, draftRequest.known?.quote)?.mailFollowup?.draft) : undefined;
    if (saved) {
      setDraft(saved);
      setView("draft");
      return;
    }
    void run(
      (signal) =>
        mail.draft(box, draftRequest.sourceId, draftRequest.expectation, signal, {
          writing: draftRequest.writing,
          obligations: draftRequest.obligations,
          onNotes: notes => { if (!signal.aborted) setDraftNotes(notes); },
          signer: ownerName,
          onProgress: (progress) => { if (!signal.aborted) setDraftProgress(progress); },
        }),
      (prepared) => {
        generatedBody.current = prepared.body;
        setDraft({ ...prepared, draftedAt: new Date().toISOString() });
        setView("draft");
      },
    );
    // `run` and `cancel` are recreated on every render; the request id is the trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [box, draftRequest, draftAttempt]);

  // While the owner reads the draft, One already works out which promise it is for, so
  // Save for review only has to write the Task.
  const trackAhead = useRef<{ key: string; promise: Promise<MailFollowup>; controller: AbortController }>(undefined);
  useEffect(() => {
    if (!box || !pendingDraft?.known || activeTask || !hasDraft || !tasksReady) return;
    if (trackedFor(items, box, pendingDraft.sourceId, pendingDraft.known?.quote)) return;
    const key = `${box.account}\u0000${box.connection}\u0000${pendingDraft.sourceId}\u0000${pendingDraft.expectation}`;
    if (trackAhead.current?.key === key && !trackAhead.current.controller.signal.aborted) return;
    trackAhead.current?.controller.abort();
    const controller = new AbortController();
    const quotes = items.flatMap((row) =>
      row.mailFollowup?.source === pendingDraft.sourceId && row.mailFollowup.connection === box.connection ? [row.mailFollowup.quote] : [],
    );
    const promise = Promise.resolve().then(() => mail.track(box, pendingDraft.sourceId, pendingDraft.expectation, controller.signal, quotes, pendingDraft.known));
    promise.catch(() => undefined);
    trackAhead.current = { key, promise, controller };
  }, [box, pendingDraft, activeTask, hasDraft, tasksReady, items, mail]);
  useEffect(() => () => trackAhead.current?.controller.abort(), []);

  const retry =
    view === "evidence" && !evidence && sourceItem && !explanation
      ? () => openEvidence(sourceItem, false, replyTask)
      : view === "draft" && !draft && lastPrepare.current
        ? () => prepare(lastPrepare.current!.task, lastPrepare.current!.instruction, lastPrepare.current!.writing)
        : onDraftSaved && box && !draft
          ? () => setDraftAttempt((n) => n + 1)
          : !(box && tasksReady)
            ? () => { setTasksReady(false); setRevision((n) => n + 1); }
            : undefined;
  const preparing = view === "draft" && !draft && !error && !asking;
  const statusText = view === "evidence" ? "Opening email…"
    : !(box && tasksReady) ? "Loading follow-ups…" : "Working…";
  const canSend = schedules ? schedules.available && schedules.templates.includes(MAIL_FOLLOWUP_TEMPLATE) : undefined;
  // One tap sends the draft on screen once it is approved: for an email not yet tracked, and for an
  // open follow-up with nothing scheduled. It never shows where sending is not available.
  // A send that failed or was stopped can be sent again; one that is on its way or gone cannot.
  const scheduleId = activeTask?.mailFollowup?.scheduleId;
  const previousSend = scheduleId ? sends.get(scheduleId) : undefined;
  const sendFree = !scheduleId || (Boolean(schedules) && (!previousSend || previousSend.kind === "failed" || previousSend.kind === "stopped"));
  // Sending now goes through the pod's own send, not the scheduler, so it does not wait on it.
  const showSendNow = !scheduleMode && Boolean(draft) &&
    (activeTask ? activeTask.status === "pending" && sendFree && !activeTask.mailFollowup?.received : Boolean(pendingDraft));
  const focus = activeTask;
  const focusItem = focus?.mailFollowup;
  const details = (
    <>
      {error && (
        <p role="alert" className={ui.error}>
          {error}{" "}
          {retry && <button type="button" className={ui.link} onClick={retry}>Try again</button>}
        </p>
      )}
      {view === "draft" && asking && activeTask && focusItem && box ? (
        <MailWritingForm
          key={activeTask.id}
          mailbox={box}
          source={focusItem.received?.source ?? focusItem.next?.source ?? focusItem.source}
          title={focusItem.next?.title ?? activeTask.title}
          summary={focusItem.reason ?? focusItem.fulfilment}
          from={box.address}
          to={focusItem.participant}
          directions={mail.directions}
          purpose={focusItem.received || (focusItem.next?.waiting_on ?? focusItem.waiting_on) === "owner" ? "reply" : "follow_up"}
          submitLabel={focusItem.received || (focusItem.next?.waiting_on ?? focusItem.waiting_on) === "owner" ? "Draft reply" : "Draft follow-up"}
          onWrite={(writing) => prepare(activeTask, undefined, writing)}
        />
      ) : preparing ? (
        <MailDraftWait progress={draftProgress} checking={checking} />
      ) : onDraftSaved && !draft && !error ? (
        <MailDraftWait progress={draftProgress} checking={checking}
          label={draftRequest?.writing?.purpose === "follow_up" ? "Preparing your follow-up" : "Preparing your reply"} />
      ) : (busy || (!error && !(box && tasksReady))) && view !== "plan" && view !== "draft" ? (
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
              onEmail={() => openEvidence({ ...focusItem, source: focusItem.received!.source }, false, focus)}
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
            onEmail={() => openEvidence({ ...focusItem, source: focusItem.arrived!.source }, false, focus)}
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
              if (sent) openEvidence({ ...focusItem, source: sent });
            }}
            watching={Boolean(focusItem.watching)}
            onWatch={() => watch(focus)}
            onRemind={(dueAt) => changeReminder(focus, dueAt, "Reminder set.")}
            onCancelReminder={() => changeReminder(focus)}
            onPlanDraft={(plan) => planDraft(focus, plan)}
            onCancelDraftPlan={() => planDraft(focus, undefined)}
            onDraftNow={(instruction, writing) => startDraft(focus, instruction, undefined, writing)}
            onReviewSend={(when, instruction, writing) => startDraft(focus, instruction, when, writing)}
            onMarkDone={() => void markDone(focus)}
            onDismiss={() => void dismissFollowup(focus)}
          />
        )
      )}
      {view === "draft" && box && (activeTask || pendingDraft) && draft && (
        <section className={`${styles.draftForm} ${ui.body}`}>
          <div className={styles.letter} inert={sendingNow}>
            <MailDraftRecipients draft={draft} replyAllCc={draftNotes.replyAllCc} onChange={editDraft}>
              <dl className={styles.draftEnvelope}>
                <dt>To</dt><dd>{draft.to || "No address yet"}</dd>
                <dt>From</dt><dd>{box.address}</dd>
              </dl>
            </MailDraftRecipients>
            {(!draft.draftedAt || new Date(draft.draftedAt).toDateString() !== new Date().toDateString()) && (
              <p className={ui.hint} data-testid="draft-age">
                {draft.draftedAt
                  ? `Drafted ${new Date(draft.draftedAt).toLocaleDateString(undefined, { day: "numeric", month: "long" })}.`
                  : "Drafted earlier."}{" "}
                The conversation may have moved on; your edits below stay until you write a new one.{" "}
                <button type="button" className={styles.link} disabled={busy} onClick={writeNewDraft}>Write a new draft</button>
              </p>
            )}
            <MailSmartReplies
              suggestions={draftNotes.suggestions}
              body={draft.body}
              generated={generatedBody.current}
              onChoose={(body) => editDraft({ ...draft, body })}
            />
            {draftNotes.missing.length > 0 && (
              <p className={ui.hint} role="note" data-testid="draft-missing">
                Before you send: {draftNotes.missing.join(" ")}
              </p>
            )}
            <div className={styles.subjectLine}>
              <span aria-hidden="true">{draft.subject || "Subject"}{" "}</span>
              <textarea
                aria-label="Subject"
                readOnly={!draft.delegate || sendingNow}
                title={draft.delegate ? undefined : "A reply keeps the original conversation subject."}
                placeholder="Subject"
                rows={1}
                value={draft.subject}
                maxLength={998}
                onChange={e => editDraft({ ...draft, subject: e.target.value.replace(/[\r\n]+/g, " ") })}
              />
            </div>
            <MailDraftAttachments
              attachments={draft.attachments ?? []}
              disabled={busy || sendingNow}
              addDisabled={scheduleMode || !!draft.delegate}
              notice={
                draft.delegate ? "Files are unavailable when writing to someone else." : scheduleMode
                  ? draft.attachments?.length
                    ? "A scheduled send cannot carry files. Remove them to schedule."
                    : "A scheduled send cannot carry files."
                  : undefined
              }
              upload={mail.attach}
              discard={(ids) => void mail.discardAttachments(ids)}
              onAdd={(file: MailAttachment) =>
                setDraft((current) => (current ? { ...current, attachments: [...(current.attachments ?? []), file].slice(0, 10) } : current))}
              onRemove={(id) =>
                setDraft((current) => {
                  if (!current) return current;
                  const rest = (current.attachments ?? []).filter((file) => file.id !== id);
                  return { ...current, attachments: rest.length ? rest : undefined };
                })}
              onBusyChange={setAttaching}
            >
              <textarea
                aria-label="Message"
                readOnly={sendingNow}
                className={styles.letterBody}
                rows={5}
                maxLength={12000}
                value={draft.body}
                onChange={e => editDraft({ ...draft, body: e.target.value })}
              />
            </MailDraftAttachments>
          </div>
          {scheduleMode && activeTask && (
            <label className={ui.field}>
              <span className={ui.fieldLabel}>Send at</span>
              <input
                type="datetime-local"
                className={ui.input}
                value={sendAt}
                onChange={(event) => setSendAt(event.target.value)}
              />
            </label>
          )}
          <div className={ui.footer}>
            {activeTask && previousSend?.kind === "failed" && (
              <p className={ui.hint}>The last send did not go through. Check your Sent mail before sending again.</p>
            )}
            {draft.delegate ? null : scheduleMode && activeTask ? (
              <button
                type="button"
                className={ui.cta}
                disabled={
                  busy ||
                  attaching ||
                  Boolean(draft.attachments?.length) ||
                  !draft.body.trim() ||
                  activeTask.status !== "pending" ||
                  !(Date.parse(sendAt) > Date.now())
                }
                onClick={() =>
                  void run(
                    async (signal) => {
                      const due = Math.floor(Date.parse(sendAt) / 1000);
                      const current = (await tasks.load(session)).tasks.find(row => row.id === activeTask.id);
                      signal.throwIfAborted();
                      if (!current || current.status !== "pending" || current.revision !== activeTask.revision)
                        throw new Error("The task changed. Reopen Follow-ups.");
                      const outcome = await approveSend(box, activeTask, draft, due, signal);
                      return { saved: await tasks.load(session), outcome };
                    },
                    ({ saved, outcome }) => {
                      setItems(saved.tasks);
                      setView("board");
                      setNotice(outcome === "on-record" ? ALREADY_ON_RECORD : "Follow-up scheduled.");
                    },
                  )
                }
              >
                {busy ? "Scheduling…" : "Approve and schedule"}
              </button>
            ) : (
              <button
                type="button"
                className={ui.cta}
                disabled={busy || attaching || !draft.body.trim()}
                onClick={() =>
                  void run(
                    async (signal) => {
                      onDraftSavingChange?.(true);
                      return (await persistDraft(box, draft, signal)).saved;
                    },
                    (saved) => settled(saved, draft, "Draft saved for review."),
                  ).finally(() => onDraftSavingChange?.(false))
                }
              >
                {busy && !sendingNow ? "Saving…" : "Save for review"}
              </button>
            )}
            {showSendNow && (
              <>
                {!draft.delegate && (activeTask ? activeTask.mailFollowup?.waiting_on === "owner" : !pendingDraft?.expectation.startsWith("Ask for this outstanding item")) && (
                  <label className={ui.hint} style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <input type="checkbox" checked={keepOpen} onChange={(event) => setKeepOpen(event.target.checked)} disabled={sendingNow} />
                    Keep this open until they reply
                  </label>
                )}
                <button
                  type="button"
                  className={ui.link}
                  disabled={busy || sendingNow || attaching || !draft.body.trim() || !draft.to}
                  aria-busy={sendingNow}
                  onClick={() => void sendNow()}
                >
                  {sendingNow ? "Sending…" : "Send now"}
                </button>
              </>
            )}
          </div>
        </section>
      )}
      {view === "evidence" && explanation && (
        <article className={ui.why}>
          <p>{explanation.reason || explanation.fulfilment}</p>
          <blockquote className={ui.quote}>{explanation.quote}</blockquote>
          <div className={ui.footer}>
            <button type="button" className={ui.cta} onClick={() => openEvidence(explanation)}>View email</button>
          </div>
        </article>
      )}
      {view === "evidence" && evidence && sourceItem && box && (
        <div className={ui.body}>
          <MailConversation
            page={evidence}
            address={box.address}
            source={sourceItem.source}
            title={sourceItem.next?.title ?? sourceItem.title}
            busy={busy}
            onDownload={download}
          />
          {replyTask && (
            <div className={ui.footer}>
              <button type="button" className={ui.cta} disabled={busy} onClick={() => startDraft(replyTask)}>Draft reply</button>
            </div>
          )}
        </div>
      )}
    </>
  );
  return (
    <section>
      {!onDraftSaved && (!boardBoxes.length || !tasksReady) && <MailHero variant="followups"><h2>Follow-ups</h2></MailHero>}
      {!onDraftSaved && boardBoxes.length > 0 && tasksReady && (
        <MailFollowupsBoard
          tasks={items}
          mailboxes={boardBoxes}
          onTrack={(chosen = boardBoxes[0]) => {
            if (!chosen || !readable(chosen)) return;
            cancel();
            setIntent({ account: chosen.account, connection: chosen.connection, action: "track" });
          }}
          onEvidence={(item, explain) => chooseTask(item, explain ? "explain" : "evidence")}
          onAction={task => chooseTask(task.mailFollowup, "plan", task.revision)}
          onDraft={task => chooseTask(task.mailFollowup, "draft", task.revision)}
          onMarkDone={markDone}
          onMove={changeBoard}
          onSnooze={(task) => void changeBoard(task, "Snooze")}
          onDismiss={dismissFollowup}
          onRemoveDone={removeDone}
          overviewAttentionCount={overviewAttentionCount}
          onOpenOverview={onOpenOverview}
          sends={sends}
        />
      )}
      {notice && view === "board" && <p role="status">{notice}</p>}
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
        />
      )}
      {view === "board" || onDraftSaved ? details : (
        <AdaptiveDetailSurface open onOpenChange={(open) => {
          if (!open) { cancel(); setPendingDraft(undefined); setView("board"); }
        }} title={view === "plan" ? (activeTask?.status === "done" || activeTask?.mailFollowup?.arrived ? "Review document" : "Next step") : view === "draft" ? "Review draft" : explanation ? "Why this?" : "Conversation"}
          mobilePresentation="sheet" desktopMaxWidthClassName="sm:!max-w-[560px]"
          surfaceClassName={`${mailStyles.typography} ${mailStyles.portal} ${reviewStyles.surface}`} bodyClassName={ui.body}>
          {details}
        </AdaptiveDetailSurface>
      )}
    </section>
  );
}
