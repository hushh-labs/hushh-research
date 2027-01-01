"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { puppyHistoryRequest, type PuppyConversation, type PuppyOwner } from "@/lib/services/puppy-history";
import { readEncryptedOwnerUiRecord, writeEncryptedOwnerUiRecord, deleteEncryptedOwnerUiRecords } from "@/lib/storage/encrypted-owner-ui-cache";
import { isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";

type Index = { ownerId: string | null; epoch: number; conversations: PuppyConversation[]; activeId: string | null };
const namespace = "chat-history:puppy:v1";
const empty = (ownerId: string | null, epoch: number): Index => ({ ownerId, epoch, conversations: [], activeId: null });

export function usePuppyConversations(ownerId: string | null, active = false, vaultKey?: string | null, epoch = 0) {
  const owner = useMemo<PuppyOwner | null>(() => ownerId && vaultKey ? { ownerId, vaultKey, epoch } : null,
    [ownerId, vaultKey, epoch]);
  const [state, setState] = useState<Index>(() => empty(ownerId, epoch));
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const generation = useRef(0);
  const matches = (s: Index) => s.ownerId === ownerId && s.epoch === epoch;
  const current = matches(state) ? state : empty(ownerId, epoch);
  if (state !== current) {
    setState(current);
    setError("");
  }

  useEffect(() => {
    // Obsolete, unowned titles must never be adopted by a signed-in person.
    try { window.localStorage.removeItem("hushh_puppy_conversations"); } catch { /* Storage may be disabled. */ }
  }, []);

  useEffect(() => {
    if (!active || !owner) return;
    const controller = new AbortController();
    const version = ++generation.current;
    const valid = () => !controller.signal.aborted && generation.current === version && isVaultSessionEpochCurrent(owner.epoch);
    let settled = false;
    setError("");
    const adopt = (rows: PuppyConversation[], cached: boolean) => {
      if (!valid() || !Array.isArray(rows)) return;
      setState(previous => {
        if (previous.ownerId !== owner.ownerId || previous.epoch !== owner.epoch || (cached && previous.conversations.length)) return previous;
        const drafts = previous.conversations.filter(c => !c.revision && !rows.some(r => r.id === c.id));
        const conversations = [...drafts, ...rows];
        if (!cached && !conversations.length) conversations.push(newConversation());
        return { ...previous, conversations, activeId: conversations.some(c => c.id === previous.activeId)
          ? previous.activeId : conversations[0]?.id ?? null };
      });
    };
    void readEncryptedOwnerUiRecord<PuppyConversation[]>({ ...owner, namespace }).then(record => {
      if (!settled && Array.isArray(record?.value) && record.value.length) adopt(record.value, true);
    });
    void puppyHistoryRequest<{ conversations?: PuppyConversation[] }>(owner, "", { signal: controller.signal }).then(result => {
      settled = true;
      if (!Array.isArray(result?.conversations)) return;
      adopt(result.conversations, false);
    }).catch(() => {
      if (valid()) setError("Couldn’t refresh your private Puppy chats.");
    });
    return () => controller.abort();
  }, [active, owner, reload]);

  useEffect(() => {
    if (!owner || state.ownerId !== owner.ownerId || state.epoch !== owner.epoch || !state.conversations.length) return;
    void writeEncryptedOwnerUiRecord({ ...owner, namespace, value: state.conversations.filter(c => c.revision) });
  }, [owner, state]);

  useEffect(() => {
    if (!active || !ownerId || owner || current.conversations.length) return;
    const conversation = newConversation();
    setState(previous => previous.ownerId === ownerId && previous.epoch === epoch && !previous.conversations.length
      ? { ...previous, conversations: [conversation], activeId: conversation.id } : previous);
  }, [active, ownerId, owner, epoch, current.conversations.length]);

  const update = (fn: (s: Index) => Index) => setState(previous => matches(previous) ? fn(previous) : previous);
  const saved = (row: PuppyConversation) => {
    generation.current++;
    update(s => s.conversations.some(c => c.id === row.id)
      ? { ...s, conversations: [row, ...s.conversations.filter(c => c.id !== row.id)] } : s);
  };
  const modify = async (id: string, title?: string) => {
    const row = current.conversations.find(c => c.id === id);
    if (!row) return;
    try {
      if (owner && row.revision) {
        if (title !== undefined) {
          saved(await puppyHistoryRequest<PuppyConversation>(owner, "/" + id,
            { method: "PATCH", body: JSON.stringify({ title }) }));
          return;
        }
        await puppyHistoryRequest(owner, "/" + id, { method: "DELETE" });
        void deleteEncryptedOwnerUiRecords(owner.ownerId, namespace + ":" + id);
      }
      generation.current++;
      update(s => {
        if (title !== undefined) return { ...s, conversations: s.conversations.map(c => c.id === id ? { ...c, title } : c) };
        const conversations = s.conversations.filter(c => c.id !== id);
        if (!conversations.length && owner) conversations.push(newConversation());
        return { ...s, conversations, activeId: s.activeId === id ? conversations[0]?.id ?? null : s.activeId };
      });
    } catch {
      if (owner && isVaultSessionEpochCurrent(owner.epoch)) setError("Couldn’t update this Puppy chat.");
    }
  };
  const refresh = useCallback(() => setReload(value => value + 1), []);
  return {
    conversations: current.conversations, activeId: current.activeId, owner, saved, error,
    refresh,
    create: () => {
      if (!ownerId) return;
      const conversation = newConversation();
      update(s => ({ ...s, conversations: [conversation, ...s.conversations], activeId: conversation.id }));
    },
    select: (id: string) => update(s => s.conversations.some(c => c.id === id) ? { ...s, activeId: id } : s),
    rename: (id: string, title: string) => void modify(id, title),
    remove: (id: string) => void modify(id),
  };
}

function newConversation(): PuppyConversation {
  const now = new Date().toISOString();
  return { id: crypto.randomUUID(), title: "New chat", status: "active",
    message_count: 0, created_at: now, updated_at: now };
}
