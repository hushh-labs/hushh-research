"use client";

import Link from "next/link";
import { Suspense, useMemo, useSyncExternalStore } from "react";
import { notFound, useSearchParams } from "next/navigation";
import { Button } from "@hushh/morphy/ui/button";
import { NativeTestBeacon } from "@/components/app-ui/native-test-beacon";
import { SurfaceCard, SurfaceCardContent, SurfaceCardHeader, SurfaceCardTitle } from "@/components/app-ui/surfaces";
import { PkmSettingsShell } from "@/components/profile/pkm-settings-shell";
import { ShoppingWorkspace } from "@/components/shopping/shopping-workspace";
import { useAuth } from "@/hooks/use-auth";
import { ROUTES } from "@/lib/navigation/routes";
import { shoppingComparisonEnabled } from "@/lib/shopping-availability";
import { snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { useVault } from "@/lib/vault/vault-context";

function ShoppingContent() {
  const params = useSearchParams();
  const { userId } = useAuth();
  const { isVaultUnlocked, vaultOwnerToken, vaultKey } = useVault();
  const generation = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultUnlockGeneration, () => 0);
  const session = useMemo(() => isVaultUnlocked && userId && vaultKey && vaultOwnerToken ?
    { userId, vaultKey, vaultOwnerToken } : null, [isVaultUnlocked, userId, vaultKey, vaultOwnerToken]);
  return <PkmSettingsShell title="Shopping" shellWidth="agent" titleRole="agent">
    <NativeTestBeacon routeId="/one/shopping" marker="native-route-one-shopping" authState={userId ? "authenticated" : "anonymous"} dataState={session ? "loaded" : "unavailable-valid"} />
    {session ?
      <ShoppingWorkspace key={session.userId + ":" + generation} session={session} initialView={params.get("view") === "sharing" ? "sharing" : "catalog"} /> :
      <SurfaceCard>
        <SurfaceCardHeader><SurfaceCardTitle>Open your vault to shop</SurfaceCardTitle></SurfaceCardHeader>
        <SurfaceCardContent className="space-y-3">
          <p>Your Private Pod checks prices. Open your vault to view your shopping workspace.</p>
          <Button asChild><Link href={ROUTES.ONE_VAULT}>Open vault</Link></Button>
        </SurfaceCardContent>
      </SurfaceCard>}
  </PkmSettingsShell>;
}
export default function ShoppingPage() {
  if (!shoppingComparisonEnabled()) return notFound();
  return <Suspense fallback={null}><ShoppingContent /></Suspense>;
}
