"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { Brain, Check, Loader2, Send, X } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { useIsMobile } from "@/hooks/use-mobile";
import {
  applyMemoryEditToWiki,
  MemoryEditError,
  proposeMemoryEdit,
  saveMemoryEdit,
  type MemoryEditChange,
  type MemoryEditExchange,
} from "@/lib/agent/memory-edit";
import { snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { ROUTES } from "@/lib/navigation/routes";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { cn } from "@/lib/utils";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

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
        <div className="flex justify-end gap-2">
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

/** A small chat for changing saved memory. Nothing here joins the chat history. */
export function EditMemorySheet({
  open,
  onOpenChange,
  ownerId,
  vaultKey,
  getToken,
  onSaved,
  backRoute = ROUTES.ONE_FILES,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  ownerId: string;
  vaultKey: string;
  getToken: () => string | null;
  onSaved?: () => Promise<unknown>;
  /** The page the sheet is opened on, so the app's Back closes it there. */
  backRoute?: string;
}) {
  const isMobile = useIsMobile();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [draft, setDraft] = useState("");
  const [working, setWorking] = useState<"" | "reading" | "saving">("");
  const previous = useRef<MemoryEditExchange | null>(null);
  const inFlight = useRef(false);
  const preparing = useRef<AbortController | null>(null);
  const listEnd = useRef<HTMLDivElement | null>(null);
  const input = useRef<HTMLTextAreaElement | null>(null);

  useBackLayer(backRoute, open ? 3 : 0, () => {
    onOpenChange(false);
    return true;
  });
  // Leaving stops an unanswered request. A save already confirmed still finishes.
  useEffect(() => () => preparing.current?.abort(), []);
  useEffect(() => {
    if (open) listEnd.current?.scrollIntoView?.({ block: "end" });
  }, [entries, working, open]);

  const openSession = useCallback(() => {
    const epoch = snapshotVaultSessionEpoch();
    const token = getToken();
    if (!token) throw new MemoryEditError("Unlock your vault, then try again.");
    return {
      userId: ownerId,
      vaultKey,
      vaultOwnerToken: token,
      isCurrent: () =>
        isVaultSessionEpochCurrent(epoch) && snapshotValidatedAuthSessionOwner()?.userId === ownerId,
    };
  }, [getToken, ownerId, vaultKey]);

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
    await onSaved?.().catch(() => undefined);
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
    await onSaved?.().catch(() => undefined);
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
        if (!proposal.changes.length) {
          reply(
            [
              omitted || kept || (proposal.alreadyEmpty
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
          return;
        }
        add({
          id: crypto.randomUUID(),
          kind: "proposal",
          request,
          changes: proposal.changes,
          note: [omitted, kept, uncheckedNote(proposal.uncheckedFiles)].filter(Boolean).join(" "),
          state: "open",
        });
      } catch (error) {
        if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) return;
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
    <Sheet open={open} onOpenChange={onOpenChange} modal={isMobile}>
      <SheetContent
        side="right"
        data-one-type-scale="16-14-12"
        data-testid="edit-memory-sheet"
        showOverlay={isMobile}
        showCloseButton={false}
        onInteractOutside={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          input.current?.focus();
        }}
        className={cn(
          "gap-0 overflow-hidden p-0",
          isMobile
            ? "w-full max-w-none border-l-0 pb-[max(var(--kb-height,0px),var(--app-safe-area-bottom-effective,0px))]"
            : "inset-y-3 right-3 h-auto w-[420px] rounded-[var(--app-card-radius-standard)] border sm:max-w-none",
        )}
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b px-4 py-3.5">
          <div className="min-w-0">
            <SheetTitle className="text-base font-semibold">Update with One</SheetTitle>
            <SheetDescription className="text-xs text-muted-foreground">
              Tell One what to add, change, or forget in your memory. Not saved to chats.
            </SheetDescription>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-touch"
            aria-label="Close edit memory"
            className="-mr-2 -mt-1.5 shrink-0 rounded-full text-muted-foreground"
            onClick={() => onOpenChange(false)}
          >
            <X className="size-4" />
          </Button>
        </div>

        <div role="log" aria-label="Memory changes" className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4">
          {entries.length === 0 && !working ? (
            <div className="flex min-h-full flex-col justify-end gap-4">
              <div className="space-y-1.5">
                <Brain className="size-5 text-muted-foreground" aria-hidden="true" />
                <p className="text-sm font-medium">What should I change?</p>
                <p className="text-sm text-muted-foreground">
                  New facts save right away. I&apos;ll ask before I change or remove anything.
                </p>
              </div>
              <div className="flex flex-col items-start gap-2">
                {EXAMPLES.map((example) => (
                  <Button
                    key={example}
                    type="button"
                    variant="outline"
                    size="compact"
                    onClick={() => {
                      setDraft(example);
                      input.current?.focus();
                    }}
                  >
                    {example}
                  </Button>
                ))}
              </div>
            </div>
          ) : null}
          {entries.map((entry) => {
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
              {working === "reading" ? "Reading your memory…" : "Saving…"}
            </p>
          ) : null}
          <div ref={listEnd} />
        </div>

        <form
          className="flex shrink-0 items-end gap-2 border-t p-3"
          onSubmit={(event) => {
            event.preventDefault();
            send();
          }}
        >
          <Textarea
            ref={input}
            aria-label="Describe what you want to change in your memory"
            placeholder="Describe what you want to change in your memory"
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
            className="max-h-40 min-h-11 flex-1 resize-none text-sm"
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
      </SheetContent>
    </Sheet>
  );
}
