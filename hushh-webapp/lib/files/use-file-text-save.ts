"use client";

import { useCallback } from "react";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { FilesService, type FileEntry } from "./service";

export const FILE_SAVE_COPY = {
  saved: "Saved. Undo in the file menu brings back the previous version.",
  conflict:
    "This file changed somewhere else since you opened it. Your text is still here: copy it, then open the file again.",
  failed: "Couldn't save. Your text is still here, so you can try again.",
} as const;

/** Text files that open in the shared editor. */
export function isEditableTextFilename(name: string): boolean {
  return /\.(txt|md|markdown)$/i.test(name.trim());
}

/**
 * Save edited text as a new version. Returns false and leaves the draft in
 * the editor whenever the save does not land, so no typing is ever lost.
 */
export function useFileTextSave(
  onSaved: (entry: FileEntry, text: string) => void,
  signal?: AbortSignal,
) {
  return useCallback(
    async ({ entry, text }: { entry: FileEntry; text: string }) => {
      try {
        const updated = await FilesService.replaceText(entry, text, signal);
        onSaved(updated, text);
        morphyToast.success(FILE_SAVE_COPY.saved);
        return true;
      } catch (error) {
        morphyToast.error(
          error instanceof Error && error.message === "FILES_REVISION_CONFLICT"
            ? FILE_SAVE_COPY.conflict
            : FILE_SAVE_COPY.failed,
        );
        return false;
      }
    },
    [onSaved, signal],
  );
}
