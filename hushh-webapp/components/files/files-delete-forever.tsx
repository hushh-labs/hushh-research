"use client";

import { useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { TaskAlertDialogContent } from "@/lib/morphy-ux/ui/task-surfaces";
import { FilesService, type FileEntry } from "@/lib/files/service";
import type { FilesAction } from "./files-settings-panel";

/** One confirmation for every permanent delete, named by file or by count. */
export function DeleteForeverDialog({
  open,
  onOpenChange,
  subject,
  includesFolder = false,
  busy,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A file name in quotes, or "3 items". */
  subject: string;
  /** A folder takes everything inside it, so the dialog must say so. */
  includesFolder?: boolean;
  busy: boolean;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <TaskAlertDialogContent data-testid="files-delete-forever-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {subject} forever?</AlertDialogTitle>
          <AlertDialogDescription>
            {includesFolder ? "Everything inside a folder is deleted too. " : ""}
            This cannot be undone. You will not be able to restore it, and One
            will no longer be able to read it.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep in Trash</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={busy} onClick={onConfirm}>
            Delete forever
          </AlertDialogAction>
        </AlertDialogFooter>
      </TaskAlertDialogContent>
    </AlertDialog>
  );
}

export function itemCountLabel(count: number): string {
  return count === 1 ? "1 item" : `${count} items`;
}

/** Empty this Trash view: every entry shown, one at a time, after one tap. */
export function FilesEmptyTrash({
  entries,
  busy,
  act,
  signal,
}: {
  entries: FileEntry[];
  busy: boolean;
  act: FilesAction;
  signal: AbortSignal;
}) {
  const [open, setOpen] = useState(false);
  if (entries.length === 0) return null;
  const subject = itemCountLabel(entries.length);
  return (
    <div className="flex items-center justify-between gap-3 px-1" data-testid="files-empty-trash">
      <p className="text-xs text-muted-foreground">
        Files in Trash stay until you delete them.
      </p>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => setOpen(true)}>
        Empty trash
      </Button>
      <DeleteForeverDialog
        open={open}
        onOpenChange={setOpen}
        subject={subject}
        includesFolder={entries.some((entry) => entry.kind === "folder")}
        busy={busy}
        onConfirm={() =>
          void act(async () => {
            for (const entry of entries) {
              signal.throwIfAborted();
              await FilesService.purge(entry, signal);
            }
          }, `Deleted ${subject} forever`)
        }
      />
    </div>
  );
}
