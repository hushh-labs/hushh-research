// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";

import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import type { LocalAgentBridge } from "@/lib/desktop/agent";
import type { LocalModelError } from "@/lib/desktop/models";
import type { LocalVoiceBridge, LocalVoiceStatus } from "@/lib/desktop/voice";
import type { WebSearchChoice, WebSearchService } from "@/lib/desktop/web-search";
import { Button } from "@hushh/morphy/ui/morphy";

const OFF = "off";
const CHOICES: { id: WebSearchService | typeof OFF; name: string; about: string; keyPage?: string }[] = [
  { id: OFF, name: "Off", about: "One never searches the web." },
  { id: "wikipedia", name: "Wikipedia", about: "Free, without an account. Good for facts, not for news or prices." },
  {
    id: "tavily",
    name: "Tavily",
    about: "The whole web, with your own free key. 1,000 searches a month are free, without a credit card.",
    keyPage: "https://app.tavily.com/home",
  },
  {
    id: "brave",
    name: "Brave Search",
    about: "The whole web, with your own key. $5 for 1,000 searches, and $5 of free credit each month.",
    keyPage: "https://api-dashboard.search.brave.com/app/keys",
  },
];

const PROBLEMS: Record<LocalModelError, string> = {
  offline: "You're offline. Connect to the internet to finish the download.",
  no_disk_space: "There isn't enough free space on this computer.",
  damaged_file: "The download was damaged, so One removed it. Please try again.",
  download_failed: "The download stopped. Please try again.",
};

const size = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

/** The two things One can do beyond the chat model: search the web, and listen. */
export function LocalToolsSheet({
  agent,
  voice,
  open,
  onOpenChange,
}: {
  agent: LocalAgentBridge;
  voice: LocalVoiceBridge | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const opener = useRef<Element | null>(null);
  return (
    <Sheet open={open} onOpenChange={onOpenChange} modal>
      <SheetContent
        side="right"
        className="flex w-full flex-col gap-4 sm:max-w-lg"
        onOpenAutoFocus={() => void (opener.current = document.activeElement)}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (opener.current instanceof HTMLElement) opener.current.focus();
        }}
      >
        <SheetHeader>
          <SheetTitle>Search and voice</SheetTitle>
          <SheetDescription>Both are optional. One works without them.</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-8 overflow-y-auto px-4 pb-4">
          <WebSearch agent={agent} />
          {voice ? <Voice voice={voice} /> : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function Section({ title, text, children }: { title: string; text: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="space-y-4">
      <div className="space-y-1">
        <h3 className="font-semibold">{title}</h3>
        <p className="text-sm text-muted-foreground">{text}</p>
      </div>
      {children}
    </section>
  );
}

function WebSearch({ agent }: { agent: LocalAgentBridge }) {
  const [choice, setChoice] = useState<WebSearchChoice>();
  /** Picked, but still without its key. */
  const [asking, setAsking] = useState<WebSearchService | null>(null);
  const [key, setKey] = useState("");
  const [problem, setProblem] = useState("");
  useEffect(() => void agent.getWebSearch().then(setChoice), [agent]);

  async function save(service: WebSearchService | null, newKey?: string) {
    setProblem("");
    try {
      setChoice(await agent.setWebSearch(service, newKey));
      setAsking(null);
      setKey("");
    } catch {
      setProblem(newKey === undefined ? "That wasn't saved. Try again." : "That doesn't look like a key.");
    }
  }

  function pick(id: string) {
    const picked = CHOICES.find((other) => other.id === id)!;
    if (picked.id === OFF) return void save(null);
    if (picked.keyPage && !choice?.withKey.includes(picked.id)) return setAsking(picked.id);
    void save(picked.id);
  }

  if (!choice) return null;
  const shown = asking ?? choice.service ?? OFF;
  return (
    <Section
      title="Web search"
      text="When a question needs it, One sends a few search words to the service you choose. Your chat, files and memory stay on this computer. Every answer shows what was searched."
    >
      <RadioGroup aria-label="Web search" value={shown} onValueChange={pick}>
        {CHOICES.map(({ id, name, about, keyPage }) => (
          <div key={id} className="space-y-2">
            <label className="flex cursor-pointer items-start gap-3">
              <RadioGroupItem value={id} aria-label={name} className="mt-1" />
              <span className="min-w-0">
                <span className="block">{name}</span>
                <span className="block text-sm text-muted-foreground">{about}</span>
              </span>
            </label>
            {keyPage && shown === id && asking === id ? (
              <form
                className="flex flex-wrap items-center gap-2 pl-7"
                onSubmit={(event: FormEvent) => {
                  event.preventDefault();
                  void save(asking, key);
                }}
              >
                <Input
                  type="password"
                  autoComplete="off"
                  aria-label={`${name} key`}
                  placeholder="Your key"
                  className="min-w-40 flex-1"
                  value={key}
                  onChange={(event) => setKey(event.target.value)}
                />
                <Button type="submit" size="sm" disabled={!key.trim()}>
                  Save
                </Button>
                <a
                  href={keyPage}
                  target="_blank"
                  rel="noreferrer"
                  className="w-full text-sm underline underline-offset-2"
                >
                  Get a key from {name}
                </a>
              </form>
            ) : null}
            {keyPage && shown === id && asking !== id ? (
              <Button variant="link" size="sm" className="ml-7 px-0" onClick={() => setAsking(id as WebSearchService)}>
                Change key
              </Button>
            ) : null}
          </div>
        ))}
      </RadioGroup>
      {problem ? (
        <p role="alert" className="text-sm text-destructive">
          {problem}
        </p>
      ) : null}
    </Section>
  );
}

function Voice({ voice }: { voice: LocalVoiceBridge }) {
  const [status, setStatus] = useState<LocalVoiceStatus>();
  useEffect(() => {
    void voice.getStatus().then(setStatus);
    return voice.onStatus(setStatus);
  }, [voice]);
  if (!status) return null;
  const { state, bytes, receivedBytes, error } = status;
  return (
    <Section
      title="Voice"
      text="Talk with One. It understands you on this computer and answers with one of the computer's own voices. Recordings are never kept or sent."
    >
      {state === "ready" ? (
        <>
          <p className="text-sm">Ready. Press the voice button next to the message box.</p>
          <Button variant="muted" size="sm" onClick={() => void voice.remove()}>
            Remove from this computer
          </Button>
        </>
      ) : state === "not_downloaded" ? (
        <Button size="sm" onClick={() => void voice.download()}>
          {receivedBytes ? "Continue download" : `Download ${size(bytes)}`}
        </Button>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <p role="status" className="text-sm tabular-nums">
            {state === "checking" ? "Checking the download" : `${size(receivedBytes)} of ${size(bytes)}`}
          </p>
          {state === "downloading" ? (
            <Button variant="muted" size="sm" onClick={() => void voice.cancelDownload()}>
              Stop
            </Button>
          ) : null}
        </div>
      )}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {PROBLEMS[error]}
        </p>
      ) : null}
    </Section>
  );
}
