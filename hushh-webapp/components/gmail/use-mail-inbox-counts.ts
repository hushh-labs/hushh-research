"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import {
  snapshotMailRevision,
  subscribeMailRevision,
} from "@/lib/mail/mail-cache-lifecycle";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import type { MailMenu } from "@/lib/mail/mail-inbox-model";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";
import { MailInboxService } from "@/lib/services/mail-inbox-service";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

type FolderCounts = { drafts: number | null; sent: number | null };
const NO_COUNTS: FolderCounts = { drafts: null, sent: null };
const COUNTS_TTL_MS = 60_000;

/** One mailbox that gave no number leaves the sum unknown. */
const sumOf = <T,>(rows: readonly T[], count: (row: T) => number | null | undefined) =>
  rows.reduce<number | null>((sum, row) => { const own = count(row); return sum === null || own == null ? null : sum + own; }, 0);

/** Drafts and sent mail in these mailboxes, counted again when `changed` goes up. A missing permission or one failed mailbox never looks like a zero or a total. */
export function useFolderCounts(boxes: readonly FollowupMailbox[], active: boolean, changed = 0, owner?: string | null): FolderCounts {
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, snapshotVaultSessionEpoch);
  const ownerId = owner === undefined ? snapshotValidatedAuthSessionOwner()?.userId ?? null : owner;
  const revision = useSyncExternalStore(subscribeMailRevision, snapshotMailRevision, snapshotMailRevision);
  const scope = JSON.stringify([ownerId, epoch, revision, active, changed, boxes.map(({ account, connection }) => [account, connection])]);
  const [result, setResult] = useState<{ scope: string; counts: Record<string, FolderCounts> }>({ scope, counts: {} });
  const next = useRef(new Map<string, number>());
  useEffect(() => { next.current.clear(); }, [scope]);
  useEffect(() => {
    if (!active) return;
    const due = next.current;
    const controller = new AbortController();
    const { signal } = controller;
    function refresh() {
      if (document.hidden) return;
      for (const box of boxes) {
        const { account } = box;
        if (Date.now() < (due.get(account) ?? 0)) continue;
        due.set(account, Infinity);
        void MailFollowupsService.folderCounts(box, signal).then(({ drafts, sent }) => ({ drafts, sent: sent ?? null }), () => null).then((counted) => {
          if (signal.aborted || revision !== snapshotMailRevision() || !isVaultSessionEpochCurrent(epoch)) return;
          due.set(account, Date.now() + COUNTS_TTL_MS);
          setResult((old) => ({
            scope,
            counts: { ...(old.scope === scope ? old.counts : {}), [account]: counted ?? NO_COUNTS },
          }));
        });
      }
    }
    refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      for (const [account, at] of due) if (at === Infinity) due.delete(account);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [active, boxes, scope, epoch, revision]);
  if (!active || result.scope !== scope || !boxes.length) return NO_COUNTS;
  const { counts } = result;
  return { drafts: sumOf(boxes, ({ account }) => counts[account]?.drafts), sent: sumOf(boxes, ({ account }) => counts[account]?.sent) };
}

/** One of the owner's labels, in every mailbox shown that has one by this name. */
export type OwnLabel = { name: string; /** Its id in each of those mailboxes, by account. */ ids: Readonly<Record<string, string>>; count: number | null };
const KEEP_MENU_MS = 5 * 60_000;
const RETRY_MENU_MS = 30_000;

/** Receipts and the owner's labels, read once the menu of lists is opened (or `needed`) and kept a while. An older agent gives neither. */
export function useMailMenu(boxes: readonly FollowupMailbox[], needed: boolean) {
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, snapshotVaultSessionEpoch);
  const [menus, setMenus] = useState<Readonly<Record<string, MailMenu | null>>>({});
  const [opened, setOpened] = useState(0);
  const next = useRef(new Map<string, number>());
  const wanted = needed || opened > 0;
  useEffect(() => {
    if (!wanted) return;
    const due = next.current;
    const controller = new AbortController();
    const { signal } = controller;
    for (const box of boxes) {
      const { account } = box;
      if (Date.now() < (due.get(account) ?? 0)) continue;
      due.set(account, Infinity);
      const revision = snapshotMailRevision();
      void (async () => MailInboxService.menu(box, signal))().catch(() => null).then((menu) => {
        if (signal.aborted || revision !== snapshotMailRevision() || !isVaultSessionEpochCurrent(epoch)) return;
        due.set(account, Date.now() + (menu ? KEEP_MENU_MS : RETRY_MENU_MS));
        setMenus((old) => ({ ...old, [account]: menu ?? old[account] ?? null }));
      });
    }
    return () => {
      controller.abort();
      for (const [account, at] of due) if (at === Infinity) due.delete(account);
    };
  }, [boxes, wanted, opened, epoch]);
  const open = useCallback(() => setOpened((count) => count + 1), []);
  return useMemo(() => {
    const labels = new Map<string, OwnLabel>();
    for (const { account } of boxes) {
      for (const { id, name, count } of menus[account]?.labels ?? []) {
        const key = name.toLowerCase();
        const same = labels.get(key);
        labels.set(key, same
          ? { ...same, ids: { ...same.ids, [account]: id }, count: same.count === null || count === null ? null : same.count + count }
          : { name, ids: { [account]: id }, count });
      }
    }
    const receipts = sumOf(boxes, ({ account }) => menus[account]?.receipts?.count);
    const more = boxes.some(({ account }) => menus[account]?.receipts?.more);
    return {
      open,
      /** Every mailbox shown has answered, or could not. */
      settled: boxes.every(({ account }) => menus[account] !== undefined),
      /** Counted by name up to a limit, so "500+" when there are more. */
      receipts: receipts && more ? `${receipts.toLocaleString()}+` : receipts,
      labels: [...labels.values()].sort((a, b) => a.name.localeCompare(b.name)),
    };
  }, [boxes, menus, open]);
}
