"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { MoreHorizontal, Plus, WalletAgentIcon } from "@/components/icons";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAuth } from "@/hooks/use-auth";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { ROUTES } from "@/lib/navigation/routes";
import {
  normalizeVaultGovernance,
  type VaultItemGovernance,
} from "@/lib/pkm/vault-governance";
import { WalletService, type WalletCardSummary } from "@/lib/services/wallet-service";
import { useVault } from "@/lib/vault/vault-context";

export function VaultWalletCardsSection({
  compact = false,
  searchQuery = "",
  onCountChange,
}: {
  compact?: boolean;
  searchQuery?: string;
  onCountChange?: (count: number) => void;
}) {
  const router = useRouter();
  const { userId } = useAuth();
  const { vaultKey, vaultOwnerToken } = useVault();
  const [cards, setCards] = useState<WalletCardSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [viewingCardId, setViewingCardId] = useState<string | null>(null);
  const [busyCardId, setBusyCardId] = useState<string | null>(null);

  const loadCards = useCallback(async () => {
    if (!userId || !vaultKey || !vaultOwnerToken) {
      setCards([]);
      onCountChange?.(0);
      return;
    }
    setLoading(true);
    try {
      const next = await WalletService.listCardSummaries({ userId, vaultKey, vaultOwnerToken });
      setCards(next);
      onCountChange?.(next.length);
    } catch {
      setCards([]);
    } finally {
      setLoading(false);
    }
  }, [userId, vaultKey, vaultOwnerToken, onCountChange]);

  useEffect(() => {
    void loadCards();
  }, [loadCards]);

  const updateGovernance = async (
    card: WalletCardSummary,
    patch: Partial<VaultItemGovernance>,
  ) => {
    if (!userId || !vaultKey || !vaultOwnerToken || busyCardId) return;
    setBusyCardId(card.cardId);
    try {
      const updated = await WalletService.updateCardGovernance({
        userId,
        vaultKey,
        vaultOwnerToken,
        cardId: card.cardId,
        governance: patch,
        surface: "web",
        source: "secrets_vault",
      });
      setCards((current) =>
        current.map((entry) =>
          entry.cardId === card.cardId ? { ...entry, governance: updated } : entry,
        ),
      );
      morphyToast.info(
        updated.agentAccess === "never"
          ? "Card set to Vault-only."
          : "Card governance updated.",
      );
    } catch {
      morphyToast.error("Could not update card governance.");
    } finally {
      setBusyCardId(null);
    }
  };

  const trimmed = searchQuery.trim();
  const filtered = trimmed
    ? cards.filter((card) => WalletService.matchesQuery(card, trimmed))
    : cards;

  return (
    <SettingsGroup
      title={compact ? "Cards" : "Wallet cards"}
      density={compact ? "compact" : undefined}
      separatorInset
      testId="vault-wallet-cards-group"
      titleAction={compact ? undefined : (
        <Button
          type="button"
          size="compact"
          variant="secondary"
          data-testid="vault-wallet-add-card"
          onClick={() => router.push(ROUTES.ONE_WALLET)}
        >
          <Plus className="size-3.5" aria-hidden="true" />
          Manage Wallet
        </Button>
      )}
    >
      {loading && !cards.length ? (
        <div className="px-4 py-4 text-xs text-muted-foreground" role="status">
          Loading saved cards…
        </div>
      ) : compact && !filtered.length ? (
        <div className="px-4 py-3 text-sm text-muted-foreground">
          {trimmed ? "No matching payment cards" : "No Wallet cards yet"}
        </div>
      ) : filtered.length === 0 ? (
        <div className="px-4 py-5 text-sm text-muted-foreground">
          <p className="font-semibold text-foreground">
            {trimmed ? "No matching payment cards" : "No Wallet cards yet"}
          </p>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            {trimmed
              ? "Try a different card nickname, brand, or last 4 digits."
              : "Store payment cards in your encrypted Wallet. Cards marked Protected checkout can fill checkout fields with your Allow tap, without sharing numbers with One or clicking Pay."}
          </p>
        </div>
      ) : (
        filtered.map((card) => {
          const gov = normalizeVaultGovernance(card.governance, "card");
          const exp = `${String(card.expiryMonth).padStart(2, "0")}/${card.expiryYear}`;
          const protectedFill = gov.agentAccess === "blind_broker_only";
          const fillLabel = compact ? "Protected fill" : "Protected checkout";
          const accessLabel = protectedFill ? fillLabel : "Vault-only";
          const sharingLabel = gov.shareable ? "Sharing opt-in" : "Private";
          const label = card.nickname || card.brand.toUpperCase();
          const viewing = compact && viewingCardId === card.cardId;
          const menu = (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="compact"
                  className="px-2"
                  disabled={busyCardId === card.cardId}
                  aria-label={`Governance for ${card.nickname || card.brand} ending ${card.last4}`}
                >
                  <MoreHorizontal className="size-4" aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  onSelect={() => {
                    void updateGovernance(card, {
                      agentAccess: protectedFill ? "never" : "blind_broker_only",
                    });
                  }}
                >
                  {protectedFill
                    ? "Set to Vault-only (disable agent fill)"
                    : "Allow protected checkout fill"}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => {
                    void updateGovernance(card, { shareable: !gov.shareable });
                  }}
                >
                  {gov.shareable
                    ? "Turn off Consent sharing"
                    : "Allow revocable Consent sharing"}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => router.push(ROUTES.ONE_WALLET)}>
                  Open in Wallet
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          );
          return (
            <SettingsRow
              key={card.cardId}
              icon={() => <WalletAgentIcon size={18} aria-hidden="true" />}
              title={compact ? <span className="block truncate">{label}</span> : `${label} ····${card.last4}`}
              description={compact ? (
                <>
                  <span className="block truncate">
                    •••• {card.last4} · {accessLabel}{gov.shareable ? " · Consent opt-in" : ""}
                  </span>
                  {viewing ? (
                    <span className="block">
                      {card.brand.toUpperCase()} · Exp {exp} · {sharingLabel}
                    </span>
                  ) : null}
                </>
              ) : `Exp ${exp} · ${accessLabel} · ${sharingLabel}`}
              testId={`vault-wallet-card-${card.cardId}`}
              trailing={compact ? (
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="compact"
                    aria-label={`${viewing ? "Hide" : "View"} ${label} ending ${card.last4}`}
                    aria-expanded={viewing}
                    onClick={() => setViewingCardId(viewing ? null : card.cardId)}
                  >
                    {viewing ? "Hide" : "View"}
                  </Button>
                  {menu}
                </div>
              ) : menu}
            />
          );
        })
      )}
    </SettingsGroup>
  );
}
