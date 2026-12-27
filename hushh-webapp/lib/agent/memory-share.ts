/** A proposed list is a picker, never an approved message. No body fallback. */
export function isMemoryShare(slots: Record<string, unknown>) {
  return "memoryItems" in slots || "memory_items" in slots;
}

export type ShareSelection = {
  readonly personRef: string;
  readonly name: string;
  readonly clientMessageId: string;
  readonly items: readonly string[];
};

export function memoryShareProposal(slots: Record<string, unknown>): ShareSelection | null {
  const { recipientPersonRef: personRef, recipientName: name, clientMessageId, memoryItems: items } = slots;
  if ("body" in slots || "memory_items" in slots ||
      typeof personRef !== "string" || !personRef.trim() || personRef !== personRef.trim() ||
      typeof name !== "string" || !name.trim() || name !== name.trim() ||
      typeof clientMessageId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientMessageId) ||
      !Array.isArray(items) || !items.length || new Set(items).size !== items.length ||
      items.some(item => typeof item !== "string" || !item || item.trim() !== item || /[\r\n]/.test(item))) return null;
  return { personRef, name, clientMessageId, items };
}

/** Resolve identically for preview and send. A changed person, proposal, or fact invalidates approval. */
export function reviewedShare(proposal: ShareSelection, selection?: ShareSelection) {
  if (!selection || proposal.personRef !== selection.personRef || proposal.name !== selection.name ||
      proposal.clientMessageId !== selection.clientMessageId || !selection.items.length ||
      new Set(selection.items).size !== selection.items.length) return null;
  const offered = new Set(proposal.items);
  if (selection.items.some(item => !offered.has(item))) return null;
  const body = selection.items.join("\n");
  if (body.length > 2000) return null;
  return { personRef: proposal.personRef, name: proposal.name, clientMessageId: proposal.clientMessageId, body };
}

/** Recheck exactly the approved statements in the unlocked owner's current document. */
export async function stillSaved(selection: ShareSelection, session: {
  userId: string; vaultKey: string; vaultOwnerToken: string;
}) {
  const [{ loadMarkdownMemory }, { parseMemoryV2 }, { pageStatements }] = await Promise.all([
    import("@/lib/pkm/markdown-memory"), import("@/lib/pkm/memory-v2"), import("@/lib/pkm/memory-v3"),
  ]);
  const latest = await loadMarkdownMemory({ ...session, forceRefresh: true });
  if (!latest?.persisted || latest.syncStatus !== "synced") return false;
  const parsed = parseMemoryV2(latest.markdown);
  if (!parsed.ok) return false;
  const saved = new Set(parsed.pages.flatMap(page => pageStatements(page.body)));
  return selection.items.every(item => saved.has(item));
}
