// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useEffect, useRef } from "react";

import {
  verifyCloudMigrationOnSecondDevice,
  type CheckpointStorageLike,
  type CloudMigrationAdapter,
} from "@/lib/desktop/local-to-cloud-migration";

/**
 * Automatically confirms a pending local-to-cloud migration receipt when this
 * account is opened on a different device with an unlocked cloud vault.
 */
export function useMigrationVerificationSync({
  ownerId,
  cloudVaultKey,
  vaultOwnerToken,
  enabled = true,
  cloudAdapter,
  checkpointStorage,
}: {
  ownerId: string | null | undefined;
  cloudVaultKey: string | null | undefined;
  vaultOwnerToken: string | null | undefined;
  enabled?: boolean;
  cloudAdapter?: CloudMigrationAdapter;
  checkpointStorage?: CheckpointStorageLike;
}): void {
  const checkedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled || !ownerId || !cloudVaultKey || !vaultOwnerToken) return;
    const key = `${ownerId}:${cloudVaultKey.slice(0, 8)}`;
    if (checkedKeyRef.current === key) return;
    checkedKeyRef.current = key;

    const controller = new AbortController();
    void verifyCloudMigrationOnSecondDevice({
      ownerId,
      cloudVaultKey,
      vaultOwnerToken,
      cloudAdapter,
      checkpointStorage,
      signal: controller.signal,
    }).catch(() => {
      if (checkedKeyRef.current === key) {
        checkedKeyRef.current = null;
      }
    });

    return () => {
      controller.abort();
    };
  }, [enabled, ownerId, cloudVaultKey, vaultOwnerToken, cloudAdapter, checkpointStorage]);
}
