// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useEffect, useState } from "react";

import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { formatFileDate } from "@/lib/files/file-details";
import { Button } from "@hushh/morphy/ui/morphy";

/** Saves a sealed copy of the vault to a file the person chooses. */
export function LocalBackupDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [last, setLast] = useState<string | null>();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const vault = window.__HUSHH_DESKTOP__?.vault;

  useEffect(() => {
    if (!open) return;
    setNote("");
    vault?.lastBackup().then(setLast, () => setLast(undefined));
  }, [open, vault]);

  async function save() {
    setBusy(true);
    setNote("");
    try {
      const at = await vault?.backUp();
      if (at) {
        setLast(at);
        setNote("Backup saved.");
      }
    } catch (error) {
      setNote(
        String(error).includes("BACKUP_PLACE")
          ? "One keeps its own vault in that folder. Choose another one."
          : "The backup wasn’t saved. Check that there is enough space.",
      );
    }
    setBusy(false);
  }

  const before = last ? `Last backup: ${formatFileDate(Date.parse(last))}` : last === null ? "No backup yet." : "";
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md gap-4">
        <DialogTitle className="text-base font-semibold">Back up your vault</DialogTitle>
        <DialogDescription className="text-sm leading-6 text-muted-foreground">
          One saves your chats, files, memory and tasks in one encrypted file. It opens with the
          password or recovery key you have now. Keep it on another drive. To bring it back, lock One
          and choose Restore a backup.
        </DialogDescription>
        <div className="flex min-h-10 flex-wrap items-center justify-between gap-3">
          <p role="status" className="text-sm text-muted-foreground">
            {note || before}
          </p>
          <Button onClick={() => void save()} disabled={busy}>
            Save a backup
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
