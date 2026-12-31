"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Button } from "@hushh/morphy/ui/button";
import { SurfaceCard, SurfaceCardContent, SurfaceCardHeader, SurfaceCardTitle } from "@/components/app-ui/surfaces";
import { LongListEnd, useLongList } from "@/components/app-ui/long-list";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription, SheetFooter } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { useCommerceSession } from "@/components/consent/use-commerce-session";
import { useSealedDisplay } from "@/lib/cache/use-sealed-display";
import { ROUTES } from "@/lib/navigation/routes";
import { readPreference, savePreference, type ShoppingPreference, type ShoppingSession } from "./offer-preferences";

export function PrivatePreference({ session, active }: { session: ShoppingSession; active: boolean }) {
  const { capture } = useCommerceSession("shopping-preference");
  const [value, setValue] = useState<ShoppingPreference | null>(null);
  const shown = useSealedDisplay(session.userId, "shopping-preference", value);
  const [draft, setDraft] = useState("");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [verified, setVerified] = useState(false);
  const pending = useRef(false);
  const history = useLongList(shown?.activity.length ?? 0, session.userId, 5);
  useEffect(() => {
    if (!active) return;
    let mounted = true;
    const current = capture();
    setError("");
    setVerified(false);
    readPreference(session).then(result => {
      if (mounted && current()) { setValue(result); setVerified(true); }
    }).catch(() => { if (mounted && current()) setError("Your private preference could not be loaded."); });
    return () => { mounted = false; };
  }, [capture, active, session, revision]);
  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (pending.current || !verified || !value) return;
    pending.current = true;
    const current = capture();
    setBusy(true);
    setError("");
    try {
      const next = await savePreference(session, draft);
      if (current()) { setValue(next); setOpen(false); }
    } catch {
      if (current()) setError("Could not confirm the save. Your last preference is still shown.");
    } finally { pending.current = false; setBusy(false); }
  }
  return <SurfaceCard>
    <SurfaceCardHeader><SurfaceCardTitle>Private preference</SurfaceCardTitle></SurfaceCardHeader>
    <SurfaceCardContent className="space-y-4">
      <p>{shown?.preference || "Save one shopping preference to your vault. You decide separately whether to share it."}</p>
      <div className="flex flex-wrap gap-2">
        <Button disabled={!verified || busy} onClick={() => { setDraft(value?.preference ?? ""); setOpen(true); }}>Edit preference</Button>
        <Button asChild variant="muted"><Link href={ROUTES.ONE_MARKETPLACE}>Marketplace</Link></Button>
        <Button asChild variant="muted"><Link href={ROUTES.CONSENTS}>Review requests</Link></Button>
      </div>
      {error && !open && <p role="status">{error} <Button variant="plain" onClick={() => setRevision(r => r + 1)}>Retry</Button></p>}
      {!!shown?.activity.length && <details><summary>Preference activity</summary>
        <ul className="divide-y divide-border">{shown.activity.slice(0, history.count).map((event, index) =>
          <li className="py-2" key={event.at + index}>{event.action === "saved" ? "Saved preference" : "Cleared preference"} · {new Date(event.at).toLocaleString()}</li>
        )}</ul>
        <LongListEnd shown={history.count} hasMore={history.hasMore} onMore={history.showMore} />
      </details>}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="bottom" contentDragDismiss={false} className="mx-auto max-w-2xl overflow-hidden">
          <SheetHeader><SheetTitle>Edit preference</SheetTitle><SheetDescription>Visible only to you. Clear the text to remove it.</SheetDescription></SheetHeader>
          <form onSubmit={save} className="flex min-h-0 flex-col">
            <div className="min-h-0 overflow-y-auto px-4 py-2"><Textarea aria-label="Shopping preference" maxLength={160} value={draft} onChange={e => setDraft(e.target.value)} />
              {error && <p role="status">{error}</p>}</div>
            <SheetFooter><Button type="submit" disabled={!verified || busy || draft.trim() === value?.preference}>Save privately</Button></SheetFooter>
          </form>
        </SheetContent>
      </Sheet>
    </SurfaceCardContent>
  </SurfaceCard>;
}
