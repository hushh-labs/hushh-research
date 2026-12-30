"use client";

import { vaultUnlockPrompt } from "@/lib/vault/vault-copy";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useExitPresence } from "@hushh/morphy/ui/hooks/use-exit-presence";
import { snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { createPortal } from "react-dom";
import { ConnectionPersonAvatar } from "@/components/connections/connection-person-avatar";
import { PersonSelectionSurface } from "@/components/connections/person-selection-surface";
import { Check, Search, Send, X } from "@/components/icons";
import { snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { connectionChoiceDetails } from "@/lib/direct-messages/connection-choice-details";
import { Button } from "@hushh/morphy/ui/button";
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

export function DirectMessageForwardDialog({
  message, ownerId, user, vaultKey, vaultUnlocked, isCurrent, open = true, onClose, onExited, onRestoreFocus, onSent, onBusyChange,
}: {
  open?: boolean;
  vaultUnlocked?: boolean;
  onExited?: () => void;
  onRestoreFocus?: () => void;
  message: DirectMessage;
  ownerId: string;
  user: User;
  vaultKey: string | null;
  isCurrent: () => boolean;
  onClose: () => void;
  onSent: (result: DirectMessageSendResult) => void;
  onBusyChange: (busy: boolean) => void;
}) {
  // A visit is keyed by the caller. Never carry its recipients through a
  // replacement owner, changed vault, or loss of source-message admission.
  const unlock = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultUnlockGeneration, snapshotVaultUnlockGeneration);
  const [visit] = useState(() => ({ ownerId, vaultKey, vaultUnlocked, unlock }));
  const admitted = visit.ownerId === ownerId && visit.unlock === unlock && visit.vaultKey === vaultKey &&
    visit.vaultUnlocked === vaultUnlocked && !message.deletedForEveryoneAt && isCurrent();
  const { rootRef, panelRef, target, closing } = useExitPresence(open ? message : null, {
    scope: admitted ? ownerId : null,
    preset: "sheet",
    onExitComplete: () => {
      if (isCurrent() && (document.activeElement === document.body || rootRef.current?.contains(document.activeElement))) {
        onRestoreFocus?.();
      }
    },
  });
  useLayoutEffect(() => {
    if (!target) onExited?.();
  }, [target, onExited]);
  const activeVisit = open && admitted;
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
  const heading = useRef<HTMLHeadingElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  const singleFlight = useRef(false);
  const text = directMessagePlainText(message.content);
  const forwardable = text !== null && !message.deletedForEveryoneAt && Boolean(text.trim() || message.attachment);
  const details = useMemo(() => connectionChoiceDetails(people.map(person => ({
    id: person.userId, name: person.displayName || "Connection", email: person.email,
  }))), [people]);

  useLayoutEffect(() => {
    if (!activeVisit) return;
    mounted.current = true;
    heading.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || singleFlight.current) {
        return;
      }
      if (
        event.target instanceof Element &&
        event.target.closest(
          '[data-slot="dialog-content"], [data-slot="sheet-content"], [data-slot="alert-dialog-content"], [data-radix-popper-content-wrapper], [role="menu"], [role="listbox"]',
        )
      ) {
        return;
      }
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      mounted.current = false;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose, activeVisit]);
  useEffect(() => {
    if (!activeVisit || !forwardable) return;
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
  }, [activeVisit, user, ownerId, page, query, isCurrent, forwardable, loadAttempt]);

  const forward = async () => {
    if (!activeVisit || singleFlight.current || !selected?.publicPersonRef || !forwardable || text === null) return;
    if (!vaultKey || !/^[a-f0-9]{64}$/i.test(vaultKey)) {
      setError(vaultUnlockPrompt("before forwarding, so retries stay private and safe."));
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
        recipientPersonRef: selected.publicPersonRef, clientMessageId, forwarded: true, ...(attachment ? { attachment } : {}) });
      if (!current()) return;
      // A failed receipt update keeps the pending ID, which is safer than a duplicate.
      await SecureDurableResourceService.write({ userId: ownerId, resourceKey: storageKey, vaultKey,
        value: { id: clientMessageId, state: "sent" }, expected: version, isCurrent: current }).catch(() => undefined);
      if (!current()) return;
      onSent(result);
      onClose();
    } catch {
      if (current()) setError(posted ? "Could not confirm the send. Try again; your retry will not send a duplicate."
        : "Could not prepare this message. Please try again.");
    } finally {
      singleFlight.current = false;
      onBusyChange(false);
      if (mounted.current) setSending(false);
    }
  };

  if (!target || typeof document === "undefined") return null;
  return createPortal(
    <div
      ref={rootRef}
      inert={closing}
      aria-hidden={closing || undefined}
      style={{ pointerEvents: closing ? "none" : undefined }}
      className="fixed inset-0 z-[var(--z-feature-page)] flex items-end justify-center bg-black/45 backdrop-blur-[2px] sm:items-center sm:p-4"
      onClick={(event) => {
        if (event.target === event.currentTarget && !sending) onClose();
      }}
    >
      <section
        ref={panelRef}
        data-one-type-scale="16-14-12"
        data-messages-type-scale
        className="flex max-h-[82dvh] w-full flex-col overflow-hidden rounded-t-[24px] border-t border-border bg-background text-foreground shadow-2xl sm:max-h-[min(78dvh,600px)] sm:max-w-[440px] sm:rounded-[20px] sm:border"
        aria-labelledby="forward-title"
      >
        <div className="flex justify-center pt-2.5 pb-1 sm:hidden" aria-hidden="true">
          <span className="h-1 w-9 rounded-full bg-muted-foreground/30" />
        </div>
        <header className="flex items-center justify-between gap-3 border-b border-border px-4 py-2.5">
          <h1
            ref={heading}
            tabIndex={-1}
            id="forward-title"
            className="text-[length:var(--one-type-title-size,16px)] leading-[22px] font-semibold tracking-[-0.015em] text-foreground outline-none"
          >
            Forward message
          </h1>
          <button
            type="button"
            aria-label="Back to chat"
            disabled={sending}
            onClick={onClose}
            className="flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          >
            <X className="size-5" aria-hidden="true" />
          </button>
        </header>
        {!forwardable ? <p role="alert" className="px-5 py-5 text-sm">This message can no longer be forwarded.</p> : <>
          <div className="px-4 py-3">
            <div className="flex min-h-11 items-center gap-2 rounded-xl bg-muted px-3">
              <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="search"
                aria-label="Search connections"
                placeholder="Search"
                value={query}
                className="ui-text-input-value min-w-0 flex-1 bg-transparent py-2.5 outline-none placeholder:text-muted-foreground"
                onChange={event => { setQuery(event.target.value); setPage(1); setPeople([]); setHasMore(false); }}
              />
              {query ? (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => {
                    setQuery("");
                    setPage(1);
                    setPeople([]);
                    setHasMore(false);
                    searchInputRef.current?.focus();
                  }}
                  className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted-foreground/25 text-background transition-colors hover:bg-muted-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4" aria-label="Connections">
            <p className="ui-text-section-label px-2 pb-2">Connections</p>
            {loading && !people.length ? <p role="status" className="px-2 text-sm text-muted-foreground">Loading connections</p> : null}
            {loadError ? <div role="alert" className="px-2"><p className="text-sm">Connections are unavailable.</p><Button type="button" variant="none" className="min-h-11"
              onClick={() => setLoadAttempt(value => value + 1)}>Try again</Button></div> : null}
            {!loading && !loadError && !people.length ? <p className="px-2 text-sm text-muted-foreground">No connections found.</p> : null}
            {people.map(person => {
              const detail = details.get(person.userId);
              const active = selected?.userId === person.userId;
              return <PersonSelectionSurface key={person.userId} className="flex min-h-14 items-center gap-3 rounded-xl px-2 py-2"
                aria-label={`Choose ${person.displayName || "connection"}${detail ? `, ${detail}` : ""}`} aria-pressed={active}
                disabled={sending || !person.publicPersonRef || detail === "Account details unavailable"}
                onClick={() => { setSelected(active ? null : person); setError(null); }}>
                <ConnectionPersonAvatar label={person.displayName || "Connection"} photoUrl={person.photoUrl}
                  verified={person.isRia} fromContacts={person.connectedFromContacts} size="list" />
                <span className="min-w-0 flex-1 break-words text-left"><span className="ui-text-row-label block">{person.displayName || "Connection"}</span>{detail ? <span className="ui-text-row-description block">{detail}</span> : null}</span>
                <span aria-hidden="true" className={`flex size-5 shrink-0 items-center justify-center rounded-full border ${active ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/50"}`}>
                  {active ? <Check className="size-3" /> : null}
                </span>
              </PersonSelectionSurface>;
            })}
            {hasMore ? <Button type="button" variant="none" className="min-h-11" disabled={loading || sending} onClick={() => setPage(value => value + 1)}>Load more</Button> : null}
          </div>
          <footer className="border-t border-border px-4 pb-[max(0.875rem,env(safe-area-inset-bottom))] pt-3">
            {error ? <p role="alert" className="mb-2 text-sm text-destructive">{error}</p> : null}
            <div className="flex min-h-11 items-center gap-3">
              <span className="ui-text-row-description min-w-0 flex-1 break-words">{selected ? selected.displayName || "Connection" : "Select a connection"}</span>
              <Button type="button" className="ui-text-button-label min-h-11 gap-2 rounded-full px-5" disabled={!selected || sending} onClick={() => void forward()}>
                {sending ? <span role="status">Sending</span> : "Send"}<Send className="size-4" aria-hidden="true" />
              </Button>
            </div>
          </footer>
        </>}
      </section>
    </div>,
    document.body,
  );
}
