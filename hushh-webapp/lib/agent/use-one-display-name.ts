"use client";

import { useEffect, useState } from "react";
import { usePkmDomainChangeRevision } from "@/lib/pkm/use-pkm-domain-change-revision";
import { useAuth } from "@/hooks/use-auth";
import { useVault } from "@/lib/vault/vault-context";
import { usePkmDomainResource } from "@/lib/pkm/pkm-domain-resource";
import { DEFAULT_ONE_NAME, ONE_NAME_DOMAIN, oneNameFromIdentity } from "@/lib/agent/one-name-preference";

/** The agent label reads only the selected name from the current unlocked owner. */
export function useOneDisplayName(enabled = true): string {
  const { userId } = useAuth();
  const { vaultKey, vaultOwnerToken, isVaultUnlocked } = useVault();
  const canRead = Boolean(enabled && userId && isVaultUnlocked && vaultKey && vaultOwnerToken);
  const revision = usePkmDomainChangeRevision(userId, ONE_NAME_DOMAIN);
  const identity = usePkmDomainResource({
    userId: userId ?? "",
    domain: ONE_NAME_DOMAIN,
    vaultKey,
    vaultOwnerToken,
    enabled: canRead,
  });
  const { refresh } = identity;
  useEffect(() => {
    if (canRead && revision > 0) void refresh({ force: true });
  }, [canRead, revision, refresh]);

  const ownerId = canRead ? userId : null;
  const hasOwnerSnapshot = Boolean(ownerId && identity.data?.key.userId === ownerId);
  const savedName =
    hasOwnerSnapshot
      ? oneNameFromIdentity(identity.data?.data)
      : null;
  const shownName = savedName;
  // A failed read cannot confirm that the owner removed their saved name.
  // Keep only confirmed PKM values through errors, never an unsaved draft.
  const [confirmed, setConfirmed] = useState<{ ownerId: string; vaultKey: string; name: string } | null>(null);
  useEffect(() => {
    if (!ownerId || !vaultKey) setConfirmed(null);
    else if (hasOwnerSnapshot && !identity.error) {
      setConfirmed((current) => savedName
        ? current?.ownerId === ownerId && current.vaultKey === vaultKey && current.name === savedName
          ? current : { ownerId, vaultKey, name: savedName }
        : null);
    } else if (!identity.error && !identity.invalidated && !identity.loading && !identity.refreshing) {
      setConfirmed(null);
    } else {
      setConfirmed((current) => current?.ownerId === ownerId && current.vaultKey === vaultKey ? current : null);
    }
  }, [ownerId, vaultKey, hasOwnerSnapshot, savedName, identity.error, identity.invalidated, identity.loading, identity.refreshing]);
  const rereading = Boolean(
    ownerId && !identity.error && (identity.invalidated || identity.loading || identity.refreshing),
  );

  const [lastShown, setLastShown] = useState<{ ownerId: string; vaultKey: string; name: string } | null>(null);
  useEffect(() => {
    if (!ownerId || !vaultKey) setLastShown(null);
    else if (shownName) {
      setLastShown((current) =>
        current?.ownerId === ownerId && current.vaultKey === vaultKey && current.name === shownName
          ? current : { ownerId, vaultKey, name: shownName },
      );
    } else if (!rereading) setLastShown(null);
  }, [ownerId, vaultKey, shownName, rereading]);

  if (shownName) return shownName;
  if (rereading && lastShown?.ownerId === ownerId && lastShown.vaultKey === vaultKey) return lastShown.name;
  return ((rereading || identity.error) && confirmed?.ownerId === ownerId && confirmed.vaultKey === vaultKey
    ? confirmed.name : null) ?? DEFAULT_ONE_NAME;
}
