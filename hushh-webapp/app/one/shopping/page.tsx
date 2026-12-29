"use client";

import { SubscriptionRecords } from "@/components/shopping/subscription-records";
import { ProductSearch } from "@/components/shopping/product-search";
import { NativeTestBeacon } from "@/components/app-ui/native-test-beacon";
import { PkmSettingsShell } from "@/components/profile/pkm-settings-shell";

import { Suspense, useEffect, useState } from "react";
import { notFound, useSearchParams } from "next/navigation";
import { shoppingComparisonEnabled } from "@/lib/shopping-availability";
import { useAuth } from "@/hooks/use-auth";
import { useVault } from "@/lib/vault/vault-context";
import { apiJson } from "@/lib/services/api-client";
import { OneMarketplaceService } from "@/lib/one-marketplace/service";
import {
  ShoppingComparison,
  type Comparison,
  type RequestRow,
} from "@/components/shopping/comparison";

import { OwnerTerms } from "@/components/shopping/owner-terms";

import { connectVaultPlaid } from "@/lib/finance/plaid-vault/vault-sync";
import {
  readPreferences,
  changePreferences,
} from "@/components/shopping/offer-preferences";
function OwnerComparison({
  token,
  userId,
  vaultKey,
}: {
  token: string;
  userId: string;
  vaultKey: string;
}) {
  const [prefs, setPrefs] = useState<Awaited<
    ReturnType<typeof readPreferences>
  > | null>(null);
  useEffect(() => {
    let current = true;
    readPreferences({ userId, vaultKey, vaultOwnerToken: token })
      .then((result) => {
        if (current) setPrefs(result);
      })
      .catch(() => {
        if (current) setPrefs(null);
      });
    return () => {
      current = false;
    };
  }, [userId, vaultKey, token]);
  const [rows, setRows] = useState<RequestRow[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    setState("loading");
    setRows([]);
    OneMarketplaceService.listRequests({ vaultOwnerToken: token })
      .then((result) => {
        if (current) {
          setRows(result);
          setState("ready");
        }
      })
      .catch(() => {
        if (current) setState("error");
      });
    return () => {
      current = false;
    };
  }, [revision, token]);
  return (
    <ShoppingComparison
      connections={{
        saved: prefs?.saved ?? null,
        plan: prefs?.plan,
        savePlan: prefs
          ? async (plan) =>
              setPrefs(
                await changePreferences(
                  { userId, vaultKey, vaultOwnerToken: token },
                  (prev) => ({ ...prev, plan }),
                ),
              )
          : undefined,
        saveInterest: async (id, selected) =>
          setPrefs(
            await changePreferences(
              { userId, vaultKey, vaultOwnerToken: token },
              (prev) => ({
                ...prev,
                saved: selected
                  ? [...new Set([...prev.saved, id])]
                  : prev.saved.filter((x) => x !== id),
              }),
            ),
          ),
        connectBank: async () => {
          const res = await connectVaultPlaid({
            userId,
            vaultKey,
            vaultOwnerToken: token,
            successReturnPath: "/one/shopping",
          });
          if (res.status === "blocked") throw new Error(res.reason);
          return res.status;
        },
      }}
      subscriptionRecords={<SubscriptionRecords key={token} token={token} />}
      accountState={state}
      requests={rows}
      renderTerms={(id) => <OwnerTerms key={id} requestId={id} />}
      refreshRequests={() => setRevision((v) => v + 1)}
      refresh={() =>
        apiJson<Comparison>("/api/one/shopping/hd600", {
          headers: { Authorization: "Bearer " + token },
          cache: "no-store",
        })
      }
    />
  );
}

function ShoppingContent() {
  const params = useSearchParams();
  const { userId } = useAuth();
  const { isVaultUnlocked, vaultOwnerToken, vaultKey } = useVault();
  if (params.get("view") === "catalog") {
    return (
      <PkmSettingsShell title="Shopping" titleVisuallyHidden>
      <NativeTestBeacon
        routeId="/one/shopping"
        marker="native-route-one-shopping"
        authState={userId ? "authenticated" : "anonymous"}
        dataState={isVaultUnlocked && vaultOwnerToken ? "loaded" : "unavailable-valid"}
      />
        <ProductSearch
          key={userId + String(isVaultUnlocked)}
          token={isVaultUnlocked ? vaultOwnerToken : null}
        />
      </PkmSettingsShell>
    );
  }
  return (
    <PkmSettingsShell title="Shopping" titleVisuallyHidden>
      <NativeTestBeacon
        routeId="/one/shopping"
        marker="native-route-one-shopping"
        authState={userId ? "authenticated" : "anonymous"}
        dataState={isVaultUnlocked && vaultOwnerToken ? "loaded" : "unavailable-valid"}
      />
      {userId && isVaultUnlocked && vaultOwnerToken && vaultKey ? (
        <OwnerComparison
          key={userId + vaultOwnerToken}
          token={vaultOwnerToken}
          userId={userId}
          vaultKey={vaultKey}
        />
      ) : (
        <ShoppingComparison accountState="offline" />
      )}
    </PkmSettingsShell>
  );
}

export default function ShoppingPage() {
  if (!shoppingComparisonEnabled()) return notFound();
  return (
    <Suspense fallback={null}>
      <ShoppingContent />
    </Suspense>
  );
}
