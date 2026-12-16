// SPDX-License-Identifier: Apache-2.0
"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { MorphyCombobox } from "@/lib/morphy-ux/ui/searchable-combobox";
import type { AgentChatConversation } from "@/lib/services/agent-chat-client";
import {
  ChatTaskBusy,
  ChatTasksUnavailable,
  sendTaskCommand,
  validTaskSources,
  type ChatTask,
  type TaskCommand,
  type TaskSession,
} from "@/lib/services/pod-chat-tasks";

const editable = (t: ChatTask) => ["proposed", "running", "pending_review"].includes(t.state);
const canRepairReceipts = (t: ChatTask) =>
  t.attempt > 0 && ["completed", "failed", "cancelled"].includes(t.state);

const labels: Record<ChatTask["state"], string> = {
  proposed: "Ready for review",
  running: "Working",
  completed: "Finished",
  failed: "Couldn’t finish",
  expired: "Review expired",
  cancelled: "Stopped",
  pending_review: "Review note",
  saving: "Saving note",
  unknown: "Check the outcome",
};

function mergeUpdates(previous: ChatTask[], updates: ChatTask[]) {
  const next = new Map(previous.map((t) => [t.task_id, t]));
  for (const t of updates) {
    const old = next.get(t.task_id);
    if (
      !old ||
      old.revision < t.revision ||
      (old.revision === t.revision && ["unknown", "expired"].includes(t.state))
    ) {
      next.set(t.task_id, t);
    }
  }
  return Array.from(next.values()).sort((a, b) => b.expires_at_ms - a.expires_at_ms);
}

type Props = {
  session: TaskSession;
  conversations: AgentChatConversation[];
  open: boolean;
  close: () => void;
  refreshHistory: () => void;
};

export default function ChatTasksDialog({
  session,
  conversations,
  open,
  close,
  refreshHistory,
}: Props) {
  const [tasks, setTasks] = useState<ChatTask[]>([]);
  const [error, setError] = useState<"unavailable" | "unknown" | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [target, setTarget] = useState("");
  const [childTitle, setChildTitle] = useState("");
  const [request, setRequest] = useState("");
  const [scope, setScope] = useState<ChatTask["scope"]>("read_chat");
  const [atCapacity, setAtCapacity] = useState(false);
  const [busy, setBusy] = useState<string[]>([]);
  const [checked, setChecked] = useState<Record<string, number>>({});
  const [edit, setEdit] = useState<{ id: string; text: string } | null>(null);
  const [reload, setReload] = useState(0);
  const inFlight = useRef(new Map<string, AbortController>());
  const refreshed = useRef(new Set<string>());
  const current = useRef(session);
  current.current = session;
  useEffect(() => {
    const created = tasks.filter(
      (t) => t.new_chat && t.attempt > 0 && !refreshed.current.has(t.task_id)
    );
    if (created.length) {
      for (const t of created) refreshed.current.add(t.task_id);
      refreshHistory();
    }
    setEdit((draft) =>
      draft && tasks.some((t) => t.task_id === draft.id && editable(t)) ? draft : null
    );
  }, [tasks, refreshHistory]);
  useEffect(() => {
    if (!open) return;
    const deadline = tasks.reduce(
      (min, t) =>
        t.state === "proposed" || t.state === "pending_review"
          ? Math.min(min, t.expires_at_ms)
          : min,
      Infinity
    );
    if (!Number.isFinite(deadline)) return;
    // Close the review locally even if the network is offline. The Pod also checks expiry.
    const timer = setTimeout(() => {
      const now = Date.now();
      setTasks((rows) =>
        rows.map((t) =>
          (t.state === "proposed" || t.state === "pending_review") && t.expires_at_ms <= now
            ? { ...t, state: "expired", pending_review: null }
            : t
        )
      );
    }, Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [open, tasks]);
  const running =
    tasks.some((t) => ["running", "saving"].includes(t.state)) ||
    busy.some((k) => k.startsWith("confirm/"));
  const options = conversations
    .filter((c) => c.id !== session.conversationId && typeof c.is_main_chat === "boolean")
    .map((c) => ({ value: c.id, label: c.title.trim() || "Untitled chat" }));
  const titleCounts = new Map<string, number>();
  for (const item of options) titleCounts.set(item.label, (titleCounts.get(item.label) ?? 0) + 1);
  for (const item of options) {
    if (titleCounts.get(item.label) === 1) continue;
    item.label += " · " + item.value.slice(-6);
  }
  options.unshift({ value: "/new", label: "New chat" });
  const selected = options.some((o) => o.value === target);
  useEffect(() => {
    const pending = inFlight.current;
    return () => {
      for (const controller of pending.values()) controller.abort();
      pending.clear();
    };
  }, []);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      try {
        const rows = await sendTaskCommand(
          current.current,
          { operation: "status" },
          controller.signal
        );
        if (controller.signal.aborted) return;
        setTasks((previous) => mergeUpdates(previous, rows));
        setLoaded(true);
        setError(null);
        if (running || rows.some((t) => t.state === "running" || t.state === "saving"))
          timer = setTimeout(refresh, 2500);
      } catch (cause) {
        if (!controller.signal.aborted)
          setError(cause instanceof ChatTasksUnavailable ? "unavailable" : "unknown");
      }
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [open, reload, running]);

  async function act(command: Exclude<TaskCommand, { operation: "status" }>) {
    const key =
      command.operation === "propose" ? "propose" : command.operation + "/" + command.task_id;
    if (inFlight.current.has(key)) return;
    const controller = new AbortController();
    inFlight.current.set(key, controller);
    setBusy((keys) => [...keys, key]);
    try {
      setAtCapacity(false);
      const rows = await sendTaskCommand(
        session, command, controller.signal,
        command.operation === "approve" ? tasks.find((t) => t.task_id === command.task_id) : undefined
      );
      if (controller.signal.aborted) return;
      setTasks((previous) => mergeUpdates(previous, rows));
      const [task] = rows;
      if (command.operation === "reconcile" && task && canRepairReceipts(task)) {
        setChecked((previous) => ({ ...previous, [task.task_id]: task.revision }));
        refreshHistory();
      }
      if (command.operation === "propose") {
        setRequest("");
        setTarget("");
        setChildTitle("");
        setScope("read_chat");
      }
      if (command.operation === "steer") setEdit(null);
      if (command.operation === "steer" || command.operation === "cancel") {
        // The superseded confirm may return a conflict after the control receipt.
        inFlight.current.get("confirm/" + command.task_id)?.abort();
        setBusy((keys) => keys.filter((k) => k !== "confirm/" + command.task_id));
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ChatTaskBusy) setAtCapacity(true);
      else setError(cause instanceof ChatTasksUnavailable ? "unavailable" : "unknown");
    } finally {
      inFlight.current.delete(key);
      if (!controller.signal.aborted) setBusy((keys) => keys.filter((k) => k !== key));
    }
  }

  return (
    <Dialog
      modal
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Chat tasks</DialogTitle>
          <DialogDescription>
            Ask another chat for help. Review the request before it starts.
          </DialogDescription>
        </DialogHeader>
        {error && (
          <div role="alert" className="text-sm">
            {error === "unavailable"
              ? "Chat tasks aren’t available on this agent yet. Your chat is unchanged."
              : "I couldn’t verify the latest status. Check again before repeating a request."}
            <Button type="button" variant="outline" onClick={() => setReload((n) => n + 1)}>
              Check again
            </Button>
          </div>
        )}
        {atCapacity && (
          <p role="status">
            All chat slots are busy. Wait for another task to finish, then try again.
          </p>
        )}
        {!loaded && !error && <p role="status">Checking tasks…</p>}
        {error !== "unavailable" && (
          <div className="grid min-w-0 grid-cols-1 gap-3">
            <MorphyCombobox
              aria-label="Chat to ask"
              placeholder="Choose a chat"
              value={selected ? target : ""}
              options={options}
              onValueChange={setTarget}
              disabled={busy.includes("propose")}
            />
            {target === "/new" && (
              <Input
                aria-label="New chat name"
                placeholder="New chat name (optional)"
                value={childTitle}
                maxLength={160}
                disabled={busy.includes("propose")}
                onChange={(e) => setChildTitle(e.target.value)}
              />
            )}
            <Textarea
              aria-label="Task instructions"
              placeholder="What should this chat do?"
              value={request}
              maxLength={2000}
              disabled={busy.includes("propose")}
              onChange={(e) => setRequest(e.target.value)}
            />
            <MorphyCombobox
              aria-label="What the chat can do"
              value={scope}
              disabled={busy.includes("propose")}
              options={[
                { value: "read_chat", label: "Answer only" },
                { value: "save_note", label: "Suggest a note for my review" },
                { value: "create_task", label: "Suggest a personal task" },
              ]}
              onValueChange={(v) =>
                setScope(v === "save_note" || v === "create_task" ? v : "read_chat")
              }
            />
            <Button
              type="button"
              disabled={
                !!error || !loaded || !selected || !request.trim() || busy.includes("propose")
              }
              onClick={() =>
                void act({
                  operation: "propose",
                  task_id: crypto.randomUUID(),
                  request: request.trim(),
                  scope,
                  ...(target === "/new" && childTitle.trim()
                    ? { child_title: childTitle.trim() }
                    : {}),
                  child_conversation_id: target === "/new" ? null : target,
                })
              }
            >
              Review request
            </Button>
          </div>
        )}
        <div aria-live="polite" className="grid min-w-0 grid-cols-1 gap-4">
          {tasks.map((t) => {
            const ref = { task_id: t.task_id, revision: t.revision };
            const title =
              options.find((o) => o.value === t.child_conversation_id)?.label ??
              (t.new_chat ? t.child_title ?? "New chat" : null);
            const disabled =
              !!error ||
              busy.some(
                (k) =>
                  k.endsWith("/" + t.task_id) &&
                  !(k.startsWith("confirm/") && t.state === "running")
              );
            const sources = t.source_message_ids;
            const validSources = validTaskSources(t);
            const review = t.state === "pending_review" && validSources ? t.pending_review : null;
            const completed = t.state === "completed" && t.verified;
            const needsSources = t.state === "pending_review" || completed;
            const invalidSources = needsSources && !validSources;
            return (
              <section
                key={t.task_id}
                className="grid min-w-0 grid-cols-1 gap-2 border-t pt-4 text-sm"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <strong className="min-w-0 [overflow-wrap:anywhere]">
                    {title ?? "Chat unavailable"}
                  </strong>
                  <span className="shrink-0 text-muted-foreground">
                    {invalidSources
                      ? "Sources unavailable"
                      : t.state === "pending_review" && t.scope === "create_task"
                      ? "Review personal task"
                      : labels[t.state]}
                  </span>
                </div>
                <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{t.request}</p>
                {t.state === "proposed" && (
                  <p className="text-muted-foreground">
                    {t.new_chat
                      ? "Starts a new chat with these instructions."
                      : "Uses up to six excerpts from this chat."}
                    {t.scope === "save_note"
                      ? " You’ll review the note before it’s saved."
                      : t.scope === "create_task"
                      ? " You’ll review the task before it’s created in One."
                      : " Answer only."}
                  </p>
                )}
                {invalidSources && (
                  <p role="alert">I couldn’t verify the source messages for this task.</p>
                )}
                {needsSources && validSources && !t.new_chat && (
                  <details className="text-muted-foreground [overflow-wrap:anywhere]">
                    <summary className="cursor-pointer">Source messages ({sources.length})</summary>
                    <p>Chat ID: {t.child_conversation_id}</p>
                    <ul>
                      {sources.map((id) => (
                        <li key={id}>{id}</li>
                      ))}
                    </ul>
                  </details>
                )}
                {review && (
                  <blockquote className="whitespace-pre-wrap [overflow-wrap:anywhere] border-l-2 pl-3">
                    {review.note}
                  </blockquote>
                )}
                {completed && validSources && (
                  <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{t.result}</p>
                )}
                {editable(t) && edit?.id === t.task_id && (
                  <Textarea
                    aria-label="Updated instructions"
                    maxLength={2000}
                    value={edit.text}
                    onChange={(e) => setEdit({ id: t.task_id, text: e.target.value })}
                  />
                )}
                <div className="flex flex-wrap gap-2">
                  {t.state === "proposed" && edit?.id !== t.task_id && (
                    <Button
                      type="button"
                      disabled={disabled || !title}
                      onClick={() => void act({ ...ref, operation: "confirm" })}
                    >
                      Start task
                    </Button>
                  )}
                  {review && edit?.id !== t.task_id && (
                    <Button
                      type="button"
                      disabled={disabled || !title}
                      onClick={() =>
                        void act({ ...ref, operation: "approve", proposal_id: review.proposal_id })
                      }
                    >
                      {t.scope === "create_task" ? "Create task in One" : "Save this note"}
                    </Button>
                  )}
                  {editable(t) && (
                    <>
                      {edit?.id === t.task_id ? (
                        <>
                          <Button
                            type="button"
                            disabled={disabled || !edit.text.trim()}
                            onClick={() =>
                              void act({ ...ref, operation: "steer", request: edit.text.trim() })
                            }
                          >
                            Review changes
                          </Button>
                          <Button type="button" variant="ghost" onClick={() => setEdit(null)}>
                            Discard edit
                          </Button>
                        </>
                      ) : (
                        <Button
                          type="button"
                          variant="outline"
                          disabled={disabled}
                          onClick={() => setEdit({ id: t.task_id, text: t.request })}
                        >
                          Change instructions
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        disabled={disabled}
                        onClick={() => void act({ ...ref, operation: "cancel" })}
                      >
                        Stop
                      </Button>
                    </>
                  )}
                  {t.state === "unknown" && (
                    <Button
                      type="button"
                      disabled={disabled}
                      onClick={() => void act({ ...ref, operation: "reconcile" })}
                    >
                      Check result
                    </Button>
                  )}
                  {canRepairReceipts(t) &&
                    (checked[t.task_id] === t.revision ? (
                      <span className="text-muted-foreground">Receipts checked</span>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        disabled={disabled}
                        onClick={() => void act({ ...ref, operation: "reconcile" })}
                      >
                        Restore chat receipts
                      </Button>
                    ))}
                </div>
              </section>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}
