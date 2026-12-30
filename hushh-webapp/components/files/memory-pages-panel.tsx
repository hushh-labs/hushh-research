"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { requestMemoryEdit } from "@/lib/agent/memory-edit-handoff";
import { ROUTES } from "@/lib/navigation/routes";
import { FilesMarkdownDocumentSheet, type FilesMarkdownDocumentTarget } from "@/components/files/files-markdown-document-sheet";
import { ActionMenu, type ActionMenuItem } from "@/components/app-ui/action-menu";
import { LongListEnd, useLongList } from "@/components/app-ui/long-list";
import {
  ArrowLeft, ChevronDown, ChevronRight, FileText, FolderLock, Loader2, MoreHorizontal, Search,
} from "@/components/icons";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatFileDate } from "@/lib/files/file-details";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import {
  CORE_AGENT_MARKDOWN_META, isCoreAgentMarkdownId, isUnwrittenCoreFile, loadCoreAgentMarkdownFile,
  peekCoreAgentMarkdownFile, saveMemoryPage,
} from "@/lib/pkm/agent-core-markdown-files";
import { memoryChangeSummary } from "@/lib/agent/memory-save-receipt";
import { loadMemoryUploads, loadMemoryV2Revisions, peekMarkdownMemory } from "@/lib/pkm/markdown-memory";
import {
  MEMORY_IMPORT_MAX_CHARS, downloadMemoryMarkdown, groupMemoryPages, memoryPageFilename,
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

/** The same card, row and toolbar shapes as the Files tab. */
export const WIKI_CARD = "divide-y divide-[color:var(--app-separator)] overflow-hidden rounded-2xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)]";
export const WIKI_ROW = "flex min-h-[60px] w-full min-w-0 items-center gap-3 px-4 py-2 text-left transition-colors hover:bg-foreground/[0.025]";
export const WIKI_NAME = "block max-w-full break-words text-left text-one-label font-medium leading-5 text-foreground";
export const WIKI_DETAIL = "mt-0.5 block break-words text-one-caption leading-4 tabular-nums text-muted-foreground";

/** One quiet line from the parts that exist. */
export function wikiDetail(...parts: Array<string | null | undefined>): string {
  return parts.filter(Boolean).map((part) => part!.replace(/\.$/, "")).join(" · ");
}

/** A saved day (`2026-12-18`), written the way Files writes dates. */
export function wikiDate(day: string | null | undefined): string | null {
  return day ? formatFileDate(new Date(`${day.slice(0, 10)}T00:00`).getTime()) : null;
}

/** One row, as in Files: search and one menu. The path shows only inside a folder. */
export function WikiToolbar({ searchLabel, query, onQuery, actions, folder, onUp }: {
  searchLabel: string;
  query: string;
  onQuery: (query: string) => void;
  actions: ActionMenuItem[];
  folder: string | null;
  onUp: () => void;
}) {
  return (
    <div className="space-y-2" data-testid="wiki-toolbar">
      <div className="flex min-w-0 items-center gap-1.5">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground/75" aria-hidden="true" />
          <Input
            role="searchbox"
            aria-label={searchLabel}
            placeholder="Search"
            value={query}
            onChange={(event) => onQuery(event.target.value)}
            className="h-11 rounded-[14px] border-[color:var(--app-card-border-standard)] bg-[color:var(--app-neutral-fill)] pl-9 pr-4 text-[16px] shadow-none sm:text-[14px]"
          />
        </div>
        <ActionMenu
          label="Personal wiki options"
          title="Personal wiki"
          triggerIcon={MoreHorizontal}
          contentClassName="[&_[role=menuitem]]:text-one-label [&_[role=menuitem]]:[@media(max-width:767px),(any-pointer:coarse)]:min-h-11"
          items={actions}
        />
      </div>
      {folder ? (
        <div className="flex min-h-11 min-w-0 items-center gap-2">
          <Button type="button" variant="ghost" size="icon-touch" aria-label="Up one level" onClick={onUp}
            className="shrink-0 rounded-full bg-[color:var(--app-neutral-fill)] text-foreground">
            <ArrowLeft className="size-4" />
          </Button>
          <nav aria-label="Folder path" className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1 text-one-label">
            <button type="button" className="min-h-11 text-left text-muted-foreground hover:text-foreground" onClick={onUp}>Personal wiki</button>
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/70" aria-hidden="true" />
            <span aria-current="page" className="min-w-0 break-words font-semibold text-foreground">{folder}</span>
          </nav>
        </div>
      ) : null}
    </div>
  );
}

export function WikiRowIcon({ folder = false }: { folder?: boolean }) {
  const Icon = folder ? FolderLock : FileText;
  return (
    <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-foreground/[0.045] text-muted-foreground" aria-hidden="true">
      <Icon className="size-[18px]" />
    </span>
  );
}

/** The whole row opens the folder. The arrow only shows or hides its pages here. */
export function WikiFolderRow({ folder, name, detail, collapsed, onToggle, onOpen }: {
  folder: string;
  name: string;
  detail: string;
  collapsed: boolean;
  onToggle: () => void;
  onOpen: () => void;
}) {
  const Arrow = collapsed ? ChevronRight : ChevronDown;
  return (
    <div className={`relative ${WIKI_ROW}`}>
      <WikiRowIcon folder />
      <div className="min-w-0 flex-1">
        <button type="button" data-one-type-role="label" className={`${WIKI_NAME} after:absolute after:inset-0 after:content-['']`} onClick={onOpen}>{name}</button>
        <span data-one-type-role="caption" className={WIKI_DETAIL}>{detail}</span>
      </div>
      <Button type="button" variant="ghost" size="icon-touch" aria-label={`${collapsed ? "Expand" : "Collapse"} ${folder} folder`}
        className="relative z-10 shrink-0 text-muted-foreground" onClick={onToggle}>
        <Arrow className="size-4" aria-hidden="true" />
      </Button>
    </div>
  );
}

/** Confidential Sandbox memory: every page of the single memory.md, in the Personal wiki layout. */
export function MemoryPagesPanel({ ownerId, initialPage, onInitialSelectionConsumed }: {
  ownerId: string | undefined;
  /** A core file id (`memory.md`) or a page slug. */
  initialPage?: string | null;
  onInitialSelectionConsumed?: () => void;
}) {
  const router = useRouter();
  const { vaultKey, vaultOwnerToken, getVaultOwnerToken } = useVault();
  const unlocked = Boolean(ownerId && vaultKey && vaultOwnerToken);
  const { pages, loading, failed, retry } = useMemoryPages({
    userId: ownerId, vaultKey, vaultOwnerToken, enabled: unlocked,
  });
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [focusedFolder, setFocusedFolder] = useState<string | null>(null);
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
    setTarget(null); setRevisions(null); setConfirmRestore(null); setHistoryOpen(false); setOlderNotes(null);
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
  const focused = folders.find(({ folder }) => folder === focusedFolder);
  const rows: Array<MemoryV2Page | (typeof folders)[number]> = focused ? focused.pages
    : [...core, ...folders.flatMap((group) => (collapsed[group.folder] ? [group] : [group, ...group.pages]))];
  const list = useLongList(searching ? results.length : rows.length, ownerId);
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
    await run("One is writing up your file", (signal) =>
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
    void run("Restoring", async () => {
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
    void run("Looking for older notes", async (signal) => {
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
    void run("Adding older notes", () => addOlderNotes({ userId: ownerId, vaultKey, vaultOwnerToken, found }));
  };

  const download = () => {
    if (!ownerId || !vaultKey || !vaultOwnerToken) return;
    void run("Preparing your file", async () => {
      const file = await downloadMemoryMarkdown({ userId: ownerId, vaultKey, vaultOwnerToken });
      return { ok: file.saved, message: file.saved ? `Saved ${file.filename}. Keep it private.` : "Nothing was saved." };
    });
  };

  const updateWithOne = () => {
    setTarget(null);
    if (ownerId && requestMemoryEdit({ ownerId, returnTo: `${window.location.pathname}${window.location.search}` })) router.push(ROUTES.HOME);
  };

  const pageRow = (page: MemoryV2Page) => {
    const filename = memoryPageFilename(page);
    const isCore = isCoreAgentMarkdownId(filename);
    return (
      <button
        key={page.slug}
        type="button"
        data-testid={isCore ? `wiki-core-doc-${filename}` : `memory-page-${page.slug}`}
        aria-label={`Open ${filename}`}
        onClick={() => openPage(page)}
        className={`${WIKI_ROW} ${isCore || focused ? "" : "pl-8"}`}
      >
        <WikiRowIcon />
        <span className="min-w-0 flex-1">
          <span data-one-type-role="label" className={WIKI_NAME}>{filename}</span>
          <span data-one-type-role="caption" className={WIKI_DETAIL}>
            {isCore ? <span className="hidden sm:inline">{wikiDetail(CORE_AGENT_MARKDOWN_META[filename].subtitle)} · </span> : null}
            {wikiDetail(isCore && isUnwrittenCoreFile(page.body) ? "Starter" : memoryPageSize(page), wikiDate(page.updated))}
          </span>
        </span>
      </button>
    );
  };

  return (
    <div className="space-y-3">
      <WikiToolbar
        searchLabel="Search your memory"
        query={query}
        onQuery={setQuery}
        folder={focused ? folderLabel(focused.folder) : null}
        onUp={() => setFocusedFolder(null)}
        actions={[
          { id: "update", label: "Update with One", onSelect: updateWithOne, disabled },
          { id: "upload", label: "Upload", onSelect: () => fileInput.current?.click(), disabled },
          { id: "history", label: historyOpen ? "Hide history" : "History", onSelect: () => void openHistory(), disabled },
          { id: "download", label: "Download", onSelect: download, disabled },
        ]}
      />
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

      {historyOpen ? (
        <section aria-label="Version history" className={`${WIKI_CARD} [&_button]:scroll-mb-[var(--app-scroll-bottom-pad,96px)]`}>
          <p className="bg-muted/20 px-3 py-1.5 text-xs font-medium text-muted-foreground">Version history · last 20</p>
          {revisions === null ? (
            <p role="status" className="px-3 py-3 text-xs text-muted-foreground">Opening versions</p>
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
                        className="mt-0.5 block text-[11px] text-muted-foreground"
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
        <div className={WIKI_CARD} aria-label="Memory search results" data-testid="memory-search-results">
          {results.length === 0 ? (
            <p className="px-4 py-5 text-one-label text-muted-foreground">Nothing in your memory says “{query.trim()}”.</p>
          ) : results.slice(0, list.count).map(({ page, lines, matches }) => (
            <div key={page.slug}>
              <button type="button" aria-label={`Open ${memoryPageFilename(page)}`} className={WIKI_ROW} onClick={() => openPage(page)}>
                <WikiRowIcon />
                <span className="min-w-0 flex-1">
                  <span data-one-type-role="label" className={WIKI_NAME}>{memoryPageFilename(page)}</span>
                  <span data-one-type-role="caption" className={WIKI_DETAIL}>{matches} {matches === 1 ? "match" : "matches"}</span>
                </span>
              </button>
              {lines.map((line) => (
                <button key={line.number} type="button" onClick={() => openPage(page, line.number)}
                  className="grid min-h-11 w-full grid-cols-[2.25rem_1fr] items-center gap-3 px-4 py-1 text-left text-one-caption hover:bg-foreground/[0.025]">
                  <span className="text-right tabular-nums text-muted-foreground/60">{line.number}</span>
                  <span className="min-w-0 break-words text-muted-foreground"><MatchedLine line={line} /></span>
                </button>
              ))}
            </div>
          ))}
        </div>
      ) : (
        <div className={WIKI_CARD} aria-label="Personal wiki files">
          {rows.slice(0, list.count).map((row) => "pages" in row ? (
            <WikiFolderRow
              key={`folder:${row.folder}`}
              folder={row.folder}
              name={folderLabel(row.folder)}
              detail={wikiDetail(`${row.pages.length} ${row.pages.length === 1 ? "file" : "files"}`, wikiDate(row.updated))}
              collapsed={Boolean(collapsed[row.folder])}
              onToggle={() => setCollapsed((value) => ({ ...value, [row.folder]: !value[row.folder] }))}
              onOpen={() => setFocusedFolder(row.folder)}
            />
          ) : pageRow(row))}
          {loading ? <p role="status" className="px-4 py-5 text-one-label text-muted-foreground">Opening your memory</p> : null}
          {!unlocked ? <p className="px-4 py-5 text-one-label text-muted-foreground">Unlock your vault to see your memory.</p> : null}
          {failed ? (
            <div className="flex items-center justify-between gap-2 px-4 py-3">
              <p role="alert" className="text-one-label text-muted-foreground">Could not open your memory right now.</p>
              <Button type="button" variant="outline" size="compact" onClick={retry}>Try again</Button>
            </div>
          ) : null}
        </div>
      )}
      <LongListEnd shown={list.count} hasMore={list.hasMore} onMore={list.showMore} />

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
