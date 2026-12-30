"use client";
import type { Ref } from "react";
import {
  ArrowLeft,
  ChevronRight,
  MoreHorizontal,
  Search,
  Upload,
} from "@/components/icons";
import { ActionMenu } from "@/components/app-ui/action-menu";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type FilesToolbarProps = {
  folders: Array<{ id: string; name: string }>;
  trash: boolean;
  query: string;
  loading: boolean;
  locked: boolean;
  blocked: boolean;
  onUp: () => void;
  onFolder: (index: number) => void;
  onTrash: () => void;
  onSettings: () => void;
  onActivity: () => void;
  onRefresh: () => void;
  onUpload: () => void;
  onNewFolder: () => void;
  onQuery: (query: string) => void;
  selectMode: boolean;
  canSelect: boolean;
  onToggleSelectMode: () => void;
  searchRef?: Ref<HTMLInputElement>;
};

/** One row: search, everything else in one menu, and Upload. The path shows only below the first level. */
export function FilesToolbar({
  folders,
  trash,
  query,
  loading,
  locked,
  blocked,
  onUp,
  onFolder,
  onTrash,
  onSettings,
  onActivity,
  onRefresh,
  onUpload,
  onNewFolder,
  onQuery,
  selectMode,
  canSelect,
  onToggleSelectMode,
  searchRef,
}: FilesToolbarProps) {
  const waiting = loading || locked;
  const path = [
    ...folders.map((folder, index) => ({
      key: folder.id,
      name: index === 0 ? "All files" : folder.name,
      open: () => onFolder(index),
    })),
    ...(trash ? [{ key: "__trash__", name: "Trash", open: () => {} }] : []),
  ];
  return (
    <div className="space-y-2" data-testid="files-toolbar">
      <div className="flex min-w-0 items-center gap-1.5">
        <div className="relative min-w-0 flex-1">
          <Search
            className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground/75"
            aria-hidden="true"
          />
          <Input
            ref={searchRef}
            aria-label="Search files and wiki"
            placeholder="Search"
            value={query}
            onChange={(event) => onQuery(event.target.value)}
            className="h-11 rounded-[14px] border-[color:var(--app-card-border-standard)] bg-[color:var(--app-neutral-fill)] pl-9 pr-4 text-[16px] shadow-none sm:text-[14px]"
          />
        </div>
        <ActionMenu
          label="Files options"
          title="Files"
          triggerIcon={MoreHorizontal}
          contentClassName="[&_[role=menuitem]]:text-one-label [&_[role=menuitem]]:[@media(max-width:767px),(any-pointer:coarse)]:min-h-11"
          items={[
            { id: "new-folder", label: "New folder", onSelect: onNewFolder, disabled: trash || waiting || blocked },
            { id: "select", label: "Select", onSelect: onToggleSelectMode, disabled: waiting || selectMode || !canSelect },
            { id: "refresh", label: "Refresh", onSelect: onRefresh, disabled: waiting },
            { id: "settings", label: "Settings", onSelect: onSettings, disabled: locked },
            { id: "activity", label: "Activity", onSelect: onActivity, disabled: locked },
            { id: "trash", label: trash ? "All files" : "Trash", onSelect: onTrash, disabled: waiting },
          ]}
        />
        {selectMode ? (
          <Button size="prominent" variant="outline" disabled={waiting} onClick={onToggleSelectMode}>
            Done
          </Button>
        ) : trash ? null : (
          <Button size="prominent" disabled={waiting || blocked} onClick={onUpload}>
            <Upload className="size-3.5" />
            Upload
          </Button>
        )}
      </div>
      {path.length > 1 ? (
        <div className="flex min-h-11 min-w-0 items-center gap-2">
          <Button
            variant="ghost"
            size="icon-touch"
            aria-label="Up one level"
            disabled={locked}
            onClick={onUp}
            className="shrink-0 rounded-full bg-[color:var(--app-neutral-fill)] text-foreground"
          >
            <ArrowLeft className="size-4" />
          </Button>
          <nav aria-label="Folder path" className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1 text-one-label">
            {path.map((step, index) => {
              const last = index === path.length - 1;
              return (
                <span key={step.key} className="flex min-w-0 max-w-full items-center gap-1">
                  {index > 0 ? (
                    <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/70" aria-hidden="true" />
                  ) : null}
                  {last ? (
                    <span aria-current="page" className="min-w-0 break-words font-semibold text-foreground">{step.name}</span>
                  ) : (
                    <button
                      type="button"
                      disabled={locked}
                      onClick={step.open}
                      className="min-h-11 min-w-0 break-words text-left text-muted-foreground hover:text-foreground"
                    >
                      {step.name}
                    </button>
                  )}
                </span>
              );
            })}
          </nav>
        </div>
      ) : null}
    </div>
  );
}
