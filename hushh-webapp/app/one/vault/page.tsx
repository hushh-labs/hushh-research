"use client";

import { Suspense } from "react";
import { useRouter } from "next/navigation";
import {
  AppPageContentRegion,
  AppPageHeaderRegion,
  AppPageShell,
} from "@/components/app-ui/app-page-shell";
import { NativeTestBeacon } from "@/components/app-ui/native-test-beacon";
import { PageHeader } from "@/components/app-ui/page-sections";
import { SecretsListGroup } from "@/components/secrets/secrets-list-group";
import { VaultLockGuard } from "@/components/vault/vault-lock-guard";
import { useAuth } from "@/hooks/use-auth";
import { ROUTES } from "@/lib/navigation/routes";
import { useVault } from "@/lib/vault/vault-context";

function OneVaultPageContent() {
  const router = useRouter();
  const { user, loading } = useAuth();
  const { isVaultUnlocked } = useVault();

  return (
    <VaultLockGuard>
      <AppPageShell as="main" width="reading" density="compact" fitContent>
        <NativeTestBeacon
          routeId={ROUTES.ONE_VAULT}
          marker="native-route-one-vault"
          authState={user ? "authenticated" : loading ? "pending" : "anonymous"}
          dataState={isVaultUnlocked ? "loaded" : "loading"}
        />
        <AppPageHeaderRegion className="sr-only">
          <PageHeader
            title="Vault & Secrets"
            titleVisuallyHidden
            className="sr-only"
          />
        </AppPageHeaderRegion>
        <AppPageContentRegion>
          <SecretsListGroup
            syncWithUrl
            useTopBarExtension
            onUnlock={() => router.push(ROUTES.PROFILE_SECURITY_VAULT)}
          />
        </AppPageContentRegion>
      </AppPageShell>
    </VaultLockGuard>
  );
}

export default function OneVaultPage() {
  return (
    <Suspense fallback={null}>
      <OneVaultPageContent />
    </Suspense>
  );
}
