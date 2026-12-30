"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@hushh/morphy/ui/button";
import { LongListEnd, useLongList } from "@/components/app-ui/long-list";
import { SurfaceCard, SurfaceCardContent, SurfaceCardHeader, SurfaceCardTitle } from "@/components/app-ui/surfaces";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { useCommerceSession } from "@/components/consent/use-commerce-session";
import { useUnlockedDisplay } from "@/lib/cache/use-sealed-display";
import { apiJson } from "@/lib/services/api-client";
import { buildMarketplaceConnectionsRoute } from "@/lib/navigation/routes";

type Subscription = {
  subscription_id: string; consent_request_id: string; subscriber_id: string;
  piece_ref: string; scope: string; cadence: string; price_amount_cents: number;
  price_currency: string; term_ends_at: string; status: "active" | "expired" | "revoked";
};
type Flow = {
  event_id: number; when: string; to_whom: string;
  what: { piece_ref: string; scope: string }; under_grant: string;
};
type Report = { subscription: Subscription; flows: Flow[]; next_flow_cursor: number | null };
type Page = { report: Report[]; next_cursor: string | null };
type Props = { token: string; ownerId: string };
const base = "/api/one/shopping/subscriptions";
const readOptions = (token: string) => ({ cache: "no-store" as const, headers: { Authorization: "Bearer " + token } });

function AccessHistory({ record, token, live }: { record: Report; token: string; live: boolean }) {
  const { capture } = useCommerceSession("shopping-access:" + record.subscription.subscription_id);
  const [extra, setExtra] = useState<Flow[]>([]);
  const [cursor, setCursor] = useState(record.next_flow_cursor);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [opened, setOpened] = useState(false);
  const rows = [...record.flows, ...extra];
  const page = useLongList(rows.length, record.subscription.subscription_id);
  async function more() {
    if (page.hasMore) { page.showMore(); return; }
    if (!live || pending.current || cursor == null) return;
    pending.current = true;
    setBusy(true);
    setError("");
    const current = capture();
    try {
      const data = await apiJson<{ flows: Flow[]; next_cursor: number | null }>(
        base + "/" + encodeURIComponent(record.subscription.subscription_id) + "/flows?cursor=" + cursor + "&limit=20", readOptions(token),
      );
      if (current()) {
        if (data.next_cursor != null && data.next_cursor >= cursor) throw new Error("Unchanged access cursor");
        setExtra(old => [...old, ...data.flows]);
        setCursor(data.next_cursor);
        page.showMore();
      }
    } catch {
      if (current()) setError("Could not load more access events.");
    } finally { pending.current = false; setBusy(false); }
  }
  return <details onToggle={e => setOpened(e.currentTarget.open)}>
    <summary>Access history</summary>
    {!rows.length && <p>No recorded access.</p>}
    <ul>{rows.slice(0, page.count).map(row => <li className="py-2" key={row.event_id}>
      <p>{row.what.piece_ref} · {row.to_whom}</p>
      <p className="text-sm text-muted-foreground">{new Date(row.when).toLocaleString()} · {row.what.scope}</p>
      {live && <Link className="text-sm underline" href={buildMarketplaceConnectionsRoute({selected: row.under_grant})}>View access grant</Link>}
    </li>)}</ul>
    {opened && <LongListEnd shown={page.count} hasMore={page.hasMore || (live && cursor != null)} loading={busy} error={error} onMore={more} />}
  </details>;
}

export function SubscriptionRecords({ token, ownerId, active }: Props & {active: boolean}) {
  const { capture } = useCommerceSession("shopping-subscriptions");
  const [data, setData] = useState<Page | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [verified, setVerified] = useState(false);
  const [confirm, setConfirm] = useState<Subscription | null>(null);
  const [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);
  const lock = useRef(false);

  const shown = useUnlockedDisplay(ownerId, "shopping-subscriptions", data);
  const rows = shown?.report ?? [];
  const list = useLongList(rows.length, ownerId);
  const load = useCallback(async (cursor?: string) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    if (!cursor) { setVerified(false); setConfirm(null); }
    const current = capture();
    try {
      const query = new URLSearchParams({ limit: "20" });
      if (cursor) query.set("cursor", cursor);
      const next = await apiJson<Page>(base + "?" + query, readOptions(token));
      if (current()) {
        if (cursor && next.next_cursor === cursor) throw new Error("Unchanged subscription cursor");
        setData(old => cursor && old ? { ...next, report: [...old.report, ...next.report] } : next);
        setVerified(true);
        if (!cursor) setRevision(v => v + 1);
      }
    } catch {
      if (current()) setError("Subscription records could not be refreshed.");
    } finally { lock.current = false; setBusy(false); }
  }, [capture, token]);
  useEffect(() => {
    if (!active) return;
    let mounted = true;
    queueMicrotask(() => { if (mounted) void load(); });
    return () => { mounted = false; };
  }, [active, load]);
  const showMore = () => {
    if (list.hasMore) list.showMore();
    else if (verified && data?.next_cursor) { list.showMore(); void load(data.next_cursor); }
  };
  async function stop() {
    if (!confirm || lock.current || !verified) return;
    lock.current = true;
    setBusy(true);
    setError("");
    const current = capture();
    const id = confirm.subscription_id;
    setConfirm(null);
    try {
      const result = await apiJson<{ subscription: Subscription; backing_grant: { message: string } }>(
        base + "/" + encodeURIComponent(id) + "/stop", { ...readOptions(token), method: "POST" },
      );
      if (current()) {
        if (result.subscription.subscription_id !== id || result.subscription.status !== "revoked") throw new Error("Stop unconfirmed");
        setData(old => old && { ...old, report: old.report.map(row => row.subscription.subscription_id === id ? { ...row, subscription: result.subscription } : row) });
        setNotice("Subscription stopped. " + result.backing_grant.message);
      }
    } catch {
      if (current()) { setVerified(false); setError("Stop could not be confirmed. Refresh to check the current agreement."); }
    } finally { lock.current = false; setBusy(false); }
  }
  return <SurfaceCard>
    <SurfaceCardHeader><SurfaceCardTitle>Subscriptions</SurfaceCardTitle></SurfaceCardHeader>
    <SurfaceCardContent className="space-y-3">
      <Button variant="muted" disabled={busy} onClick={() => void load()}>Refresh records</Button>
      {error && <p role="status">{error}{rows.length > 0 && " Showing the last check."}</p>}
      {notice && <p role="status">{notice}</p>}
      {busy && !shown && <p role="status">Checking subscriptions</p>}
      {verified && !rows.length && <p>No shopping subscriptions.</p>}
      {rows.slice(0, list.count).map(({ subscription: s, ...rest }) => <details key={s.subscription_id} className="space-y-2 border-b py-3">
        <summary>{s.subscriber_id} · {s.status}</summary>
        <p>{s.piece_ref} · {s.scope}</p>
        <p>{s.price_currency} {(s.price_amount_cents / 100).toFixed(2)} · {s.cadence} · Ends {new Date(s.term_ends_at).toLocaleDateString()}</p>
        <AccessHistory key={revision} record={{subscription: s, ...rest}} token={token} live={verified} />
        {verified && <Button asChild variant="plain"><Link href={buildMarketplaceConnectionsRoute({selected: s.consent_request_id})}>Original consent</Link></Button>}
        {s.status === "active" && <Button disabled={busy || !verified} variant="muted" onClick={() => setConfirm(s)}>Stop subscription</Button>}
      </details>)}
      <LongListEnd shown={list.count} hasMore={list.hasMore || (active && verified && Boolean(data?.next_cursor))} loading={busy} error={error} onMore={showMore} />
      <AlertDialog open={Boolean(confirm)} onOpenChange={open => { if (!open) setConfirm(null); }}>
        <AlertDialogContent><AlertDialogHeader><AlertDialogTitle>Stop this subscription?</AlertDialogTitle>
          <AlertDialogDescription>Future access through this subscription will end. The original consent can be reviewed separately.</AlertDialogDescription></AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel>Keep subscription</AlertDialogCancel><AlertDialogAction onClick={() => void stop()}>Confirm stop</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SurfaceCardContent>
  </SurfaceCard>;
}
