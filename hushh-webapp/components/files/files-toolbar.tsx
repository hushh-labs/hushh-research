"use client";
import {
  Upload,
  RefreshCw,
  Search,
  Settings2,
  ChevronUp,
  ChevronRight,
  Plus,
  MoreHorizontal,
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
  selectMode?: boolean;
  canSelect?: boolean;
  onToggleSelectMode?: () => void;
  /** Hide the inline search field when the parent pins search inside TopBarRouteExtension. */
  hideSearch?: boolean;
};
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
  selectMode = false,
  canSelect = false,
  onToggleSelectMode,
  hideSearch = false,
}: FilesToolbarProps) {
  return (
    <div className="space-y-2.5">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <nav
          className="-ml-2 flex min-w-0 items-center gap-0.5"
          aria-label="Folder path"
        >
          <Button
            variant="ghost"
            size="icon-touch"
            aria-label="Up one level"
            disabled={locked || (!trash && folders.length === 1)}
            onClick={onUp}
            className="size-9 rounded-full text-muted-foreground hover:text-foreground"
          >
            <ChevronUp className="size-4" />
          </Button>
          <div className="flex min-w-0 items-center overflow-x-auto">
            {folders.map((folder, index) => (
              <span key={folder.id} className="flex shrink-0 items-center">
                {index > 0 ? (
                  <ChevronRight
                    className="size-3.5 text-muted-foreground/70"
                    aria-hidden="true"
                  />
                ) : null}
                <Button
                  variant="ghost"
                  size="compact"
                  className="min-h-8 h-auto max-w-44 truncate rounded-lg px-2 py-1 text-one-label font-semibold tracking-[-0.01em] [@media(max-width:767px),(any-pointer:coarse)]:min-h-11"
                  disabled={locked}
                  aria-current={
                    !trash && index === folders.length - 1 ? "page" : undefined
                  }
                  onClick={() => onFolder(index)}
                >
                  {index === 0 ? "All files" : folder.name}
                </Button>
              </span>
            ))}
            {trash ? (
              <span className="flex shrink-0 items-center gap-1 px-1.5 text-one-label font-medium text-muted-foreground">
                <ChevronRight className="size-3.5" />
                Trash
              </span>
            ) : null}
          </div>
        </nav>
        <div className="-mr-1 flex shrink-0 items-center gap-0.5">
          {canSelect && onToggleSelectMode ? (
            <Button
              type="button"
              variant="ghost"
              size="compact"
              onClick={onToggleSelectMode}
              disabled={loading || locked}
              aria-pressed={selectMode}
              className="min-h-8 h-auto rounded-full px-2.5 py-1 text-one-label font-medium text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)] [@media(max-width:767px),(any-pointer:coarse)]:min-h-11"
            >
              {selectMode ? "Done" : "Edit"}
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="icon-touch"
            aria-label="File settings"
            onClick={onSettings}
            disabled={locked}
            className="rounded-full"
          >
            <Settings2 className="size-4" />
          </Button>
          <ActionMenu
            label="Files options"
            title="Files"
            triggerIcon={MoreHorizontal}
            contentClassName="[&_[role=menuitem]]:text-one-label [&_[role=menuitem]]:[@media(max-width:767px),(any-pointer:coarse)]:min-h-11"
            items={[
              {
                id: "activity",
                label: "Activity",
                onSelect: onActivity,
                disabled: locked,
              },
              {
                id: "trash",
                label: trash ? "All files" : "Trash",
                onSelect: onTrash,
                disabled: loading || locked,
              },
            ]}
          />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
        {!hideSearch ? (
        <div className="relative min-w-0 basis-full sm:flex-1">
          <Search
            className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground/75"
            aria-hidden="true"
          />
          <Input
            aria-label="Search files and wiki"
            placeholder="Search files and wiki"
            value={query}
            onChange={(e) => onQuery(e.target.value)}
            className="h-11 rounded-[14px] border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] pl-10 pr-4 text-[16px] shadow-none sm:text-[14px]"
          />
        </div>
        ) : null}
        <div className="ms-auto flex shrink-0 items-center gap-1.5">
          <Button
            variant="ghost"
            size="icon-touch"
            disabled={loading || locked}
            aria-label="Refresh Files"
            onClick={onRefresh}
            className="size-10 rounded-full"
          >
            <RefreshCw className="size-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon-touch"
            aria-label="New folder"
            disabled={trash || loading || locked || blocked}
            onClick={onNewFolder}
            className="size-10 rounded-full"
          >
            <Plus className="size-4" />
          </Button>
          <Button
            size="prominent"
            disabled={trash || loading || locked || blocked}
            onClick={onUpload}
          >
            <Upload className="size-3.5" />
            Upload
          </Button>
        </div>
      </div>
    </div>
  );
}
