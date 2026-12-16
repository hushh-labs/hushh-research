"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ConnectionPersonAvatar } from "@/components/connections/connection-person-avatar";
import { PersonSelectionSurface } from "@/components/connections/person-selection-surface";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { connectionChoiceDetails } from "@/lib/direct-messages/connection-choice-details";
import { Button } from "@/lib/morphy-ux/button";
import { ConnectionsService, type ConnectionSummaryEntry } from "@/lib/services/connections-service";
import { DirectMessagesService, type DirectMessage, type DirectMessageSendResult } from "@/lib/services/direct-messages-service";
import { SecureDurableResourceService } from "@/lib/services/secure-durable-resource-service";
import { directMessagePlainText } from "./direct-message-shared-content";

type User = { getIdToken: () => Promise<string> };

/** An opaque retry marker contains no message, person or account identifiers. */
async function retryKey(ownerId: string, message: DirectMessage, recipient: string): Promise<string> {
  const input = JSON.stringify([ownerId, message.conversationId, message.id, recipient,
    message.content, message.editedAt ?? null, message.attachment ?? null]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return `messages-forward:v1:${Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("")}`;
}

export function DirectMessageForwardDialog({ message, ownerId, user, vaultKey, isCurrent, onClose, onSent, onBusyChange, onOpenConversation }: {
  message: DirectMessage;
  ownerId: string;
  user: User;
  vaultKey: string | null;
  isCurrent: () => boolean;
  onClose: () => void;
  onSent: (result: DirectMessageSendResult) => void;
  onBusyChange: (busy: boolean) => void;
  onOpenConversation: (conversationId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [people, setPeople] = useState<ConnectionSummaryEntry[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [selected, setSelected] = useState<ConnectionSummaryEntry | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentConversation, setSentConversation] = useState<string | null>(null);
  const mounted = useRef(true);
  const singleFlight = useRef(false);
  const text = directMessagePlainText(message.content);
  const forwardable = text !== null && !message.deletedForEveryoneAt && Boolean(text.trim() || message.attachment);
  const details = useMemo(() => connectionChoiceDetails(people.map(person => ({
    id: person.userId, name: person.displayName || "Connection", email: person.email,
  }))), [people]);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!forwardable) return;
    let active = true;
    const timer = window.setTimeout(() => {
      setLoading(true);
      setLoadError(false);
      void (async () => {
        try {
          const proof = snapshotValidatedAuthSessionOwner();
          if (!proof || proof.userId !== ownerId || !isCurrent()) throw new Error("Session changed");
          const idToken = await user.getIdToken();
          if (!active || !isCurrent() || !isValidatedAuthSessionOwnerCurrent(proof)) return;
          const result = await ConnectionsService.listConnectionsPage({ idToken, page, limit: 50, query });
          if (!active || !isCurrent() || !isValidatedAuthSessionOwnerCurrent(proof)) return;
          setPeople(current => page === 1 ? result.items : [...current,
            ...result.items.filter(person => !current.some(item => item.userId === person.userId))]);
          setHasMore(result.hasMore);
        } catch {
          if (active && isCurrent()) setLoadError(true);
        } finally {
          if (active && isCurrent()) setLoading(false);
        }
      })();
    }, query ? 180 : 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [user, ownerId, page, query, isCurrent, forwardable, loadAttempt]);

  const forward = async () => {
    if (singleFlight.current || sentConversation || !selected?.publicPersonRef || !forwardable || text === null) return;
    if (!vaultKey || !/^[a-f0-9]{64}$/i.test(vaultKey)) {
      setError("Unlock One before forwarding, so retries stay private and safe.");
      return;
    }
    const proof = snapshotValidatedAuthSessionOwner();
    if (!proof || proof.userId !== ownerId || !isCurrent()) return;
    singleFlight.current = true;
    onBusyChange(true);
    setSending(true);
    setError(null);
    const current = () => mounted.current && isCurrent() && isValidatedAuthSessionOwnerCurrent(proof);
    let posted = false;
    try {
      const storageKey = await retryKey(ownerId, message, selected.publicPersonRef);
      if (!current()) return;
      // Keep the retry ID encrypted and owner-bound before any network write.
      const prior = await SecureDurableResourceService.read<{ id: string; state: "pending" | "sent" }>(ownerId, storageKey, vaultKey, current);
      if (!current()) return;
      if (prior && (typeof prior.value?.id !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(prior.value.id) ||
          (prior.value.state !== "pending" && prior.value.state !== "sent"))) throw new Error("Invalid retry receipt");
      let version = prior ? { generation: prior.generation, revision: prior.revision }
        : await SecureDurableResourceService.version(ownerId, storageKey);
      if (!current()) return;
      // Another tab may have created a pending receipt after our read. Never
      // replace an unseen receipt with a new send ID.
      if (!prior && version.revision !== 0) throw new Error("Retry receipt changed");
      const clientMessageId = prior?.value.state === "pending" ? prior.value.id : crypto.randomUUID();
      if (prior?.value.state !== "pending") {
        version = await SecureDurableResourceService.write({ userId: ownerId, resourceKey: storageKey,
          vaultKey, value: { id: clientMessageId, state: "pending" }, expected: version, isCurrent: current });
      }
      const idToken = await user.getIdToken();
      if (!current()) return;
      let attachment: File | undefined;
      if (message.attachment) {
        const blob = await DirectMessagesService.getAttachment({ idToken,
          conversationId: message.conversationId, messageId: message.id, isEffectCurrent: current });
        if (!current()) return;
        attachment = new File([blob], message.attachment.name, { type: message.attachment.mimeType });
      }
      if (!current()) return;
      posted = true;
      const result = await DirectMessagesService.sendMessage({ idToken, content: text,
        recipientPersonRef: selected.publicPersonRef, clientMessageId, ...(attachment ? { attachment } : {}) });
      if (!current()) return;
      // A failed receipt update keeps the pending ID, which is safer than a duplicate.
      await SecureDurableResourceService.write({ userId: ownerId, resourceKey: storageKey, vaultKey,
        value: { id: clientMessageId, state: "sent" }, expected: version, isCurrent: current }).catch(() => undefined);
      if (!current()) return;
      setSentConversation(result.conversation.id);
      onSent(result);
    } catch {
      if (current()) setError(posted ? "Could not confirm the send. Try again; your retry will not send a duplicate."
        : "Could not prepare this message. Please try again.");
    } finally {
      singleFlight.current = false;
      onBusyChange(false);
      if (mounted.current) setSending(false);
    }
  };

  return <Dialog open onOpenChange={next => { if (!next && !sending) onClose(); }}>
    <DialogContent srDescription="Choose one connection and review your message before forwarding.">
      <DialogHeader><DialogTitle>Forward message</DialogTitle></DialogHeader>
      {!forwardable ? <p role="alert">This message can no longer be forwarded.</p> : sentConversation ? <div role="status" className="space-y-3"><p>Sent to {selected?.displayName || "your connection"}.</p>
        <div className="flex gap-2"><Button type="button" variant="none" className="min-h-11" onClick={onClose}>Done</Button>
          <Button type="button" className="min-h-11" onClick={() => onOpenConversation(sentConversation)}>Open chat</Button></div></div> : <div className="max-h-[70dvh] space-y-3 overflow-y-auto">
        {text?.trim() ? <p className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-sm">{text}</p> : null}
        {message.attachment ? <p className="break-words text-sm">File: {message.attachment.name}</p> : null}
        {selected ? <div className="space-y-3"><p>Send to {selected.displayName || "connection"}?</p>
          <div className="flex gap-2"><Button type="button" variant="none" className="min-h-11" disabled={sending} onClick={() => { setSelected(null); setError(null); }}>Change</Button>
            <Button type="button" className="min-h-11" disabled={sending} onClick={() => void forward()}>{sending ? "Sending…" : "Send"}</Button></div>
        </div> : <>
          <input type="search" aria-label="Search connections" placeholder="Search connections" value={query}
            className="min-h-11 w-full rounded-xl border border-border bg-background px-3 text-sm"
            onChange={event => { setQuery(event.target.value); setPage(1); setPeople([]); setHasMore(false); }} />
          <div className="max-h-72 overflow-y-auto" aria-label="Connections">
            {loading && !people.length ? <p role="status">Loading connections…</p> : null}
            {loadError ? <div role="alert"><p>Connections are unavailable.</p><Button type="button" variant="none" className="min-h-11"
              onClick={() => setLoadAttempt(value => value + 1)}>Try again</Button></div> : null}
            {!loading && !loadError && !people.length ? <p>No connections found.</p> : null}
            {people.map(person => {
              const detail = details.get(person.userId);
              return <PersonSelectionSurface key={person.userId} className="flex min-h-12 items-center gap-3 rounded-xl p-2"
                aria-label={`Choose ${person.displayName || "connection"}${detail ? `, ${detail}` : ""}`}
                disabled={!person.publicPersonRef || detail === "Account details unavailable"} onClick={() => setSelected(person)}>
                <ConnectionPersonAvatar userId={person.userId} label={person.displayName || "Connection"} photoUrl={person.photoUrl}
                  verified={person.isRia} fromContacts={person.connectedFromContacts} size="list" />
                <span><span className="block">{person.displayName || "Connection"}</span>{detail ? <span className="block text-xs text-muted-foreground">{detail}</span> : null}</span>
              </PersonSelectionSurface>;
            })}
            {hasMore ? <Button type="button" variant="none" className="min-h-11" disabled={loading} onClick={() => setPage(value => value + 1)}>Load more</Button> : null}
          </div>
        </>}
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      </div>}
    </DialogContent>
  </Dialog>;
}
