"use client";

import { useCallback, useEffect, useRef, useState, type ComponentProps } from "react";
import { PrivatePuppyInferencePanel } from "./private-puppy-inference-panel";
import { puppyHistoryRequest, type PuppyConversation, type PuppyOwner, type PuppyPage } from "@/lib/services/puppy-history";
import { readEncryptedOwnerUiRecord, writeEncryptedOwnerUiRecord, deleteEncryptedOwnerUiRecords } from "@/lib/storage/encrypted-owner-ui-cache";
import { isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";
import { forgetUnlockedDisplay, keepUnlockedDisplay, peekUnlockedDisplay } from "@/lib/cache/use-sealed-display";
import { Button } from "@/components/ui/button";

type Props = ComponentProps<typeof PrivatePuppyInferencePanel> & {
  row: PuppyConversation;
  owner: PuppyOwner;
  onSaved: (row: PuppyConversation) => void;
  refresh: () => void;
};

/** Only the selected conversation and unfinished streams own a mounted panel. */
export function SavedPuppyPanel({ row, owner, onSaved, refresh, onBusy, ...panel }: Props) {
  const id = row.id;
  const namespace = "chat-history:puppy:v1:" + id;
  const [page, setPage] = useState<PuppyPage | null>(() => row.revision ? peekUnlockedDisplay<PuppyPage>(owner.ownerId, namespace) : { conversation: row, turns: [], before: null });
  const [ready, setReady] = useState(!row.revision);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [olderFailed, setOlderFailed] = useState(false);
  const [hydration, setHydration] = useState(0);
  const [streaming, setStreaming] = useState(false);
  const reportBusy = useCallback((key: string, busy: boolean) => {
    setStreaming(busy);
    onBusy?.(key, busy);
  }, [onBusy]);
  const [loadingMore, setLoadingMore] = useState(false);
  // Nothing counts as current until the saved chat was read again.
  const latest = useRef(0);
  const revision = row.revision ?? 0;

  useEffect(() => {
    if (!panel.active || streaming || !revision || latest.current >= revision) return;
    const controller = new AbortController();
    const valid = () => !controller.signal.aborted && isVaultSessionEpochCurrent(owner.epoch);
    let settled = false;
    setError("");
    setReady(false);
    void readEncryptedOwnerUiRecord<PuppyPage>({ ...owner, namespace }).then(record => {
      if (valid() && !settled && record?.value.conversation.revision === revision) setPage(record.value);
    });
    void puppyHistoryRequest<PuppyPage>(owner, "/" + id, { signal: controller.signal }).then(value => {
      if (!valid()) return;
      settled = true;
      latest.current = value.conversation.revision ?? 0;
      // The child owns local stream state. Replace its cached transcript and
      // model atomically only on an authoritative read, never on a local save.
      setPage(value);
      keepUnlockedDisplay(owner.ownerId, namespace, value);
      setHydration(n => n + 1);
      setReady(true);
      void writeEncryptedOwnerUiRecord({ ...owner, namespace, value });
      if (latest.current !== revision) refresh();
    }).catch(cause => {
      if (!valid()) return;
      settled = true;
      if (cause instanceof Error && cause.message === "PUPPY_THREAD_MISSING") {
        setPage(null);
        forgetUnlockedDisplay(owner.ownerId, namespace);
        void deleteEncryptedOwnerUiRecords(owner.ownerId, namespace);
        refresh();
      }
      setError("Couldn’t open the latest version of this chat.");
    });
    return () => controller.abort();
  }, [owner, id, revision, panel.active, namespace, attempt, streaming, refresh]);

  return (
    <>
      {panel.active && error ? <div data-puppy-chat-notice={panel.sharedDock || undefined} role="status" className="flex items-center gap-2 text-sm">{error}
        <Button variant="ghost" onClick={() => setAttempt(n => n + 1)}>Try again</Button></div> : null}
      {page ? <PrivatePuppyInferencePanel {...panel}
        key={hydration}
        onBusy={reportBusy}
        composerDisabled={panel.composerDisabled || !ready || latest.current < revision}
        olderFailed={olderFailed}
        saved={{
          owner, revision: page.conversation.revision ?? 0, initialTurns: page.turns,
          onSaved: (conversation) => {
            latest.current = conversation.revision ?? 0;
            setPage(prior => prior ? { ...prior, conversation } : null);
            onSaved(conversation);
          },
        }}
        initialModel={page.conversation.model && page.conversation.catalogVersion ?
          { model: page.conversation.model, catalogVersion: page.conversation.catalogVersion } : null}
        loadOlder={page.before ? async prepend => {
          if (loadingMore) return;
          setOlderFailed(false);
          setLoadingMore(true);
          try {
            const older = await puppyHistoryRequest<PuppyPage>(owner, "/" + id + "?before=" + encodeURIComponent(page.before!));
            if (isVaultSessionEpochCurrent(owner.epoch)) {
              prepend(older.turns);
              setPage(prior => prior ? { ...prior, before: older.before } : null);
            }
          } catch {
            setOlderFailed(true);
          } finally {
            setLoadingMore(false);
          }
        } : undefined}
      /> : panel.active && !error ? <p data-puppy-chat-notice={panel.sharedDock || undefined} role="status" className="p-4 text-sm">Opening Puppy chat…</p> : null}
    </>
  );
}
