"use client";

import { useCallback, useContext, useEffect, useRef, useState } from "react";

import { Check, Loader2, Send } from "@/components/icons";
import { AgentTranscriptRevealContext } from "@/components/agent/agent-transcript-reveal";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  applyMemoryEditToWiki,
  MemoryEditError,
  proposeMemoryEdit,
  resolveMemoryEditConflict,
  saveMemoryEdit,
  type MemoryEditChange,
  type MemoryEditExchange,
} from "@/lib/agent/memory-edit";
import type { MemoryV2PendingConflict } from "@/lib/pkm/memory-v2";
import {
  announceMemoryEditSaved,
  isMemoryEditHandoffCurrent,
  type MemoryEditHandoff,
} from "@/lib/agent/memory-edit-handoff";

const EXAMPLES = [
  "Add that I prefer window seats",
  "Change my city to Pune",
  "Forget my old office address",
] as const;

type Entry =
  | { id: string; kind: "request" | "reply"; text: string }
  | { id: string; kind: "failed"; text: string; retry: () => void }
  | {
      id: string;
      kind: "conflict";
      request: string;
      conflict: MemoryV2PendingConflict;
      note: string;
      state: "open" | "replaced" | "kept";
    }
  | {
      id: string;
      kind: "proposal";
      request: string;
      changes: MemoryEditChange[];
      note: string;
      state: "open" | "confirmed" | "cancelled";
    };

const plural = (count: number) => `${count} ${count === 1 ? "fact" : "facts"}`;

function proposalTitle(changes: readonly MemoryEditChange[]): string {
  const removed = changes.filter((change) => change.kind === "remove").length;
  if (removed === changes.length) return `Remove ${removed === 1 ? "this fact" : `these ${removed} facts`}?`;
  if (changes.every((change) => change.kind === "change"))
    return `Change ${changes.length === 1 ? "this fact" : `these ${changes.length} facts`}?`;
  return `Make these ${changes.length} changes?`;
}

function savedSummary(changes: readonly MemoryEditChange[]): string {
  const count = (kind: MemoryEditChange["kind"]) => changes.filter((change) => change.kind === kind).length;
  const parts = [
    count("add") ? `added ${plural(count("add"))}` : "",
    count("change") ? `changed ${plural(count("change"))}` : "",
    count("remove") ? `removed ${plural(count("remove"))}` : "",
  ].filter(Boolean);
  const text = `${parts.join(", ")}.`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function uncheckedNote(files: number): string {
  return files
    ? `I couldn't open ${files} wiki ${files === 1 ? "file" : "files"}, so a matching fact there may be missed.`
    : "";
}

function keptNote(pages: readonly string[] = []): string {
  return pages.length
    ? `I left ${pages.map((page) => `${page}.md`).join(", ")} as you wrote ${pages.length === 1 ? "it" : "them"}. To change ${pages.length === 1 ? "it" : "them"}, say exactly what to change or edit the page.`
    : "";
}

function ChangeText({ change }: { change: MemoryEditChange }) {
  return (
    <span className="min-w-0 flex-1 break-words text-sm leading-5">
      {change.kind !== "add" ? (
        <span className="block text-muted-foreground line-through">
          <span className="sr-only">{change.kind === "remove" ? "Remove: " : "From: "}</span>
          {change.before}
        </span>
      ) : null}
      {change.kind !== "remove" ? (
        <span className="block text-foreground">
          <span className="sr-only">{change.kind === "add" ? "Add: " : "To: "}</span>
          {change.text}
        </span>
      ) : null}
    </span>
  );
}

function Proposal({
  entry,
  busy,
  onConfirm,
  onCancel,
}: {
  entry: Extract<Entry, { kind: "proposal" }>;
  busy: boolean;
  onConfirm: (changes: MemoryEditChange[]) => void;
  onCancel: () => void;
}) {
  const [skipped, setSkipped] = useState<ReadonlySet<number>>(new Set());
  const chosen = entry.changes.filter((_, index) => !skipped.has(index));
  const open = entry.state === "open";
  return (
    <div
      data-testid="edit-memory-proposal"
      className="space-y-3 rounded-2xl border border-[color:var(--app-card-border-standard)] p-3.5"
    >
      <p className="text-sm font-medium">{proposalTitle(entry.changes)}</p>
      <ul className="max-h-72 space-y-2.5 overflow-y-auto">
        {entry.changes.map((change, index) => (
          <li key={index}>
            <label className="flex items-start gap-2.5">
              {open && entry.changes.length > 1 ? (
                <input
                  type="checkbox"
                  className="mt-0.5 size-4 shrink-0 accent-[color:var(--app-accent)]"
                  checked={!skipped.has(index)}
                  disabled={busy}
                  onChange={() =>
                    setSkipped((current) => {
                      const next = new Set(current);
                      if (!next.delete(index)) next.add(index);
                      return next;
                    })
                  }
                />
              ) : null}
              <ChangeText change={change} />
            </label>
          </li>
        ))}
      </ul>
      {entry.note ? <p className="text-xs text-muted-foreground">{entry.note}</p> : null}
      {open ? (
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="ghost" size="compact" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          <Button
            type="button"
            size="compact"
            disabled={busy || chosen.length === 0}
            onClick={() => onConfirm(chosen)}
          >
            Confirm
          </Button>
        </div>
      ) : (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {entry.state === "confirmed" ? (
            <>
              <Check className="size-3.5" aria-hidden="true" /> Confirmed
            </>
          ) : (
            "Cancelled"
          )}
        </p>
      )}
    </div>
  );
}

/**
 * Changes saved memory from inside the main Chat. What is typed and answered
 * here lives only in this card: it never joins the chat history.
 */
export function MemoryEditChatCard({
  handoff,
  vaultKey,
  getToken,
  messagesReady,
  onDone,
}: {
  handoff: MemoryEditHandoff;
  vaultKey: string;
  getToken: () => string | null;
  /** Older messages load above the card and push it down, so it shows itself again. */
  messagesReady: boolean;
  onDone: () => void;
}) {
  const reveal = useContext(AgentTranscriptRevealContext);
  const card = useRef<HTMLElement | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [draft, setDraft] = useState("");
  const [working, setWorking] = useState<"" | "reading" | "saving">("");
  const previous = useRef<MemoryEditExchange | null>(null);
  const inFlight = useRef(false);
  const preparing = useRef<AbortController | null>(null);
  const input = useRef<HTMLTextAreaElement | null>(null);

  // Leaving Chat stops an unanswered request. A save already confirmed still finishes.
  useEffect(() => () => preparing.current?.abort(), []);
  useEffect(() => {
    if (card.current) reveal?.(card.current);
  }, [entries, working, messagesReady, reveal]);

  const openSession = useCallback(() => {
    const token = getToken();
    if (!token || !isMemoryEditHandoffCurrent(handoff)) throw new MemoryEditError("Unlock your vault, then try again.");
    return {
      userId: handoff.ownerId,
      vaultKey,
      vaultOwnerToken: token,
      isCurrent: () => isMemoryEditHandoffCurrent(handoff),
    };
  }, [getToken, handoff, vaultKey]);

  const add = (entry: Entry) => setEntries((current) => [...current, entry]);
  const reply = (text: string) => add({ id: crypto.randomUUID(), kind: "reply", text });
  const fail = (text: string, retry: () => void) =>
    add({ id: crypto.randomUUID(), kind: "failed", text, retry });

  const run = async (stage: "reading" | "saving", work: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setWorking(stage);
    try {
      await work();
    } finally {
      inFlight.current = false;
      setWorking("");
    }
  };

  const updateWiki = async (changes: MemoryEditChange[], request: string) => {
    setWorking("saving");
    try {
      const result = await applyMemoryEditToWiki(openSession(), changes);
      const text = [
        savedSummary(changes),
        uncheckedNote(result.uncheckedFiles),
        result.unlisted.length
          ? `${plural(result.unlisted.length)} saved in memory.md but not shown in a wiki file yet.`
          : "",
      ]
        .filter(Boolean)
        .join(" ");
      previous.current = { request, reply: text };
      reply(text);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      fail("memory.md is updated, but the wiki files aren't yet.", () =>
        void run("saving", () => updateWiki(changes, request)),
      );
    }
    announceMemoryEditSaved(handoff.ownerId);
  };

  const save = async (changes: MemoryEditChange[], request: string) => {
    setWorking("saving");
    let wiki: boolean;
    try {
      ({ wiki } = await saveMemoryEdit(openSession(), changes));
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      fail(
        error instanceof MemoryEditError ? error.message : "That couldn't be saved. Nothing changed.",
        () => void run("saving", () => save(changes, request)),
      );
      return;
    }
    if (wiki) {
      await updateWiki(changes, request);
      return;
    }
    const text = savedSummary(changes);
    previous.current = { request, reply: text };
    reply(text);
    announceMemoryEditSaved(handoff.ownerId);
  };

  const prepare = (request: string) =>
    run("reading", async () => {
      const controller = new AbortController();
      preparing.current = controller;
      try {
        const proposal = await proposeMemoryEdit({
          session: openSession(),
          request,
          previous: previous.current,
          signal: controller.signal,
        });
        const omitted = proposal.credentialsOmitted
          ? "I left out a password or key. Keep those in your vault."
          : "";
        const kept = keptNote(proposal.keptPages);
        const pendingConflicts = proposal.pendingConflicts ?? [];
        const overflowCount = proposal.pendingOverflowCount ?? 0;
        const overflowNote = overflowCount > 0
          ? (overflowCount === 1
              ? "1 more change was left out and did not modify your memory. Answer the questions above, then send the rest."
              : `${overflowCount} more changes were left out and did not modify your memory. Answer the questions above, then send the rest.`)
          : "";
        if (pendingConflicts.length > 0 && !proposal.changes.length) {
          for (const [idx, conflict] of pendingConflicts.entries()) {
            add({
              id: crypto.randomUUID(),
              kind: "conflict",
              request,
              conflict,
              note: idx === pendingConflicts.length - 1
                ? [omitted, uncheckedNote(proposal.uncheckedFiles), overflowNote].filter(Boolean).join(" ")
                : [omitted, uncheckedNote(proposal.uncheckedFiles)].filter(Boolean).join(" "),
              state: "open",
            });
          }
          return;
        }
        if (!proposal.changes.length) {
          reply(
            [
              omitted || kept || overflowNote || (proposal.alreadyEmpty
                ? "Your memory is already empty, so there's nothing to delete."
                : "Nothing in your memory needed changing. Tell me what to add, change or forget."),
              uncheckedNote(proposal.uncheckedFiles),
            ]
              .filter(Boolean)
              .join(" "),
          );
          return;
        }
        if (proposal.changes.every((change) => change.kind === "add")) {
          if (omitted) reply(omitted);
          await save(proposal.changes, request);
          for (const [idx, conflict] of pendingConflicts.entries()) {
            add({
              id: crypto.randomUUID(),
              kind: "conflict",
              request,
              conflict,
              note: idx === pendingConflicts.length - 1 ? overflowNote : "",
              state: "open",
            });
          }
          return;
        }
        add({
          id: crypto.randomUUID(),
          kind: "proposal",
          request,
          changes: proposal.changes,
          note: [omitted, kept, uncheckedNote(proposal.uncheckedFiles), pendingConflicts.length === 0 ? overflowNote : ""].filter(Boolean).join(" "),
          state: "open",
        });
        for (const [idx, conflict] of pendingConflicts.entries()) {
          add({
            id: crypto.randomUUID(),
            kind: "conflict",
            request,
            conflict,
            note: idx === pendingConflicts.length - 1 ? overflowNote : "",
            state: "open",
          });
        }
      } catch (error) {
        // Leaving Chat stops the request. Say so for when the person comes back.
        if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
          fail("I stopped when you left. Nothing changed.", () => void prepare(request));
          return;
        }
        fail(
          error instanceof MemoryEditError
            ? error.message
            : "I couldn't work that out right now. Nothing changed.",
          () => void prepare(request),
        );
      } finally {
        preparing.current = null;
      }
    });

  const settleConflict = (id: string, state: "replaced" | "kept") =>
    setEntries((current) =>
      current.map((entry) => (entry.id === id && entry.kind === "conflict" ? { ...entry, state } : entry)),
    );

  const resolveConflictEntry = async (entry: Extract<Entry, { kind: "conflict" }>, decision: "replace" | "keep_existing") => {
    if (decision === "keep_existing") {
      settleConflict(entry.id, "kept");
      reply("Okay, kept your existing memory.");
      return;
    }
    const oldText = entry.conflict.existing.replace(/^\s*[-*+]\s+/, "").trim();
    const newText = entry.conflict.proposed.replace(/^\s*[-*+]\s+/, "").trim();
    let outcome: Awaited<ReturnType<typeof resolveMemoryEditConflict>>;
    try {
      outcome = await resolveMemoryEditConflict(openSession(), entry.conflict);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      fail(
        error instanceof MemoryEditError ? error.message : "That couldn't be saved. Nothing changed.",
        () => void run("saving", () => resolveConflictEntry(entry, "replace")),
      );
      return;
    }
    if (!outcome.ok) {
      settleConflict(entry.id, "kept");
      if (outcome.refreshed) {
        add({
          id: crypto.randomUUID(),
          kind: "conflict",
          request: entry.request,
          conflict: outcome.refreshed,
          note: "That line changed since this question was asked.",
          state: "open",
        });
      } else {
        reply("That line changed or is no longer there. Nothing changed.");
      }
      return;
    }
    settleConflict(entry.id, "replaced");
    const text = `Updated "${oldText}" to "${newText}".`;
    previous.current = { request: entry.request, reply: text };
    reply(text);
    announceMemoryEditSaved(handoff.ownerId);
  };

  const settle = (id: string, state: "confirmed" | "cancelled") =>
    setEntries((current) =>
      current.map((entry) => (entry.id === id && entry.kind === "proposal" ? { ...entry, state } : entry)),
    );

  const send = () => {
    const request = draft.trim();
    if (!request || inFlight.current) return;
    setDraft("");
    // A new request replaces a question that was never answered.
    setEntries((current) => [
      ...current.map((entry) =>
        entry.kind === "proposal" && entry.state === "open" ? { ...entry, state: "cancelled" as const } : entry,
      ),
      { id: crypto.randomUUID(), kind: "request", text: request },
    ]);
    void prepare(request);
  };

  return (
    <section
      ref={card}
      aria-label="Update memory"
      data-one-type-scale="16-14-12"
      data-testid="memory-edit-chat-card"
      className="my-3 w-full overflow-hidden rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-card/75"
    >
      <div className="flex items-start justify-between gap-3 px-4 pb-2 pt-3.5">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">What should I change?</h2>
          <p className="text-xs text-muted-foreground">
            New facts save right away. I&apos;ll ask before I change or remove anything. Not saved to chats.
          </p>
        </div>
        <Button type="button" variant="ghost" size="compact" className="-mr-2 -mt-1 shrink-0" onClick={onDone}>
          Done
        </Button>
      </div>
      {entries.length === 0 && !working ? (
        <div className="flex flex-wrap gap-2 px-4 pb-3">
          {EXAMPLES.map((example) => (
            <Button key={example} type="button" variant="outline" size="compact"
              className="h-auto max-w-full whitespace-normal py-1"
              onClick={() => {
                setDraft(example);
                input.current?.focus();
              }}>
              {example}
            </Button>
          ))}
        </div>
      ) : null}
      <div role="log" aria-label="Memory changes" className="space-y-3 px-4 pb-3 empty:hidden">
          {entries.map((entry) => {
            if (entry.kind === "conflict")
              return (
                <div
                  key={entry.id}
                  data-testid="edit-memory-pending-conflict"
                  className="space-y-3 rounded-2xl border border-[color:var(--app-card-border-standard)] p-3.5"
                >
                  <p className="text-sm font-medium break-words">{entry.conflict.question}</p>
                  {entry.note ? <p className="text-xs text-muted-foreground">{entry.note}</p> : null}
                  {entry.state === "open" ? (
                    <div className="flex flex-wrap justify-end gap-2">
                      <Button
                        type="button"
                        variant="ghost"
                        size="compact"
                        disabled={Boolean(working)}
                        onClick={() => void resolveConflictEntry(entry, "keep_existing")}
                      >
                        Keep existing
                      </Button>
                      <Button
                        type="button"
                        size="compact"
                        disabled={Boolean(working)}
                        onClick={() => {
                          if (inFlight.current) return;
                          void run("saving", () => resolveConflictEntry(entry, "replace"));
                        }}
                      >
                        Replace
                      </Button>
                    </div>
                  ) : (
                    <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      {entry.state === "replaced" ? (
                        <>
                          <Check className="size-3.5" aria-hidden="true" /> Replaced
                        </>
                      ) : (
                        "Kept existing"
                      )}
                    </p>
                  )}
                </div>
              );
            if (entry.kind === "proposal")
              return (
                <Proposal
                  key={entry.id}
                  entry={entry}
                  busy={Boolean(working)}
                  onCancel={() => {
                    settle(entry.id, "cancelled");
                    reply("Okay, nothing changed.");
                  }}
                  onConfirm={(changes) => {
                    if (inFlight.current) return;
                    settle(entry.id, "confirmed");
                    void run("saving", () => save(changes, entry.request));
                  }}
                />
              );
            if (entry.kind === "request")
              return (
                <p
                  key={entry.id}
                  className="ml-auto w-fit max-w-[85%] whitespace-pre-wrap break-words rounded-2xl bg-foreground/[0.07] px-3.5 py-2 text-sm leading-5"
                >
                  {entry.text}
                </p>
              );
            return (
              <div key={entry.id} className="max-w-[90%] space-y-2 text-sm leading-5">
                <p className="break-words">{entry.text}</p>
                {entry.kind === "failed" ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="compact"
                    disabled={Boolean(working)}
                    onClick={() => {
                      setEntries((current) => current.filter((item) => item.id !== entry.id));
                      entry.retry();
                    }}
                  >
                    Try again
                  </Button>
                ) : null}
              </div>
            );
          })}
          {working ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              {working === "reading" ? "Reading your memory" : "Saving"}
            </p>
          ) : null}
      </div>
        <form
          className="flex shrink-0 items-end gap-2 border-t border-[color:var(--app-card-border-standard)] p-3"
          onSubmit={(event) => {
            event.preventDefault();
            send();
          }}
        >
          <Textarea
            ref={input}
            aria-label="Describe what you want to change in your memory"
            placeholder="Type what to change"
            rows={2}
            maxLength={8000}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                send();
              }
            }}
            className="max-h-40 min-h-11 min-w-0 flex-1 resize-none text-sm"
          />
          <Button
            type="submit"
            size="icon-touch"
            aria-label="Send"
            disabled={!draft.trim() || Boolean(working)}
            className="shrink-0 rounded-full"
          >
            <Send className="size-4" />
          </Button>
        </form>
    </section>
  );
}
