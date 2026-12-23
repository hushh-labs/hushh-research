"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { MorphyCombobox } from "@hushh/morphy/ui/searchable-combobox";
import { feedResultHref } from "@/lib/feed/result-navigation";
import { armFeedSearchReturn } from "@/lib/feed/feed-search-memory";
import { OneLocationService } from "@/lib/one-location/service";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import type { AttentionCase } from "@/lib/services/feed-attention-service";
import { useVault } from "@/lib/vault/vault-context";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

/** Compose only this verified intent's grants. Domain services retain authority. */
export function FeedAttentionLocationActions({ detail, owner, isCurrent, onChanged }: {
  detail: AttentionCase; owner: string; isCurrent: () => boolean; onChanged: () => Promise<void>;
}) {
  const { vaultOwnerToken, getVaultOwnerToken } = useVault();
  const grants = [...new Map(detail.children.flatMap(child => child.location_grant?.owned &&
    child.location_grant.active && child.location_grant.kind !== "sos" ? [[child.location_grant.id, child.location_grant] as const] : [])).values()];
  const [mode, setMode] = useState<"stop" | "extend" | null>(null);
  const [hours, setHours] = useState("1");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [completed, setCompleted] = useState<string[]>([]);
  const working = useRef(false);
  const generation = useRef(0);
  const operations = useRef(new Map<string, { id: string; hours: number }>());
  useEffect(() => {
    generation.current++; working.current = false;
    setBusy(false); setMode(null); setCompleted([]); setMessage(null); operations.current.clear();
    return () => { generation.current++; };
  }, [owner, vaultOwnerToken]);
  useBackLayer("/one/feed", mode ? 3 : 0, () => {
    if (!working.current) setMode(null);
    return true;
  });
  if (!["location_share", "location_check_in"].includes(detail.intent) || detail.children.length < 2 || !grants.length) return null;
  const mapHref = feedResultHref(ROUTES.ONE_LOCATION_MAP);
  const start = (value: "stop" | "extend") => { setMode(value); setMessage(null); setCompleted([]); operations.current.clear(); };
  const run = async () => {
    if (working.current || !mode || !vaultOwnerToken || !isCurrent()) return;
    working.current = true; setBusy(true); setMessage(null);
    const attempt = ++generation.current;
    const epoch = snapshotVaultSessionEpoch();
    const current = () => generation.current === attempt && isCurrent() && isVaultSessionEpochCurrent(epoch) && getVaultOwnerToken() === vaultOwnerToken;
    const done = new Set(completed);
    const targets = grants.filter(grant => !done.has(grant.id) && (mode === "stop" || grant.expires_at));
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
            if (!Number.isFinite(duration) || duration <= 0 || duration > 720) throw new Error("Duration out of range");
            operation = { id: `loc_duration_${crypto.randomUUID().replaceAll("-", "")}`, hours: duration }; operations.current.set(grant.id, operation);
          }
          const changed = await OneLocationService.setGrantDuration({ vaultOwnerToken, grantId: grant.id,
            durationHours: operation.hours, durationMode: "timed", clientOperationId: operation.id });
          if (changed.id !== grant.id || changed.ownerUserId !== owner || changed.status !== "active" ||
            !changed.expiresAt || Date.parse(changed.expiresAt) <= Date.parse(grant.expires_at!)) throw new Error("Unconfirmed extension");
        }
        done.add(grant.id);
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
      <Button variant="secondary" size="compact" asChild><Link href={mapHref} prefetch={false} onClick={() => armFeedSearchReturn(mapHref)}>Map</Link></Button>
      <Button variant="secondary" size="compact" disabled={busy || !vaultOwnerToken} onClick={() => start("stop")}>Stop sharing with this group</Button>
      <Button variant="secondary" size="compact" disabled={busy || !vaultOwnerToken || !grants.some(grant => grant.expires_at)} onClick={() => start("extend")}>Extend</Button>
    </div>
    {!vaultOwnerToken ? <p className="text-xs text-muted-foreground">Unlock your vault to manage sharing.</p> : null}
    {mode ? <div className="space-y-2">
      <p className="text-xs text-muted-foreground">{mode === "stop" ? `Stop sharing only with these ${grants.length} ${grants.length === 1 ? "person" : "people"}? Other sharing stays active.` : "Add time to this group's timed shares. Shares with no end time stay unchanged."}</p>
      {mode === "extend" ? <MorphyCombobox aria-label="Extend sharing by" disabled={busy} value={hours} onValueChange={setHours} options={[{ value: "1", label: "1 hour" }, { value: "4", label: "4 hours" }, { value: "24", label: "1 day" }]} /> : null}
      <div className="flex flex-wrap gap-2"><Button size="compact" disabled={busy} onClick={() => void run()}>{busy ? "Confirming…" : mode === "stop" ? "Confirm stop" : "Confirm extension"}</Button><Button size="compact" variant="ghost" disabled={busy} onClick={() => setMode(null)}>Cancel</Button></div>
    </div> : null}
    {message ? <p role="status" className="text-xs text-muted-foreground">{message}</p> : null}
  </div>;
}
