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
import { LongListEnd, useLongList } from "@/components/app-ui/long-list";
import {
  WIKI_CARD,
  WIKI_DETAIL,
  WIKI_NAME,
  WIKI_ROW,
  WikiFolderRow,
  WikiRowIcon,
  WikiToolbar,
  wikiDate,
  wikiDetail,
} from "./memory-pages-panel";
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
      return "";
    }
  }
  return "";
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
    <span data-testid="wiki-matched-line" data-one-type-role="caption" className={WIKI_DETAIL}>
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
    </span>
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
            .filter(Boolean)
            .sort()
            .at(-1) ?? "";
        return { folder, files: sortedFiles, latestModified };
      });
  }, [overview?.pages, focusedFolder, matchedLines, searching]);

  const visibleCoreDocs = useMemo(() => {
    if (focusedFolder) return [];
    return CORE_AGENT_MARKDOWN_IDS.filter((docId) => !searching || matchedLines.has(docId));
  }, [focusedFolder, matchedLines, searching]);

  const rows = [
    ...groupedFolders.flatMap((group) =>
      focusedFolder ? group.files
        : collapsedFolders[group.folder] && !searching ? [group]
          : [group, ...group.files],
    ),
    ...visibleCoreDocs,
  ];
  const list = useLongList(rows.length, ownerId);
  const toolbarDisabled = disabled || Boolean(loadError);

  return (
    <div className="space-y-3">
      <WikiToolbar
        searchLabel="Search words in all files"
        query={filterQuery}
        onQuery={setFilterQuery}
        folder={focusedFolder ? formatFolderLabel(focusedFolder) : null}
        onUp={() => setFocusedFolder(null)}
        actions={[
          {
            id: "update",
            label: <span data-testid="wiki-edit-memory-button">Update with One</span>,
            disabled: toolbarDisabled || !ownerId || !vaultKey || !vaultOwnerToken,
            onSelect: () => {
              setDocTarget(null);
              if (ownerId && requestMemoryEdit({ ownerId, returnTo: `${window.location.pathname}${window.location.search}` })) router.push(ROUTES.HOME);
            },
          },
          {
            id: "import",
            label: "Import archive",
            disabled: toolbarDisabled,
            onSelect: () => importInputRef.current?.click(),
          },
        ]}
      />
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

      {searching && (searchLoad.busy || searchLoad.failed > 0) ? (
        <p role="status" className="px-1 text-xs text-muted-foreground">
          {searchLoad.busy
            ? "Searching inside your files"
            : `${searchLoad.failed} ${searchLoad.failed === 1 ? "file" : "files"} couldn't be searched.`}
        </p>
      ) : null}

      <div className={WIKI_CARD} aria-label="Personal wiki files">
        {rows.slice(0, list.count).map((row) => {
          if (typeof row === "string") {
            const meta = CORE_AGENT_MARKDOWN_META[row];
            const warm = ownerId ? peekCoreAgentMarkdownFile(ownerId, row) : null;
            const matched = matchedLines.get(row);
            return (
              <button
                key={row}
                type="button"
                data-testid={`wiki-core-doc-${row}`}
                disabled={busy || !vaultKey || !vaultOwnerToken}
                onClick={() => void openCoreDoc(row)}
                className={`${WIKI_ROW} disabled:opacity-50`}
              >
                <WikiRowIcon />
                <span className="min-w-0 flex-1">
                  <span data-one-type-role="label" className={WIKI_NAME}>{meta.title}</span>
                  {matched ? (
                    <MatchedLine line={matched} words={searched} />
                  ) : (
                    <span data-one-type-role="caption" className={WIKI_DETAIL}>
                      {wikiDetail(
                        meta.subtitle,
                        warm?.markdown ? `${Math.max(1, Math.round(warm.markdown.length / 1024))} KB` : null,
                        wikiDate(warm?.updatedAt),
                      )}
                    </span>
                  )}
                </span>
              </button>
            );
          }
          if ("files" in row) {
            return (
              <WikiFolderRow
                key={`folder:${row.folder}`}
                folder={row.folder}
                name={formatFolderLabel(row.folder)}
                detail={wikiDetail(`${row.files.length} ${row.files.length === 1 ? "file" : "files"}`, wikiDate(row.latestModified))}
                collapsed={Boolean(collapsedFolders[row.folder]) && !searching}
                onToggle={() => setCollapsedFolders((prev) => ({ ...prev, [row.folder]: !prev[row.folder] }))}
                onOpen={() => setFocusedFolder(row.folder)}
              />
            );
          }
          const matched = matchedLines.get(row.pageId);
          return (
            <button
              key={row.pageId}
              type="button"
              aria-label={`Open ${row.title}`}
              disabled={busy || (unavailable && !overview) || (loading && !overview)}
              onClick={() => openPage(row.pageId, row.revision)}
              className={`${WIKI_ROW} disabled:opacity-50 ${focusedFolder ? "" : "pl-8"}`}
            >
              <WikiRowIcon />
              <span className="min-w-0 flex-1">
                <span data-one-type-role="label" className={WIKI_NAME}>{row.title || row.filename}</span>
                {matched ? (
                  <MatchedLine line={matched} words={searched} />
                ) : (
                  <span data-one-type-role="caption" className={WIKI_DETAIL}>
                    {wikiDetail(stripMarkdownPreviewSyntax(row.tldr ?? ""), wikiDate(row.modifiedDate))}
                  </span>
                )}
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
          <p className="px-4 py-5 text-one-label text-muted-foreground">
            {searching
              ? "No file contains that. Search looks for whole words."
              : "No saved notes in this folder yet."}
          </p>
        ) : null}
      </div>
      <LongListEnd shown={list.count} hasMore={list.hasMore} onMore={list.showMore} />

      {/* Inline Status / Error Feedback */}
      {unavailable && !overview && !hydratingWiki ? (
        <p role="status" className="px-1 text-xs text-muted-foreground">
          Checking your Personal wiki connection
        </p>
      ) : loading && !overview && !hydratingWiki ? (
        <div
          role="status"
          aria-label="Loading personal wiki"
          data-testid="personal-wiki-cold-skeleton"
          className={WIKI_CARD}
        >
          <span className="sr-only">Opening personal wiki</span>
          {[0, 1, 2].map((row) => (
            <div key={row} className="flex h-[60px] items-center gap-3 px-4">
              <div className="size-9 shrink-0 rounded-xl bg-foreground/[0.045]" />
              <div className="h-3.5 w-40 animate-pulse rounded bg-muted/70 motion-reduce:animate-none" />
            </div>
          ))}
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
        <div className={WIKI_CARD}>
          {savedArchives.map((archive) => (
            <div
              key={archive.id}
              className="flex min-h-[60px] min-w-0 items-center justify-between gap-2 px-4 py-2"
            >
              <span data-one-type-role="label" className={`${WIKI_NAME} min-w-0`}>{archive.name}</span>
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
        <div className={WIKI_CARD}>
          <div className="flex items-center justify-between bg-muted/20 px-4 py-1.5 text-xs font-medium text-muted-foreground">
            <span>
              Pending memory updates ({overview.candidateReceipts.length})
            </span>
            <span>Confirm to sync</span>
          </div>
          {overview.candidateReceipts.map((item) => (
            <div
              key={item.receiptId}
              className="flex min-h-[60px] min-w-0 items-center justify-between gap-3 px-4 py-2"
            >
              <button
                type="button"
                className="min-w-0 flex-1 text-left"
                aria-label={`Review update: ${item.statement || memoryAreaLabel(item.domain)}`}
                onClick={() => setReviewing(item)}
              >
                <p data-one-type-role="label" className={WIKI_NAME}>
                  {item.statement || `Pending update in ${memoryAreaLabel(item.domain)}`}
                </p>
                <p data-one-type-role="caption" className={WIKI_DETAIL}>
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
