"use client";

import { useEffect } from "react";
import { useAuth } from "@/hooks/use-auth";
import { useVault } from "@/lib/vault/vault-context";
import { loadWalletCardArtwork } from "@/lib/services/wallet-card-artwork-service";
import { useVoiceSurfaceActive } from "@/lib/finance/actions/voice-surface-activity";

/** Prepare Wallet while its launcher is visible; never delay navigation. */
export function WalletEntryWarmup() {
  const surfaceActive = useVoiceSurfaceActive();
  const { userId, loading, sessionVerificationRequired } = useAuth();
  const { vaultKey, vaultOwnerToken } = useVault();
  useEffect(() => {
    if (!surfaceActive) return;
    for (const kind of ["profile", "referral", "nws"] as const) void loadWalletCardArtwork(kind).catch(() => {});
  }, [surfaceActive]);
  useEffect(() => {
    if (!surfaceActive || !userId || loading || sessionVerificationRequired || !vaultKey || !vaultOwnerToken) return;
    let disposed = false;
    const warm = () => {
      if (disposed || document.visibilityState === "hidden") return;
      void import("@/lib/services/wallet-presentation-resource").then(({ WalletPresentationResource }) => {
        if (!disposed) return WalletPresentationResource.load({ userId, vaultKey, vaultOwnerToken });
        return undefined;
      }).catch(() => {});
    };
    warm();
    const visible = () => warm();
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    return () => { disposed = true; window.removeEventListener("focus", visible); document.removeEventListener("visibilitychange", visible); };
  }, [surfaceActive, userId, loading, sessionVerificationRequired, vaultKey, vaultOwnerToken]);
  return null;
}
