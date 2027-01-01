// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useEffect, useState } from "react";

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

export type PersonalDrafts = Partial<Record<LocalFileName, string>>;

/** The four files One knows the person by, to read and edit. */
export function LocalPersonalFiles({
  agent,
  drafts,
  onDrafts,
}: {
  agent: LocalAgentBridge;
  drafts: PersonalDrafts;
  onDrafts: (drafts: PersonalDrafts) => void;
}) {
  const [files, setFiles] = useState<LocalFile[]>([]);
  const [name, setName] = useState<LocalFileName>("memory.md");
  const [note, setNote] = useState("");
  const file = files.find((found) => found.name === name);
  const text = drafts[name] ?? file?.text ?? "";
  const edited = file !== undefined && text !== file.text;

  useEffect(() => {
    void agent.listFiles().then(setFiles, () => setNote("Your files couldn’t be read. Open this page again to retry."));
  }, [agent]);

  async function save() {
    if (!file) return;
    const result = await agent.saveFile(name, text, file.version).catch(() => null);
    if (!result) return setNote("That wasn’t saved. Try again.");
    if (result.status === "refused") {
      setNote(
        result.reason === "secret"
          ? "This looks like a password, key or card number. Take it out to save."
          : "This is too long. Shorten it to save.",
      );
      return;
    }
    setFiles((now) => now.map((old) => (old.name === name ? result.file : old)));
    if (result.status === "saved") onDrafts({ ...drafts, [name]: undefined });
    setNote(
      result.status === "saved"
        ? "Saved."
        : "One changed this file while you were editing. Save again to keep your version.",
    );
  }

  return (
    <div className="space-y-3">
      <SegmentedTabs
        value={name}
        ariaLabel="File"
        options={NAMES.map((value) => ({ value, label: FILES[value].label }))}
        onValueChange={(next) => {
          setName(next as LocalFileName);
          setNote("");
        }}
      />
      <p className="px-1 text-sm text-muted-foreground">{FILES[name].about}</p>
      <Textarea
        aria-label={FILES[name].label}
        value={text}
        placeholder="Nothing here yet."
        onChange={(event) => onDrafts({ ...drafts, [name]: event.target.value })}
        className="h-[50dvh] resize-none font-mono text-sm leading-6"
      />
      <div className="flex min-h-10 items-center justify-between gap-3">
        <p role="status" className="text-sm text-muted-foreground">
          {note || (edited ? "Not saved yet." : "")}
        </p>
        <Button onClick={() => void save()} disabled={!edited}>
          Save
        </Button>
      </div>
    </div>
  );
}
