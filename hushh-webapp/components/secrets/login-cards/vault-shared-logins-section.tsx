"use client";

import { useEffect, useState } from "react";

import { findLoginShareRecipients, listReceivedLoginShares, listSentLoginShares } from "@/lib/services/login-share-service";
import type { SecretShareRecord } from "@/lib/services/information-exchange-service";

import { SharedLoginCard } from "./shared-login-card";
import { useLoginShareContext, useLatest } from "./use-login-share-context";

function live(share: SecretShareRecord, now: number): boolean {
  const left = share.views_left ?? Math.max(0, share.max_views - share.view_count);
  return share.status === "active" && left > 0 && !!share.expires_at && Date.parse(share.expires_at) > now;
}

/** Logins sent to me that I can still open, and ones I sent that are still waiting. Hidden when there are none. */
export function VaultSharedLoginsSection() {
  const { context } = useLoginShareContext();
  const [received, setReceived] = useState<SecretShareRecord[]>([]);
  const [sent, setSent] = useState<SecretShareRecord[]>([]);
  const [names, setNames] = useState<Record<string, string>>({});
  const contextRef = useLatest(context);
  const userId = context?.userId ?? null;

  useEffect(() => {
    const current = contextRef.current;
    if (!userId || !current) { setReceived([]); setSent([]); return; }
    let cancelled = false;
    const now = Date.now();
    void Promise.allSettled([listReceivedLoginShares(current), listSentLoginShares(current), findLoginShareRecipients(current, "")])
      .then(([inbox, outbox, people]) => {
        if (cancelled) return;
        if (inbox.status === "fulfilled") setReceived(inbox.value.filter((share) => live(share, now)).slice(0, 5));
        if (outbox.status === "fulfilled") setSent(outbox.value.filter((share) => live(share, now)).slice(0, 5));
        if (people.status === "fulfilled") {
          setNames(Object.fromEntries([...people.value.ready, ...people.value.waiting].map((person) => [person.userId, person.displayName])));
        }
      });
    return () => { cancelled = true; };
  }, [userId, contextRef]);

  if (!received.length && !sent.length) return null;
  return (
    <section className="space-y-3" aria-label="Shared logins" data-testid="vault-shared-logins">
      {received.length ? (
        <div className="space-y-2">
          <h3 className="px-1 text-[13px] font-semibold text-muted-foreground">Shared with you</h3>
          {received.map((share) => (
            <SharedLoginCard key={share.share_id} shareId={share.share_id} label={share.label_hint || "Shared login"}
              expiresAt={share.expires_at ?? ""} senderIsViewer={false} fromName={names[share.owner_user_id] ?? null}
              initialShare={share} />
          ))}
        </div>
      ) : null}
      {sent.length ? (
        <div className="space-y-2">
          <h3 className="px-1 text-[13px] font-semibold text-muted-foreground">Sent by you</h3>
          {sent.map((share) => (
            <SharedLoginCard key={share.share_id} shareId={share.share_id} label={share.label_hint || "Shared login"}
              expiresAt={share.expires_at ?? ""} senderIsViewer initialShare={share} />
          ))}
        </div>
      ) : null}
    </section>
  );
}
