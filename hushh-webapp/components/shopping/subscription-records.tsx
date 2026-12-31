"use client";

import Link from "next/link";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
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
const readOptions = (token: string, isEffectCurrent: () => boolean) => ({ isEffectCurrent, cache: "no-store" as const, headers: { Authorization: "Bearer " + token } });

type Snapshot = Page & { reportCursors: string[]; historyCursors: Record<string, number[]> };
type Options = ReturnType<typeof readOptions>;
async function readHistory(record: Report, pages: number, options: Options, opened: number[] = []) {
  const seen = new Map(record.flows.map(flow => [flow.event_id, flow]));
  let cursor = record.next_flow_cursor;
  const visited = new Set(opened);
  let loaded = 0;
  while (loaded < pages && cursor != null) {
    if (!options.isEffectCurrent()) throw new Error("Session changed");
    visited.add(cursor);
    const next = await apiJson<{ flows: Flow[]; next_cursor: number | null }>(
      base + "/" + encodeURIComponent(record.subscription.subscription_id) + "/flows?cursor=" + cursor + "&limit=20", options,
    );
    if (next.next_cursor != null && visited.has(next.next_cursor)) throw new Error("Invalid access cursor");
    for (const flow of next.flows) seen.set(flow.event_id, flow);
    cursor = next.next_cursor;
    loaded++;
  }
  return {record: {...record, flows: [...seen.values()], next_flow_cursor: cursor}, cursors: [...visited]};
}

function AccessHistory({ record, live, busy, onMore }: {
  record: Report; live: boolean; busy: boolean; onMore: () => void;
}) {
  const [opened, setOpened] = useState(false);
  const page = useLongList(record.flows.length, record.subscription.subscription_id);
  return <details onToggle={e => setOpened(e.currentTarget.open)}>
    <summary>Access history</summary>
    {!record.flows.length && record.next_flow_cursor == null && <p>No recorded access.</p>}
    <ul>{record.flows.slice(0, page.count).map(row => <li className="py-2" key={row.event_id}>
      <p>{row.what.piece_ref} · {row.to_whom}</p>
      <p className="text-sm text-muted-foreground">{new Date(row.when).toLocaleString()} · {row.what.scope}</p>
      {live && <Link className="text-sm underline" href={buildMarketplaceConnectionsRoute({selected: row.under_grant})}>View access grant</Link>}
    </li>)}</ul>
    {opened && <LongListEnd shown={page.count} hasMore={page.hasMore} onMore={page.showMore} />}
    {opened && !page.hasMore && live && record.next_flow_cursor != null &&
      <Button variant="plain" disabled={busy} onClick={() => { page.showMore(); onMore(); }}>Show more</Button>}
  </details>;
}

export function SubscriptionRecords(props: Props & { active: boolean }) {
  return <OwnerRecords key={props.ownerId} {...props} />;
}

function OwnerRecords({ token, ownerId, active }: Props & {active: boolean}) {
  const { capture } = useCommerceSession("shopping-subscriptions", active);
  const [data, setData] = useState<Snapshot | null>(null);
  const snapshot = useRef<Snapshot | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [verified, setVerified] = useState(false);
  const [confirm, setConfirm] = useState<{subscription: Subscription; current: () => boolean} | null>(null);
  const [notice, setNotice] = useState("");
  const pending = useRef<(() => boolean) | null>(null);
  const lease = useRef({ open: false });
  useLayoutEffect(() => {
    const sessionLease = { open: true };
    lease.current = sessionLease;
    pending.current = null;
    setVerified(false);
    setConfirm(null);
    setBusy(false);
    return () => { sessionLease.open = false; };
  }, [token, active]);
  const begin = useCallback(() => {
    const owner = capture();
    const sessionLease = lease.current;
    const current = () => active && sessionLease.open && owner();
    if (!current() || pending.current?.()) return null;
    pending.current = current;
    setBusy(true);
    setError("");
    setNotice("");
    return current;
  }, [active, capture]);
  const finish = (current: () => boolean) => {
    if (pending.current === current) {
      pending.current = null;
      if (current()) setBusy(false);
    }
  };
  const commit = (next: Snapshot) => {
    snapshot.current = next;
    setData(next);
  };
  const shown = useUnlockedDisplay(ownerId, "shopping-subscriptions", data);
  const rows = shown?.report ?? [];
  const list = useLongList(rows.length, ownerId);
  const load = useCallback(async (append = false) => {
    const prior = snapshot.current;
    if (append && !prior?.next_cursor) return;
    const current = begin();
    if (!current) return;
    if (!append) { setVerified(false); setConfirm(null); }
    const options = readOptions(token, current);
    try {
      let cursor = append ? prior?.next_cursor ?? null : null;
      const target = append ? 1 : (prior?.reportCursors.length ?? 0) + 1;
      let pages = 0;
      const historyCursors: Record<string, number[]> = append ? {...prior?.historyCursors} : {};
      const records = new Map((append ? prior?.report ?? [] : []).map(row => [row.subscription.subscription_id, row]));
      const visited = new Set(append ? prior?.reportCursors : []);
      do {
        if (!current()) return;
        const query = new URLSearchParams({limit: "20"});
        if (cursor) { visited.add(cursor); query.set("cursor", cursor); }
        const page = await apiJson<Page>(base + "?" + query, options);
        if (page.next_cursor && visited.has(page.next_cursor)) throw new Error("Invalid subscription cursor");
        for (const record of page.report) {
          const id = record.subscription.subscription_id;
          if (append && records.has(id)) continue;
          const history = await readHistory(record, prior?.historyCursors[id]?.length ?? 0, options);
          records.set(id, history.record);
          historyCursors[id] = history.cursors;
        }
        pages++;
        cursor = page.next_cursor;
      } while (cursor && pages < target);
      if (current()) {
        commit({report: [...records.values()], next_cursor: cursor, historyCursors, reportCursors: [...visited]});
        setVerified(true);
      }
    } catch {
      if (current()) setError("Subscription records could not be refreshed.");
    } finally { finish(current); }
  }, [begin, token]);
  useEffect(() => {
    let mounted = true;
    queueMicrotask(() => { if (active && mounted) void load(); });
    return () => { mounted = false; };
  }, [active, load]);
  async function moreHistory(id: string) {
    const prior = snapshot.current;
    const record = prior?.report.find(row => row.subscription.subscription_id === id);
    if (!verified || !prior || !record || record.next_flow_cursor == null) return;
    const current = begin();
    if (!current) return;
    try {
      const history = await readHistory(record, 1, readOptions(token, current), prior.historyCursors[id]);
      if (current()) commit({...prior, report: prior.report.map(row => row === record ? history.record : row),
        historyCursors: {...prior.historyCursors, [id]: history.cursors}});
    } catch {
      if (current()) setError("Could not load more access events.");
    } finally { finish(current); }
  }
  async function stop() {
    const prior = snapshot.current;
    if (!verified || !prior || !confirm?.current()) return;
    const current = begin();
    if (!current) return;
    const id = confirm.subscription.subscription_id;
    setConfirm(null);
    try {
      const result = await apiJson<{ subscription: Subscription; backing_grant: { message: string } }>(
        base + "/" + encodeURIComponent(id) + "/stop", { ...readOptions(token, current), method: "POST" },
      );
      if (current()) {
        if (result.subscription.subscription_id !== id || result.subscription.status !== "revoked") throw new Error("Stop unconfirmed");
        commit({...prior, report: prior.report.map(row => row.subscription.subscription_id === id ? {...row, subscription: result.subscription} : row)});
        setNotice("Subscription stopped. " + result.backing_grant.message);
      }
    } catch {
      if (current()) { setVerified(false); setError("Stop could not be confirmed. Refresh to check the current agreement."); }
    } finally { finish(current); }
  }
  return <SurfaceCard>
    <SurfaceCardHeader><SurfaceCardTitle>Subscriptions</SurfaceCardTitle></SurfaceCardHeader>
    <SurfaceCardContent className="space-y-3">
      <Button variant="muted" disabled={busy} onClick={() => void load()}>Refresh records</Button>
      {error && <p role="status">{error}{rows.length > 0 && " Showing the last check."}</p>}
      {notice && <p role="status">{notice}</p>}
      {busy && !shown && <p role="status">Checking subscriptions</p>}
      {verified && !rows.length && !data?.next_cursor && <p>No shopping subscriptions.</p>}
      {rows.slice(0, list.count).map(({ subscription: s, ...rest }) => <details key={s.subscription_id} className="space-y-2 border-b py-3">
        <summary>{s.subscriber_id} · {s.status}</summary>
        <p>{s.piece_ref} · {s.scope}</p>
        <p>{s.price_currency} {(s.price_amount_cents / 100).toFixed(2)} · {s.cadence} · Ends {new Date(s.term_ends_at).toLocaleDateString()}</p>
        <AccessHistory record={{subscription: s, ...rest}} live={verified && active} busy={busy} onMore={() => void moreHistory(s.subscription_id)} />
        {verified && <Button asChild variant="plain"><Link href={buildMarketplaceConnectionsRoute({selected: s.consent_request_id})}>Original consent</Link></Button>}
        {s.status === "active" && <Button disabled={busy || !verified} variant="muted" onClick={() => setConfirm({subscription: s, current: capture()})}>Stop subscription</Button>}
      </details>)}
      <LongListEnd shown={list.count} hasMore={list.hasMore} onMore={list.showMore} />
      {!list.hasMore && active && verified && data?.next_cursor &&
        <Button variant="plain" disabled={busy} onClick={() => { list.showMore(); void load(true); }}>Show more</Button>}
      <AlertDialog open={Boolean(confirm)} onOpenChange={open => { if (!open) setConfirm(null); }}>
        <AlertDialogContent><AlertDialogHeader><AlertDialogTitle>Stop this subscription?</AlertDialogTitle>
          <AlertDialogDescription>Future access through this subscription will end. The original consent can be reviewed separately.</AlertDialogDescription></AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel>Keep subscription</AlertDialogCancel><AlertDialogAction onClick={() => void stop()}>Confirm stop</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SurfaceCardContent>
  </SurfaceCard>;
}
