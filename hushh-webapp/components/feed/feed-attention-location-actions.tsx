"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { MorphyCombobox } from "@hushh/morphy/ui/searchable-combobox";
import { feedResultHref } from "@/lib/feed/result-navigation";
import { armFeedSearchReturn } from "@/lib/feed/feed-search-memory";
import { OneLocationService } from "@/lib/one-location/service";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import type { AttentionCase } from "@/lib/services/feed-attention-service";
import { useVault } from "@/lib/vault/vault-context";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

/** Compose only this verified intent's grants. Domain services retain authority. */
export function FeedAttentionLocationActions({ detail, owner, isCurrent, onChanged }: {
  detail: AttentionCase; owner: string; isCurrent: () => boolean; onChanged: () => Promise<void>;
}) {
  const { isVaultUnlocked, vaultOwnerToken, getVaultOwnerToken } = useVault();
  const credentialEpoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, () => 0);
  const grants = [...new Map(detail.children.flatMap(child => child.location_grant?.owned &&
    child.location_grant.active && child.location_grant.kind !== "sos" ? [[child.location_grant.id, child.location_grant] as const] : [])).values()];
  const timed = grants.filter(grant => grant.expires_at && grant.kind !== "pin");
  const extensionOptions = [{ value: "1", label: "1 hour" }, { value: "4", label: "4 hours" }].filter(option =>
    timed.length > 0 && timed.every(grant => {
      const total = (Date.parse(grant.expires_at!) - Date.now()) / 3600000 + Number(option.value);
      return Number.isFinite(total) && total > 0 && total <= 24;
    }));
  const [mode, setMode] = useState<"stop" | "extend" | null>(null);
  const [hours, setHours] = useState("1");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [completed, setCompleted] = useState<string[]>([]);
  const working = useRef(false);
  const generation = useRef(0);
  const reviewedHours = useRef<string | null>(null);
  const extensionDone = useRef(new Set<string>());
  const operations = useRef(new Map<string, { id: string; hours: number }>());
  const retire = useCallback(() => { generation.current++; }, []);
  useEffect(() => {
    retire(); working.current = false;
    setBusy(false); setMode(null); setCompleted([]); setMessage(null);
    return retire;
  }, [owner, vaultOwnerToken, isVaultUnlocked, credentialEpoch, retire]);
  useEffect(() => {
    // Credential renewal retires old responses, but uncertain domain operations
    // retain their immutable retry identity until the owner or unlock lifetime changes.
    // These are opaque operation receipts, never vault key or token material.
    operations.current.clear(); reviewedHours.current = null; extensionDone.current.clear();
  }, [owner, isVaultUnlocked]);
  useBackLayer("/one/feed", mode ? 3 : 0, () => {
    if (!working.current) setMode(null);
    return true;
  });
  if (!["location_share", "location_check_in"].includes(detail.intent) || detail.children.length < 2 || !grants.length) return null;
  const mapHref = feedResultHref(ROUTES.ONE_LOCATION_MAP);
  const start = (value: "stop" | "extend") => {
    if (mode === value || working.current) return;
    setMode(value); setMessage(null);
    if (value === "extend") {
      setCompleted([...extensionDone.current]);
      setHours(reviewedHours.current ?? extensionOptions[0]?.value ?? "1");
    } else setCompleted([]);
  };
  const run = async () => {
    if (working.current || !mode || !isVaultUnlocked || !vaultOwnerToken || !isCurrent()) return;
    working.current = true; setBusy(true); setMessage(null);
    const attempt = ++generation.current;
    const epoch = snapshotVaultSessionEpoch();
    const current = () => generation.current === attempt && isCurrent() && isVaultSessionEpochCurrent(epoch) && getVaultOwnerToken() === vaultOwnerToken;
    const done = new Set(mode === "extend" ? extensionDone.current : completed);
    const targets = grants.filter(grant => !done.has(grant.id) && (mode === "stop" || (grant.expires_at && grant.kind !== "pin")));
    let failed = 0;
    for (const grant of targets) {
      if (!current()) break;
      try {
        if (mode === "stop") {
          const stopped = await OneLocationService.revokeGrant({ vaultOwnerToken, grantId: grant.id });
          if (stopped.id !== grant.id || stopped.ownerUserId !== owner || !["revoked", "expired"].includes(stopped.status)) throw new Error("Unconfirmed stop");
        } else {
          let operation = operations.current.get(grant.id);
          if (!operation) {
            const duration = (Date.parse(grant.expires_at!) - Date.now()) / 3600000 + Number(hours);
            if (!Number.isFinite(duration) || duration <= 0 || duration > 24) throw new Error("Duration out of range");
            reviewedHours.current = hours;
            operation = { id: `loc_duration_${crypto.randomUUID().replaceAll("-", "")}`, hours: duration }; operations.current.set(grant.id, operation);
          }
          const changed = await OneLocationService.setGrantDuration({ vaultOwnerToken, grantId: grant.id,
            durationHours: operation.hours, durationMode: "timed", clientOperationId: operation.id });
          if (changed.id !== grant.id || changed.ownerUserId !== owner || changed.status !== "active" ||
            !changed.expiresAt || Date.parse(changed.expiresAt) <= Date.parse(grant.expires_at!)) throw new Error("Unconfirmed extension");
        }
        done.add(grant.id);
        if (mode === "extend" && current()) extensionDone.current.add(grant.id);
      } catch { failed++; }
    }
    if (current()) {
      setCompleted([...done]);
      setMessage(failed ? `${done.size} confirmed; ${failed} could not be confirmed. Review before retrying.` :
        `${done.size} ${mode === "stop" ? "stopped" : "extended"}.`);
      try { await onChanged(); }
      catch { if (current()) setMessage(`${done.size} confirmed. Feed could not refresh; reopen this group to check its current state.`); }
      finally { if (current()) setBusy(false); }
    }
    if (generation.current === attempt) working.current = false;
  };
  return <div className="space-y-3 rounded-xl border border-border/60 px-3.5 py-3">
    <p className="text-sm font-medium">This sharing group</p>
    <div className="flex flex-wrap gap-2">
      <Button variant="secondary" size="action" asChild><Link data-voice-control-id="feed.attention.location.map" href={mapHref} prefetch={false} onClick={() => armFeedSearchReturn(mapHref)}>Map</Link></Button>
      <Button variant="secondary" size="action" disabled={busy || !isVaultUnlocked || !vaultOwnerToken} data-voice-control-id="feed.attention.location.stop" onClick={() => start("stop")}>Stop sharing with this group</Button>
      <Button variant="secondary" size="action" disabled={busy || !isVaultUnlocked || !vaultOwnerToken || (!extensionOptions.length && !operations.current.size)} data-voice-control-id="feed.attention.location.extend" onClick={() => start("extend")}>Extend</Button>
    </div>
    {timed.length > 0 && !extensionOptions.length && !operations.current.size ? <p className="text-xs text-muted-foreground">This group cannot be extended together within the 24-hour limit. Review individual shares in Location.</p> : null}
    {!isVaultUnlocked ? <p className="text-xs text-muted-foreground">Unlock your vault to manage sharing.</p> : !vaultOwnerToken ? <p className="text-xs text-muted-foreground">Sharing controls are waiting for your session to reconnect.</p> : null}
    {mode ? <div className="space-y-2">
      <p className="text-xs text-muted-foreground">{mode === "stop" ? `Stop sharing only with these ${grants.length} ${grants.length === 1 ? "person" : "people"}? Other sharing stays active.` : "Add time to this group's timed shares, up to 24 hours total. Pins and shares with no end time stay unchanged."}</p>
      {mode === "extend" ? <MorphyCombobox aria-label="Extend sharing by" disabled={busy || reviewedHours.current !== null} value={hours} onValueChange={value => { if (!working.current && reviewedHours.current === null) setHours(value); }} options={extensionOptions} /> : null}
      {mode === "extend" && reviewedHours.current ? <p className="text-xs text-muted-foreground">Retries keep the reviewed {reviewedHours.current}-hour extension.</p> : null}
      <div className="flex flex-wrap gap-2"><Button size="action" disabled={busy} data-voice-control-id="feed.attention.location.confirm" onClick={() => void run()}>{busy ? "Confirming…" : mode === "stop" ? "Confirm stop" : "Confirm extension"}</Button><Button size="action" variant="ghost" disabled={busy} data-voice-control-id="feed.attention.location.cancel" onClick={() => setMode(null)}>Cancel</Button></div>
    </div> : null}
    {message ? <p role="status" className="text-xs text-muted-foreground">{message}</p> : null}
  </div>;
}
