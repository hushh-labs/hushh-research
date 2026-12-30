"use client";

/**
 * The secure Secrets card, shared by the chat (what was just kept) and the
 * Profile Secrets list. Presentational: the host decrypts a value only after
 * the vault is unlocked and passes it in; this card holds it in memory, shows
 * it until Hide, a 45 second window, or the app leaving the screen, and copies
 * it only after a second, confirming tap. Nothing here logs a value.
 *
 * Geometry is a contract, checked by e2e/secrets-card.layout.spec.ts: 16 px
 * symmetric insets, 12 px section gaps, 56 px rows, 44 px controls, flat
 * Morphy surfaces, bare duotone glyphs, ripple on every press.
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { Check, Copy, KycAgentIcon, LockedRowIcon, MoreHorizontal, WalletAgentIcon } from "@/components/icons";
import { LongListEnd, useLongList } from "@/components/app-ui/long-list";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { parsePasskeyRecord } from "@/lib/pkm/passkey-record";
import type { SecretItemSummary } from "@/lib/pkm/secrets-vault-service";
import { normalizeVaultGovernance, vaultCategoryForSecretKind, type VaultItemGovernance } from "@/lib/pkm/vault-governance";
import type { SecretOffer } from "@/lib/pkm/secret-span-guard";
import { cn } from "@/lib/utils";

const AUTO_HIDE_SECONDS = 45;
const CONFIRM_WINDOW_MS = 4_000;
const COPIED_MS = 2_000;

// The shared flat app-card contract (app/globals.css), theme-aware in light and dark.
const SURFACE =
  "rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] p-4 text-foreground";
const INSET = "overflow-hidden rounded-xl border border-[color:var(--app-card-border-standard)]";

export type SecretPanelItem = {
  id: string;
  label: string;
  /** "API key or password", "Card number", ... never the value. */
  kindLabel: string;
  offer: SecretOffer | null;
  filedLabel: string | null;
};

export type SecretItemsPanelProps = {
  testId: string;
  title: string;
  description?: string;
  /** Only the Vault list owns editing and access policies. Chat keeps the capture card. */
  vault?: {
    summaries: readonly Pick<SecretItemSummary, "id" | "kind" | "governance">[];
    busyId: string | null;
    onEdit: (id: string) => void;
    onUpdate: (id: string, patch: Partial<VaultItemGovernance>) => void;
    testId?: string;
    /** Shown when no row is listed. The host knows whether that is a search, a load or an empty vault. */
    emptyLabel: string;
  };
  items: readonly SecretPanelItem[];
  /** Values the host decrypted after unlock, by item id. Memory only. */
  revealed: Readonly<Record<string, string>>;
  locked: boolean;
  busyId?: string | null;
  onReveal: (id: string) => void;
  onHide: (id: string) => void;
  onUnlock: () => void;
  onOffer?: (item: SecretPanelItem) => void;
  onRemove?: (item: SecretPanelItem) => void;
};

/** The two renderers share hide/copy policy, not a second revealed-value store.
 * Native scenes can omit per-second text updates without extending exposure. */
export function useSecretValueControls({ label, value, onHide, active = true, countdown = true, identity = value, isCurrent }: {
  label: string; value: string; onHide: () => void; active?: boolean; countdown?: boolean; identity?: unknown; isCurrent?: () => boolean;
}) {
  const [secondsLeft, setSecondsLeft] = useState(AUTO_HIDE_SECONDS);
  const [copyState, setCopyState] = useState<"idle" | "confirm" | "copied">("idle");
  const [announcement, setAnnouncement] = useState("");
  // The host's handler may change identity every render; the timers must not restart.
  const onHideRef = useRef(onHide);
  useEffect(() => {
    onHideRef.current = onHide;
  }, [onHide]);

  useLayoutEffect(() => {
    setSecondsLeft(AUTO_HIDE_SECONDS); setCopyState("idle"); setAnnouncement("");
    if (!active) return;
    const expiry = window.setTimeout(() => onHideRef.current(), AUTO_HIDE_SECONDS * 1000);
    if (!countdown) return () => window.clearTimeout(expiry);
    const timer = window.setInterval(() => setSecondsLeft((current) => Math.max(0, current - 1)), 1000);
    return () => { window.clearInterval(timer); window.clearTimeout(expiry); };
  }, [active, countdown, identity]);
  // Leaving the app hides the value, so it is not in the app switcher's snapshot.
  useEffect(() => {
    const onVisibility = () => {
      if (active && document.visibilityState === "hidden") onHideRef.current();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [active]);
  useEffect(() => {
    if (copyState === "idle") return;
    const timer = window.setTimeout(() => setCopyState("idle"), copyState === "confirm" ? CONFIRM_WINDOW_MS : COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copyState]);

  const copy = async () => {
    if (!active || isCurrent?.() === false || document.visibilityState === "hidden") return;
    if (copyState !== "confirm") {
      setCopyState("confirm");
      setAnnouncement(`Tap again to copy ${label}.`);
      return;
    }
    try {
      await navigator.clipboard.writeText(value);
      if (isCurrent?.() === false) return;
      setCopyState("copied");
      setAnnouncement(`${label} copied.`);
    } catch {
      setCopyState("idle");
      setAnnouncement("Copying is not available here.");
    }
  };
  return { secondsLeft, copyState, announcement, copy };
}

function RevealedValue({ label, value, onHide, onRemove, passkey }: {
  passkey?: boolean;
  label: string; value: string; onHide: () => void; onRemove?: () => void;
}) {
  const { secondsLeft, copyState, announcement, copy } = useSecretValueControls({ label, value, onHide });
  const record = passkey ? parsePasskeyRecord(value) : null;

  return (
    <div className="flex flex-col gap-2 px-4 pb-3" data-testid="secret-revealed"
      data-private="true" data-clarity-mask="true" data-sentry-block="">
      {passkey ? (
        <div className="space-y-1 break-words text-sm [overflow-wrap:anywhere]" data-testid="secret-revealed-value">
          {record ? (
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
              <dt>Website</dt><dd dir="auto">{record.rpDomain}</dd>
              <dt>Username</dt><dd dir="auto">{record.username}</dd>
              <dt>Authenticator</dt><dd dir="auto">{record.authenticator}</dd>
            </dl>
          ) : "Passkey details are unavailable."}
        </div>
      ) : (
        <p
          className="break-all rounded-lg bg-[color:var(--app-card-surface-data)] px-3 py-2 font-mono text-sm leading-5 dark:bg-[color:var(--app-neutral-fill)]"
          data-testid="secret-revealed-value"
        >
          {value}
        </p>
      )}
      <div className="flex min-h-11 items-center justify-between gap-2">
        <span className="text-xs leading-4 text-foreground/70 tabular-nums" data-testid="secret-countdown">
          Hides in {secondsLeft}s
        </span>
        <span className="flex items-center gap-2">
          {!passkey && (
            <Button
              type="button"
              variant="secondary"
              size="action"
              onClick={() => void copy()}
              data-testid="secret-copy"
              data-copy-state={copyState}
            >
              {copyState === "copied" ? <Check aria-hidden="true" className="size-4" /> : <Copy aria-hidden="true" className="size-4" />}
              {copyState === "confirm" ? "Tap to confirm" : copyState === "copied" ? "Copied" : "Copy"}
            </Button>
          )}
          <Button type="button" variant="secondary" size="action" onClick={onHide} data-testid="secret-hide">
            Hide
          </Button>
        </span>
      </div>
      {onRemove ? (
        // Removing is a deliberate act on a secret the owner is looking at,
        // so it lives here rather than beside every label in the list.
        <Button
          type="button"
          variant="ghost"
          size="action"
          // Text optically aligned with the label and value above it.
          className="-ml-4 self-start text-[color:var(--app-destructive)]"
          onClick={onRemove}
          data-testid="secret-remove"
        >
          Remove from Secrets
        </Button>
      ) : null}
      <span className="sr-only" role="status" aria-live="polite">
        {announcement}
      </span>
    </div>
  );
}

function OfferIcon({ offer }: { offer: SecretOffer }) {
  return offer.fileTo === "wallet" ? (
    <WalletAgentIcon size={20} aria-hidden="true" className="shrink-0" />
  ) : (
    <KycAgentIcon size={20} aria-hidden="true" className="shrink-0" />
  );
}

export function SecretItemsPanel({
  testId,
  title,
  description,
  vault,
  items,
  revealed,
  locked,
  busyId = null,
  onReveal,
  onHide,
  onUnlock,
  onOffer,
  onRemove,
}: SecretItemsPanelProps) {
  const offers = onOffer && !(vault && locked) ? items.filter((item) => item.offer && !item.filedLabel) : [];
  const offerButtons = offers.length ? (
    <div className="flex flex-col gap-2" data-testid="secret-offers">
      {offers.map((item) => (
        <Button
          key={item.id}
          type="button"
          variant="secondary"
          size="action"
          // The label wraps rather than truncates: "Add passport to
          // Identity documents" must read whole at 320 px.
          className="h-auto w-full justify-start gap-3 whitespace-normal py-3 text-left"
          onClick={() => onOffer?.(item)}
          data-testid="secret-offer"
        >
          <OfferIcon offer={item.offer!} />
          <span className="min-w-0">{item.offer!.actionLabel}</span>
        </Button>
      ))}
    </div>
  ) : null;

  const list = useLongList(items.length, `${testId}:${vault ? "vault" : "card"}`);
  const summaries = new Map(vault?.summaries.map((summary) => [summary.id, summary]));
  const rows = items.slice(0, list.count).map((item, index) => {
    const summary = summaries.get(item.id);
    const passkey = summary?.kind === "passkey";
    const value = locked ? undefined : revealed[item.id];
    const hint = item.filedLabel ?? item.kindLabel;
    const viewing = locked ? (
      <Button type="button" variant="secondary" size="action" onClick={onUnlock} data-testid="secret-unlock">
        Unlock
      </Button>
    ) : value ? null : (
      <Button
        type="button"
        variant={vault ? "ghost" : "secondary"}
        size="action"
        aria-label={vault ? `View ${item.label}` : undefined}
        onClick={() => onReveal(item.id)}
        isLoading={busyId === item.id}
        disabled={busyId === item.id}
        data-testid="secret-reveal"
      >
        {vault ? "View" : "Reveal"}
      </Button>
    );
    const detail = value ? (
      <RevealedValue
        label={item.label}
        passkey={passkey}
        value={value}
        onHide={() => onHide(item.id)}
        onRemove={!vault && onRemove ? () => onRemove(item) : undefined}
      />
    ) : null;
    if (vault) {
      const policy = !locked && summary
        ? normalizeVaultGovernance(summary.governance, vaultCategoryForSecretKind(summary.kind))
        : null;
      const protectedFill = policy?.agentAccess === "blind_broker_only";
      return (
        <li key={item.id} data-testid="secret-row">
          <SettingsRow
            title={<span data-testid="secret-label">{item.label}</span>}
            textOverflow="truncate"
            description={policy ? [
              hint,
              protectedFill ? "Protected fill" : "Vault-only",
              policy.shareable ? "Consent opt-in" : "Private",
            ].join(" · ") : hint}
            trailingInteractive
            trailing={
              <span className="flex shrink-0 items-center gap-1">
                {viewing}
                {policy ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-touch"
                        className="size-11 rounded-full p-0"
                        disabled={vault.busyId !== null || busyId === item.id}
                        aria-label={`Manage ${item.label}`}
                      >
                        <MoreHorizontal className="size-4" aria-hidden="true" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onSelect={() => vault.onEdit(item.id)}>
                        {passkey ? "Edit passkey details" : "Edit value or note"}
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => value ? onHide(item.id) : onReveal(item.id)}>
                        {value ? "Hide" : "Reveal"}
                      </DropdownMenuItem>
                      {!passkey && (
                        <>
                          <DropdownMenuItem onSelect={() => vault.onUpdate(item.id, {
                            agentAccess: protectedFill ? "never" : "blind_broker_only",
                          })}>
                            {protectedFill ? "Set to Vault-only (never)" : "Allow protected fill"}
                          </DropdownMenuItem>
                          <DropdownMenuItem onSelect={() => vault.onUpdate(item.id, { shareable: !policy.shareable })}>
                            {policy.shareable ? "Turn off Consent sharing" : "Allow revocable Consent sharing"}
                          </DropdownMenuItem>
                        </>
                      )}
                      {onRemove ? (
                        <DropdownMenuItem variant="destructive" data-testid="secret-remove" onSelect={() => onRemove(item)}>
                          Remove from Secrets
                        </DropdownMenuItem>
                      ) : null}
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : null}
              </span>
            }
          />
          {detail}
        </li>
      );
    }
    return (
      <li key={item.id} className="relative" data-testid="secret-row">
        {index > 0 ? (
          <span aria-hidden="true" className="pointer-events-none absolute left-4 right-0 top-0 h-px bg-[color:var(--app-separator)]" />
        ) : null}
        <div className="flex min-h-14 items-center gap-3 px-4 py-2">
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="break-words text-sm font-semibold leading-5 [overflow-wrap:anywhere]" data-testid="secret-label">{item.label}</span>
            <span className="break-words text-xs leading-4 text-muted-foreground">{hint}</span>
          </span>
          {viewing}
        </div>
        {detail}
      </li>
    );
  });

  if (vault) {
    return (
      <section aria-label={title} data-testid={testId} className="space-y-3">
        <SettingsGroup title={title} density="compact" testId={vault.testId}>
          {rows.length ? (
            <ul className="m-0 list-none divide-y divide-[color:var(--app-separator)] p-0" data-testid="secret-rows">
              {rows}
            </ul>
          ) : (
            <SettingsRow title={vault.emptyLabel} />
          )}
        </SettingsGroup>
        <LongListEnd shown={list.count} hasMore={list.hasMore} onMore={list.showMore} />
        {offerButtons}
      </section>
    );
  }
  return (
    <section aria-label={title} className={cn(SURFACE, "motion-step-enter flex flex-col gap-3")} data-testid={testId}>
      <header className="flex h-6 items-center gap-2">
        <LockedRowIcon size={20} aria-hidden="true" className="shrink-0" />
        <p className="text-sm font-semibold leading-6" role="status">
          {title}
        </p>
      </header>
      <p className="text-xs leading-4 text-muted-foreground">{description}</p>
      {rows.length ? (
        <ul className={cn(INSET, "m-0 list-none p-0")} data-testid="secret-rows">{rows}</ul>
      ) : (
        <p className="rounded-xl bg-[color:var(--app-neutral-fill)]/55 px-4 py-4 text-xs leading-5 text-muted-foreground">
          No saved keys or ID numbers yet. When you share a sensitive key or document ID in chat, One offers to lock it here.
        </p>
      )}
      <LongListEnd shown={list.count} hasMore={list.hasMore} onMore={list.showMore} />
      {offerButtons}
    </section>
  );
}

export const SECRET_KIND_LABELS: Readonly<Record<string, string>> = {
  passkey: "Passkey details",
  api_key: "API key",
  credential: "Key, token or password",
  card_number: "Card number",
  card_security_code: "Card code",
  government_id: "ID number",
  identity_number: "ID number",
  bank_account: "Bank account",
};
