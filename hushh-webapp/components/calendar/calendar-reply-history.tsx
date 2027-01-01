"use client";

import { useEffect, useRef, useState } from "react";
import {
  snapshotValidatedAuthSessionOwner,
  isValidatedAuthSessionOwnerCurrent,
} from "@/lib/auth/session-owner";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { AuthService } from "@/lib/services/auth-service";
import { readInvitations } from "@/lib/calendar/calendar-invitation-reads";
import { answerOf } from "@/lib/calendar/invitation-review";
import { SCOPES } from "@/lib/calendar/invitation-series";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import { CalendarInvitationDetail } from "./calendar-invitation-detail";
import styles from "./calendar-series-review.module.css";

/** Reconcile a previous review against the current owner's Calendar. History has no write proof. */
export function CalendarReplyHistory({ locator, chat }: { locator: unknown; chat: string }) {
  const marker = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!marker.current || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "100px" },
    );
    observer.observe(marker.current);
    return () => observer.disconnect();
  }, []);
  const [receipt, setReceipt] = useState<{
    key: unknown;
    chat: string;
    zone: string;
    lines: { label: string; event?: CalendarInvitation }[];
  }>();
  useEffect(() => {
    if (!visible) return;
    const ref = locator as Record<string, unknown>;
    if (
      typeof ref?.card !== "string" ||
      !/^\d{10}\.[a-f0-9]{24}$/.test(ref.card) ||
      ![ref.accountId, ref.timeZone, ref.startAt, ref.endAt].every(
        (v) => typeof v === "string" && v.length <= 128,
      )
    )
      return;
    const owner = snapshotValidatedAuthSessionOwner(),
      epoch = snapshotVaultSessionEpoch();
    if (!owner) return;
    const abort = new AbortController();
    const current = () =>
      !abort.signal.aborted && isValidatedAuthSessionOwnerCurrent(owner) && isVaultSessionEpochCurrent(epoch);
    const card = ref.card;
    void AuthService.getIdToken()
      .then((firebaseIdToken) => {
        if (!firebaseIdToken || !current()) throw new Error("Session closed");
        return readInvitations({
          firebaseIdToken,
          accountId: String(ref.accountId),
          timeZone: String(ref.timeZone),
          startAt: String(ref.startAt),
          endAt: String(ref.endAt),
          review: { card, chat },
          signal: abort.signal,
          isEffectCurrent: current,
        });
      })
      .then((data) => {
        if (!current()) return;
        const lines = (data.receipts ?? []).map((result) => {
          const event = data.events.find((item) => item.review_ref === result.ref);
          const name = event?.title || "Invitation";
          const status = {
            accepted: "Accepted",
            declined: "Declined",
            tentative: "Tentative",
            needsAction: "Undone",
            unknown: "Unconfirmed",
            failed: "Failed",
            changed: "Changed",
          }[answerOf(result) ?? result.status];
          const label = [status, name, SCOPES.find(option => option.value === result.scope)!.label].join(" · ");
          // Never infer today's Join permission from an old receipt.
          return { label, event };
        });
        setReceipt({ key: locator, chat, zone: String(ref.timeZone), lines });
      })
      .catch(() => {
        if (current()) {
          setReceipt({
            key: locator,
            chat,
            zone: String(ref.timeZone),
            lines: [{ label: "Calendar could not verify the replies." }],
          });
        }
      });
    return () => abort.abort();
  }, [chat, locator, visible]);
  if (!visible) return <div aria-hidden ref={marker} />;
  if (!receipt || receipt.key !== locator || receipt.chat !== chat || !receipt.lines.length) return null;
  return (
    <div className={styles.receipt} role="status">
      <strong>Calendar replies</strong>
      {receipt.lines.map(({ label, event }, index) =>
        event ? (
          <details key={event.review_ref}>
            <summary>{label}</summary>
            <CalendarInvitationDetail event={event} zone={receipt.zone} />
          </details>
        ) : (
          <p key={index}>{label}</p>
        ),
      )}
    </div>
  );
}
