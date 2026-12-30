"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { Button } from "@/components/ui/button";
import { LongListEnd } from "@/components/app-ui/long-list";
import { TopBarRouteExtension } from "@/components/app-ui/top-bar-route-extension";
import { TopShellTabs } from "@/components/app-ui/top-shell-tabs";
import { SwipeViews } from "@hushh/morphy/ui/swipe-views";
import { useBackLayer } from "@/lib/navigation/back-layers";
import {
  AppPageContentRegion,
  AppPageHeaderRegion,
  AppPageShell,
} from "@/components/app-ui/app-page-shell";
import { PageHeader } from "@/components/app-ui/page-sections";
import { FilesActivationPanel } from "./files-activation-panel";
import { useAuth } from "@/hooks/use-auth";
import { useVault } from "@/lib/vault/vault-context";
import { useFilesConnection } from "@/lib/files/use-files-connection";
import { ApiService } from "@/lib/services/api-service";
import { FILES_MIGRATION_COMPLETED_EVENT } from "@/lib/services/shared-to-ace-migration-service";
import { captureProductAttempt } from "@/lib/observability/product-activity-client";
import {
  FilesLocalError,
  isFilesWakingError,
  transientFilesRead,
} from "@/lib/files/local-error";
import { withAbortDeadline } from "@/lib/utils/request-timeouts";
import { ROUTES } from "@/lib/navigation/routes";
import { FilesToolbar } from "./files-toolbar";
import { FilesMoveDialog, FilesDetailsDialog } from "./files-workspace-dialogs";
import {
  FilesMarkdownDocumentSheet,
  type FilesMarkdownDocumentTarget,
} from "./files-markdown-document-sheet";
import {
  FilesMediaPreviewSheet,
  classifyMediaPreviewKind,
  type FilesMediaPreviewTarget,
} from "./files-media-preview-sheet";
import { MemoryPagesPanel } from "./memory-pages-panel";
import { PersonalWikiPanel } from "./personal-wiki-panel";
import { FilesLinkNotice } from "./files-link-notice";
import { FilesEmptyTrash } from "./files-delete-forever";
import { useFileTextSave } from "@/lib/files/use-file-text-save";
import { useFilesContentSearch } from "@/lib/files/use-files-content-search";
import { FilesSearchResults } from "./files-search-results";
import {
  classifyFileLinkFailure,
  isFileLinkId,
  type FileLinkProblem,
} from "@/lib/files/file-link";
import { BookOpen, Check, CheckCircle2, Loader2, Trash2, X } from "@/components/icons";
import {
  FilesEntryRow,
  FilesFolderDraft,
  type FileEdit,
} from "./files-entry-row";
import {
  FilesService,
  type FileEntry,
  type FilesSettings,
} from "@/lib/files/service";
import {
  hydrateFilesCacheFromEncryptedCache,
  hydrateFilesListFolderFromEncryptedCache,
  isPreviewableTextFilename,
  peekFilesListCache,
  peekFilesSettingsCache,
  peekFilesTextCache,
  peekFilesWikiOverviewCache,
  peekFilesWikiPageCache,
} from "@/lib/files/files-cache";
import { useLocalOnboardingActionHandler } from "@/lib/agent/local-onboarding-actions";
import { rankMemoryHits, rankOverview, suggestionLimit, visibleHits } from "@/lib/files/wiki/search-suggestions";
import { searchMemoryPages } from "@/lib/pkm/memory-pages";
import { useMemoryFormat } from "@/lib/pkm/use-memory-format";
import { useMemoryPages } from "@/lib/pkm/use-memory-pages";

const PERSONAL_WIKI_FOLDER_ID = "__personal_wiki__";

const ROOT_FOLDERS = [{ id: "root", name: "Files" }];
const WIKI_FOLDERS = [
  { id: "root", name: "Files" },
  { id: PERSONAL_WIKI_FOLDER_ID, name: "Personal wiki" },
];

const FILES_TABS = {
  id: "files" as const,
  label: "Files",
  queryParam: null,
  tabs: [
    { value: "files", label: "Files", href: ROUTES.ONE_FILES },
    { value: "wiki", label: "Personal wiki", href: `${ROUTES.ONE_FILES}?folder=personal-wiki` },
  ],
};

const FILES_WAKE_RETRY_DELAYS_MS = [800, 1500, 2500, 3500, 4500, 5500, 6700, 0] as const;
const FILES_OPEN_DEADLINE_MS = 30_000;
const FILES_SLOW_LOAD_NOTICE_MS = 5_000;
const FILES_FAST_RETRY_DELAYS_MS = [600, 1800, 0] as const;

export function FilesWorkspace({
  initialFolder,
  initialDoc,
  initialPage,
  onInitialSelectionConsumed,
  wakeRetryDelaysMs = FILES_WAKE_RETRY_DELAYS_MS,
  initialFile,
  initialAction,
  onLinkCleared,
}: {
  initialFolder?: string | null;
  initialDoc?: string | null;
  initialPage?: string | null;
  onInitialSelectionConsumed?: () => void;
  wakeRetryDelaysMs?: readonly number[];
  /** `?file=<id>` from chat cards and shared links. */
  initialFile?: string | null;
  /** `?action=upload` from chat when nothing matched. */
  initialAction?: string | null;
  /** Drop link parameters from the URL once the person moves on. */
  onLinkCleared?: () => void;
} = {}) {
  const routeFolder = initialFolder ?? null;
  const routeDoc = initialDoc ?? null;
  const routePage = initialPage ?? null;

  const { userId } = useAuth();
  const { vaultKey, vaultOwnerToken } = useVault();
  const { hosting, connectionError, hydratingCache } = useFilesConnection(userId ?? undefined, vaultKey, vaultOwnerToken);
  const [entries, setEntries] = useState<FileEntry[]>(() => {
    if (!userId) return [];
    return peekFilesListCache(userId, "root", "", false)?.entries ?? [];
  });
  const [folders, setFolders] = useState(() =>
    routeFolder === "personal-wiki" ? WIKI_FOLDERS : ROOT_FOLDERS,
  );
  const [cursor, setCursor] = useState("");
  const [more, setMore] = useState<"idle" | "loading" | "failed">("idle");
  const rowsLoaded = useRef(0);
  const [trash, setTrash] = useState(false);
  const [query, setSearchText] = useState("");
  const [showAllWiki, setShowAllWiki] = useState(false);
  const setQuery = useCallback((value: string) => {
    setShowAllWiki(false);
    setSearchText(value);
  }, []);
  const [panel, setPanel] = useState<"activity" | "settings" | null>(null);
  const [previewTarget, setPreviewTarget] =
    useState<FilesMarkdownDocumentTarget | null>(null);
  const [mediaPreview, setMediaPreview] =
    useState<FilesMediaPreviewTarget | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  // One number drives both the percentage label and the bar, so they can
  // never disagree. `statusText` is only for states that are not a percentage.
  const [uploadDock, setUploadDock] = useState<{
    name: string;
    percent: number;
    state: "uploading" | "organizing" | "done" | "error";
    statusText?: string;
    destinationFolderId?: string;
    destinationFolderName?: string;
  } | null>(null);
  const [selectedWikiPageFromSearch, setSelectedWikiPageFromSearch] = useState<string | null>(null);
  const [settings, setSettings] = useState<FilesSettings | null>(() =>
    userId ? peekFilesSettingsCache(userId) : null,
  );
  const [filesActivationAvailable, setFilesActivationAvailable] =
    useState(false);
  const [message, setMessage] = useState("");
  const [waking, setWaking] = useState(false);
  const [loading, setLoading] = useState(() => {
    if (!userId || routeFolder === "personal-wiki") return false;
    return !peekFilesListCache(userId, "root", "", false);
  });
  const [busy, setBusy] = useState(false);
  const [resume, setResume] = useState<FileEntry | undefined>();
  const [edit, setEdit] = useState<FileEdit | null>(null);
  const [movePickerLoading, setMovePickerLoading] = useState(true);
  const input = useRef<HTMLInputElement>(null);
  const work = useRef(new AbortController());
  const actionPending = useRef(false);
  const parent = folders[folders.length - 1]?.id ?? "root";
  const inWikiFolder = parent === PERSONAL_WIKI_FOLDER_ID && !trash;
  const vaultUnlocked = Boolean(userId && vaultKey && vaultOwnerToken);
  const available = Boolean(vaultUnlocked && hosting);
  const memoryFormat = useMemoryFormat(userId, vaultUnlocked);
  const { pages: memoryPageList } = useMemoryPages({
    userId, vaultKey, vaultOwnerToken, enabled: memoryFormat === "v2",
  });
  const trimmedQuery = query.trim().toLocaleLowerCase();
  const visibleEntries = entries.filter((entry) =>
    entry.name.toLocaleLowerCase().includes(trimmedQuery),
  );
  const wikiSearchHits = useMemo<Array<{ pageId: string; title: string; tldr: string }>>(() => {
    if (!trimmedQuery || !userId || inWikiFolder || trash) return [];
    if (memoryFormat === "v2") {
      return rankMemoryHits(searchMemoryPages(memoryPageList, trimmedQuery), trimmedQuery);
    }
    const overview = peekFilesWikiOverviewCache(userId);
    if (!overview?.pages?.length) return [];
    const matchingPages = overview.pages.filter((page) => {
      const cachedDetail = peekFilesWikiPageCache(userId, page.pageId);
      const cachedBody = cachedDetail
        ? `${cachedDetail.body} ${cachedDetail.claims.map((c) => c.statement).join(" ")}`
        : "";
      return `${page.title} ${page.tldr ?? ""} ${cachedBody}`
        .toLocaleLowerCase()
        .includes(trimmedQuery);
    });
    return rankOverview(matchingPages, trimmedQuery);
  }, [inWikiFolder, trash, trimmedQuery, userId, memoryFormat, memoryPageList]);
  const showExplorer = vaultUnlocked && (available || hydratingCache || entries.length > 0 || inWikiFolder);
  const canToggleWiki = showExplorer && wikiSearchHits.length > suggestionLimit;
  useLocalOnboardingActionHandler("files.expand_wiki_matches", () => {
    setShowAllWiki(true);
    return { status: "succeeded", summary: "Showing all wiki matches." };
  }, { enabled: canToggleWiki && !showAllWiki });
  useLocalOnboardingActionHandler("files.collapse_wiki_matches", () => {
    setShowAllWiki(false);
    return { status: "succeeded", summary: "Showing the first five wiki matches." };
  }, { enabled: canToggleWiki && showAllWiki });
  const [slowColdLoad, setSlowColdLoad] = useState(false);
  const showColdSkeleton =
    loading && !hydratingCache && entries.length === 0 && !inWikiFolder;
  useEffect(() => {
    if (!showColdSkeleton) {
      setSlowColdLoad(false);
      return;
    }
    const timer = window.setTimeout(
      () => setSlowColdLoad(true),
      FILES_SLOW_LOAD_NOTICE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [showColdSkeleton]);
  const contentHits = useFilesContentSearch({
    query,
    hosting,
    owner: userId,
    entries,
    enabled: available && !trash && !inWikiFolder,
  });
  const switchFilesSection = useCallback((value: "files" | "wiki") => {
    setSelectMode(false);
    setSelectedIds(new Set());
    setTrash(false);
    setSelectedWikiPageFromSearch(null);
    setFolders(value === "wiki" ? [...WIKI_FOLDERS] : ROOT_FOLDERS);
    // Known before the first frame, so an unread list never looks empty.
    if (value === "files") setLoading(!userId || !peekFilesListCache(userId, "root", "", false));
  }, [userId]);

  const load = useCallback(
    async (next = "", signal = work.current.signal) => {
      if (!available) return;
      if (parent === PERSONAL_WIKI_FOLDER_ID) {
        setMessage("");
        return;
      }
      // Existing owner pods may admit one request at a time. Render the
      // library list immediately once it arrives, then hydrate settings softly.
      let page = await FilesService.list(parent, next, trash, signal);
      signal.throwIfAborted();
      // A refresh keeps every page the person already opened.
      const read = [...page.entries];
      while (!next && page.cursor && read.length < rowsLoaded.current) {
        page = await FilesService.list(parent, page.cursor, trash, signal);
        signal.throwIfAborted();
        read.push(...page.entries);
      }
      rowsLoaded.current = (next ? rowsLoaded.current : 0) + read.length;
      setEntries((previous) => (next ? [...previous, ...read] : read));
      setCursor(page.cursor);
      setMessage("");
      setWaking(false);
      setLoading(false);
      void FilesService.settings(signal)
        .then((config) => {
          if (!signal.aborted) setSettings(config);
        })
        .catch(() => undefined);
    },
    [available, parent, trash],
  );
  const loadMore = useCallback(() => {
    const signal = work.current.signal;
    setMore("loading");
    load(cursor, signal).then(
      () => { if (!signal.aborted) setMore("idle"); },
      () => { if (!signal.aborted) setMore("failed"); },
    );
  }, [cursor, load]);

  useEffect(() => {
    work.current.abort();
    work.current = new AbortController();
    const canPeekWarm = Boolean(vaultUnlocked && userId);
    // On the wiki the first list stays saved beside it, ready for the way back.
    const warmList = canPeekWarm
      ? peekFilesListCache(userId!, parent === PERSONAL_WIKI_FOLDER_ID ? "root" : parent, "", trash)
      : null;
    const warmSettings = canPeekWarm ? peekFilesSettingsCache(userId!) : null;
    setLoading(parent !== PERSONAL_WIKI_FOLDER_ID && !warmList);
    setMessage("");
    setWaking(false);
    setEntries(warmList?.entries ?? []);
    setCursor("");
    setMore("idle");
    rowsLoaded.current = 0;
    setSettings(warmSettings);
    setEdit(null);
    setResume(undefined);
    setQuery("");
    setBusy(false);
    actionPending.current = false;
    const signal = work.current.signal;
    let hasRenderedCachedList = Boolean(warmList);
    if (
      !warmList &&
      canPeekWarm &&
      !trash &&
      parent === "root" &&
      typeof hydrateFilesCacheFromEncryptedCache === "function"
    ) {
      void hydrateFilesCacheFromEncryptedCache(userId!, vaultKey)
        .then((hydrated) => {
          if (signal.aborted || !hydrated.rootList) return;
          hasRenderedCachedList = true;
          setMessage(current => current === "Couldn't reach Files right now." ? "" : current);
          setEntries((current) =>
            current.length > 0 ? current : hydrated.rootList!.entries,
          );
          setCursor((current) => current || hydrated.rootList!.cursor);
          if (hydrated.settings) {
            setSettings((current) => current ?? hydrated.settings);
          }
          setLoading(false);
        })
        .catch(() => undefined);
    } else if (
      !warmList &&
      canPeekWarm &&
      !trash &&
      parent !== PERSONAL_WIKI_FOLDER_ID &&
      typeof hydrateFilesListFolderFromEncryptedCache === "function"
    ) {
      void hydrateFilesListFolderFromEncryptedCache(
        userId!,
        vaultKey,
        parent,
      )
        .then((hydratedFolder) => {
          if (signal.aborted || !hydratedFolder) return;
          hasRenderedCachedList = true;
          setMessage(current => current === "Couldn't reach Files right now." ? "" : current);
          setEntries((current) =>
            current.length > 0 ? current : hydratedFolder.entries,
          );
          setCursor((current) => current || hydratedFolder.cursor);
          setLoading(false);
        })
        .catch(() => undefined);
    }
    if (available)
      void withAbortDeadline(async (readSignal) => {
        let wokeOnce = false;
        let reconnectedOnce = false;
        let attempt = 0;
        while (true) {
          try {
            await load("", readSignal);
            return true;
          } catch (error) {
            readSignal.throwIfAborted();
            if (!transientFilesRead(error)) throw error;
            const wakingNow = isFilesWakingError(error);
            const schedule = wakingNow ? wakeRetryDelaysMs : FILES_FAST_RETRY_DELAYS_MS;
            const delay = schedule[attempt] ?? 0;
            attempt += 1;
            if (wakingNow) {
              setWaking(true);
              if (!wokeOnce && typeof ApiService.wakePod === "function") {
                wokeOnce = true;
                void ApiService.wakePod().catch(() => undefined);
              }
            }
            if (
              hosting === "pod" &&
              !reconnectedOnce &&
              !wakingNow &&
              typeof ApiService.reconnectOwnerPod === "function"
            ) {
              reconnectedOnce = true;
              await ApiService.reconnectOwnerPod().catch(() => undefined);
              readSignal.throwIfAborted();
            }
            if (!delay) {
              if (
                hosting === "pod" &&
                !reconnectedOnce &&
                typeof ApiService.reconnectOwnerPod === "function"
              ) {
                reconnectedOnce = true;
                await ApiService.reconnectOwnerPod().catch(() => undefined);
                readSignal.throwIfAborted();
                await load("", readSignal);
                return true;
              }
              throw error;
            }
            // Retry only idempotent reads while the private library wakes.
            await new Promise((resolve) => setTimeout(resolve, delay));
            readSignal.throwIfAborted();
          }
        }
      }, FILES_OPEN_DEADLINE_MS, () => false, signal)
        .then(completed => { if (!completed) throw new Error("FILES_OPEN_TIMEOUT"); })
        .catch((error: unknown) => {
          if (!signal.aborted) {
            setWaking(false);
            if (!hasRenderedCachedList) {
              setMessage(
                error instanceof Error && error.message === "FILES_NOT_ENABLED"
                  ? "Files is not enabled yet. Review setup below."
                  : "Couldn't reach Files right now.",
              );
            }
          }
        })
        .finally(() => {
          if (!signal.aborted) setLoading(false);
        });
    return () => work.current.abort();
  }, [available, userId, vaultKey, vaultUnlocked, load, hosting, parent, trash, wakeRetryDelaysMs, setQuery]);

  useEffect(() => {
    if (!available || !userId || typeof window === "undefined") return;
    const onMigrationCompleted = (event: Event) => {
      const detail = (event as CustomEvent<{ userId?: string }>).detail;
      if (detail?.userId && detail.userId !== userId) return;
      void load("").catch(() => undefined);
    };
    window.addEventListener(FILES_MIGRATION_COMPLETED_EVENT, onMigrationCompleted);
    return () => {
      window.removeEventListener(FILES_MIGRATION_COMPLETED_EVENT, onMigrationCompleted);
    };
  }, [available, userId, load]);

  useEffect(() => {
    setFolders(routeFolder === "personal-wiki" ? WIKI_FOLDERS : ROOT_FOLDERS);
    setTrash(false);
    setPanel(null);
    setPreviewTarget(null);
  }, [userId, vaultUnlocked, routeFolder]);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    void ApiService.getPersonalAgentStatus()
      .then((status) => {
        if (!cancelled) {
          setFilesActivationAvailable(
            status.filesActivationAvailable === true,
          );
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFilesActivationAvailable(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  useBackLayer(
    ROUTES.ONE_FILES,
    // A link straight to the wiki folder leaves the way it came, not through the Files list.
    edit ? 2 : (folders.length > 1 && !(routeFolder === "personal-wiki" && folders === WIKI_FOLDERS)) || trash ? 1 : 0,
    () => {
      if (busy) return true;
      if (edit) setEdit(null);
      else if (trash) setTrash(false);
      else if (folders.length > 1)
        setFolders((current) => current.slice(0, -1));
      else return false;
      return true;
    },
  );

  // One open path for rows and for links (chat cards, notifications).
  const openEntry = (entryItem: FileEntry) => {
    if (entryItem.kind === "folder") {
      setFolders([
        ...folders,
        { id: entryItem.id, name: entryItem.name },
      ]);
      return;
    }
    if (
      entryItem.kind === "file" &&
      entryItem.state === "ready" &&
      isPreviewableTextFilename(entryItem.name) &&
      FilesService.readText
    ) {
      const warmText = userId
        ? peekFilesTextCache(
            userId,
            entryItem.id,
            entryItem.revision,
          )
        : null;
      if (warmText !== null) {
        setPreviewTarget({
          kind: "file",
          entry: entryItem,
          text: warmText,
        });
        return;
      }
      const activeSignal = work.current.signal;
      // Silent read-only open: never spam "Updating Files" on reads.
      void (async () => {
        try {
          const text = await FilesService.readText(
            entryItem,
            activeSignal,
          );
          activeSignal.throwIfAborted();
          setPreviewTarget({
            kind: "file",
            entry: entryItem,
            text,
          });
        } catch (error) {
          if (!activeSignal.aborted) {
            morphyToast.error(
              error instanceof FilesLocalError
                ? error.message
                : "Could not open document.",
            );
          }
        }
      })();
      return;
    }
    const mediaKind =
      entryItem.kind === "file" && entryItem.state === "ready"
        ? classifyMediaPreviewKind(entryItem.name, undefined, {
            includeTextAndBinary: true,
          })
        : null;
    if (mediaKind && typeof FilesService.readBytes === "function") {
      const activeSignal = work.current.signal;
      void (async () => {
        try {
          const maxBytes =
            mediaKind === "video" ? 32 * 1024 * 1024 : 16 * 1024 * 1024;
          const bytes = await FilesService.readBytes(
            entryItem,
            activeSignal,
            maxBytes,
          );
          activeSignal.throwIfAborted();
          setMediaPreview({ entry: entryItem, kind: mediaKind, bytes });
        } catch (error) {
          if (!activeSignal.aborted) {
            morphyToast.error(
              error instanceof FilesLocalError
                ? error.message
                : "Could not preview file.",
            );
          }
        }
      })();
    }
  };

  // Links into Files (chat cards, the chat Upload offer, pasted URLs) must
  // land on the file or say plainly why not; never a silent ordinary screen.
  const routeFile = initialFile ?? null;
  const [linkNotice, setLinkNotice] = useState<FileLinkProblem | "upload" | null>(
    () => (initialAction === "upload" ? "upload" : null),
  );
  const [linkAttempt, setLinkAttempt] = useState(0);
  const dismissedLink = useRef<string | null>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const openEntryRef = useRef(openEntry);
  openEntryRef.current = openEntry;
  useEffect(() => {
    if (dismissedLink.current === `${routeFile}|${initialAction}`) return;
    dismissedLink.current = null;
    if (!routeFile) {
      setLinkNotice(initialAction === "upload" ? "upload" : null);
      return;
    }
    if (!isFileLinkId(routeFile)) {
      setLinkNotice("missing");
      return;
    }
    if (!available) return;
    const controller = new AbortController();
    setLinkNotice(null);
    void FilesService.entry(routeFile, controller.signal)
      .then((entry) => {
        if (controller.signal.aborted) return;
        if (entry.state === "trashed") {
          setTrash(true);
          morphyToast.info(`${entry.name} is in Trash. Restore it to use it again.`);
          return;
        }
        openEntryRef.current(entry);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setLinkNotice(classifyFileLinkFailure(error));
      });
    return () => controller.abort();
  }, [routeFile, initialAction, available, linkAttempt]);
  const clearLink = useCallback(() => {
    dismissedLink.current = `${routeFile}|${initialAction}`;
    setLinkNotice(null);
    onLinkCleared?.();
  }, [initialAction, onLinkCleared, routeFile]);

  const saveFileText = useFileTextSave(
    useCallback((saved: FileEntry, text: string) => {
      setPreviewTarget({ kind: "file", entry: saved, text });
      setEntries((current) => current.map((item) => (item.id === saved.id ? saved : item)));
    }, []),
  );

  const activeToasts = useRef<Set<string | number>>(new Set());
  useEffect(() => {
    const toasts = activeToasts.current;
    return () => {
      for (const id of toasts) {
        morphyToast.dismiss(id);
      }
      toasts.clear();
    };
  }, []);

  const act = async (
    operation: () => Promise<unknown>,
    success: string | (() => string),
    refresh = true,
  ) => {
    if (actionPending.current) return;
    actionPending.current = true;
    setBusy(true);
    const signal = work.current.signal;
    const request = (async () => {
      await operation();
      signal.throwIfAborted();
      if (refresh) await load();
      signal.throwIfAborted();
      return typeof success === "function" ? success() : success;
    })();
    const notification = morphyToast.promise(request, {
      loading: "Updating Files",
      success: (result) => (signal.aborted ? undefined : result),
      error: (error) =>
        signal.aborted
          ? undefined
          : error instanceof FilesLocalError
            ? error.message
            : "Could not finish. Check your Files connection and try again.",
    });
    if (typeof notification === "string" || typeof notification === "number") {
      activeToasts.current.add(notification);
    }
    const retireNotification = () => {
      if (typeof notification === "string" || typeof notification === "number") {
        activeToasts.current.delete(notification);
        morphyToast.dismiss(notification);
      }
    };
    signal.addEventListener("abort", retireNotification, { once: true });
    try {
      await notification.unwrap();
      if (typeof notification === "string" || typeof notification === "number") {
        activeToasts.current.delete(notification);
      }
    } catch {
      // The shared notification owns the settled action result; retain its id
      // in activeToasts so navigating away from Files dismisses stale errors.
    } finally {
      signal.removeEventListener("abort", retireNotification);
      if (!signal.aborted) {
        actionPending.current = false;
        setBusy(false);
      }
    }
  };

  const saveEdit = () => {
    if (!edit || busy || !edit.value.trim()) return;
    const current = edit;
    const signal = work.current.signal;
    void act(async () => {
      if (current.operation === "create")
        await FilesService.createFolder(current.value.trim(), parent, signal);
      else if (current.entry)
        await FilesService.mutate(
          current.entry,
          current.operation,
          current.operation === "rename"
            ? { name: current.value.trim() }
            : { parent: current.value },
          signal,
        );
      signal.throwIfAborted();
      setEdit(null);
    }, "Files updated");
  };
  const goUp = () => {
    if (trash) setTrash(false);
    else
      setFolders((current) =>
        current.length > 1 ? current.slice(0, -1) : current,
      );
  };

  return (
    <AppPageShell as="div" width="agent" fitContent data-one-type-scale="16-14-12">
      <AppPageHeaderRegion>
        <PageHeader title="Files" titleVisuallyHidden className="sr-only" />
      </AppPageHeaderRegion>
      <AppPageContentRegion>
        {!showExplorer ? (
          <p className="text-sm text-muted-foreground">
            {connectionError ||
              (vaultKey && vaultOwnerToken
                ? "Checking your Files connection"
                : "Unlock your vault to open Files.")}
          </p>
        ) : (
          <div className="min-w-0">
            <section className="min-w-0 space-y-3" aria-label="File explorer">
              {connectionError ? (
                <p role="alert" className="text-sm text-muted-foreground">
                  {connectionError}
                </p>
              ) : null}
              {linkNotice && !message && !(inWikiFolder && linkNotice === "upload") ? (
                <FilesLinkNotice
                  notice={linkNotice}
                  busy={busy}
                  onOpenFiles={clearLink}
                  onSearch={() => {
                    clearLink();
                    searchBox.current?.focus();
                  }}
                  onRetry={() => setLinkAttempt((count) => count + 1)}
                  onUpload={() => {
                    clearLink();
                    setResume(undefined);
                    input.current?.click();
                  }}
                />
              ) : null}
              <TopBarRouteExtension width="agent">
                <div data-testid="files-section-switcher" data-top-chrome-collapse-consumer="">
                  <TopShellTabs
                    ariaLabel="Files sections navigation"
                    tabSet={{ ...FILES_TABS, activeValue: inWikiFolder ? "wiki" : "files" }}
                    disabled={busy || Boolean(edit)}
                    onValueChange={(next) => switchFilesSection(next as "files" | "wiki")}
                  />
                </div>
              </TopBarRouteExtension>
              {!inWikiFolder ? (
              <input
                ref={input}
                type="file"
                className="sr-only"
                aria-label="Choose a file to upload"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (!file) return;
                  const destinationFolderId = parent;
                  const destinationFolderName =
                    folders[folders.length - 1]?.name || "Files";
                  let uploadOutcome = "Upload complete";
                  let lastPercent = 0;
                  setUploadDock({
                    name: file.name,
                    percent: 0,
                    state: "uploading",
                    destinationFolderId,
                    destinationFolderName,
                  });
                  void act(
                    async () => {
                      const signal = work.current.signal;
                      const attempt = userId ? captureProductAttempt("files.upload", userId) : null;
                      attempt?.started();
                      try {
                        const uploaded = await FilesService.upload(
                          file,
                          parent,
                          (received) => {
                            if (!signal.aborted) {
                              const pct = file.size
                                ? Math.min(100, Math.round((received / file.size) * 100))
                                : 100;
                              lastPercent = pct;
                              const organizing = pct >= 100 && Boolean(settings?.automatic);
                              setUploadDock({
                                name: file.name,
                                percent: pct,
                                state: organizing ? "organizing" : "uploading",
                                statusText: organizing ? "Organizing into library" : undefined,
                                destinationFolderId,
                                destinationFolderName,
                              });
                            }
                          },
                          signal,
                          resume,
                        );
                        // A completed transfer is independent of automatic organization.
                        if (!signal.aborted && uploaded?.kind === "file" && uploaded.state === "ready" &&
                          uploaded.size === file.size && uploaded.received === file.size) {
                          attempt?.settled("returned");
                        }
                        if (uploaded?.organization?.state === "unconfirmed") {
                          uploadOutcome =
                            "Upload complete; organization could not be confirmed";
                        } else if (
                          uploaded?.organization?.state === "pending_delivery"
                        ) {
                          uploadOutcome =
                            "Upload complete; organization is awaiting delivery";
                        }
                        setUploadDock({
                          name: file.name,
                          percent: 100,
                          state: "done",
                          statusText:
                            uploaded?.organization?.state === "pending_delivery"
                              ? "Uploaded · organizing in background"
                              : `Saved in ${destinationFolderName}`,
                          destinationFolderId: uploaded?.parent || destinationFolderId,
                          destinationFolderName,
                        });
                      } catch (error) {
                        setUploadDock({
                          name: file.name,
                          percent: lastPercent,
                          state: "error",
                          statusText: "Upload paused or failed",
                          destinationFolderId,
                          destinationFolderName,
                        });
                        if (!signal.aborted)
                          await load().catch(() => undefined);
                        throw error;
                      }
                      signal.throwIfAborted();
                      setResume(undefined);
                    },
                    () => uploadOutcome,
                  );
                }}
              />
              ) : null}
              {uploadDock ? (
                <div
                  role="status"
                  data-testid="files-upload-dock"
                  className="fixed inset-x-4 top-[calc(var(--top-inset,0px)+0.75rem)] z-[calc(var(--z-chrome)+2)] mx-auto max-w-[22rem] rounded-2xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] p-3.5 shadow-[0_12px_32px_-8px_rgba(15,23,42,0.18)] dark:border-white/[0.12] dark:shadow-[0_14px_36px_-8px_rgba(0,0,0,0.6)]"
                >
                  <div className="flex items-start gap-2.5">
                    <span className="mt-0.5 shrink-0">
                      {uploadDock.state === "done" ? (
                        <CheckCircle2 className="size-4 text-emerald-600" aria-hidden="true" />
                      ) : uploadDock.state === "error" ? (
                        <X className="size-4 text-destructive" aria-hidden="true" />
                      ) : (
                        <Loader2 className="size-4 animate-spin text-[color:var(--app-accent)]" aria-hidden="true" />
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="break-words text-one-label font-semibold text-foreground">
                        {uploadDock.name}
                      </p>
                      <p className="mt-1 text-[11.5px] tabular-nums text-muted-foreground">
                        {uploadDock.state === "uploading"
                          ? `Uploading ${uploadDock.percent}%`
                          : uploadDock.statusText}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label="Dismiss upload status"
                      className="size-7 shrink-0 rounded-full"
                      onClick={() => setUploadDock(null)}
                    >
                      <X className="size-3.5" />
                    </Button>
                  </div>
                  <div
                    role="progressbar"
                    aria-label={`Upload progress for ${uploadDock.name}`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={uploadDock.percent}
                    data-testid="files-upload-progress"
                    className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-foreground/[0.08]"
                  >
                    {/* Painted at the same value as the label in the same frame:
                        an eased transition let "Uploading 100%" sit over a bar
                        that was still near empty. */}
                    <div
                      data-testid="files-upload-progress-fill"
                      className="h-full w-full origin-left rounded-full bg-[color:var(--app-accent)]"
                      style={{ transform: `scaleX(${Math.max(0, Math.min(1, uploadDock.percent / 100))})` }}
                    />
                  </div>
                  {uploadDock.state === "done" && uploadDock.destinationFolderId ? (
                    <div className="mt-2 flex justify-end">
                      <button
                        type="button"
                        className="text-[12px] font-medium text-[color:var(--app-accent-deep)] hover:underline dark:text-[color:var(--app-accent-bright)]"
                        onClick={() => {
                          setTrash(false);
                          if (uploadDock.destinationFolderId === "root") {
                            setFolders(ROOT_FOLDERS);
                          } else {
                            setFolders([
                              { id: "root", name: "Files" },
                              {
                                id: uploadDock.destinationFolderId!,
                                name: uploadDock.destinationFolderName || "Folder",
                              },
                            ]);
                          }
                          setUploadDock(null);
                        }}
                      >
                        Open {uploadDock.destinationFolderName || "folder"}
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}
              <SwipeViews
                panelInset="page"
                tabSetId={FILES_TABS.id}
                activeValue={inWikiFolder ? "wiki" : "files"}
                options={FILES_TABS.tabs}
                disabled={busy || Boolean(edit)}
                onSelectionChange={(next) => switchFilesSection(next as "files" | "wiki")}
                viewportMinHeight="fill"
                heightMode="active"
                holdHeightDuringTransition={false}
              >
              <div className={selectMode ? "space-y-3 pb-20" : "space-y-3"}>
              {waking && !message && entries.length === 0 ? (
                <div
                  role="status"
                  aria-live="polite"
                  data-testid="files-warming-status"
                  className="flex items-center gap-2.5 rounded-2xl bg-foreground/[0.035] px-4 py-3 text-sm text-muted-foreground"
                >
                  <span
                    aria-hidden="true"
                    className="h-2 w-2 shrink-0 rounded-full bg-amber-400 motion-safe:animate-pulse"
                  />
                  <span>Waking your private library</span>
                </div>
              ) : null}
              {message ? (
                <div
                  data-testid="files-retry-card"
                  className="rounded-2xl border border-border/70 bg-[color:var(--app-card-surface-default)] p-4 sm:p-5 space-y-3"
                >
                  <div className="space-y-1">
                    <p role="status" data-one-type-role="body" className="text-sm font-medium text-foreground">
                      {message}
                    </p>
                    {message === "Couldn't reach Files right now." ? (
                      <p data-one-type-role="caption" className="text-xs leading-relaxed text-muted-foreground">
                        Your private library took longer than usual to respond. Try again, or check Hosting.
                      </p>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        void act(
                          () => ApiService.reconnectOwnerPod(),
                          "Files connected",
                          true,
                        )
                      }
                    >
                      Try again
                    </Button>
                    <Button size="sm" variant="outline" asChild>
                      <Link href={ROUTES.PROFILE_HOSTING}>Hosting</Link>
                    </Button>
                  </div>
                </div>
              ) : null}
              <FilesToolbar
                searchRef={searchBox}
                folders={inWikiFolder ? ROOT_FOLDERS : folders}
                trash={trash}
                query={query}
                loading={loading}
                locked={busy || Boolean(edit)}
                blocked={Boolean(message)}
                selectMode={selectMode}
                canSelect={visibleEntries.length > 0 && !message}
                onToggleSelectMode={() => {
                  setSelectMode((current) => {
                    if (current) setSelectedIds(new Set());
                    return !current;
                  });
                }}
                onUp={goUp}
                onFolder={(index) => {
                  setSelectMode(false);
                  setSelectedIds(new Set());
                  setTrash(false);
                  setFolders(folders.slice(0, index + 1));
                }}
                onTrash={() => {
                  setSelectMode(false);
                  setSelectedIds(new Set());
                  setTrash(!trash);
                }}
                onSettings={() => setPanel("settings")}
                onActivity={() => setPanel("activity")}
                onQuery={setQuery}
                onRefresh={() =>
                  void act(() => load(), "Files refreshed", false)
                }
                onUpload={() => {
                  setResume(undefined);
                  input.current?.click();
                }}
                onNewFolder={() => setEdit({ operation: "create", value: "" })}
              />
              {showColdSkeleton ? (
                <div
                  role="status"
                  aria-label="Loading files"
                  data-testid="files-cold-skeleton"
                  className="overflow-hidden rounded-2xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)]"
                >
                  <span className="sr-only">Opening Files</span>
                  {slowColdLoad ? (
                    <div className="flex items-center justify-between gap-3 border-b border-border/50 px-3.5 py-2.5 text-xs text-muted-foreground">
                      <span>Still loading your files</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setSlowColdLoad(false);
                          void load();
                        }}
                      >
                        Retry
                      </Button>
                    </div>
                  ) : null}
                  <div className="divide-y divide-[color:var(--app-separator)]">
                    {[0, 1, 2].map((row) => (
                      <div key={row} className="flex h-[60px] items-center gap-3 px-4">
                        <div className="size-9 shrink-0 rounded-xl bg-foreground/[0.045]" />
                        <div className="h-3.5 w-40 animate-pulse rounded bg-muted/70 motion-reduce:animate-none" />
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
              {showColdSkeleton ? null : (
              <div
                className="divide-y divide-[color:var(--app-separator)] overflow-hidden rounded-2xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)]"
                aria-label={trash ? "Trash" : "Files and folders"}
              >
                {edit?.operation === "create" ? (
                  <FilesFolderDraft
                    value={edit.value}
                    busy={busy}
                    onChange={(value) => setEdit({ ...edit, value })}
                    onSave={saveEdit}
                    onCancel={() => setEdit(null)}
                  />
                ) : null}
                <FilesSearchResults
                  hits={contentHits}
                  shownIds={new Set(visibleEntries.map((item) => item.id))}
                  onOpen={(hit) => openEntryRef.current(hit)}
                />
                {wikiSearchHits.length > 0 ? (
                  <div className="bg-foreground/[0.015]" data-testid="files-wiki-search-hits">
                    <div className="px-4 pb-1 pt-3 text-one-caption font-semibold text-muted-foreground">
                      Personal wiki matches
                    </div>
                    {canToggleWiki && (showAllWiki ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11 px-4"
                        data-voice-control-id="files-show-fewer-wiki-matches"
                        aria-expanded={true}
                        onClick={() => setShowAllWiki(false)}
                      >
                        Show fewer
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11 px-4"
                        data-voice-control-id="files-show-all-wiki-matches"
                        aria-expanded={false}
                        onClick={() => setShowAllWiki(true)}
                      >
                        Show all {wikiSearchHits.length} matches
                      </Button>
                    ))}
                    {visibleHits(wikiSearchHits, showAllWiki).map((page) => (
                      <button
                        key={`wiki-hit:${page.pageId}`}
                        type="button"
                        className="flex min-h-[60px] w-full items-center gap-3 px-4 py-2 text-left transition-colors hover:bg-foreground/[0.03]"
                        onClick={() => {
                          setSelectedWikiPageFromSearch(page.pageId);
                          setQuery("");
                          setFolders([...WIKI_FOLDERS]);
                        }}
                      >
                        <span className="flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]">
                          <BookOpen className="size-4" aria-hidden="true" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span
                            data-one-type-role="label"
                            className="block break-words text-one-label font-medium text-foreground"
                          >
                            {page.title}
                          </span>
                          {page.tldr ? (
                            <span
                              data-one-type-role="caption"
                              className="block break-words text-one-caption text-muted-foreground"
                            >
                              {page.tldr}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    ))}
                  </div>
                ) : null}
                {visibleEntries.map((entry) => {
                  const isSelected = selectedIds.has(entry.id);
                  const rowNode = (
                  <FilesEntryRow
                    key={`${userId}:${parent}:${entry.id}`}
                    entry={entry}
                    busy={
                      busy ||
                      Boolean(
                        edit &&
                        !(
                          edit.operation === "rename" &&
                          edit.entry?.id === entry.id
                        ),
                      )
                    }
                    trash={trash}
                    signal={work.current.signal}
                    settings={settings}
                    ancestorExcluded={folders.some((folder) =>
                      settings?.excluded.includes(folder.id),
                    )}
                    rename={
                      edit?.operation === "rename" &&
                      edit.entry?.id === entry.id
                        ? edit.value
                        : null
                    }
                    onRenameChange={(value) =>
                      setEdit((current) =>
                        current ? { ...current, value } : null,
                      )
                    }
                    onRenameSave={saveEdit}
                    onRenameCancel={() => setEdit(null)}
                    act={act}
                    setEdit={(next) => {
                      if (next.operation === "move") setMovePickerLoading(true);
                      setEdit(next);
                    }}
                    onOpen={(entryItem) => {
                      if (selectMode) {
                        setSelectedIds((prev) => {
                          const next = new Set(prev);
                          if (next.has(entryItem.id)) next.delete(entryItem.id);
                          else next.add(entryItem.id);
                          return next;
                        });
                        return;
                      }
                      openEntry(entryItem);
                    }}
                    onResume={(file) => {
                      setResume(file);
                      input.current?.click();
                    }}
                  />
                  );
                  if (!selectMode) return rowNode;
                  return (
                    <div
                      key={`sel:${userId}:${parent}:${entry.id}`}
                      className="flex min-w-0 items-center"
                    >
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={isSelected}
                        aria-label={`Select ${entry.name}`}
                        onClick={() => {
                          setSelectedIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(entry.id)) next.delete(entry.id);
                            else next.add(entry.id);
                            return next;
                          });
                        }}
                        className="ml-3 flex size-6 shrink-0 items-center justify-center rounded-full border border-[color:var(--app-card-border-standard)] transition-colors data-[selected=true]:border-[color:var(--app-accent)] data-[selected=true]:bg-[color:var(--app-accent)] data-[selected=true]:text-white"
                        data-selected={isSelected ? "true" : undefined}
                      >
                        {isSelected ? <Check className="size-3.5" aria-hidden="true" /> : null}
                      </button>
                      <div className="min-w-0 flex-1">{rowNode}</div>
                    </div>
                  );
                })}
                {trash && !loading && !message ? (
                  <div className="px-3 py-2.5 empty:hidden">
                    <FilesEmptyTrash
                      entries={visibleEntries}
                      busy={busy}
                      act={act}
                      signal={work.current.signal}
                    />
                  </div>
                ) : null}
                {!visibleEntries.length && !wikiSearchHits.length && !contentHits.length && !message && !loading && !inWikiFolder ? (
                  <p className="px-4 py-5 text-one-label text-muted-foreground">
                    {query
                      ? "No matching files or wiki notes found."
                      : trash
                        ? "No trashed files in this folder."
                        : "Upload a file or create your first folder."}
                  </p>
                ) : null}
              </div>
              )}
              {cursor && trimmedQuery ? (
                <Button
                  variant="outline"
                  disabled={busy || Boolean(edit) || more === "loading"}
                  onClick={loadMore}
                >
                  Show more
                </Button>
              ) : (
                <LongListEnd
                  shown={entries.length}
                  hasMore={Boolean(cursor) && !inWikiFolder}
                  onMore={loadMore}
                  loading={more === "loading" || busy || Boolean(edit)}
                  error={more === "failed" ? "More files could not be loaded." : null}
                />
              )}
            {message && filesActivationAvailable ? (
              <FilesActivationPanel
                disabled={busy}
                onScheduled={() => void load().catch(() => undefined)}
              />
            ) : null}
              </div>
              <div>
              {inWikiFolder ? (
                <div
                  className="min-w-0"
                  aria-label="Personal wiki folder"
                  data-testid="files-personal-wiki-view"
                >
                  {memoryFormat === null && vaultUnlocked ? (
                    <p role="status" className="px-1 text-xs text-muted-foreground">Opening Personal wiki</p>
                  ) : memoryFormat === "v2" ? (
                  <MemoryPagesPanel
                    key={`memory-inline:${userId}`}
                    ownerId={userId ?? undefined}
                    initialPage={selectedWikiPageFromSearch ?? routeDoc ?? routePage}
                    onInitialSelectionConsumed={() => {
                      if (selectedWikiPageFromSearch) setSelectedWikiPageFromSearch(null);
                      if (routeDoc || routePage) onInitialSelectionConsumed?.();
                    }}
                  />
                  ) : (
                  <PersonalWikiPanel
                    key={`wiki-inline:${userId}`}
                    ownerId={userId ?? undefined}
                    busy={busy || Boolean(edit)}
                    unavailable={!available || Boolean(message)}
                    act={act}
                    initialDocId={routeDoc}
                    initialPageId={selectedWikiPageFromSearch ?? routePage}
                    onInitialSelectionConsumed={() => {
                      if (selectedWikiPageFromSearch) {
                        setSelectedWikiPageFromSearch(null);
                      }
                      if (routeDoc || routePage) {
                        onInitialSelectionConsumed?.();
                      }
                    }}
                  />
                  )}
                </div>
              ) : null}
              </div>
              </SwipeViews>
              {selectMode && selectedIds.size > 0 && !inWikiFolder ? (
                <div
                  data-testid="files-bulk-action-bar"
                  className="-mt-[4.5rem] sticky bottom-[calc(var(--app-bottom-content-clearance,8rem)+0.5rem)] z-20 flex items-center justify-between gap-3 rounded-2xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] px-4 py-2.5 shadow-[0_8px_24px_-8px_rgba(15,23,42,0.16)]"
                >
                  <span className="text-one-label font-semibold tabular-nums text-foreground">
                    {selectedIds.size} selected
                  </span>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="compact"
                      disabled={busy}
                      onClick={() => {
                        setSelectedIds(new Set());
                        setSelectMode(false);
                      }}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="compact"
                      disabled={busy}
                      className="text-destructive hover:text-destructive"
                      onClick={() => {
                        const targets = entries.filter((item) => selectedIds.has(item.id));
                        if (!targets.length) return;
                        const op = trash ? "restore" : "trash";
                        void act(
                          async () => {
                            for (const item of targets) {
                              await FilesService.mutate(item, op, {}, work.current.signal);
                            }
                            setSelectedIds(new Set());
                            setSelectMode(false);
                          },
                          op === "trash"
                            ? `Moved ${targets.length} item${targets.length === 1 ? "" : "s"} to Trash`
                            : `Restored ${targets.length} item${targets.length === 1 ? "" : "s"}`,
                        );
                      }}
                    >
                      <Trash2 className="mr-1.5 size-3.5" aria-hidden="true" />
                      {trash ? "Restore" : "Trash"}
                    </Button>
                  </div>
                </div>
              ) : null}
            </section>
          </div>
        )}
        <FilesMoveDialog
          edit={edit}
          signal={work.current.signal}
          busy={busy}
          loading={movePickerLoading}
          onCancel={() => setEdit(null)}
          onSave={saveEdit}
          onLoadingChange={setMovePickerLoading}
          onDestinationChange={(value) =>
            setEdit((current) => (current ? { ...current, value } : null))
          }
        />
        <FilesDetailsDialog
          panel={available ? panel : null}
          ownerId={userId ?? undefined}
          signal={work.current.signal}
          settings={settings}
          busy={busy || Boolean(edit)}
          unavailable={!available || Boolean(message)}
          act={act}
          onClose={() => setPanel(null)}
        />
        <FilesMarkdownDocumentSheet
          open={available && previewTarget !== null}
          target={previewTarget}
          busy={busy}
          initialMode="preview"
          onClose={() => setPreviewTarget(null)}
          onSaveFile={hosting === "pod" ? saveFileText : undefined}
        />
        <FilesMediaPreviewSheet
          target={available ? mediaPreview : null}
          onClose={() => setMediaPreview(null)}
          onDownload={(entryItem) => {
            void FilesService.download(entryItem, work.current.signal).catch(() => undefined);
          }}
        />
      </AppPageContentRegion>
    </AppPageShell>
  );
}
