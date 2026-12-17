"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { googleAvatarSource } from "@/lib/profile/provider-avatar";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import type { MailboxPortrait } from "./mail-avatar-identity";
import { overviewPost, record } from "./mail-overview-client";

export function useMailboxPortrait({
  userId,
  account,
  address,
  revision,
  vaultOwnerToken,
  ready,
}: {
  userId?: string | null;
  account?: string | null;
  address?: string | null;
  revision?: string | null;
  vaultOwnerToken?: string | null;
  ready: boolean;
}): MailboxPortrait | null {
  const email = address?.trim().toLowerCase();
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, snapshotVaultSessionEpoch);
  const key = ready && userId && account && email && vaultOwnerToken
    ? JSON.stringify([userId, account, email, epoch, revision])
    : null;
  const [loaded, setLoaded] = useState<{ key: string | null; portrait: MailboxPortrait | null }>({ key, portrait: null });
  if (loaded.key !== key) setLoaded({ key, portrait: null });

  useEffect(() => {
    if (!key || !account || !email || !vaultOwnerToken) return;
    const controller = new AbortController();
    void overviewPost("/mailbox-portrait", { expected_account: account }, {
      vaultOwnerToken,
      signal: controller.signal,
      timeoutMs: 10_000,
    }).then(value => {
      const row = record(value);
      if (controller.signal.aborted || !isVaultSessionEpochCurrent(epoch)) return;
      if (row?.account !== account || row.address !== email) {
        setLoaded({ key, portrait: null });
        return;
      }
      const photoUrl = typeof row.photo_url === "string" && row.photo_url.length <= 4096 && googleAvatarSource(row.photo_url)
        ? row.photo_url : null;
      setLoaded({ key, portrait: { account, address: email, photoUrl, name: typeof row.name === "string" ? row.name : null } });
    }).catch(() => {
      if (!controller.signal.aborted && isVaultSessionEpochCurrent(epoch)) {
        setLoaded({ key, portrait: null });
      }
    });
    return () => controller.abort();
  }, [account, email, epoch, key, vaultOwnerToken]);

  return loaded.key === key ? loaded.portrait : null;
}
