"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { requestMemoryEdit, subscribeMemoryEditSaved } from "@/lib/agent/memory-edit-handoff";
import { ROUTES } from "@/lib/navigation/routes";
import {
  FilesMarkdownDocumentSheet,
  type FilesMarkdownDocumentTarget,
} from "@/components/files/files-markdown-document-sheet";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  ChevronDown,
  ChevronRight,
  FileText,
  FolderLock,
  Pencil,
  Upload,
} from "@/components/icons";
import {
  hydrateFilesCacheFromEncryptedCache,
  hydrateFilesWikiPageFromEncryptedCache,
  peekFilesWikiOverviewCache,
  peekFilesWikiPageCache,
} from "@/lib/files/files-cache";
import {
  FilesService,
  type FileEntry,
  type WikiOverview,
  type WikiPageDetail,
  type WikiSummaryPage,
} from "@/lib/files/service";
import { loadWikiPages } from "@/lib/files/wiki/load-pages";
import {
  bestMatchingLine,
  containsEveryWord,
  highlightWords,
  searchWords,
} from "@/lib/files/wiki/word-search";
import {
  resolveWikiPageFolder,
  wikiPageSlugFilename,
} from "@/lib/files/wiki/migration-and-maintenance";
import {
  CORE_AGENT_MARKDOWN_IDS,
  CORE_AGENT_MARKDOWN_META,
  isCoreAgentMarkdownId,
  loadCoreAgentMarkdownFile,
  peekCoreAgentMarkdownFile,
  saveCoreAgentMarkdownFile,
  type CoreAgentMarkdownId,
} from "@/lib/pkm/agent-core-markdown-files";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
} from "@/lib/vault/session-epoch";
import { useVault } from "@/lib/vault/vault-context";
import type { FilesAction } from "./files-settings-panel";
import { PendingMemoryReview, memoryAreaLabel } from "./personal-wiki-pending-review";
import type { WikiCandidateItem } from "@/lib/files/service";

function formatIsoDate(statusAsOf?: string, updatedAt?: number): string {
  if (statusAsOf && /^\d{4}-\d{2}-\d{2}/.test(statusAsOf)) {
    return statusAsOf.slice(0, 10);
  }
  if (updatedAt && Number.isFinite(updatedAt) && updatedAt > 0) {
    try {
      return new Date(updatedAt).toISOString().slice(0, 10);
    } catch {
      return "—";
    }
  }
  return "—";
}

function stripMarkdownPreviewSyntax(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function formatFolderLabel(folder: string): string {
  return folder
    .split("/")
    .map((part) =>
      part
        .replace(/[-_]+/g, " ")
        .replace(/\b\w/g, (ch) => ch.toUpperCase()),
    )
    .join(" / ");
}

type EnrichedWikiFile = WikiSummaryPage & {
  resolvedFolder: string;
  filename: string;
  modifiedDate: string;
};

/** The line that matched a search, with the searched words marked. */
function MatchedLine({ line, words }: { line: string; words: readonly string[] }) {
  return (
    <p data-testid="wiki-matched-line" className="line-clamp-2 break-words text-one-caption text-muted-foreground/85">
      {highlightWords(line, words).map((segment, index) =>
        segment.hit ? (
          <mark
            key={index}
            className="rounded-sm bg-[color:var(--app-accent-tint)] px-0.5 font-medium text-foreground"
          >
            {segment.text}
          </mark>
        ) : (
          segment.text
        ),
      )}
    </p>
  );
}

export function PersonalWikiPanel({
  ownerId,
  busy,
  unavailable,
  act,
  initialDocId,
  initialPageId,
  onInitialSelectionConsumed,
}: {
  ownerId: string | undefined;
  busy: boolean;
  unavailable: boolean;
  act: FilesAction;
  initialDocId?: string | null;
  initialPageId?: string | null;
  onInitialSelectionConsumed?: () => void;
}) {
  const router = useRouter();
  const { vaultKey, vaultOwnerToken } = useVault();
  const [overview, setOverview] = useState<WikiOverview | null>(() =>
    ownerId ? peekFilesWikiOverviewCache(ownerId) : null,
  );
  const [savedArchives, setSavedArchives] = useState<FileEntry[]>([]);
  const [docTarget, setDocTarget] =
    useState<FilesMarkdownDocumentTarget | null>(null);
  const [loading, setLoading] = useState(
    () => !(ownerId && peekFilesWikiOverviewCache(ownerId)),
  );
  const [hydratingWiki, setHydratingWiki] = useState<boolean>(() =>
    Boolean(ownerId && vaultKey && !peekFilesWikiOverviewCache(ownerId)),
  );
  const [loadError, setLoadError] = useState("");
  const [confirmRollback, setConfirmRollback] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const [collapsedFolders, setCollapsedFolders] = useState<
    Record<string, boolean>
  >({});
  const [focusedFolder, setFocusedFolder] = useState<string | null>(null);
  const searched = useMemo(() => searchWords(filterQuery), [filterQuery]);
  const searching = searched.length > 0;
  const [searchPages, setSearchPages] = useState<ReadonlyMap<string, WikiPageDetail>>(new Map());
  const [searchDocs, setSearchDocs] = useState<Partial<Record<CoreAgentMarkdownId, string>>>({});
  const [searchLoad, setSearchLoad] = useState<{ busy: boolean; failed: number }>({ busy: false, failed: 0 });
  const localAbort = useRef<AbortController | null>(null);
  const getActiveSignal = useCallback(
    () => (localAbort.current ?? (localAbort.current = new AbortController())).signal,
    [],
  );
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const initialHandledRef = useRef<string | null>(null);
  const lastOwnerRef = useRef<string | undefined>(ownerId);
  const hasRenderedOverviewRef = useRef<boolean>(Boolean(overview));

  useEffect(() => {
    if (!ownerId || !vaultKey || !vaultOwnerToken) {
      setDocTarget(null);
    }
  }, [ownerId, vaultKey, vaultOwnerToken]);

  const [reviewing, setReviewing] = useState<WikiCandidateItem | null>(null);
  const loadOverview = useCallback(async (activeSignal: AbortSignal) => {
    const next = await FilesService.wikiOverview(activeSignal);
    activeSignal.throwIfAborted();
    // Saving from conversations is always on. An owner who switched it off
    // before the setting was removed is moved back on here.
    if (!next.captureOptIn) void FilesService.wikiSetOptIn(true).catch(() => undefined);
    setOverview(next);
    setLoadError("");
    setLoading(false);
    void FilesService.list("root", "", false, activeSignal)
      .then((rootList) => {
        if (activeSignal.aborted) return;
        setSavedArchives(
          rootList.entries
            .filter(
              (entry) =>
                entry.kind === "file" &&
                entry.state === "ready" &&
                /\.(zip|json)$/i.test(entry.name),
            )
            .slice(0, 5),
        );
      })
      .catch(() => undefined);
    return next;
  }, []);
  // A save made in Chat while this page is still open behind it.
  useEffect(() => subscribeMemoryEditSaved((savedOwner) => {
    if (savedOwner === ownerId && vaultKey) void loadOverview(getActiveSignal()).catch(() => undefined);
  }), [getActiveSignal, loadOverview, ownerId, vaultKey]);

  useEffect(() => {
    localAbort.current?.abort();
    const controller = new AbortController();
    localAbort.current = controller;

    if (lastOwnerRef.current !== ownerId) {
      lastOwnerRef.current = ownerId;
      setDocTarget(null);
      initialHandledRef.current = null;
      setFocusedFolder(null);
      setCollapsedFolders({});
      setFilterQuery("");
      setSearchPages(new Map());
      setSearchDocs({});
      hasRenderedOverviewRef.current = false;
    } else if (unavailable && !hasRenderedOverviewRef.current) {
      setDocTarget((prev) => (prev?.kind === "core" ? prev : null));
    }
    setConfirmRollback(false);
    if (!ownerId) {
      setOverview(null);
      hasRenderedOverviewRef.current = false;
      setLoading(false);
      setHydratingWiki(false);
      return () => {
        controller.abort();
      };
    }

    const warmOverview = peekFilesWikiOverviewCache(ownerId);
    if (warmOverview) {
      setOverview(warmOverview);
      hasRenderedOverviewRef.current = true;
      setLoading(false);
      setHydratingWiki(false);
    }

    let canceled = false;
    void (async () => {
      let currentOverview = warmOverview;
      if (
        !currentOverview &&
        vaultKey &&
        typeof hydrateFilesCacheFromEncryptedCache === "function"
      ) {
        setHydratingWiki(true);
        try {
          const hydrated = await hydrateFilesCacheFromEncryptedCache(ownerId, vaultKey);
          if (controller.signal.aborted || canceled) return;
          if (hydrated.wikiOverview) {
            currentOverview = hydrated.wikiOverview;
            hasRenderedOverviewRef.current = true;
            setOverview(hydrated.wikiOverview);
            setLoading(false);
          }
        } catch {
          // Best-effort encrypted IDB hydration.
        } finally {
          if (!controller.signal.aborted && !canceled) {
            setHydratingWiki(false);
          }
        }
      } else {
        setHydratingWiki(false);
      }

      if (controller.signal.aborted || canceled) return;

      if (unavailable) {
        if (currentOverview) {
          setOverview(currentOverview);
          hasRenderedOverviewRef.current = true;
        }
        setLoading(false);
        return;
      }

      if (!currentOverview) {
        setLoading(true);
      }
      setLoadError("");
      try {
        const next = await loadOverview(controller.signal);
        if (!controller.signal.aborted && !canceled && next) {
          hasRenderedOverviewRef.current = true;
        }
      } catch {
        if (!controller.signal.aborted && !canceled && !currentOverview) {
          setLoadError("Could not open your personal wiki right now.");
        }
      } finally {
        if (!controller.signal.aborted && !canceled) {
          setLoading(false);
        }
      }
    })();

    return () => {
      canceled = true;
      controller.abort();
    };
  }, [ownerId, unavailable, vaultKey, loadOverview]);

  const disabled = busy || unavailable || loading;

  const openCoreDoc = useCallback(
    async (docId: CoreAgentMarkdownId) => {
      if (!ownerId || !vaultKey || !vaultOwnerToken) return;
      const meta = CORE_AGENT_MARKDOWN_META[docId];
      const warm = peekCoreAgentMarkdownFile(ownerId, docId);
      if (warm) {
        setDocTarget({
          kind: "core",
          docId,
          title: meta.title,
          subtitle: meta.subtitle,
          markdown: warm.markdown,
          storedMarkdown: warm.storedMarkdown,
          persisted: warm.persisted,
          isDefaultTemplate: warm.isDefaultTemplate,
          updatedAt: warm.updatedAt,
        });
      }
      const loaded = await loadCoreAgentMarkdownFile({
        userId: ownerId,
        vaultKey,
        vaultOwnerToken,
        docId,
      });
      setDocTarget({
        kind: "core",
        docId,
        title: meta.title,
        subtitle: meta.subtitle,
        markdown: loaded.markdown,
        storedMarkdown: loaded.storedMarkdown,
        persisted: loaded.persisted,
        isDefaultTemplate: loaded.isDefaultTemplate,
        updatedAt: loaded.updatedAt,
      });
    },
    [ownerId, vaultKey, vaultOwnerToken],
  );

  const openPage = useCallback(
    async (pageId: string, expectedRevision?: number) => {
      let cachedPage = ownerId
        ? peekFilesWikiPageCache(ownerId, pageId)
        : null;
      if (
        !cachedPage &&
        ownerId &&
        vaultKey &&
        typeof hydrateFilesWikiPageFromEncryptedCache === "function"
      ) {
        cachedPage = await hydrateFilesWikiPageFromEncryptedCache(
          ownerId,
          vaultKey,
          pageId,
        ).catch(() => null);
      }
      const activeSignal = getActiveSignal();
      if (activeSignal.aborted) return;
      if (
        cachedPage &&
        (unavailable ||
          expectedRevision === undefined ||
          cachedPage.revision >= expectedRevision)
      ) {
        setDocTarget({ kind: "wiki", page: cachedPage });
        return;
      }
      if (cachedPage && !unavailable) {
        setDocTarget({ kind: "wiki", page: cachedPage });
      }
      if (unavailable) return;
      void (async () => {
        try {
          const detail = await FilesService.wikiPage(pageId, activeSignal);
          activeSignal.throwIfAborted();
          setDocTarget({ kind: "wiki", page: detail });
        } catch {
          if (!activeSignal.aborted) {
            setLoadError("Could not open note. Try again.");
          }
        }
      })();
    },
    [getActiveSignal, ownerId, unavailable, vaultKey],
  );

  useEffect(() => {
    if (!ownerId) return;
    if (isCoreAgentMarkdownId(initialDocId)) {
      if (!vaultKey || !vaultOwnerToken) return;
      const coreKey = `core:${ownerId}:${initialDocId}`;
      if (initialHandledRef.current === coreKey) return;
      initialHandledRef.current = coreKey;
      void openCoreDoc(initialDocId).finally(() => {
        onInitialSelectionConsumed?.();
      });
      return;
    }
    if (!initialPageId || (unavailable && !overview && !vaultKey)) return;
    const pageKey = `page:${ownerId}:${initialPageId}`;
    if (initialHandledRef.current === pageKey) return;
    initialHandledRef.current = pageKey;
    openPage(initialPageId);
    onInitialSelectionConsumed?.();
  }, [
    ownerId,
    unavailable,
    overview,
    vaultKey,
    vaultOwnerToken,
    initialDocId,
    initialPageId,
    openCoreDoc,
    openPage,
    onInitialSelectionConsumed,
  ]);

  // Search reads the full text of every file, so open them once a search starts.
  useEffect(() => {
    if (!searching || !ownerId || !vaultKey) return;
    const controller = new AbortController();
    setSearchLoad({ busy: true, failed: 0 });
    const docs = vaultOwnerToken
      ? CORE_AGENT_MARKDOWN_IDS.map(async (docId) => {
          const loaded = await loadCoreAgentMarkdownFile({ userId: ownerId, vaultKey, vaultOwnerToken, docId });
          if (!controller.signal.aborted)
            setSearchDocs((current) => ({ ...current, [docId]: loaded.markdown }));
        })
      : [];
    void Promise.all([
      loadWikiPages({
        ownerId,
        vaultKey,
        pages: overview?.pages ?? [],
        cachedOnly: unavailable,
        signal: controller.signal,
        onPage: (page) => setSearchPages((current) => new Map(current).set(page.pageId, page)),
      }),
      Promise.allSettled(docs),
    ])
      .then(([wiki, core]) => {
        if (controller.signal.aborted) return;
        setSearchLoad({
          busy: false,
          failed: wiki.failed + core.filter((result) => result.status === "rejected").length,
        });
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [searching, ownerId, vaultKey, vaultOwnerToken, overview?.pages, unavailable]);

  const matchedLines = useMemo(() => {
    const lines = new Map<string, string | null>();
    if (!searched.length) return lines;
    for (const page of overview?.pages ?? []) {
      const detail = searchPages.get(page.pageId);
      const content = [
        page.tldr,
        detail?.body ?? "",
        ...(detail?.claims ?? []).filter((claim) => claim.status === "active").map((claim) => claim.statement),
      ].join("\n");
      const name = `${page.title} ${wikiPageSlugFilename(page.title, page.pageId)} ${resolveWikiPageFolder(page)}`;
      if (containsEveryWord(`${name}\n${content}`, searched))
        lines.set(page.pageId, bestMatchingLine(content, searched));
    }
    for (const docId of CORE_AGENT_MARKDOWN_IDS) {
      const meta = CORE_AGENT_MARKDOWN_META[docId];
      const content = searchDocs[docId] ?? "";
      if (containsEveryWord(`${meta.title} ${meta.subtitle}\n${content}`, searched))
        lines.set(docId, bestMatchingLine(content, searched));
    }
    return lines;
  }, [overview?.pages, searchDocs, searchPages, searched]);

  const groupedFolders = useMemo(() => {
    const pages = overview?.pages ?? [];
    const seenSlugInFolder = new Map<string, number>();
    const enriched: EnrichedWikiFile[] = pages.map((page) => {
      const resolvedFolder = resolveWikiPageFolder(page);
      const baseName = wikiPageSlugFilename(page.title, page.pageId);
      const dedupeKey = `${resolvedFolder}/${baseName}`;
      const count = (seenSlugInFolder.get(dedupeKey) ?? 0) + 1;
      seenSlugInFolder.set(dedupeKey, count);
      const filename =
        count === 1 ? baseName : baseName.replace(/\.md$/i, `-${count}.md`);
      return {
        ...page,
        resolvedFolder,
        filename,
        modifiedDate: formatIsoDate(page.statusAsOf, page.updatedAt),
      };
    });

    const filtered = enriched.filter(
      (file) =>
        (!focusedFolder || file.resolvedFolder === focusedFolder) &&
        (!searching || matchedLines.has(file.pageId)),
    );

    const map = new Map<string, EnrichedWikiFile[]>();
    for (const item of filtered) {
      const list = map.get(item.resolvedFolder) ?? [];
      list.push(item);
      map.set(item.resolvedFolder, list);
    }

    return Array.from(map.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([folder, files]) => {
        const sortedFiles = [...files].sort((a, b) =>
          a.filename.localeCompare(b.filename),
        );
        const latestModified =
          sortedFiles
            .map((f) => f.modifiedDate)
            .filter((d) => d !== "—")
            .sort()
            .at(-1) ?? "—";
        return { folder, files: sortedFiles, latestModified };
      });
  }, [overview?.pages, focusedFolder, matchedLines, searching]);

  const visibleCoreDocs = useMemo(() => {
    if (focusedFolder) return [];
    return CORE_AGENT_MARKDOWN_IDS.filter((docId) => !searching || matchedLines.has(docId));
  }, [focusedFolder, matchedLines, searching]);

  return (
    <div className="space-y-3">
      {/* Compact 1-row Explorer Control Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-muted/20 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <div className="flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground">
            <button
              type="button"
              className="font-mono hover:text-foreground hover:underline"
              onClick={() => setFocusedFolder(null)}
            >
              wiki/
            </button>
            {focusedFolder ? (
              <>
                <ChevronRight className="size-3" aria-hidden="true" />
                <span className="font-mono text-foreground">
                  {focusedFolder}/
                </span>
              </>
            ) : null}
          </div>
          <Input
            type="search"
            aria-label="Search words in all files"
            placeholder="Search words in all files…"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            className="h-8 min-w-[10rem] flex-1 bg-background text-xs sm:max-w-xs"
          />
        </div>

        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
          <input
            ref={importInputRef}
            type="file"
            accept=".zip,.json,application/zip,application/json"
            aria-label="Choose ChatGPT or Claude export file"
            className="hidden"
            disabled={disabled}
            onChange={(event) => {
              const chosen = event.target.files?.[0];
              event.target.value = "";
              if (!chosen || disabled) return;
              const activeSignal = getActiveSignal();
              void act(
                async () => {
                  const uploaded = await FilesService.upload(
                    chosen,
                    "root",
                    () => undefined,
                    activeSignal,
                  );
                  await FilesService.wikiImportArchive(
                    { fileId: uploaded.id, sourceProvider: "auto" },
                    activeSignal,
                  );
                  await loadOverview(activeSignal);
                },
                "History imported into wiki",
                false,
              );
            }}
          />
          {!unavailable && !loadError ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="compact"
                data-testid="wiki-edit-memory-button"
                disabled={disabled || !ownerId || !vaultKey || !vaultOwnerToken}
                onClick={() => {
                  setDocTarget(null);
                  if (ownerId && requestMemoryEdit({ ownerId, returnTo: `${window.location.pathname}${window.location.search}` })) router.push(ROUTES.HOME);
                }}
              >
                <Pencil className="mr-1.5 size-3.5" aria-hidden="true" />
                Update with One
              </Button>
              <Button
                type="button"
                variant="outline"
                size="compact"
                disabled={disabled}
                onClick={() => importInputRef.current?.click()}
              >
                <Upload className="mr-1.5 size-3.5" aria-hidden="true" />
                Import archive
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {searching && (searchLoad.busy || searchLoad.failed > 0) ? (
        <p role="status" className="px-1 text-xs text-muted-foreground">
          {searchLoad.busy
            ? "Searching inside your files…"
            : `${searchLoad.failed} ${searchLoad.failed === 1 ? "file" : "files"} couldn't be searched.`}
        </p>
      ) : null}

      {/* Unified Nested Wiki File-System Explorer Table */}
      <div
        className="divide-y overflow-hidden rounded-2xl border"
        aria-label="Personal wiki files"
      >
        <div
          aria-hidden="true"
          className="hidden sm:flex items-center gap-3 bg-muted/30 px-4 py-2 text-xs font-medium text-muted-foreground"
        >
          <span className="min-w-0 flex-1">Name</span>
          <span className="w-24 shrink-0">Type</span>
          <span className="w-28 shrink-0">Last modified</span>
          <span className="w-16 shrink-0 text-right">Size</span>
        </div>

        {/* Nested Scope / Domain Folders + Distinct .md Files */}
        {groupedFolders.map(({ folder, files, latestModified }) => {
          const isCollapsed =
            Boolean(collapsedFolders[folder]) &&
            !searching &&
            !focusedFolder;
          return (
            <div key={folder} className="divide-y">
              <div className="flex min-w-0 items-center gap-2.5 bg-muted/10 px-3 py-2 hover:bg-muted/30 transition-colors sm:gap-3 sm:px-4">
                <button
                  type="button"
                  aria-label={`${isCollapsed ? "Expand" : "Collapse"} ${folder} folder`}
                  className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                  onClick={() =>
                    setCollapsedFolders((prev) => ({
                      ...prev,
                      [folder]: !prev[folder],
                    }))
                  }
                >
                  {isCollapsed ? (
                    <ChevronRight className="size-3.5" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="size-3.5" aria-hidden="true" />
                  )}
                </button>
                <FolderLock
                  className="size-4 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <button
                  type="button"
                  data-one-type-role="label"
                  className="min-w-0 flex-1 truncate text-left text-sm font-medium hover:underline"
                  onClick={() =>
                    setFocusedFolder((prev) =>
                      prev === folder ? null : folder,
                    )
                  }
                >
                  <span>{formatFolderLabel(folder)}</span>
                </button>
                <span className="hidden sm:inline-block w-24 shrink-0 text-xs text-muted-foreground">
                  Folder
                </span>
                <span className="hidden sm:inline-block w-28 shrink-0 font-mono text-xs text-muted-foreground">
                  {latestModified}
                </span>
                <span className="w-16 shrink-0 text-right text-xs text-muted-foreground">
                  {files.length} {files.length === 1 ? "file" : "files"}
                </span>
              </div>

              {!isCollapsed
                ? files.map((page) => (
                    <button
                      key={page.pageId}
                      type="button"
                      aria-label={`Open ${page.title}`}
                      disabled={busy || (unavailable && !overview) || (loading && !overview)}
                      onClick={() => openPage(page.pageId, page.revision)}
                      className="flex w-full min-w-0 items-center gap-2.5 py-2 pl-9 pr-3 text-left hover:bg-muted/30 transition-colors disabled:opacity-50 sm:gap-3 sm:pl-11 sm:pr-4"
                    >
                      <FileText
                        className="size-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                          <span className="truncate text-xs font-medium text-foreground">
                            {page.title || page.filename}
                          </span>
                        </div>
                        {matchedLines.get(page.pageId) ? (
                          <MatchedLine line={matchedLines.get(page.pageId)!} words={searched} />
                        ) : page.tldr ? (
                          <p className="truncate text-one-caption text-muted-foreground/85">
                            {stripMarkdownPreviewSyntax(page.tldr)}
                          </p>
                        ) : null}
                      </div>
                      <span className="hidden sm:inline-block w-24 shrink-0 text-xs text-muted-foreground">
                        Markdown
                      </span>
                      <span className="hidden sm:inline-block w-28 shrink-0 font-mono text-xs text-muted-foreground">
                        {page.modifiedDate}
                      </span>
                      <span className="w-20 shrink-0 text-right text-xs text-muted-foreground">
                        Version {page.revision}
                      </span>
                    </button>
                  ))
                : null}
            </div>
          );
        })}

        {/* Root Core Agent Markdown Files (memory.md, identity.md, soul.md, style.md) */}
        {visibleCoreDocs.map((docId) => {
          const meta = CORE_AGENT_MARKDOWN_META[docId];
          const warm = ownerId ? peekCoreAgentMarkdownFile(ownerId, docId) : null;
          const modified = warm?.updatedAt
            ? formatIsoDate(warm.updatedAt)
            : warm?.persisted
              ? "Saved"
              : "Core";
          const sizeLabel = warm?.markdown
            ? `${Math.max(1, Math.round(warm.markdown.length / 1024))} KB`
            : "Core";
          return (
            <button
              key={docId}
              type="button"
              data-testid={`wiki-core-doc-${docId}`}
              disabled={busy || !vaultKey || !vaultOwnerToken}
              onClick={() => void openCoreDoc(docId)}
              className="flex w-full min-w-0 items-center gap-2.5 px-3 py-2.5 text-left hover:bg-muted/30 transition-colors disabled:opacity-50 sm:gap-3 sm:px-4"
            >
              <FileText
                className="size-4 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                  <span className="truncate font-mono text-xs font-medium text-foreground">
                    {meta.title}
                  </span>
                  <span className="truncate text-xs text-muted-foreground">
                    {meta.subtitle}
                  </span>
                </div>
                {matchedLines.get(docId) ? (
                  <MatchedLine line={matchedLines.get(docId)!} words={searched} />
                ) : null}
              </div>
              <span className="hidden sm:inline-block w-24 shrink-0 text-xs text-muted-foreground">
                Markdown
              </span>
              <span className="hidden sm:inline-block w-28 shrink-0 font-mono text-xs text-muted-foreground">
                {modified}
              </span>
              <span className="w-16 shrink-0 text-right font-mono text-xs text-muted-foreground">
                {sizeLabel}
              </span>
            </button>
          );
        })}

        {!loading &&
        !hydratingWiki &&
        !unavailable &&
        !loadError &&
        !(searching && searchLoad.busy) &&
        groupedFolders.length === 0 &&
        visibleCoreDocs.length === 0 ? (
          <p className="p-5 text-sm text-muted-foreground">
            {searching
              ? "No file contains that. Search looks for whole words."
              : "No saved notes in this folder yet."}
          </p>
        ) : null}
      </div>

      {/* Inline Status / Error Feedback */}
      {unavailable && !overview && !hydratingWiki ? (
        <p role="status" className="px-1 text-xs text-muted-foreground">
          Checking your Personal wiki connection…
        </p>
      ) : loading && !overview && !hydratingWiki ? (
        <div
          role="status"
          aria-label="Loading personal wiki"
          data-testid="personal-wiki-cold-skeleton"
          className="overflow-hidden rounded-xl border border-border/60"
        >
          <span className="sr-only">Opening personal wiki…</span>
          <div className="divide-y divide-border/50">
            {[0, 1, 2].map((row) => (
              <div
                key={row}
                className="grid h-10 grid-cols-[minmax(0,1fr)_5.5rem] items-center gap-3 px-3.5 sm:grid-cols-[minmax(0,1fr)_6.5rem_7.5rem_4.5rem]"
              >
                <div className="h-3.5 w-44 animate-pulse rounded bg-muted/70 motion-reduce:animate-none" />
                <div className="hidden h-3 w-14 animate-pulse rounded bg-muted/60 motion-reduce:animate-none sm:block" />
                <div className="hidden h-3 w-20 animate-pulse rounded bg-muted/60 motion-reduce:animate-none sm:block" />
                <div className="ml-auto h-3 w-10 animate-pulse rounded bg-muted/60 motion-reduce:animate-none" />
              </div>
            ))}
          </div>
        </div>
      ) : loadError ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2">
          <p role="alert" className="text-xs text-muted-foreground">
            {loadError}
          </p>
          <Button
            variant="outline"
            size="compact"
            disabled={busy || unavailable}
            onClick={() => {
              const activeSignal = getActiveSignal();
              void act(
                () => loadOverview(activeSignal),
                "Personal wiki refreshed",
                false,
              );
            }}
          >
            Try again
          </Button>
        </div>
      ) : null}

      {/* Un-imported Archives Found in Root Blobstorage */}
      {savedArchives.length > 0 ? (
        <div className="divide-y rounded-xl border">
          {savedArchives.map((archive) => (
            <div
              key={archive.id}
              className="flex min-w-0 items-center justify-between gap-2 px-3 py-2 text-xs"
            >
              <span className="min-w-0 truncate font-mono">{archive.name}</span>
              <Button
                type="button"
                variant="ghost"
                size="compact"
                aria-label={`Add ${archive.name} to wiki`}
                disabled={disabled}
                onClick={() => {
                  const activeSignal = getActiveSignal();
                  void act(
                    async () => {
                      await FilesService.wikiImportArchive(
                        { fileId: archive.id, sourceProvider: "auto" },
                        activeSignal,
                      );
                      await loadOverview(activeSignal);
                    },
                    "Archive added to wiki",
                    false,
                  );
                }}
              >
                Add to wiki
              </Button>
            </div>
          ))}
        </div>
      ) : null}

      {/* Compact Pending Memory Candidate Confirmations (Only When Non-Empty) */}
      {overview && overview.candidateReceipts.length > 0 ? (
        <div className="divide-y overflow-hidden rounded-xl border">
          <div className="flex items-center justify-between bg-muted/20 px-3 py-1.5 text-xs font-medium text-muted-foreground">
            <span>
              Pending memory updates ({overview.candidateReceipts.length})
            </span>
            <span>Confirm to sync</span>
          </div>
          {overview.candidateReceipts.map((item) => (
            <div
              key={item.receiptId}
              className="flex min-w-0 items-center justify-between gap-3 px-3 py-2"
            >
              <button
                type="button"
                className="min-w-0 flex-1 text-left"
                aria-label={`Review update: ${item.statement || memoryAreaLabel(item.domain)}`}
                onClick={() => setReviewing(item)}
              >
                <p className="truncate text-xs font-medium">
                  {item.statement || `Pending update in ${memoryAreaLabel(item.domain)}`}
                </p>
                <p className="truncate text-one-caption text-muted-foreground">
                  {item.state === "private_candidate"
                    ? (item.activeRecipientCount ?? 0) > 0
                      ? `${memoryAreaLabel(item.domain)} · shared with ${item.activeRecipientCount} ${item.activeRecipientCount === 1 ? "person" : "people"}`
                      : memoryAreaLabel(item.domain)
                    : `Differs from your verified ${memoryAreaLabel(item.domain).toLowerCase()} details`}
                </p>
              </button>
              <Button
                type="button"
                variant="outline"
                size="compact"
                disabled={disabled}
                onClick={() => setReviewing(item)}
              >
                Review
              </Button>
            </div>
          ))}
        </div>
      ) : null}
      <PendingMemoryReview
        item={reviewing}
        disabled={disabled}
        onClose={() => setReviewing(null)}
        onConfirm={(item) => {
          setReviewing(null);
          const activeSignal = getActiveSignal();
          void act(
            async () => {
              await FilesService.wikiConfirmCandidate(item.receiptId, activeSignal);
              await loadOverview(activeSignal);
            },
            "Update confirmed",
            false,
          );
        }}
      />

      {/* Secondary Migration & Recovery Disclosure */}
      {overview ? (
        <details className="px-1 text-xs text-muted-foreground">
          <summary className="cursor-pointer py-1.5 font-medium hover:text-foreground">
            Migration and recovery
          </summary>
          <div className="space-y-2 pb-1 pt-1">
            {overview.migrationState === "v1_markdown_only" ? (
              <>
                <p>
                  Compile your existing classic notes into cited wiki pages and
                  verify parity before switching over.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="compact"
                  disabled={disabled}
                  onClick={() => {
                    const activeSignal = getActiveSignal();
                    void act(
                      async () => {
                        await FilesService.wikiMigrateCohort(
                          {
                            action: "compile_and_verify",
                            expectedMigrationRevision:
                              overview.migrationRevision,
                          },
                          activeSignal,
                        );
                        await loadOverview(activeSignal);
                      },
                      "Classic notes verified in wiki",
                      false,
                    );
                  }}
                >
                  Verify classic notes
                </Button>
              </>
            ) : null}

            {overview.migrationState === "dual_read_shadow_compile" ? (
              <>
                <p>
                  {overview.dualReadQualified
                    ? "Parity verified. Switch chat recall to your personal wiki while keeping classic rollback available."
                    : "Re-run verification to qualify parity before switching chat recall to your personal wiki."}
                </p>
                <div className="flex flex-wrap gap-2">
                  {overview.dualReadQualified ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="compact"
                      disabled={disabled}
                      onClick={() => {
                        const activeSignal = getActiveSignal();
                        void act(
                          async () => {
                            await FilesService.wikiMigrateCohort(
                              {
                                action: "cutover_rollback_safe",
                                expectedMigrationRevision:
                                  overview.migrationRevision,
                              },
                              activeSignal,
                            );
                            await loadOverview(activeSignal);
                          },
                          "Switched recall to personal wiki",
                          false,
                        );
                      }}
                    >
                      Use wiki as primary
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      size="compact"
                      disabled={disabled}
                      onClick={() => {
                        const activeSignal = getActiveSignal();
                        void act(
                          async () => {
                            await FilesService.wikiMigrateCohort(
                              {
                                action: "compile_and_verify",
                                expectedMigrationRevision:
                                  overview.migrationRevision,
                              },
                              activeSignal,
                            );
                            await loadOverview(activeSignal);
                          },
                          "Classic notes verified in wiki",
                          false,
                        );
                      }}
                    >
                      Re-verify classic notes
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="compact"
                    disabled={disabled}
                    onClick={() => setConfirmRollback(true)}
                  >
                    Switch back to classic notes
                  </Button>
                </div>
              </>
            ) : null}

            {overview.migrationState === "wiki_primary_with_v1_rollback" ? (
              <>
                <p>
                  Personal wiki is active with classic single-note rollback
                  available. Forgotten facts stay removed.
                </p>
                <div className="flex flex-wrap gap-2">
                  {overview.coldRecoveryQualified ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="compact"
                      disabled={disabled}
                      onClick={() => {
                        const activeSignal = getActiveSignal();
                        void act(
                          async () => {
                            await FilesService.wikiMigrateCohort(
                              {
                                action: "graduate_wiki_primary",
                                expectedMigrationRevision:
                                  overview.migrationRevision,
                              },
                              activeSignal,
                            );
                            await loadOverview(activeSignal);
                          },
                          "Classic note writer retired",
                          false,
                        );
                      }}
                    >
                      Retire classic writer
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant="outline"
                    size="compact"
                    disabled={disabled}
                    onClick={() => setConfirmRollback(true)}
                  >
                    Switch back to classic notes
                  </Button>
                </div>
              </>
            ) : null}

            {overview.migrationState === "wiki_primary" ? (
              <p>
                Personal wiki is your active memory store and classic
                single-note writes are retired.
              </p>
            ) : null}
          </div>
        </details>
      ) : null}

      <FilesMarkdownDocumentSheet
        open={docTarget !== null}
        target={docTarget}
        busy={docTarget?.kind === "core" ? busy : disabled}
        initialMode="preview"
        onClose={() => setDocTarget(null)}
        onSaveCore={async ({
          docId,
          markdown,
          expectedStoredMarkdown,
          expectedPersisted,
        }) => {
          if (!ownerId || !vaultKey || !vaultOwnerToken || !isCoreAgentMarkdownId(docId)) return false;
          const epoch = snapshotVaultSessionEpoch();
          let savedOk = false;
          await act(
            async () => {
              const saved = await saveCoreAgentMarkdownFile({
                userId: ownerId,
                vaultKey,
                vaultOwnerToken,
                docId,
                markdown,
                expectedStoredMarkdown,
                expectedPersisted,
                beforeEffect: async () => {
                  if (!isVaultSessionEpochCurrent(epoch)) {
                    throw new DOMException(
                      "Vault locked before save",
                      "AbortError",
                    );
                  }
                },
              });
              if (!saved.success || !saved.document) {
                throw new Error(saved.message ?? `Could not save ${docId}.`);
              }
              const meta = CORE_AGENT_MARKDOWN_META[docId];
              setDocTarget({
                kind: "core",
                docId,
                title: meta.title,
                subtitle: meta.subtitle,
                markdown: saved.document.markdown,
                storedMarkdown: saved.document.storedMarkdown,
                persisted: saved.document.persisted,
                isDefaultTemplate: saved.document.isDefaultTemplate,
                updatedAt: saved.document.updatedAt,
              });
              savedOk = true;
            },
            `${docId} saved`,
            false,
          );
          return savedOk;
        }}
        onSaveWiki={async ({ pageId, expectedRevision, title, tldr, body }) => {
          const activeSignal = getActiveSignal();
          let savedOk = false;
          await act(
            async () => {
              await FilesService.wikiSavePage(
                { pageId, expectedRevision, title, tldr, body },
                activeSignal,
              );
              const refreshed = await FilesService.wikiPage(
                pageId,
                activeSignal,
              );
              await loadOverview(activeSignal);
              activeSignal.throwIfAborted();
              setDocTarget({ kind: "wiki", page: refreshed });
              savedOk = true;
            },
            "Note saved",
            false,
          );
          return savedOk;
        }}
        onForgetWikiClaim={async ({ pageId, claimId }) => {
          const activeSignal = getActiveSignal();
          await act(
            async () => {
              await FilesService.wikiForgetClaim(
                { pageId, claimId },
                activeSignal,
              );
              const refreshed = await FilesService.wikiPage(
                pageId,
                activeSignal,
              );
              await loadOverview(activeSignal);
              activeSignal.throwIfAborted();
              setDocTarget({ kind: "wiki", page: refreshed });
            },
            "Fact forgotten",
            false,
          );
        }}
      />


      <AlertDialog
        open={confirmRollback}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirmRollback(false);
        }}
      >
        <AlertDialogContent data-one-type-scale="16-14-12">
          <AlertDialogHeader>
            <AlertDialogTitle>Switch back to classic notes?</AlertDialogTitle>
            <AlertDialogDescription>
              Restores classic single-note memory while keeping forgotten facts
              removed.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Stay on wiki</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={() => {
                const activeSignal = getActiveSignal();
                setConfirmRollback(false);
                void act(
                  async () => {
                    await FilesService.wikiRollbackClassic(activeSignal);
                    await loadOverview(activeSignal);
                  },
                  "Switched back to classic notes",
                  false,
                );
              }}
            >
              Switch back
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
