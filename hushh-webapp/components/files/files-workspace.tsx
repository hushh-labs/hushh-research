"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { morphyToast } from "@/lib/morphy-ux/morphy";
import { Button } from "@/components/ui/button";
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
import { ROUTES } from "@/lib/navigation/routes";
import { FilesToolbar } from "./files-toolbar";
import { FilesMoveDialog, FilesDetailsDialog } from "./files-workspace-dialogs";
import {
  FilesMarkdownDocumentSheet,
  type FilesMarkdownDocumentTarget,
} from "./files-markdown-document-sheet";
import { PersonalWikiPanel } from "./personal-wiki-panel";
import { FolderLock } from "@/components/icons";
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
} from "@/lib/files/files-cache";

const PERSONAL_WIKI_FOLDER_ID = "__personal_wiki__";

const ROOT_FOLDERS = [{ id: "root", name: "Files" }];
const WIKI_FOLDERS = [
  { id: "root", name: "Files" },
  { id: PERSONAL_WIKI_FOLDER_ID, name: "Personal wiki" },
];

const FILES_WAKE_RETRY_DELAYS_MS = [800, 1500, 2500, 3500, 4500, 5500, 6700, 0] as const;
const FILES_FAST_RETRY_DELAYS_MS = [600, 1800, 0] as const;

export function FilesWorkspace({
  initialFolder,
  initialDoc,
  initialPage,
  onInitialSelectionConsumed,
  wakeRetryDelaysMs = FILES_WAKE_RETRY_DELAYS_MS,
}: {
  initialFolder?: string | null;
  initialDoc?: string | null;
  initialPage?: string | null;
  onInitialSelectionConsumed?: () => void;
  wakeRetryDelaysMs?: readonly number[];
} = {}) {
  const routeFolder = initialFolder ?? null;
  const routeDoc = initialDoc ?? null;
  const routePage = initialPage ?? null;

  const { userId } = useAuth();
  const { vaultKey, vaultOwnerToken } = useVault();
  const { hosting, connectionError, hydratingCache } = useFilesConnection(userId ?? undefined, vaultKey, vaultOwnerToken);
  const [entries, setEntries] = useState<FileEntry[]>(() => {
    if (!userId || routeFolder === "personal-wiki") return [];
    return peekFilesListCache(userId, "root", "", false)?.entries ?? [];
  });
  const [folders, setFolders] = useState(() =>
    routeFolder === "personal-wiki" ? WIKI_FOLDERS : ROOT_FOLDERS,
  );
  const [cursor, setCursor] = useState("");
  const [trash, setTrash] = useState(false);
  const [query, setQuery] = useState("");
  const [panel, setPanel] = useState<"activity" | "settings" | null>(null);
  const [previewTarget, setPreviewTarget] =
    useState<FilesMarkdownDocumentTarget | null>(null);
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
  const [progress, setProgress] = useState<number | null>(null);
  const [resume, setResume] = useState<FileEntry | undefined>();
  const [edit, setEdit] = useState<FileEdit | null>(null);
  const [movePickerLoading, setMovePickerLoading] = useState(true);
  const input = useRef<HTMLInputElement>(null);
  const work = useRef(new AbortController());
  const actionPending = useRef(false);
  const parent = folders[folders.length - 1]?.id ?? "root";
  const inWikiFolder = parent === PERSONAL_WIKI_FOLDER_ID && !trash;
  const showRootWikiFolder =
    parent === "root" &&
    !trash &&
    (!query || "personal wiki".includes(query.toLocaleLowerCase()));
  const vaultUnlocked = Boolean(userId && vaultKey && vaultOwnerToken);
  const available = Boolean(vaultUnlocked && hosting);
  const visibleEntries = entries.filter((entry) =>
    entry.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
  );

  const load = useCallback(
    async (next = "") => {
      if (!available) return;
      if (parent === PERSONAL_WIKI_FOLDER_ID) {
        setEntries([]);
        setCursor("");
        setMessage("");
        return;
      }
      const signal = work.current.signal;
      // Existing owner pods may admit one request at a time. Render the
      // library list immediately once it arrives, then hydrate settings softly.
      const page = await FilesService.list(parent, next, trash, signal);
      signal.throwIfAborted();
      setEntries((previous) =>
        next ? [...previous, ...page.entries] : page.entries,
      );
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

  useEffect(() => {
    work.current.abort();
    work.current = new AbortController();
    const canPeekWarm = Boolean(vaultUnlocked && userId);
    const warmList =
      canPeekWarm && parent !== PERSONAL_WIKI_FOLDER_ID
        ? peekFilesListCache(userId!, parent, "", trash)
        : null;
    const warmSettings = canPeekWarm ? peekFilesSettingsCache(userId!) : null;
    setLoading(parent !== PERSONAL_WIKI_FOLDER_ID && !warmList);
    setMessage("");
    setWaking(false);
    setEntries(warmList?.entries ?? []);
    setSettings(warmSettings);
    setEdit(null);
    setResume(undefined);
    setProgress(null);
    setQuery("");
    setBusy(false);
    actionPending.current = false;
    const signal = work.current.signal;
    let hasRenderedCachedList = Boolean(warmList);
    let idbHydrationPromise: Promise<void> | null = null;
    if (
      !warmList &&
      canPeekWarm &&
      !trash &&
      parent === "root" &&
      typeof hydrateFilesCacheFromEncryptedCache === "function"
    ) {
      idbHydrationPromise = hydrateFilesCacheFromEncryptedCache(userId!, vaultKey)
        .then((hydrated) => {
          if (signal.aborted || !hydrated.rootList) return;
          hasRenderedCachedList = true;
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
      idbHydrationPromise = hydrateFilesListFolderFromEncryptedCache(
        userId!,
        vaultKey,
        parent,
      )
        .then((hydratedFolder) => {
          if (signal.aborted || !hydratedFolder) return;
          hasRenderedCachedList = true;
          setEntries((current) =>
            current.length > 0 ? current : hydratedFolder.entries,
          );
          setCursor((current) => current || hydratedFolder.cursor);
          setLoading(false);
        })
        .catch(() => undefined);
    }
    if (available)
      void (async () => {
        let wokeOnce = false;
        let reconnectedOnce = false;
        let attempt = 0;
        while (true) {
          try {
            await load();
            return;
          } catch (error) {
            signal.throwIfAborted();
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
              signal.throwIfAborted();
            }
            if (!delay) {
              if (
                hosting === "pod" &&
                !reconnectedOnce &&
                typeof ApiService.reconnectOwnerPod === "function"
              ) {
                reconnectedOnce = true;
                await ApiService.reconnectOwnerPod().catch(() => undefined);
                signal.throwIfAborted();
                await load();
                return;
              }
              throw error;
            }
            // Retry only idempotent reads while the private library wakes.
            await new Promise((resolve) => setTimeout(resolve, delay));
            signal.throwIfAborted();
          }
        }
      })()
        .catch(async (error: unknown) => {
          if (idbHydrationPromise) {
            await idbHydrationPromise.catch(() => undefined);
          }
          if (!signal.aborted) {
            setWaking(false);
            if (!hasRenderedCachedList) {
              setMessage(
                error instanceof Error && error.message === "FILES_NOT_ENABLED"
                  ? "Files is not enabled yet. Review setup below."
                  : hosting === "shared"
                    ? "Files storage is temporarily unavailable. Try again in a moment."
                    : "Couldn't reach Files right now.",
              );
            }
          }
        })
        .finally(() => {
          if (!signal.aborted) setLoading(false);
        });
    return () => work.current.abort();
  }, [available, userId, vaultKey, vaultUnlocked, load, hosting, parent, trash, wakeRetryDelaysMs]);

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
            status.hostingMode !== "shared" &&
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
    edit ? 2 : folders.length > 1 || trash ? 1 : 0,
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
      loading: "Updating Files…",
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
    <AppPageShell as="div" width="reading" fitContent>
      <AppPageHeaderRegion>
        <PageHeader title="Files" titleVisuallyHidden className="sr-only" />
      </AppPageHeaderRegion>
      <AppPageContentRegion>
        {!vaultUnlocked || (!available && !hydratingCache && entries.length === 0 && !inWikiFolder) ? (
          <p className="text-sm text-muted-foreground">
            {connectionError ||
              (vaultKey && vaultOwnerToken
                ? "Checking your Files connection…"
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
                  <span>Waking your private library…</span>
                </div>
              ) : null}
              {message ? (
                <div
                  data-testid="files-retry-card"
                  className="rounded-2xl border border-border/70 bg-[color:var(--app-card-surface-default)] p-4 sm:p-5 space-y-3"
                >
                  <div className="space-y-1">
                    <p role="status" className="text-sm font-medium text-foreground">
                      {message}
                    </p>
                    {message === "Couldn't reach Files right now." ? (
                      <p className="text-xs leading-relaxed text-muted-foreground">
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
                          () => hosting === "shared" ? load() : ApiService.reconnectOwnerPod(),
                          hosting === "shared" ? "Files refreshed" : "Files connected",
                          hosting !== "shared",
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
                folders={folders}
                trash={trash}
                query={query}
                loading={loading}
                locked={busy || Boolean(edit)}
                blocked={Boolean(message) || inWikiFolder}
                onUp={goUp}
                onFolder={(index) => {
                  setTrash(false);
                  setFolders(folders.slice(0, index + 1));
                }}
                onTrash={() => setTrash(!trash)}
                onSettings={() => setPanel("settings")}
                onActivity={() => setPanel("activity")}
                onWiki={() => {
                  setTrash(false);
                  setFolders(WIKI_FOLDERS);
                }}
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
              <input
                ref={input}
                type="file"
                className="sr-only"
                aria-label="Choose a file to upload"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (!file) return;
                  let uploadOutcome = "Upload complete";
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
                            if (!signal.aborted)
                              setProgress(
                                file.size
                                  ? Math.round((received / file.size) * 100)
                                  : 100,
                              );
                          },
                          signal,
                          resume,
                        );
                        // A completed transfer is independent of automatic organization.
                        if (!signal.aborted && uploaded?.kind === "file" && uploaded.state === "ready" &&
                          uploaded.size === file.size && uploaded.received === file.size) {
                          attempt?.settled("returned");
                        }
                        if (uploaded?.organization?.state === "unconfirmed")
                          uploadOutcome =
                            "Upload complete; organization could not be confirmed";
                        else if (
                          uploaded?.organization?.state === "pending_delivery"
                        )
                          uploadOutcome =
                            "Upload complete; organization is awaiting delivery";
                      } catch (error) {
                        // Creation may have committed before a chunk failed. Discover
                        // that retained entry so Resume reuses its identity and bytes.
                        if (!signal.aborted)
                          await load().catch(() => undefined);
                        throw error;
                      }
                      signal.throwIfAborted();
                      setProgress(null);
                      setResume(undefined);
                    },
                    () => uploadOutcome,
                  );
                }}
              />
              {progress !== null ? (
                <div role="status" className="space-y-2">
                  <progress className="w-full" max={100} value={progress} />
                  <p className="text-sm text-muted-foreground">
                    Upload {progress}%
                  </p>
                </div>
              ) : null}
              {loading && !hydratingCache && entries.length === 0 && !inWikiFolder ? (
                <div
                  role="status"
                  aria-label="Loading files"
                  data-testid="files-cold-skeleton"
                  className="overflow-hidden rounded-xl border border-border/60"
                >
                  <span className="sr-only">Opening Files…</span>
                  <div className="divide-y divide-border/50">
                    {[0, 1, 2].map((row) => (
                      <div
                        key={row}
                        className="grid h-11 grid-cols-[minmax(0,1fr)_5.5rem] items-center gap-3 px-3.5 sm:grid-cols-[minmax(0,1fr)_6.5rem_7.5rem_4.5rem]"
                      >
                        <div className="h-3.5 w-40 animate-pulse rounded bg-muted/70 motion-reduce:animate-none" />
                        <div className="hidden h-3 w-14 animate-pulse rounded bg-muted/60 motion-reduce:animate-none sm:block" />
                        <div className="hidden h-3 w-20 animate-pulse rounded bg-muted/60 motion-reduce:animate-none sm:block" />
                        <div className="ml-auto h-3 w-10 animate-pulse rounded bg-muted/60 motion-reduce:animate-none" />
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
              {inWikiFolder ? (
                <div
                  className="min-w-0"
                  aria-label="Personal wiki folder"
                  data-testid="files-personal-wiki-view"
                >
                  <PersonalWikiPanel
                    key={`wiki-inline:${userId}`}
                    ownerId={userId ?? undefined}
                    busy={busy || Boolean(edit)}
                    unavailable={!available || Boolean(message)}
                    act={act}
                    initialDocId={routeDoc}
                    initialPageId={routePage}
                    onInitialSelectionConsumed={() => {
                      if (routeDoc || routePage) {
                        onInitialSelectionConsumed?.();
                      }
                    }}
                  />
                </div>
              ) : (
              <div
                className="divide-y divide-[color:var(--app-separator)] overflow-hidden rounded-2xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)]"
                aria-label={trash ? "Trash" : "Files and folders"}
              >
                <div
                  aria-hidden="true"
                  className="hidden sm:grid sm:grid-cols-[minmax(0,1fr)_6.5rem_5.75rem] items-center gap-3 bg-foreground/[0.025] px-4 py-2.5 text-[11.5px] font-semibold uppercase tracking-[0.04em] text-muted-foreground"
                >
                  <span className="min-w-0">Name</span>
                  <span className="text-right">Type / Size</span>
                  <span className="text-right">Actions</span>
                </div>
                {edit?.operation === "create" ? (
                  <FilesFolderDraft
                    value={edit.value}
                    busy={busy}
                    onChange={(value) => setEdit({ ...edit, value })}
                    onSave={saveEdit}
                    onCancel={() => setEdit(null)}
                  />
                ) : null}
                {showRootWikiFolder && !message && !loading ? (
                  <div
                    data-testid="files-personal-wiki-folder"
                    className="flex min-w-0 items-center gap-3 px-3.5 py-3 transition-colors hover:bg-foreground/[0.025] sm:grid sm:grid-cols-[minmax(0,1fr)_6.5rem_5.75rem] sm:px-4"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      <span
                        className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-foreground/[0.045] text-muted-foreground"
                        aria-hidden="true"
                      >
                        <FolderLock className="size-[18px]" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <button
                          type="button"
                          className="block max-w-full truncate text-left text-[14.5px] font-semibold leading-5 text-foreground hover:underline"
                          disabled={busy || Boolean(edit)}
                          onClick={() => {
                            setTrash(false);
                            setFolders([
                              { id: "root", name: "Files" },
                              { id: PERSONAL_WIKI_FOLDER_ID, name: "Personal wiki" },
                            ]);
                          }}
                        >
                          Personal wiki
                        </button>
                        <p className="mt-0.5 truncate text-[12px] leading-4 text-muted-foreground">
                          wiki/ · Nested domain folders and markdown files
                        </p>
                      </div>
                    </div>
                    <span className="hidden text-right text-[12.5px] font-medium tabular-nums text-muted-foreground sm:block">
                      Folder
                    </span>
                    <span className="hidden sm:block" aria-hidden="true" />
                  </div>
                ) : null}
                {visibleEntries.map((entry) => (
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
                        void act(
                          async () => {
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
                          },
                          "Document opened",
                          false,
                        );
                      }
                    }}
                    onResume={(file) => {
                      setResume(file);
                      input.current?.click();
                    }}
                  />
                ))}
                {!visibleEntries.length && !showRootWikiFolder && !message && !loading ? (
                  <p className="p-6 text-sm text-muted-foreground">
                    {query
                      ? "No matches on this page. Load more files to search another page."
                      : trash
                        ? "No trashed files in this folder."
                        : "Upload a file or create your first folder."}
                  </p>
                ) : null}
              </div>
              )}
              {cursor ? (
                <Button
                  variant="outline"
                  disabled={busy || Boolean(edit)}
                  onClick={() =>
                    void act(() => load(cursor), "More files loaded", false)
                  }
                >
                  Load more
                </Button>
              ) : null}
            </section>
            {message && filesActivationAvailable ? (
              <FilesActivationPanel
                disabled={busy}
                onScheduled={() => void load().catch(() => undefined)}
              />
            ) : null}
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
        />
      </AppPageContentRegion>
    </AppPageShell>
  );
}
