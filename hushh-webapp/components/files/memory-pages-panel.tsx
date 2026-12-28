"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EditMemorySheet } from "@/components/files/edit-memory-sheet";
import { FilesMarkdownDocumentSheet, type FilesMarkdownDocumentTarget } from "@/components/files/files-markdown-document-sheet";
import {
  ChevronDown, ChevronRight, Download, FileText, FolderLock, History, Loader2, Pencil, Upload,
} from "@/components/icons";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import {
  CORE_AGENT_MARKDOWN_META, isCoreAgentMarkdownId, isUnwrittenCoreFile, loadCoreAgentMarkdownFile,
  peekCoreAgentMarkdownFile, saveMemoryPage,
} from "@/lib/pkm/agent-core-markdown-files";
import { memoryChangeSummary } from "@/lib/agent/memory-save-receipt";
import { loadMemoryUploads, loadMemoryV2Revisions, peekMarkdownMemory } from "@/lib/pkm/markdown-memory";
import {
  MEMORY_IMPORT_MAX_CHARS, downloadMemoryMarkdown, groupMemoryPages, memoryPageFilename, memoryPagePreview,
  memoryPages, memoryPageSize, restoreMemoryRevision, searchMemoryPages, updateMemoryWithOne,
  type MemorySearchLine,
} from "@/lib/pkm/memory-pages";
import type { MemoryV2Page, MemoryV2Revision } from "@/lib/pkm/memory-v2";
import { addOlderNotes, findOlderNotes, type OlderNotesFound } from "@/lib/pkm/older-notes";
import { useMemoryPages } from "@/lib/pkm/use-memory-pages";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { useVault } from "@/lib/vault/vault-context";

const REVISION_LABELS: Record<string, string> = {
  owner_edit: "Before you edited a page",
  owner_import: "Before an upload",
  restore: "Before a restore",
  undo: "Before an undo",
  older_notes: "Before older notes were added",
  style_page: "Before style.md was added",
  style_settings: "Before a Settings change",
};

function revisionLabel(reason: string): string {
  return REVISION_LABELS[reason] ?? "Before One updated it";
}

function formatSavedAt(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value
    : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function folderLabel(folder: string): string {
  return folder.charAt(0).toUpperCase() + folder.slice(1);
}

function MatchedLine({ line }: { line: MemorySearchLine }) {
  const parts: React.ReactNode[] = [];
  let at = 0;
  for (const [start, end] of line.ranges) {
    parts.push(line.text.slice(at, start), <mark key={start} className="rounded-sm bg-[color:var(--app-accent-tint)] font-semibold text-foreground">{line.text.slice(start, end)}</mark>);
    at = end;
  }
  return <>{parts}{line.text.slice(at)}</>;
}

/** Confidential Sandbox memory: every page of the single memory.md, in the Personal wiki layout. */
export function MemoryPagesPanel({ ownerId, initialPage, onInitialSelectionConsumed }: {
  ownerId: string | undefined;
  /** A core file id (`memory.md`) or a page slug. */
  initialPage?: string | null;
  onInitialSelectionConsumed?: () => void;
}) {
  const { vaultKey, vaultOwnerToken, getVaultOwnerToken } = useVault();
  const unlocked = Boolean(ownerId && vaultKey && vaultOwnerToken);
  const { pages, loading, failed, retry } = useMemoryPages({
    userId: ownerId, vaultKey, vaultOwnerToken, enabled: unlocked,
  });
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [focusedFolder, setFocusedFolder] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [working, setWorking] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; message: string } | null>(null);
  const [revisions, setRevisions] = useState<MemoryV2Revision[] | null>(null);
  const [confirmRestore, setConfirmRestore] = useState<MemoryV2Revision | null>(null);
  const [olderNotes, setOlderNotes] = useState<OlderNotesFound | null>(null);
  const [target, setTarget] = useState<Extract<FilesMarkdownDocumentTarget, { kind: "core" }> | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const job = useRef<AbortController | null>(null);
  const tokenRef = useRef(getVaultOwnerToken);
  useEffect(() => { tokenRef.current = getVaultOwnerToken; }, [getVaultOwnerToken]);
  useEffect(() => {
    if (unlocked) return;
    job.current?.abort();
    setTarget(null); setRevisions(null); setConfirmRestore(null); setHistoryOpen(false); setEditing(false); setOlderNotes(null);
  }, [unlocked]);

  const [uploads, setUploads] = useState<Record<string, string[]>>({});
  useEffect(() => {
    if (!ownerId || !vaultKey || !vaultOwnerToken || !pages.length) { setUploads({}); return; }
    let active = true;
    // Only names a page's source, so a page opens the same without it.
    loadMemoryUploads({ userId: ownerId, vaultKey, vaultOwnerToken, pages })
      .then((found) => { if (active) setUploads(found); }).catch(() => undefined);
    return () => { active = false; };
  }, [ownerId, vaultKey, vaultOwnerToken, pages]);

  const { core, folders } = useMemo(() => groupMemoryPages(pages), [pages]);
  const results = useMemo(() => searchMemoryPages(pages, query), [pages, query]);
  const searching = Boolean(query.trim());
  const disabled = !unlocked || Boolean(working) || loading || failed;

  // Starter text carries the saved name and writing style, so read them before the first tap.
  useEffect(() => {
    if (!ownerId || !vaultKey || !vaultOwnerToken) return;
    for (const page of core) {
      const docId = memoryPageFilename(page);
      if (isCoreAgentMarkdownId(docId) && isUnwrittenCoreFile(page.body)) {
        void loadCoreAgentMarkdownFile({ userId: ownerId, vaultKey, vaultOwnerToken, docId }).catch(() => undefined);
      }
    }
  }, [core, ownerId, vaultKey, vaultOwnerToken]);

  const showPage = useCallback((page: MemoryV2Page, focusLine?: number, starter?: string) => {
    const docId = memoryPageFilename(page);
    const files = uploads[page.slug] ?? [];
    setTarget({
      kind: "core",
      docId,
      title: docId,
      subtitle: [isCoreAgentMarkdownId(docId) ? CORE_AGENT_MARKDOWN_META[docId].subtitle : page.title,
        ...(files.length ? [`From ${files.join(", ")}`] : [])].join(" · "),
      markdown: starter ?? page.body,
      storedMarkdown: page.body,
      persisted: true,
      isDefaultTemplate: starter !== undefined,
      updatedAt: page.updated,
      focusLine,
      linkedPages: pages.filter((item) => item.slug !== page.slug && page.body.includes(`[[${item.slug}]]`)),
    });
  }, [pages, uploads]);

  const opening = useRef(0);
  const openPage = useCallback((page: MemoryV2Page, focusLine?: number) => {
    const request = ++opening.current;
    const docId = memoryPageFilename(page);
    if (!ownerId || !vaultKey || !vaultOwnerToken || !isCoreAgentMarkdownId(docId) || !isUnwrittenCoreFile(page.body)) {
      showPage(page, focusLine);
      return;
    }
    const warm = peekCoreAgentMarkdownFile(ownerId, docId);
    if (warm?.isDefaultTemplate) {
      showPage(page, focusLine, warm.markdown);
      return;
    }
    const epoch = snapshotVaultSessionEpoch();
    const show = (starter?: string) => {
      if (request === opening.current && isVaultSessionEpochCurrent(epoch)) showPage(page, focusLine, starter);
    };
    void loadCoreAgentMarkdownFile({ userId: ownerId, vaultKey, vaultOwnerToken, docId })
      // A failed read shows the page as saved. Guessed settings could be saved over real ones.
      .then((doc) => show(doc.isDefaultTemplate ? doc.markdown : undefined), () => show());
  }, [ownerId, showPage, vaultKey, vaultOwnerToken]);

  const consumed = useRef<string | null>(null);
  useEffect(() => {
    if (!initialPage || !pages.length || consumed.current === initialPage) return;
    consumed.current = initialPage;
    const slug = initialPage.replace(/\.md$/i, "");
    const page = pages.find((item) => item.slug === slug);
    if (page) openPage(page);
    onInitialSelectionConsumed?.();
  }, [initialPage, pages, openPage, onInitialSelectionConsumed]);

  const run = useCallback(async (label: string, work: (signal: AbortSignal) => Promise<{ ok: boolean; message: string }>) => {
    const controller = new AbortController();
    const epoch = snapshotVaultSessionEpoch();
    job.current = controller;
    setWorking(label);
    setNotice(null);
    let outcome: { ok: boolean; message: string };
    try {
      outcome = await work(controller.signal);
    } catch {
      outcome = controller.signal.aborted
        ? { ok: false, message: "Cancelled. Nothing was changed." }
        : { ok: false, message: "Could not update your memory right now. Nothing was changed. Try again." };
    }
    if (job.current === controller) job.current = null;
    setWorking(null);
    if (!isVaultSessionEpochCurrent(epoch)) return false;
    setNotice(outcome);
    return outcome.ok;
  }, []);

  const uploadFile = useCallback(async (file: File) => {
    if (!/\.(?:md|txt)$/i.test(file.name)) {
      setNotice({ ok: false, message: "Choose a .md or .txt file." });
      return;
    }
    // UTF-8 needs at most four bytes per character, so this never refuses a valid file.
    const text = file.size > MEMORY_IMPORT_MAX_CHARS * 4 ? null : await file.text();
    if (text === null || text.length > MEMORY_IMPORT_MAX_CHARS) {
      setNotice({ ok: false, message: "That file is too long. The limit is 150,000 characters." });
      return;
    }
    if (!text.trim()) {
      setNotice({ ok: false, message: "That file is empty." });
      return;
    }
    if (text.includes("\0")) {
      setNotice({ ok: false, message: "That file isn't plain text. Choose a .md or .txt file." });
      return;
    }
    if (!ownerId || !vaultKey || !vaultOwnerToken) return;
    await run("One is writing up your file…", (signal) =>
      updateMemoryWithOne({ userId: ownerId, vaultKey, vaultOwnerToken, mode: "import", text, fileName: file.name, signal,
        readToken: () => tokenRef.current() }));
  }, [ownerId, vaultKey, vaultOwnerToken, run]);

  const openHistory = useCallback(async () => {
    if (historyOpen) { setHistoryOpen(false); return; }
    if (!ownerId || !vaultKey || !vaultOwnerToken) return;
    const epoch = snapshotVaultSessionEpoch();
    setHistoryOpen(true);
    setRevisions(null);
    try {
      const next = await loadMemoryV2Revisions({ userId: ownerId, vaultKey, vaultOwnerToken });
      if (isVaultSessionEpochCurrent(epoch)) setRevisions(next);
    } catch {
      if (!isVaultSessionEpochCurrent(epoch)) return;
      setHistoryOpen(false);
      setNotice({ ok: false, message: "Could not open version history. Try again." });
    }
  }, [historyOpen, ownerId, vaultKey, vaultOwnerToken]);

  const restore = (revision: MemoryV2Revision) => {
    setConfirmRestore(null);
    if (!ownerId || !vaultKey || !vaultOwnerToken) return;
    void run("Restoring…", async () => {
      const result = await restoreMemoryRevision({ userId: ownerId, vaultKey, vaultOwnerToken, revision });
      if (result.success) setHistoryOpen(false);
      return { ok: result.success, message: result.success
        ? `Restored the version from ${formatSavedAt(revision.saved_at)}.`
        : result.message ?? "Could not restore that version." };
    });
  };

  const lookForOlderNotes = () => {
    if (!ownerId || !vaultKey || !vaultOwnerToken) return;
    const epoch = snapshotVaultSessionEpoch();
    void run("Looking for older notes…", async (signal) => {
      const found = await findOlderNotes({ userId: ownerId, vaultKey, vaultOwnerToken, signal });
      if (!isVaultSessionEpochCurrent(epoch)) return { ok: false, message: "" };
      if (found.added.length) setOlderNotes(found);
      return { ok: found.complete || found.added.length > 0, message: found.message };
    });
  };

  const confirmOlderNotes = () => {
    const found = olderNotes;
    setOlderNotes(null);
    if (!found || !ownerId || !vaultKey || !vaultOwnerToken) return;
    void run("Adding older notes…", () => addOlderNotes({ userId: ownerId, vaultKey, vaultOwnerToken, found }));
  };

  const download = () => {
    if (!ownerId || !vaultKey || !vaultOwnerToken) return;
    void run("Preparing your file…", async () => {
      const file = await downloadMemoryMarkdown({ userId: ownerId, vaultKey, vaultOwnerToken });
      return { ok: file.saved, message: file.saved ? `Saved ${file.filename}. Keep it private.` : "Nothing was saved." };
    });
  };

  const pageRow = (page: MemoryV2Page, nested: boolean) => {
    const filename = memoryPageFilename(page);
    const isCore = isCoreAgentMarkdownId(filename);
    const preview = isCore ? "" : memoryPagePreview(page);
    return (
      <button
        key={page.slug}
        type="button"
        data-testid={isCore ? `wiki-core-doc-${filename}` : `memory-page-${page.slug}`}
        aria-label={`Open ${filename}`}
        onClick={() => openPage(page)}
        className={`flex w-full min-w-0 items-center gap-2.5 py-2.5 text-left transition-colors hover:bg-muted/30 sm:gap-3 ${
          nested ? "pl-9 pr-3 sm:pl-11 sm:pr-4" : "px-3 sm:px-4"}`}
      >
        <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <span className="truncate font-mono text-xs font-medium text-foreground">{filename}</span>
            <span className="truncate text-xs text-muted-foreground">
              {isCore ? CORE_AGENT_MARKDOWN_META[filename].subtitle : page.title}
            </span>
          </div>
          {preview ? <p className="truncate text-one-caption text-muted-foreground/85">{preview}</p> : null}
        </div>
        <span className="hidden w-24 shrink-0 text-xs text-muted-foreground sm:inline-block">Markdown</span>
        <span className="hidden w-28 shrink-0 font-mono text-xs text-muted-foreground sm:inline-block">{page.updated ?? "—"}</span>
        <span className="w-16 shrink-0 text-right font-mono text-xs text-muted-foreground">
          {isCore && isUnwrittenCoreFile(page.body) ? "Starter" : memoryPageSize(page)}
        </span>
      </button>
    );
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-muted/20 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <div className="flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground">
            <button type="button" className="font-mono hover:text-foreground hover:underline" onClick={() => setFocusedFolder(null)}>
              wiki/
            </button>
            {focusedFolder ? (
              <>
                <ChevronRight className="size-3" aria-hidden="true" />
                <span className="font-mono text-foreground">{focusedFolder}/</span>
              </>
            ) : null}
          </div>
          <Input
            aria-label="Search your memory"
            placeholder="Search your memory…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="h-8 min-w-[10rem] flex-1 bg-background text-xs sm:max-w-xs"
          />
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
          <input
            ref={fileInput}
            type="file"
            accept=".md,.txt,text/markdown,text/plain"
            aria-label="Choose a .md or .txt file to upload"
            className="hidden"
            disabled={disabled}
            onChange={(event) => {
              const chosen = event.target.files?.[0];
              event.target.value = "";
              if (chosen && !disabled) void uploadFile(chosen);
            }}
          />
          <Button type="button" variant="outline" size="compact" disabled={disabled} aria-haspopup="dialog"
            onClick={() => { setTarget(null); setEditing(true); }}>
            <Pencil className="mr-1.5 size-3.5" aria-hidden="true" />
            Update with One
          </Button>
          <Button type="button" variant="outline" size="compact" disabled={disabled} onClick={() => fileInput.current?.click()}>
            <Upload className="mr-1.5 size-3.5" aria-hidden="true" />
            Upload
          </Button>
          <Button type="button" variant="outline" size="compact" disabled={disabled} aria-expanded={historyOpen}
            onClick={() => void openHistory()}>
            <History className="mr-1.5 size-3.5" aria-hidden="true" />
            History
          </Button>
          <Button type="button" variant="outline" size="compact" disabled={disabled} onClick={download}>
            <Download className="mr-1.5 size-3.5" aria-hidden="true" />
            Download
          </Button>
        </div>
      </div>

      {historyOpen ? (
        <section aria-label="Version history" className="divide-y overflow-hidden rounded-xl border [&_button]:scroll-mb-[var(--app-scroll-bottom-pad,96px)]">
          <p className="bg-muted/20 px-3 py-1.5 text-xs font-medium text-muted-foreground">Version history · last 20</p>
          {revisions === null ? (
            <p role="status" className="px-3 py-3 text-xs text-muted-foreground">Opening versions…</p>
          ) : revisions.length === 0 ? (
            <p className="px-3 py-3 text-xs text-muted-foreground">No earlier versions yet. One is kept each time your memory changes.</p>
          ) : revisions.map((revision, index) => {
            const count = memoryPages(revision.markdown).length;
            const nextMarkdown =
              index === 0
                ? (ownerId ? peekMarkdownMemory(ownerId)?.markdown : undefined) ?? null
                : revisions[index - 1]?.markdown ?? null;
            const diffLines = nextMarkdown
              ? memoryChangeSummary(revision.markdown, nextMarkdown, 6).split("\n").filter(Boolean)
              : [];
            const summaryPreview = diffLines[0] ?? null;
            return (
              <div key={`${revision.saved_at}:${index}`} className="flex min-w-0 flex-wrap items-start justify-between gap-3 px-3 py-2">
                <details className="min-w-0 flex-1 basis-40 break-words text-xs">
                  <summary className="cursor-pointer">
                    <span className="font-medium">{formatSavedAt(revision.saved_at)}</span>
                    <span className="text-muted-foreground"> · {revisionLabel(revision.reason)} · {count} {count === 1 ? "page" : "pages"}</span>
                    {summaryPreview ? (
                      <span
                        data-testid="memory-revision-summary"
                        className="mt-0.5 block truncate text-[11px] text-muted-foreground"
                      >
                        {summaryPreview}
                      </span>
                    ) : null}
                  </summary>
                  {diffLines.length > 0 ? (
                    <div
                      data-testid="memory-revision-diff"
                      className="mt-2 space-y-0.5 rounded-lg border border-border/60 bg-muted/20 px-2.5 py-2 text-xs text-foreground"
                    >
                      <p className="text-[11px] font-medium text-muted-foreground">What changed</p>
                      <ul className="list-disc space-y-0.5 pl-4">
                        {diffLines.map((line, lineIndex) => (
                          <li key={lineIndex} className="break-words">{line}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted/30 p-2 font-mono text-xs">
                    {memoryPages(revision.markdown).map((page) => page.body).filter(Boolean).join("\n\n")}
                  </pre>
                </details>
                <Button type="button" variant="outline" size="compact" disabled={disabled}
                  aria-label={`Restore version from ${formatSavedAt(revision.saved_at)}`}
                  onClick={() => setConfirmRestore(revision)}>
                  Restore
                </Button>
              </div>
            );
          })}
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 px-3 py-2">
            <p className="min-w-0 flex-1 basis-40 text-xs text-muted-foreground">Notes from before your memory became pages are still stored.</p>
            <Button type="button" variant="outline" size="compact" disabled={disabled} onClick={lookForOlderNotes}>
              Find older notes
            </Button>
          </div>
        </section>
      ) : null}

      {working ? (
        <div role="status" className="flex items-center justify-between gap-2 rounded-xl border bg-muted/25 px-3.5 py-2 text-xs text-muted-foreground">
          <span className="flex items-center gap-2"><Loader2 className="size-3.5 animate-spin" aria-hidden="true" />{working}</span>
          {working.startsWith("One is") ? (
            <button type="button" className="font-medium text-foreground/75 hover:text-foreground" onClick={() => job.current?.abort()}>Cancel</button>
          ) : null}
        </div>
      ) : notice ? (
        <div role={notice.ok ? "status" : "alert"} data-testid="memory-notice"
          className="flex items-center justify-between gap-2 rounded-xl border bg-muted/25 px-3.5 py-2 text-xs text-muted-foreground">
          <span>{notice.message}</span>
          <button type="button" className="font-medium text-foreground/75 hover:text-foreground" onClick={() => setNotice(null)}>Dismiss</button>
        </div>
      ) : null}

      {searching ? (
        <div className="divide-y overflow-hidden rounded-2xl border" aria-label="Memory search results" data-testid="memory-search-results">
          {results.length === 0 ? (
            <p className="p-5 text-sm text-muted-foreground">Nothing in your memory says “{query.trim()}”.</p>
          ) : results.map(({ page, lines, matches }) => (
            <div key={page.slug} className="px-3 py-2.5 sm:px-4">
              <button type="button" aria-label={`Open ${memoryPageFilename(page)}`} className="flex items-baseline gap-2 text-left hover:underline" onClick={() => openPage(page)}>
                <span className="font-mono text-xs font-medium text-foreground">{memoryPageFilename(page)}</span>
                <span className="text-xs text-muted-foreground">{matches} {matches === 1 ? "match" : "matches"}</span>
              </button>
              {lines.map((line) => (
                <button key={line.number} type="button" onClick={() => openPage(page, line.number)}
                  className="grid w-full grid-cols-[2rem_1fr] gap-2 rounded py-1 text-left text-xs hover:bg-muted/30">
                  <span className="text-right font-mono tabular-nums text-muted-foreground/60">{line.number}</span>
                  <span className="break-words text-muted-foreground"><MatchedLine line={line} /></span>
                </button>
              ))}
            </div>
          ))}
        </div>
      ) : (
        <div className="divide-y overflow-hidden rounded-2xl border" aria-label="Personal wiki files">
          <div aria-hidden="true" className="hidden items-center gap-3 bg-muted/30 px-4 py-2 text-xs font-medium text-muted-foreground sm:flex">
            <span className="min-w-0 flex-1">Name</span>
            <span className="w-24 shrink-0">Type</span>
            <span className="w-28 shrink-0">Last modified</span>
            <span className="w-16 shrink-0 text-right">Size</span>
          </div>
          {focusedFolder ? null : core.map((page) => pageRow(page, false))}
          {folders.filter(({ folder }) => !focusedFolder || folder === focusedFolder).map(({ folder, pages: items, updated }) => {
            const isCollapsed = Boolean(collapsed[folder]) && !focusedFolder;
            return (
              <div key={folder} className="divide-y">
                <div className="flex min-w-0 items-center gap-2.5 bg-muted/10 px-3 py-2 transition-colors hover:bg-muted/30 sm:gap-3 sm:px-4">
                  <button type="button" aria-label={`${isCollapsed ? "Expand" : "Collapse"} ${folder} folder`}
                    className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                    onClick={() => setCollapsed((value) => ({ ...value, [folder]: !value[folder] }))}>
                    {isCollapsed ? <ChevronRight className="size-3.5" aria-hidden="true" /> : <ChevronDown className="size-3.5" aria-hidden="true" />}
                  </button>
                  <FolderLock className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <button type="button" className="flex min-w-0 flex-1 items-baseline gap-2 truncate text-left hover:underline"
                    onClick={() => setFocusedFolder((value) => (value === folder ? null : folder))}>
                    <span className="font-mono text-sm font-medium">{folder}/</span>
                    <span className="text-xs text-muted-foreground">{folderLabel(folder)}</span>
                  </button>
                  <span className="hidden w-24 shrink-0 text-xs text-muted-foreground sm:inline-block">Folder</span>
                  <span className="hidden w-28 shrink-0 font-mono text-xs text-muted-foreground sm:inline-block">{updated ?? "—"}</span>
                  <span className="w-16 shrink-0 text-right text-xs text-muted-foreground">{items.length} {items.length === 1 ? "file" : "files"}</span>
                </div>
                {isCollapsed ? null : items.map((page) => pageRow(page, true))}
              </div>
            );
          })}
          {loading ? <p role="status" className="p-5 text-sm text-muted-foreground">Opening your memory…</p> : null}
          {!unlocked ? <p className="p-5 text-sm text-muted-foreground">Unlock your vault to see your memory.</p> : null}
          {failed ? (
            <div className="flex items-center justify-between gap-2 p-4">
              <p role="alert" className="text-xs text-muted-foreground">Could not open your memory right now.</p>
              <Button type="button" variant="outline" size="compact" onClick={retry}>Try again</Button>
            </div>
          ) : null}
        </div>
      )}

      <FilesMarkdownDocumentSheet
        open={target !== null}
        target={target}
        busy={Boolean(working)}
        onClose={() => setTarget(null)}
        onOpenPage={(slug) => {
          const page = pages.find((item) => item.slug === slug);
          if (page) openPage(page);
        }}
        onSaveCore={async ({ docId, markdown, expectedStoredMarkdown }) => {
          if (!ownerId || !vaultKey || !vaultOwnerToken) return false;
          const epoch = snapshotVaultSessionEpoch();
          const slug = docId.replace(/\.md$/, "");
          const saved = await saveMemoryPage({
            userId: ownerId, vaultKey, vaultOwnerToken, slug, markdown, expectedStoredMarkdown,
            beforeEffect: async () => {
              if (!isVaultSessionEpochCurrent(epoch)) throw new DOMException("Vault locked before save", "AbortError");
            },
          }).catch(() => ({ success: false, message: `Could not save ${docId}.` }));
          if (!isVaultSessionEpochCurrent(epoch)) return false;
          if (!saved.success) {
            morphyToast.error(saved.message ?? `Could not save ${docId}.`);
            return false;
          }
          morphyToast.success(`${docId} saved`);
          const page = memoryPages(peekMarkdownMemory(ownerId)?.markdown).find((item) => item.slug === slug);
          if (page) openPage(page); else setTarget(null);
          return true;
        }}
      />

      {ownerId && vaultKey ? (
        <EditMemorySheet key={ownerId} open={editing} onOpenChange={setEditing} ownerId={ownerId}
          vaultKey={vaultKey} getToken={getVaultOwnerToken} />
      ) : null}

      <AlertDialog open={olderNotes !== null} onOpenChange={(next) => { if (!next) setOlderNotes(null); }}>
        <AlertDialogContent data-one-type-scale="16-14-12">
          <AlertDialogHeader>
            <AlertDialogTitle>Add {olderNotes?.added.length} older {olderNotes?.added.length === 1 ? "note" : "notes"}?</AlertDialogTitle>
            <AlertDialogDescription>
              {olderNotes?.message} Nothing you have now changes, and you can go back in History.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <ul aria-label="Older notes to add" tabIndex={0} className="max-h-64 list-disc space-y-1 overflow-auto rounded-lg bg-muted/30 py-2 pl-7 pr-3 text-xs">
            {olderNotes?.added.map((fact) => <li key={fact} className="break-words">{fact}</li>)}
          </ul>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={confirmOlderNotes}>Add to memory</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={confirmRestore !== null} onOpenChange={(next) => { if (!next) setConfirmRestore(null); }}>
        <AlertDialogContent data-one-type-scale="16-14-12">
          <AlertDialogHeader>
            <AlertDialogTitle>Restore this version?</AlertDialogTitle>
            <AlertDialogDescription>
              Your memory goes back to {confirmRestore ? formatSavedAt(confirmRestore.saved_at) : ""}. The current version is kept in history, so you can undo this.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => { if (confirmRestore) restore(confirmRestore); }}>Restore</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
