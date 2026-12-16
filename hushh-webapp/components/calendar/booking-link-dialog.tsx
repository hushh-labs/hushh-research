"use client";

import { useId, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  LINK_DURATIONS, LINK_PLACES, defaultLinkTitle,
  type LinkDuration, type LinkFields, type LinkPlaceKind,
} from "@/lib/calendar/calendar-booking-link-model";
import connectTypography from "@/lib/morphy-ux/ui/connect-type-scale.module.css";
import presentationStyles from "./calendar-presentation.module.css";
import styles from "./booking-link-dialog.module.css";

const DETAIL: Record<Exclude<LinkPlaceKind, "google_meet">, { label: string; placeholder: string }> = {
  phone: { label: "Phone number", placeholder: "Number guests should expect a call from" },
  in_person: { label: "Where to meet", placeholder: "Address or place" },
};

/** Two or three taps and one tap to finish: the whole of making a booking link. */
export function BookingLinkDialog({ busy, error, canCreate, onSubmit, onClose }: {
  busy: boolean;
  error: string;
  /** False when no connected Google account can be written to, so a link could never book. */
  canCreate: boolean;
  onSubmit: (fields: LinkFields) => void;
  onClose: () => void;
}) {
  const ids = useId();
  const [duration, setDuration] = useState<LinkDuration>(30);
  // Until the owner types a title, it follows the duration.
  const [typed, setTyped] = useState<string | null>(null);
  const [kind, setKind] = useState<LinkPlaceKind>("google_meet");
  const [detail, setDetail] = useState("");
  const title = typed ?? defaultLinkTitle(duration);
  const needsDetail = kind !== "google_meet";
  const ready = canCreate && Boolean(title.trim()) && (!needsDetail || Boolean(detail.trim()));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready || busy) return;
    onSubmit({ title: title.trim(), duration_minutes: duration, location_config: { kind, value: needsDetail ? detail.trim() : "" } });
  };

  return <Dialog modal open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent className={`${styles.dialog} ${presentationStyles.portal} ${connectTypography.surface}`} data-one-type-scale="16-14-12" data-connect-type-scale="page"
      onEscapeKeyDown={event => { if (busy) event.preventDefault(); }} onInteractOutside={event => { if (busy) event.preventDefault(); }}>
      <DialogHeader className={styles.header}><DialogTitle>New booking link</DialogTitle><DialogDescription>Guests pick a time that is free on your calendar.</DialogDescription></DialogHeader>
      <form className={styles.form} onSubmit={submit} aria-busy={busy}>
        <label className={styles.field} htmlFor={`${ids}-title`}><span>Title</span>
          <Input id={`${ids}-title`} autoFocus maxLength={120} value={title} disabled={busy} onChange={event => setTyped(event.target.value)} />
        </label>
        <fieldset className={styles.field} disabled={busy}><legend>Duration</legend>
          <div className={styles.choices} data-count={LINK_DURATIONS.length}>
            {LINK_DURATIONS.map(minutes => <label key={minutes} className={styles.choice}>
              <input type="radio" name={`${ids}-duration`} value={minutes} checked={duration === minutes} onChange={() => setDuration(minutes)} /><span>{minutes} min</span>
            </label>)}
          </div>
        </fieldset>
        <fieldset className={styles.field} disabled={busy}><legend>Location</legend>
          <div className={styles.choices} data-count={LINK_PLACES.length}>
            {LINK_PLACES.map(place => <label key={place.kind} className={styles.choice}>
              <input type="radio" name={`${ids}-place`} value={place.kind} checked={kind === place.kind} onChange={() => setKind(place.kind)} /><span>{place.label}</span>
            </label>)}
          </div>
        </fieldset>
        {needsDetail ? <label className={styles.field} htmlFor={`${ids}-detail`}><span>{DETAIL[kind].label}</span>
          <Input id={`${ids}-detail`} maxLength={500} value={detail} disabled={busy} placeholder={DETAIL[kind].placeholder} onChange={event => setDetail(event.target.value)} />
        </label> : null}
        {!canCreate ? <p className={styles.note} role="status">Connect a writable Google Calendar account to create a link.</p> : null}
        {error ? <p className={styles.error} role="alert">{error}</p> : null}
        <div className={styles.actions}>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button type="submit" disabled={busy || !ready}>{busy ? "Creating…" : "Create & copy link"}</Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>;
}
