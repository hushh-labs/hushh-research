// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useEffect, useState } from "react";

import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import type { LocalAgentBridge, LocalFile, LocalFileName } from "@/lib/desktop/agent";
import { Button } from "@hushh/morphy/ui/morphy";
import { SegmentedTabs } from "@hushh/morphy/ui/segmented-tabs";

const FILES: Record<LocalFileName, { label: string; about: string }> = {
  "memory.md": { label: "Memory", about: "Facts, preferences and commitments One keeps for you." },
  "identity.md": { label: "Identity", about: "Who you are, so you never explain it twice." },
  "soul.md": { label: "Soul", about: "Who One is and what it holds to." },
  "style.md": { label: "Style", about: "How One writes to you." },
};
const NAMES = Object.keys(FILES) as LocalFileName[];

/** The four personal files, to read and edit. */
export function LocalFilesSheet({
  agent,
  open,
  onOpenChange,
}: {
  agent: LocalAgentBridge;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [files, setFiles] = useState<LocalFile[]>([]);
  const [name, setName] = useState<LocalFileName>("memory.md");
  const [drafts, setDrafts] = useState<Partial<Record<LocalFileName, string>>>({});
  const [note, setNote] = useState("");
  const file = files.find((found) => found.name === name);
  const text = drafts[name] ?? file?.text ?? "";
  const edited = file !== undefined && text !== file.text;

  useEffect(() => {
    if (!open) return;
    setDrafts({});
    setNote("");
    void agent.listFiles().then(setFiles);
  }, [agent, open]);

  async function save() {
    if (!file) return;
    const result = await agent.saveFile(name, text, file.version);
    if (result.status === "refused") {
      setNote(
        result.reason === "secret"
          ? "This looks like a password, key or card number. Take it out to save."
          : "This is too long. Shorten it to save.",
      );
      return;
    }
    setFiles((now) => now.map((old) => (old.name === name ? result.file : old)));
    if (result.status === "saved") setDrafts((now) => ({ ...now, [name]: undefined }));
    setNote(
      result.status === "saved"
        ? "Saved."
        : "One changed this file while you were editing. Save again to keep your version.",
    );
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange} modal>
      <SheetContent side="right" className="flex w-full flex-col gap-4 sm:max-w-lg">
        <SheetHeader>
          <SheetTitle>Your files</SheetTitle>
          <SheetDescription>{FILES[name].about}</SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-3 px-4 pb-4">
          <SegmentedTabs
            value={name}
            ariaLabel="File"
            options={NAMES.map((value) => ({ value, label: FILES[value].label }))}
            onValueChange={(next) => {
              setName(next as LocalFileName);
              setNote("");
            }}
          />
          <Textarea
            aria-label={FILES[name].label}
            value={text}
            placeholder="Nothing here yet."
            onChange={(event) => setDrafts((now) => ({ ...now, [name]: event.target.value }))}
            className="min-h-0 flex-1 resize-none font-mono text-sm leading-6"
          />
          <div className="flex min-h-10 items-center justify-between gap-3">
            <p role="status" className="text-sm text-muted-foreground">
              {note}
            </p>
            <Button onClick={() => void save()} disabled={!edited}>
              Save
            </Button>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
