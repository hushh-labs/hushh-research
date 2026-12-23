import type { AttentionCase } from "@/lib/services/feed-attention-service";
import type { FeedActionable } from "@/lib/feed/use-feed-actionables";

function uniqueActions(pending: readonly FeedActionable[]): FeedActionable[] {
  const groups: { item: FeedActionable; keys: Set<string> }[] = [];
  for (const item of pending) {
    const keys = new Set([item.operationKey || `row:${item.id}`, ...(item.operationKeys ?? [])]);
    const matches = groups.filter(group => [...keys].some(key => group.keys.has(key)));
    if (!matches.length) { groups.push({ item, keys }); continue; }
    const target = matches[0]!;
    for (const key of keys) target.keys.add(key);
    for (const match of matches.slice(1)) {
      for (const key of match.keys) target.keys.add(key);
      if (match.item.emphasis === "emergency" || (match.item.protected && !target.item.emphasis)) target.item = match.item;
      groups.splice(groups.indexOf(match), 1);
    }
    if (item.emphasis === "emergency" || (item.protected && !target.item.emphasis)) target.item = item;
  }
  return groups.map(({ item, keys }) => ({ ...item, operationKeys: [...keys] }));
}

/** Cap the rendered composition, not just the backend page; preserve the full decision inventory. */
export function attentionPreview(cases: readonly AttentionCase[], pinned: readonly AttentionCase[],
  pending: readonly FeedActionable[], requestedCap?: number) {
  const cap = Number.isInteger(requestedCap) && requestedCap! >= 1 && requestedCap! <= 100 ? requestedCap! : 7;
  let remaining = cap;
  const ids = new Set<string>();
  const take = (item: AttentionCase) => {
    if (ids.has(item.id)) return false;
    ids.add(item.id);
    if (item.protected) return true;
    if (remaining <= 0) return false;
    remaining--; return true;
  };
  const needs = pinned.filter(take);
  const inventory = uniqueActions(pending);
  const actions = inventory.filter(item => {
    if (item.protected || item.emphasis === "emergency") return true;
    if (remaining <= 0) return false;
    remaining--; return true;
  });
  const items = cases.filter(take);
  return { needs, actions, items, inventory, hiddenActions: inventory.length - actions.length,
    hiddenCases: new Set([...cases, ...pinned].map(item => item.id)).size - needs.length - items.length };
}
