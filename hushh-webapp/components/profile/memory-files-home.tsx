"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { SwipeViews } from "@hushh/morphy/ui/swipe-views";

import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { SurfaceInset } from "@/components/app-ui/surfaces";
import { SectionLabel } from "@/components/app-ui/typography";
import { TopBarRouteExtension } from "@/components/app-ui/top-bar-route-extension";
import { TopShellTabs } from "@/components/app-ui/top-shell-tabs";
import { buildMemoryTabRoute, TOP_SHELL_TAB_REGISTRY, type MemoryTab } from "@/lib/navigation/top-shell-tabs";
import { requestMemoryEdit } from "@/lib/agent/memory-edit-handoff";
import { ArrowLeft, FolderSimpleIcon, Pencil } from "@/components/icons";
import { SecretsListGroup } from "@/components/secrets/secrets-list-group";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { CORE_AGENT_MARKDOWN_IDS, CORE_AGENT_MARKDOWN_META } from "@/lib/pkm/agent-core-markdown-files";
import { asksBeforeSavingMemory, setAskBeforeSavingMemory, subscribeMarkdownMemory } from "@/lib/pkm/markdown-memory";
import { groupMemoryPages, memoryPageFilename, memoryPageSize } from "@/lib/pkm/memory-pages";
import type { MemoryV2Page } from "@/lib/pkm/memory-v2";
import { useMemoryFormat } from "@/lib/pkm/use-memory-format";
import { useMemoryPages } from "@/lib/pkm/use-memory-pages";
import { useVault } from "@/lib/vault/vault-context";

export type MemoryFileEntry =
  | { kind: "folder"; name: string; detail: string }
  | { kind: "file"; name: string; detail: string; doc: string };

const MEMORY_TABS = TOP_SHELL_TAB_REGISTRY.memory;
const rememberedFolders = new Map<string, readonly string[]>();

function formatUpdated(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function fileDetail(page: MemoryV2Page | undefined): string {
  if (!page) return "Markdown";
  const updated = formatUpdated(page.updated);
  return ["Markdown", memoryPageSize(page), updated ? `Updated ${updated}` : null].filter(Boolean).join(" · ");
}

/**
 * Rows for one level of the owner's memory. The first level lists the core
 * files, which are known before memory loads, then one folder per group of
 * pages One has added. A folder is listed only when it holds a file.
 */
export function memoryFileEntries(
  path: readonly string[],
  pages: readonly MemoryV2Page[],
  coreDocs: readonly string[],
): MemoryFileEntry[] {
  const { folders } = groupMemoryPages(pages);
  if (path.length === 0) {
    const byFile = new Map(pages.map((page) => [memoryPageFilename(page), page]));
    return [
      ...coreDocs.map((doc): MemoryFileEntry => ({
        kind: "file",
        name: CORE_AGENT_MARKDOWN_META[doc as keyof typeof CORE_AGENT_MARKDOWN_META]?.title ?? doc,
        detail: fileDetail(byFile.get(doc)),
        doc,
      })),
      ...folders.map((group): MemoryFileEntry => ({
        kind: "folder",
        name: group.folder,
        detail: `Folder · ${group.pages.length} ${group.pages.length === 1 ? "file" : "files"}`,
      })),
    ];
  }
  if (path.length > 1) return [];
  const group = folders.find((candidate) => candidate.folder === path[0]);
  return (group?.pages ?? []).map((page) => ({
    kind: "file",
    name: memoryPageFilename(page),
    detail: fileDetail(page),
    doc: memoryPageFilename(page),
  }));
}

function FolderTile() {
  return (
    <span aria-hidden className="flex size-10 shrink-0 items-center justify-center rounded-[10px] bg-[color:var(--app-accent-tint)]">
      <FolderSimpleIcon weight="fill" className="size-6 text-[color:var(--app-accent)]" />
    </span>
  );
}

function FileTile() {
  return (
    <span
      aria-hidden
      className="mx-1 flex h-10 w-8 shrink-0 items-end justify-center rounded-[6px] bg-[color:var(--app-neutral-fill)] pb-1 text-[9px] font-bold tracking-wide text-[color:var(--app-secondary-label)]"
    >
      MD
    </span>
  );
}

/** Off by default: One saves as you talk and shows a note with Undo. */
function AskBeforeSavingRow({ ownerId, vaultKey, vaultOwnerToken }: { ownerId: string; vaultKey: string; vaultOwnerToken: string }) {
  const saved = useSyncExternalStore(
    useCallback((listener: () => void) => subscribeMarkdownMemory(ownerId, listener), [ownerId]),
    () => asksBeforeSavingMemory(ownerId),
    () => false,
  );
  const [chosen, setChosen] = useState<boolean | null>(null);
  const latest = useRef(0);
  const change = async (enabled: boolean) => {
    const mine = (latest.current += 1);
    setChosen(enabled);
    const ok = await setAskBeforeSavingMemory({ userId: ownerId, vaultKey, vaultOwnerToken, enabled }).catch(() => false);
    if (mine !== latest.current) return;
    setChosen(null);
    if (!ok) morphyToast.error("That setting wasn’t saved. Try again.");
  };
  return (
    <SettingsGroup testId="memory-saving-settings">
      <SettingsRow
        title="Ask before saving memory"
        description="See each change first. “Remember” and “forget” still work right away."
        trailing={
          <Switch checked={chosen ?? saved} onCheckedChange={(value) => void change(value)} aria-label="Ask before saving memory" />
        }
      />
    </SettingsGroup>
  );
}

type MemoryHomeProps = { ownerId: string | null | undefined; sharing: ReactNode };

export function MemoryFilesHome(props: MemoryHomeProps) {
  return (
    <Suspense fallback={null}>
      <MemoryTabs key={props.ownerId} {...props} />
    </Suspense>
  );
}

function MemoryTabs({ ownerId, sharing }: MemoryHomeProps) {
  const router = useRouter();
  const { vaultKey, vaultOwnerToken } = useVault();
  const unlocked = Boolean(ownerId && vaultKey && vaultOwnerToken);
  const memoryFormat = useMemoryFormat(ownerId ?? null, unlocked);
  const { pages, loading, failed, retry } = useMemoryPages({
    userId: ownerId, vaultKey, vaultOwnerToken, enabled: unlocked && memoryFormat === "v2",
  });

  const [path, setPath] = useState<readonly string[]>(() => (ownerId && rememberedFolders.get(ownerId)) || []);
  useEffect(() => {
    if (ownerId) rememberedFolders.set(ownerId, path);
  }, [ownerId, path]);

  const params = useSearchParams();
  const query = params.toString();
  const explicit = MEMORY_TABS.tabs.find(({ value }) => value === params.get("tab"));
  const legacySharing = params.get("detail") === "sharing";
  const routeTab = explicit?.value ?? (legacySharing || params.has("category") ? "sharing" : MEMORY_TABS.defaultValue);
  const [tab, setTab] = useState<MemoryTab>(routeTab);
  const previousQuery = useRef<string | null>(null);
  useEffect(() => {
    if (previousQuery.current === query) return;
    previousQuery.current = query;
    setTab(routeTab);
    if (legacySharing && !params.has("category")) {
      router.replace(buildMemoryTabRoute(routeTab, params), { scroll: false });
    }
  }, [legacySharing, params, query, routeTab, router]);

  useBackLayer(ROUTES.PKM, tab === "files" ? path.length : 0, () => {
    setPath((current) => current.slice(0, -1));
    return true;
  });

  const entries = useMemo(() => memoryFileEntries(path, pages, CORE_AGENT_MARKDOWN_IDS), [path, pages]);
  const openDoc = (doc: string) =>
    router.push(`${ROUTES.ONE_FILES}?folder=personal-wiki&doc=${encodeURIComponent(doc)}`);

  const pagesPending = memoryFormat === "v2" && loading;
  const pagesFailed = memoryFormat === "v2" && failed;
  // Edit Files opens the Personal wiki's Update with One chat: describe a change, One edits the files.
  const canEdit = memoryFormat === "v2" && Boolean(ownerId && vaultKey && vaultOwnerToken);
  const selectTab = (value: string, commit: boolean) => {
    const selected = MEMORY_TABS.tabs.find((item) => item.value === value);
    if (!selected) return;
    setTab(selected.value);
    if (commit) router.replace(buildMemoryTabRoute(selected.value, params), { scroll: false });
  };

  return (
    <div className="space-y-3" data-testid="memory-files-home" data-top-extension-tight="true">
      <TopBarRouteExtension width="agent" className="pb-0">
        <div data-top-chrome-collapse-consumer="">
          <TopShellTabs
            ariaLabel="Memory sections"
            tabSet={{ ...MEMORY_TABS, activeValue: tab }}
            onValueChange={(value) => selectTab(value, true)}
          />
        </div>
      </TopBarRouteExtension>
      <SwipeViews
        className="-mx-[var(--app-bottom-shell-inline-inset)] w-auto"
        tabSetId={MEMORY_TABS.id}
        activeValue={tab}
        onSelectionChange={(value) => selectTab(value, false)}
        onSelectionCommit={(value) => selectTab(value, true)}
        options={MEMORY_TABS.tabs}
        viewportMinHeight="fill"
        heightMode="active"
      >
        <div className="px-[var(--app-bottom-shell-inline-inset)]">
          {tab === "files" ? (
            <section aria-label="Files" data-testid="memory-files-tab" className="space-y-2.5">
              <div className={path.length > 0 ? "flex min-h-11 items-center gap-2 px-1" : "flex min-h-9 items-center gap-2 px-1"}>
                {path.length > 0 ? (
                  <>
                    <button
                      type="button"
                      onClick={() => setPath((current) => current.slice(0, -1))}
                      aria-label={`Back to ${path.length > 1 ? path[path.length - 2] : "Files"}`}
                      className="flex size-11 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-neutral-fill)] text-foreground transition-opacity hover:opacity-80"
                      data-testid="memory-files-back"
                    >
                      <ArrowLeft className="size-4" />
                    </button>
                    <nav aria-label="Folder path" className="flex min-w-0 flex-wrap items-center gap-1.5 text-sm text-[color:var(--app-secondary-label)]">
                      {["Files", ...path].map((segment, index, all) => {
                        const last = index === all.length - 1;
                        return (
                          <span key={`${index}:${segment}`} className="flex min-w-0 items-center gap-1.5">
                            {index > 0 ? <span aria-hidden>/</span> : null}
                            {last ? (
                              <span className="min-w-0 break-words font-medium text-foreground" aria-current="page">{segment}</span>
                            ) : (
                              <button
                                type="button"
                                className="min-h-11 min-w-0 break-words px-1 hover:text-foreground"
                                onClick={() => setPath((current) => current.slice(0, index))}
                              >
                                {segment}
                              </button>
                            )}
                          </span>
                        );
                      })}
                    </nav>
                  </>
                ) : (
                  <SectionLabel
                    data-slot="settings-group-heading"
                    role="heading"
                    aria-level={2}
                  >
                    Memory Files
                  </SectionLabel>
                )}
                {canEdit ? (
                  <Button type="button" variant="outline" size="compact" className="ml-auto shrink-0"
                    disabled={pagesPending || pagesFailed}
                    data-testid="memory-files-update-with-one"
                    onClick={() => { if (ownerId && requestMemoryEdit({ ownerId, returnTo: `${window.location.pathname}${window.location.search}` })) router.push(ROUTES.HOME); }}>
                    <Pencil className="mr-1.5 size-3.5" aria-hidden="true" />
                    Edit Files
                  </Button>
                ) : null}
              </div>

              {entries.length > 0 ? (
                <SettingsGroup separatorInset testId="memory-files-list">
                  {entries.map((entry) => (
                    <SettingsRow
                      key={`${entry.kind}:${entry.name}`}
                      leading={entry.kind === "folder" ? <FolderTile /> : <FileTile />}
                      title={entry.name}
                      description={entry.detail}
                      chevron
                      ariaLabel={entry.kind === "folder" ? `Open folder ${entry.name}` : `Open ${entry.name}`}
                      testId={`memory-entry-${entry.kind}-${entry.name}`}
                      onClick={() =>
                        entry.kind === "folder"
                          ? setPath((current) => [...current, entry.name])
                          : openDoc(entry.doc)
                      }
                    />
                  ))}
                  {memoryFormat === "v1" && path.length === 0 ? (
                    <SettingsRow
                      leading={<FolderTile />}
                      title="Personal wiki"
                      description="Folder"
                      chevron
                      ariaLabel="Open folder Personal wiki"
                      testId="memory-entry-folder-personal-wiki"
                      onClick={() => router.push(`${ROUTES.ONE_FILES}?folder=personal-wiki`)}
                    />
                  ) : null}
                </SettingsGroup>
              ) : null}

              {pagesPending ? (
                <SurfaceInset role="status" className="px-4 py-4 text-sm text-muted-foreground">Opening your memory</SurfaceInset>
              ) : pagesFailed ? (
                <SurfaceInset className="flex items-center justify-between gap-3 px-4 py-4 text-sm text-muted-foreground">
                  <span>Your memory couldn’t be opened.</span>
                  <button type="button" className="min-h-11 px-1 font-medium text-foreground" onClick={retry}>Try again</button>
                </SurfaceInset>
              ) : entries.length === 0 ? (
                <SurfaceInset className="flex flex-col items-center gap-2 px-4 py-10 text-center" data-testid="memory-folder-empty">
                  <FolderSimpleIcon className="size-8 text-[color:var(--app-tertiary-label)]" />
                  <p className="font-semibold text-foreground">This folder is empty</p>
                </SurfaceInset>
              ) : null}

              {path.length === 0 ? (
                <p className="px-4 text-xs text-[color:var(--app-tertiary-label)]">
                  Encrypted with your vault key. Open a file to read it or edit it with One.
                </p>
              ) : null}
              {path.length === 0 && memoryFormat === "v2" && ownerId && vaultKey && vaultOwnerToken && !pagesPending && !pagesFailed ? (
                <AskBeforeSavingRow key={ownerId} ownerId={ownerId} vaultKey={vaultKey} vaultOwnerToken={vaultOwnerToken} />
              ) : null}
            </section>
          ) : null}
        </div>
        <div className="px-[var(--app-bottom-shell-inline-inset)]">
          {/* Keep panel identities stable without keeping private rows mounted. */}
          {tab === "vault" ? (
            <div data-testid="memory-vault-tab">
              <SecretsListGroup singleList onUnlock={() => router.push(ROUTES.PROFILE_SECURITY_VAULT)} />
            </div>
          ) : null}
        </div>
        <div className="px-[var(--app-bottom-shell-inline-inset)]">
          {tab === "sharing" ? <div data-testid="memory-sharing-tab">{sharing}</div> : null}
        </div>
      </SwipeViews>
    </div>
  );
}
