"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { SegmentedTabs } from "@hushh/morphy/ui/segmented-tabs";
import { SwipeViews } from "@hushh/morphy/ui/swipe-views";

import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { SurfaceInset } from "@/components/app-ui/surfaces";
import { TopBarRouteAccessory } from "@/components/app-ui/top-bar-route-accessory";
import { ArrowLeft, FolderSimpleIcon } from "@/components/icons";
import { SecretsListGroup } from "@/components/secrets/secrets-list-group";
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

type HomeState = { tab: "files" | "vault"; view: "home" | "more"; path: readonly string[] };
const MEMORY_TABS = [
  { value: "files", label: "Files" },
  { value: "vault", label: "Vault & Secrets" },
];
const INITIAL_STATE: HomeState = { tab: "files", view: "home", path: [] };

/*
 * Where the owner was on this screen. Opening a category, the wiki or a file
 * leaves the screen; coming back should land in the same tab, folder or More.
 * Kept in memory only, per owner, and gone on reload.
 */
const rememberedState = new Map<string, HomeState>();

/** Categories and their details live under More, so Back from them returns there. */
export function rememberMemoryMoreView(ownerId: string | null | undefined): void {
  if (!ownerId) return;
  rememberedState.set(ownerId, { ...(rememberedState.get(ownerId) ?? INITIAL_STATE), view: "more" });
}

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
 * The folder layout every owner sees, after Muse's. Only `memory/` holds real
 * files today; the others are the version 1 shape that One and its agents fill
 * over time, so they open empty until then.
 */
export const MEMORY_FOLDER = "memory";

export const MEMORY_ROOT_FOLDERS: readonly string[] = [
  "agents",
  "assets",
  "channels",
  "config",
  "data",
  "docs",
  "dreams",
  "hooks",
  MEMORY_FOLDER,
  "subscriptions",
  "user",
  "workspace",
];

/**
 * Rows for one level. The first level lists the folders, then the core files,
 * which are known before memory loads. `memory/` lists one folder per group of
 * pages One has added; every other folder is empty for now.
 */
export function memoryFileEntries(
  path: readonly string[],
  pages: readonly MemoryV2Page[],
  coreDocs: readonly string[],
): MemoryFileEntry[] {
  if (path.length === 0) {
    const byFile = new Map(pages.map((page) => [memoryPageFilename(page), page]));
    return [
      ...MEMORY_ROOT_FOLDERS.map((name): MemoryFileEntry => ({
        kind: "folder",
        name,
        detail: name === MEMORY_FOLDER ? "Folder · What One remembers" : "Folder",
      })),
      ...coreDocs.map((doc): MemoryFileEntry => ({
        kind: "file",
        name: CORE_AGENT_MARKDOWN_META[doc as keyof typeof CORE_AGENT_MARKDOWN_META]?.title ?? doc,
        detail: fileDetail(byFile.get(doc)),
        doc,
      })),
    ];
  }
  if (path[0] !== MEMORY_FOLDER || path.length > 2) return [];
  const { folders } = groupMemoryPages(pages);
  if (path.length === 1) {
    return folders.map((group) => ({
      kind: "folder",
      name: group.folder,
      detail: `Folder · ${group.pages.length} ${group.pages.length === 1 ? "file" : "files"}`,
    }));
  }
  const group = folders.find((candidate) => candidate.folder === path[1]);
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

function MemorySharingAction({ onOpen }: { onOpen: () => void }) {
  return (
    <TopBarRouteAccessory>
      <ShellActionSurface variant="pill" data-testid="memory-sharing-action" onClick={onOpen}>
        Memory sharing
      </ShellActionSurface>
    </TopBarRouteAccessory>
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

/**
 * Memory home: Files and Vault & Secrets, with a named Memory sharing action
 * in the top bar. `more` is the existing Memory content behind it (wiki,
 * categories, earnings, sharing), unchanged. Files open in the
 * same Personal wiki viewer as before, so reading and editing memory work as
 * they always have.
 */
export function MemoryFilesHome({ ownerId, more }: { ownerId: string | null | undefined; more: ReactNode }) {
  const router = useRouter();
  const { vaultKey, vaultOwnerToken } = useVault();
  const unlocked = Boolean(ownerId && vaultKey && vaultOwnerToken);
  const memoryFormat = useMemoryFormat(ownerId ?? null, unlocked);
  const { pages, loading, failed, retry } = useMemoryPages({
    userId: ownerId, vaultKey, vaultOwnerToken, enabled: unlocked && memoryFormat === "v2",
  });

  const [state, setState] = useState<HomeState>(() => (ownerId && rememberedState.get(ownerId)) || INITIAL_STATE);
  useEffect(() => {
    setState((ownerId && rememberedState.get(ownerId)) || INITIAL_STATE);
  }, [ownerId]);
  const update = useCallback((next: (current: HomeState) => HomeState) => {
    setState((current) => {
      const value = next(current);
      if (ownerId) rememberedState.set(ownerId, value);
      return value;
    });
  }, [ownerId]);

  const { tab, view, path } = state;
  // The app's back button leaves More first, then climbs out of folders.
  const backDepth = view === "more" ? 1 : tab === "files" ? path.length : 0;
  useBackLayer(ROUTES.PKM, backDepth, () => {
    if (view === "more") update((current) => ({ ...current, view: "home" }));
    else update((current) => ({ ...current, path: current.path.slice(0, -1) }));
    return true;
  });

  const entries = useMemo(() => memoryFileEntries(path, pages, CORE_AGENT_MARKDOWN_IDS), [path, pages]);
  const openDoc = (doc: string) =>
    router.push(`${ROUTES.ONE_FILES}?folder=personal-wiki&doc=${encodeURIComponent(doc)}`);

  if (view === "more") {
    return (
      <div data-testid="memory-more-view">
        {more}
      </div>
    );
  }

  // Real files live at the top level and under memory/; only there can loading show.
  const holdsRealFiles = path.length === 0 || path[0] === MEMORY_FOLDER;
  const pagesPending = holdsRealFiles && memoryFormat === "v2" && loading;
  const pagesFailed = holdsRealFiles && memoryFormat === "v2" && failed;
  const selectTab = (value: string) => {
    if (value !== "files" && value !== "vault") return;
    update((current) => current.tab === value ? current : { ...current, tab: value });
  };

  return (
    <div className="space-y-4" data-testid="memory-files-home">
      <MemorySharingAction onOpen={() => update((current) => ({ ...current, view: "more" }))} />
      <SegmentedTabs
        ariaLabel="Memory sections"
        tabSetId="memory-home"
        value={tab}
        onValueChange={selectTab}
        options={MEMORY_TABS}
      />
      <SwipeViews
        className="-mx-[var(--app-bottom-shell-inline-inset)] w-auto"
        tabSetId="memory-home"
        activeValue={tab}
        onSelectionChange={selectTab}
        options={MEMORY_TABS}
        viewportMinHeight="fill"
        heightMode="active"
      >
        <div className="px-[var(--app-bottom-shell-inline-inset)]">
          {tab === "files" ? (
            <section aria-label="Files" data-testid="memory-files-tab" className="space-y-3">
              {path.length > 0 ? (
                <div className="flex min-h-11 items-center gap-2 px-1">
                  <button
                    type="button"
                    onClick={() => update((current) => ({ ...current, path: current.path.slice(0, -1) }))}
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
                        <span key={`${index}:${segment}`} className="flex items-center gap-1.5">
                          {index > 0 ? <span aria-hidden>/</span> : null}
                          {last ? (
                            <span className="font-medium text-foreground" aria-current="page">{segment}</span>
                          ) : (
                            <button
                              type="button"
                              className="inline-flex min-h-11 items-center px-1 hover:text-foreground"
                              onClick={() => update((current) => ({ ...current, path: current.path.slice(0, index) }))}
                            >
                              {segment}
                            </button>
                          )}
                        </span>
                      );
                    })}
                  </nav>
                </div>
              ) : null}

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
                          ? update((current) => ({ ...current, path: [...current.path, entry.name] }))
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
                <SurfaceInset className="px-4 py-4 text-sm text-muted-foreground">Opening your memory…</SurfaceInset>
              ) : pagesFailed ? (
                <SurfaceInset className="flex items-center justify-between gap-3 px-4 py-4 text-sm text-muted-foreground">
                  <span>Your memory couldn’t be opened.</span>
                  <button type="button" className="min-h-11 px-1 font-medium text-foreground" onClick={retry}>Try again</button>
                </SurfaceInset>
              ) : entries.length === 0 ? (
                <SurfaceInset className="flex flex-col items-center gap-2 px-4 py-10 text-center" data-testid="memory-folder-empty">
                  <FolderSimpleIcon className="size-8 text-[color:var(--app-tertiary-label)]" />
                  <p className="font-semibold text-foreground">Nothing here yet</p>
                  <p className="max-w-xs text-sm text-muted-foreground">One adds files to this folder as it learns about you.</p>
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
      </SwipeViews>
    </div>
  );
}
