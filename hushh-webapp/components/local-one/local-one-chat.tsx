// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { type ReactNode, useEffect, useState } from "react";

import { LocalChat } from "@/components/local-one/local-chat";
import { LocalVaultGate } from "@/components/local-one/local-vault-gate";
import type { LocalVaultState } from "@/lib/desktop/vault";

/** One without an account: the vault on this computer, then the chat. Only in the desktop app. */
export function LocalOneChat({ onChangeModel, children }: { onChangeModel: () => void; children?: ReactNode }) {
  const [vault, setVault] = useState<LocalVaultState | null>(null);
  const [recoveryKey, setRecoveryKey] = useState("");
  const bridge = typeof window === "undefined" ? undefined : window.__HUSHH_DESKTOP__;

  useEffect(() => {
    if (!bridge?.vault) return;
    const off = bridge.vault.onState(setVault);
    void bridge.vault.status().then(setVault);
    return off;
  }, [bridge]);

  if (!bridge?.vault || !bridge.agent || !vault) return null;
  if (vault === "unlocked" && !recoveryKey)
    return children ?? (
      <LocalChat
        agent={bridge.agent}
        onChangeModel={onChangeModel}
        onLock={() => void bridge.vault?.lock()}
      />
    );
  return (
    <LocalVaultGate
      vault={bridge.vault}
      state={vault}
      recoveryKey={recoveryKey}
      onRecoveryKey={setRecoveryKey}
    />
  );
}
