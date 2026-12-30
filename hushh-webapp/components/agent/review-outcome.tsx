import { useLayoutEffect, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import type { ChatActionCard } from "@/lib/agent/chat-action-cards";
import { outcome, reviewRow, saveOutcome } from "@/lib/agent/chat-card-ledger";
import { connectCardSentText, connectPersonCard, sendConnectCardRequest, type ConnectCardPerson } from "@/lib/agent/connect-person-card";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { ApiService } from "@/lib/services/api-service";
import { ConnectPersonCard } from "./connect-person-card";

type Props = {
  owner: string;
  thread: string;
  row: string;
  name: string;
  current: () => boolean;
  onSent: (person: ConnectCardPerson, row: string) => void;
  onPrepare: () => void;
  opened: Set<string>;
  onOpenConnect: () => void;
};

async function lookup(name: string, thread: string, token: string, signal: AbortSignal) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("one-chat\x1f" + thread));
  const chat = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  const params = new URLSearchParams({ chat, query: name, name_only: "true", limit: "2", review: "1" });
  const response = await ApiService.apiFetch(`/api/one/connections/directory?${params}`, {
    cache: "no-store", signal, headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) return null;
  const { review } = await response.json();
  const person = connectPersonCard("connect.send_request", { people: [review] })?.people[0];
  return person?.name === name && person.relationship === "none" ? person : null;
}

/** This fresh, tap-only review never enters the chat's waiting or auto-run queues. */
export function ReviewOutcome({ owner, thread, row, name, current, onSent, onOpenConnect, onPrepare, opened }: Props) {
  const [person, setPerson] = useState<ConnectCardPerson | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const panel = useRef<HTMLDivElement>(null);
  const operation = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => {
    operation.current?.abort();
    opened.delete(row);
  }, [opened, row]);
  useEffect(() => {
    if (person || (notice && name)) panel.current?.focus();
  }, [person, notice, name]);

  const run = async (choice?: ConnectCardPerson) => {
    if (operation.current || !current() || document.hidden) return;
    if (!name) {
      setNotice("Ask One for a new review.");
      onPrepare();
      return;
    }
    const controller = new AbortController();
    operation.current = controller;
    opened.add(row);
    const valid = () => !controller.signal.aborted && current() && !document.hidden &&
      outcome(owner, row) === "declined";
    setBusy(true);
    setNotice("");
    let showing = false;
    try {
      const token = await ApiService.getFirebaseIdToken();
      if (!valid()) return;
      if (!token) throw new Error();
      if (!choice) {
        const result = await lookup(name, thread, token, AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]));
        if (!valid()) return;
        if (!result) throw new Error();
        showing = true;
        setPerson(result);
      } else {
        const result = await sendConnectCardRequest(choice, { idToken: token, conversationId: thread });
        if (!valid()) return;
        if (result.kind !== "sent") throw new Error();
        saveOutcome(owner, row, "sent");
        CacheSyncService.onConnectionCapabilityMutated(owner);
        onSent(choice, row);
      }
    } catch {
      if (valid()) {
        setPerson(null);
        setNotice("Couldn’t verify this request. Check Connect.");
      }
    } finally {
      if (!showing) opened.delete(row);
      operation.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  return <div ref={panel} tabIndex={-1} className="mt-1 rounded-[var(--app-card-radius-standard)] text-sm focus-visible:outline-ring">
    {person ? <ConnectPersonCard people={[person]} onOpenConnect={onOpenConnect}
      statusOf={() => ({ kind: busy ? "sending" : "idle" })}
      onSend={() => void run(person)} onDecline={() => {
        if (!operation.current) {
          setPerson(null);
          opened.delete(row);
          panel.current?.focus();
        }
      }} /> : <div className="flex min-h-11 items-center gap-1.5 text-muted-foreground">
      {name && <span className="break-words text-foreground">{name}</span>}
      <span className="shrink-0">Dismissed ·</span>
      <Button type="button" variant="ghost" className="min-h-11 shrink-0 px-1 text-primary"
        aria-label={name ? `Review again for ${name}` : "Review again"} aria-busy={busy}
        onClick={() => void run()}>{busy ? <span role="status">Checking</span> : "Review again"}</Button>
    </div>}
    {notice && <p role="status" className="text-muted-foreground">{notice}</p>}
  </div>;
}

export function reviewNames(card: ChatActionCard) {
  if (card.kind === "record") return card.names;
  if (card.kind !== "app" || card.directive.payload.actionId !== "connect.send_request") return [];
  return connectPersonCard("connect.send_request", card.directive.payload.slots as Record<string, unknown>)
    ?.people.map(person => person.name) ?? [];
}

type Rows = Omit<Props, "name" | "row"> & { card: ChatActionCard; receipts: ReadonlySet<string> };

export function ReviewOutcomes({ card, receipts, ...props }: Rows) {
  const names = reviewNames(card);
  const sent: { name: string }[] = [];
  const rows = (names.length ? names : [""]).map((name, index) => {
    const row = reviewRow(props.thread, card.id, index);
    const state = outcome(props.owner, row);
    if (state === "sent" && name && !receipts.has(row)) sent.push({ name });
    if (name && !receipts.has(row) && (state === "accepted" || state === "cancelled" || state === "rejected")) {
      const verb = { accepted: "You are now connected with", cancelled: "Cancelled your connection request to",
        rejected: "Declined the connection request from" }[state];
      return <p key={row} role="status">{verb} {name}.</p>;
    }
    if (state === "unknown") return <span key={row}>Review unavailable</span>;
    if (state !== "declined") return null;
    return <ReviewOutcome key={row} {...props} row={row} name={name} />;
  });
  return <>{rows}{sent.length > 0 && <p role="status">{connectCardSentText(sent)}</p>}</>;
}
