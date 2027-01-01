// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { FolderLock } from "@/components/icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import type { LocalItem } from "@/lib/desktop/library";

/** Every folder an item can go to, with its path. One tap moves it. */
export function LocalMoveDialog({
  item,
  items,
  onClose,
  onMove,
}: {
  item: LocalItem | undefined;
  items: LocalItem[];
  onClose: () => void;
  onMove: (item: LocalItem, folderId: string | null) => void;
}) {
  if (!item) return null;
  const all = new Map(items.map((other) => [other.id, other]));
  const wayTo = (folder: LocalItem) => {
    const way = [folder];
    for (let at = folder.folderId; at && all.has(at); at = way[0]!.folderId) way.unshift(all.get(at)!);
    return way;
  };
  const places = items
    .filter(({ kind }) => kind === "folder")
    .map(wayTo)
    .filter((way) => way.every(({ id, trashedAt }) => id !== item.id && !trashedAt))
    .map((way) => ({ id: way.at(-1)!.id as string | null, name: way.map(({ name }) => name).join(" / ") }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const free = [{ id: null, name: "All files" }, ...places].filter(({ id }) => id !== item.folderId);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-md gap-3">
        <DialogTitle className="pr-8 text-base font-semibold [overflow-wrap:anywhere]">Move “{item.name}”</DialogTitle>
        <DialogDescription>{free.length ? "Choose where it goes." : "Make a folder first."}</DialogDescription>
        <div className="max-h-[50dvh] divide-y divide-[color:var(--app-separator)] overflow-y-auto">
          {free.map(({ id, name }) => (
            <button
              key={id ?? "top"}
              type="button"
              className="flex min-h-11 w-full items-center gap-3 px-2 text-left text-sm hover:bg-foreground/[0.03]"
              onClick={() => {
                onMove(item, id);
                onClose();
              }}
            >
              <FolderLock aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
            </button>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
