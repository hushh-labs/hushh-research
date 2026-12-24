"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { SegmentedControl } from "@hushh/morphy/ui/segmented-control";

import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { SurfaceInset } from "@/components/app-ui/surfaces";
import { TopBarRouteAccessory } from "@/components/app-ui/top-bar-route-accessory";
import { ArrowLeft, FolderSimpleIcon, MoreHorizontal } from "@/components/icons";
import { SecretsListGroup } from "@/components/secrets/secrets-list-group";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { CORE_AGENT_MARKDOWN_META, coreAgentMarkdownIds } from "@/lib/pkm/agent-core-markdown-files";
import { groupMemoryPages, memoryPageFilename, memoryPageSize } from "@/lib/pkm/memory-pages";
import type { MemoryV2Page } from "@/lib/pkm/memory-v2";
import { useMemoryFormat } from "@/lib/pkm/use-memory-format";
import { useMemoryPages } from "@/lib/pkm/use-memory-pages";
import { useVault } from "@/lib/vault/vault-context";

/**
 * The folder layout every owner sees. Only `memory/` holds real files; the
 * rest is the shape One grows into, so each of those folders opens empty.
 */
export type MemoryFolderNode = { name: string; children?: readonly MemoryFolderNode[] };

export const MEMORY_FOLDER = "memory";

export const MEMORY_FOLDER_TREE: readonly MemoryFolderNode[] = [
  { name: "agents", children: [{ name: "one" }, { name: "specialists" }] },
  { name: "channels", children: [{ name: "chat" }, { name: "voice" }, { name: "mail" }] },
  { name: "documents", children: [{ name: "ids" }, { name: "receipts" }, { name: "statements" }] },
  { name: "finance", children: [{ name: "accounts" }, { name: "investments" }, { name: "subscriptions" }] },
  { name: "health", children: [{ name: "records" }, { name: "fitness" }] },
  { name: MEMORY_FOLDER },
  { name: "people", children: [{ name: "family" }, { name: "friends" }, { name: "work" }] },
  { name: "places", children: [{ name: "home" }, { name: "work" }, { name: "saved" }] },
  { name: "shopping", children: [{ name: "orders" }, { name: "wishlist" }] },
  { name: "travel", children: [{ name: "trips" }, { name: "bookings" }] },
  { name: "work", children: [{ name: "projects" }, { name: "notes" }] },
  { name: "logs", children: [{ name: "daily" }] },
];

export type MemoryFileEntry =
  | { kind: "folder"; name: string; detail: string }
  | { kind: "file"; name: string; detail: string; doc: string };

type HomeState = { tab: "files" | "vault"; view: "home" | "more"; path: readonly string[] };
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

function folderAt(path: readonly string[]): MemoryFolderNode | null {
  let level: readonly MemoryFolderNode[] = MEMORY_FOLDER_TREE;
  let found: MemoryFolderNode | null = null;
  for (const segment of path) {
    found = level.find((node) => node.name === segment) ?? null;
    if (!found) return null;
    level = found.children ?? [];
  }
  return found;
}

/**
 * Rows for one folder. `memory/` lists the owner's real memory files: the
 * core files, plus one folder per group of pages One has added.
 */
export function memoryFileEntries(
  path: readonly string[],
  pages: readonly MemoryV2Page[],
  coreDocs: readonly string[],
): MemoryFileEntry[] {
  if (path.length === 0) {
    return MEMORY_FOLDER_TREE.map((node) => ({
      kind: "folder",
      name: node.name,
      detail: node.name === MEMORY_FOLDER ? "Folder · What One remembers" : "Folder",
    }));
  }
  if (path[0] === MEMORY_FOLDER) {
    const grouped = groupMemoryPages(pages);
    if (path.length === 1) {
      const byFile = new Map(pages.map((page) => [memoryPageFilename(page), page]));
      const folders: MemoryFileEntry[] = grouped.folders.map((group) => ({
        kind: "folder",
        name: group.folder,
        detail: `Folder · ${group.pages.length} ${group.pages.length === 1 ? "file" : "files"}`,
      }));
      const files: MemoryFileEntry[] = coreDocs.map((doc) => ({
        kind: "file",
        name: CORE_AGENT_MARKDOWN_META[doc as keyof typeof CORE_AGENT_MARKDOWN_META]?.title ?? doc,
        detail: fileDetail(byFile.get(doc)),
        doc,
      }));
      return [...folders, ...files];
    }
    if (path.length > 2) return [];
    const group = grouped.folders.find((candidate) => candidate.folder === path[1]);
    return (group?.pages ?? []).map((page) => ({
      kind: "file",
      name: memoryPageFilename(page),
      detail: fileDetail(page),
      doc: memoryPageFilename(page),
    }));
  }
  const node = folderAt(path);
  return (node?.children ?? []).map((child) => ({ kind: "folder", name: child.name, detail: "Folder" }));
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

function MemoryMoreMenu({ onMore }: { onMore: () => void }) {
  return (
    <TopBarRouteAccessory>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <ShellActionSurface variant="icon" aria-label="Memory options" data-testid="memory-options-trigger">
            <MoreHorizontal className="size-5" />
          </ShellActionSurface>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          sideOffset={8}
          className="w-[220px] rounded-[14px] border border-[color:var(--app-separator)] bg-[color:var(--app-primary-surface)] p-1 shadow-[var(--app-card-shadow-standard)]"
          data-one-type-scale="16-14-12"
        >
          <DropdownMenuItem onSelect={onMore} className="rounded-[10px] px-3 py-2.5" data-testid="memory-option-more">
            More
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </TopBarRouteAccessory>
  );
}

/**
 * Memory home: Files and Vault & Secrets, with everything else behind the
 * top-bar menu's More. `more` is the existing Memory content (wiki,
 * categories, earnings, sharing), shown there unchanged. Files open in the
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

  const coreDocs = useMemo(() => coreAgentMarkdownIds(memoryFormat), [memoryFormat]);
  const entries = useMemo(() => memoryFileEntries(path, pages, coreDocs), [path, pages, coreDocs]);
  const openDoc = (doc: string) =>
    router.push(`${ROUTES.ONE_FILES}?folder=personal-wiki&doc=${encodeURIComponent(doc)}`);
  const menu = <MemoryMoreMenu onMore={() => update((current) => ({ ...current, view: "more" }))} />;

  if (view === "more") {
    return (
      <div data-testid="memory-more-view">
        {menu}
        {more}
      </div>
    );
  }

  const inMemoryFolder = path[0] === MEMORY_FOLDER;
  return (
    <div className="space-y-4" data-testid="memory-files-home">
      {menu}
      <SegmentedControl
        variant="sliding"
        className="w-full"
        ariaLabel="Memory sections"
        value={tab}
        onValueChange={(next) => update((current) => ({ ...current, tab: next === "vault" ? "vault" : "files" }))}
        options={[
          { value: "files", label: "Files" },
          { value: "vault", label: "Vault & Secrets" },
        ]}
      />

      {tab === "vault" ? (
        <div data-testid="memory-vault-tab">
          <SecretsListGroup onUnlock={() => router.push(ROUTES.PROFILE_SECURITY_VAULT)} />
        </div>
      ) : (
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

          {inMemoryFolder && memoryFormat === "v2" && loading ? (
            <SurfaceInset className="px-4 py-4 text-sm text-muted-foreground">Opening your memory…</SurfaceInset>
          ) : inMemoryFolder && memoryFormat === "v2" && failed ? (
            <SurfaceInset className="flex items-center justify-between gap-3 px-4 py-4 text-sm text-muted-foreground">
              <span>Your memory couldn’t be opened.</span>
              <button type="button" className="font-medium text-foreground" onClick={retry}>Try again</button>
            </SurfaceInset>
          ) : entries.length === 0 ? (
            <SurfaceInset className="flex flex-col items-center gap-2 px-4 py-10 text-center" data-testid="memory-folder-empty">
              <FolderSimpleIcon className="size-8 text-[color:var(--app-tertiary-label)]" />
              <p className="font-semibold text-foreground">Nothing here yet</p>
              <p className="max-w-[18rem] text-sm text-muted-foreground">
                One adds files to this folder as it learns about you.
              </p>
            </SurfaceInset>
          ) : (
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
            </SettingsGroup>
          )}

          {path.length === 0 ? (
            <p className="px-4 text-xs text-[color:var(--app-tertiary-label)]">
              Encrypted with your vault key. Open <span className="font-medium">memory</span> to see what One remembers about you.
            </p>
          ) : inMemoryFolder && path.length === 1 ? (
            <p className="px-4 text-xs text-[color:var(--app-tertiary-label)]">
              One reads these files at the start of every chat. Open one to read it or edit it with One.
            </p>
          ) : null}
        </section>
      )}
    </div>
  );
}
