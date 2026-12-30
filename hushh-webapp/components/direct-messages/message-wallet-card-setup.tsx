"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { SecureCardAddForm } from "@/components/wallet/secure-card-add-form";
import { useAuth } from "@/hooks/use-auth";
import { getAuthSessionGeneration, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { useVault } from "@/lib/vault/vault-context";
import { snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { normalizeVaultGovernance } from "@/lib/pkm/vault-governance";
import { WalletService, type WalletCardInput, type WalletCardSummary } from "@/lib/services/wallet-service";
import { Button } from "@hushh/morphy/ui/button";
import { ROUTES } from "@/lib/navigation/routes";
import { useBackLayer } from "@/lib/navigation/back-layers";

/** Owner setup stays inside the selected chat. Saving/allowing never sends a card. */
export function MessageWalletCardSetup({ peerPersonRef, initialMode, onCancel, onRetire, onConfigured, onBusyChange }: {
  peerPersonRef: string;
  initialMode: "add" | "configure";
  onCancel: () => void;
  onRetire: () => void;
  onConfigured: (cardId: string) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { userId } = useAuth();
  const { vaultKey, vaultOwnerToken, isVaultUnlocked } = useVault();
  const auth = useSyncExternalStore(subscribeAuthSessionGeneration, getAuthSessionGeneration, getAuthSessionGeneration);
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, snapshotVaultSessionEpoch);
  const scope = useMemo(() => ({ userId, vaultKey, vaultOwnerToken, isVaultUnlocked, peerPersonRef, auth, epoch }),
    [userId, vaultKey, vaultOwnerToken, isVaultUnlocked, peerPersonRef, auth, epoch]);
  const opening = useRef(scope);
  const currentScope = useRef(scope); currentScope.current = scope;
  const alive = useRef(true);
  const events = useRef({ onCancel, onRetire, onConfigured, onBusyChange }); events.current = { onCancel, onRetire, onConfigured, onBusyChange };
  const [mode, setMode] = useState(initialMode);
  const [cards, setCards] = useState<WalletCardSummary[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const mutating = useRef(false);
  const current = useCallback(() => alive.current && currentScope.current === opening.current && scope === opening.current &&
    getAuthSessionGeneration() === scope.auth && snapshotVaultSessionEpoch() === scope.epoch &&
    Boolean(scope.userId && scope.vaultKey && scope.vaultOwnerToken && scope.isVaultUnlocked), [scope]);
  const context = () => current() && scope.userId && scope.vaultKey && scope.vaultOwnerToken
    ? { userId: scope.userId, vaultKey: scope.vaultKey, vaultOwnerToken: scope.vaultOwnerToken, isCurrent: current }
    : null;
  useBackLayer(ROUTES.ONE_MESSAGES, mode === "configure" && current() ? 2 : 0, () => {
    if (!current()) return false;
    if (!mutating.current) events.current.onCancel();
    return true;
  });

  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (!current()) { events.current.onRetire(); return; }
    let active = true;
    setLoading(true);
    setError(null);
    void WalletService.listCardSummaries({ userId: scope.userId!, vaultKey: scope.vaultKey!, vaultOwnerToken: scope.vaultOwnerToken! })
      .then(items => {
        if (!active || !current()) return;
        setCards(items);
        setSelected(previous => items.some(card => card.cardId === previous) ? previous : items[0]?.cardId ?? null);
      }).catch(() => { if (active && current()) setError("Couldn’t load cards. Try again."); })
      .finally(() => { if (active && current()) setLoading(false); });
    return () => { active = false; };
  }, [scope, current, revision]);

  const save = async (card: WalletCardInput) => {
    const owner = context();
    if (!owner || mutating.current) throw new Error("This Wallet session changed. Reopen sharing.");
    mutating.current = true;
    events.current.onBusyChange?.(true);
    setBusy(true);
    try {
      const saved = await WalletService.addCard({ ...owner, card, surface: "chat", source: "messages_wallet_add" });
      if (!current()) return;
      // Newly saved cards remain private. The next step requires a separate
      // explicit choice before any sharing permission is changed.
      setSelected(saved.cardId);
      setMode("configure");
      setRevision(value => value + 1);
    } finally { mutating.current = false; if (current()) { setBusy(false); events.current.onBusyChange?.(false); } }
  };

  const allowSharing = async () => {
    const owner = context();
    if (!owner || !selected || mutating.current || loading) return;
    const cardId = selected;
    mutating.current = true;
    events.current.onBusyChange?.(true);
    setBusy(true);
    setError(null);
    try {
      await WalletService.updateCardGovernance({ ...owner, cardId, governance: { shareable: true }, surface: "chat", source: "messages_wallet_allow_sharing" });
      if (!current()) return;
      // The writer may return a policy for a card concurrently removed by
      // another device. Only a fresh saved summary can admit the picker.
      const latest = await WalletService.listCardSummaries(owner);
      if (!current()) return;
      const saved = latest.find(card => card.cardId === cardId);
      if (!saved || normalizeVaultGovernance(saved.governance, "card").shareable !== true) {
        setCards(latest);
        setSelected(null);
        throw new Error("That card is no longer available for sharing. Choose another card.");
      }
      events.current.onConfigured(cardId);
    } catch (cause) {
      if (current()) setError(cause instanceof Error ? cause.message : "Couldn’t allow sharing. Try again.");
    } finally { mutating.current = false; if (current()) { setBusy(false); events.current.onBusyChange?.(false); } }
  };

  if (!current()) return null;
  if (mode === "add") return <SecureCardAddForm showIntroduction={false} compact active backRoute={ROUTES.ONE_MESSAGES}
    getNetworkContext={context} onSubmit={save} onCancel={() => { if (!mutating.current) events.current.onCancel(); }} />;

  return <div className="space-y-4">
    <p className="text-sm text-muted-foreground">Choose a card to allow sharing. You’ll review the recipient and duration before sending.</p>
    {loading ? <p role="status">Loading cards</p> : <fieldset disabled={busy} className="space-y-2">
      <legend className="sr-only">Card to configure</legend>
      {cards.map(card => <button key={card.cardId} type="button" aria-pressed={selected === card.cardId}
        className="flex min-h-11 w-full items-center justify-between gap-3 rounded-xl border border-border px-3 py-2 text-start aria-pressed:border-primary"
        onClick={() => setSelected(card.cardId)}>
        <span>{card.nickname || card.brand.toUpperCase()} ···· {card.last4}</span>
        {normalizeVaultGovernance(card.governance, "card").shareable ? <span className="text-xs text-muted-foreground">Sharing allowed</span> : null}
      </button>)}
      {!cards.length ? <p className="text-sm text-muted-foreground">No saved cards yet.</p> : null}
    </fieldset>}
    {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" variant="none" disabled={busy} onClick={() => events.current.onCancel()}>Back to cards</Button>
      <Button type="button" variant="none" disabled={busy} onClick={() => { setError(null); setMode("add"); }}>Add a card</Button>
      {error ? <Button type="button" variant="none" disabled={busy} onClick={() => setRevision(value => value + 1)}>Reload cards</Button> : null}
      <Button type="button" variant="blue-gradient" disabled={busy || loading || !selected} onClick={() => void allowSharing()}>
        {busy ? <span role="status">Saving</span> : "Allow sharing"}
      </Button>
    </div>
  </div>;
}
