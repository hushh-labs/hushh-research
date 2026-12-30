"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Capacitor } from "@capacitor/core";
import { Check, ChevronLeft, ChevronRight, Copy, Linkedin, Mail, MoreHorizontal, Share2, WhatsappLogo, XLogo } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  LINK_DURATIONS, LINK_PLACES, copyWhenReady, defaultLinkTitle, durationLabel, linkAddress, linkSummary,
  type LinkDuration, type LinkFields, type LinkPlaceKind,
} from "@/lib/calendar/calendar-booking-link-model";
import type { Link } from "@/lib/services/calendar-booking-links";
import { isShareCancellationError, shareLink } from "@/lib/share/share-link";
import connectTypography from "@hushh/morphy/ui/connect-type-scale.module.css";
import presentationStyles from "./calendar-presentation.module.css";
import styles from "./booking-link-dialog.module.css";

const DETAIL: Record<Exclude<LinkPlaceKind, "google_meet">, { label: string; placeholder: string }> = {
  phone: { label: "Phone number", placeholder: "Number guests should expect a call from" },
  in_person: { label: "Where to meet", placeholder: "Address or place" },
};

type BookingLinkDialogProps = {
  busy: boolean;
  error: string;
  canCreate: boolean;
  unavailableMessage: string;
  link: Link | undefined;
  startSharing: boolean;
  onSubmit: (fields: LinkFields) => void;
  onClose: () => void;
  onRestoreFocus: () => void;
  /** The owner's existing links and booking requests, kept one tap away from the form and from a ready link. */
  manage?: ReactNode;
  manageCount?: number;
};

function LinkReady({ link, startSharing, onClose, manage, manageCount }: {
  link: Link;
  startSharing: boolean;
  onClose: () => void;
  manage?: ReactNode;
  manageCount: number;
}) {
  const trayId = useId();
  const manageId = useId();
  const url = linkAddress(link);
  const title = link.event.title;
  const invite = `Book a time for ${title}`;
  const text = `${invite}\n${url}`;
  const addressRef = useRef<HTMLTextAreaElement>(null);
  const [sharing, setSharing] = useState(startSharing);
  const [showManage, setShowManage] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [shareFailed, setShareFailed] = useState(false);
  const targets = [
    { label: "WhatsApp", Icon: WhatsappLogo, href: `https://wa.me/?text=${encodeURIComponent(text)}` },
    { label: "X", Icon: XLogo, href: `https://twitter.com/intent/tweet?${new URLSearchParams({ text: invite, url })}` },
    { label: "LinkedIn", Icon: Linkedin, href: `https://www.linkedin.com/sharing/share-offsite/?${new URLSearchParams({ url })}` },
    { label: "Email", Icon: Mail, href: `mailto:?subject=${encodeURIComponent(invite)}&body=${encodeURIComponent(text)}` },
  ];

  useEffect(() => { addressRef.current?.focus(); }, []);
  useEffect(() => {
    if (copyState !== "copied") return;
    const timer = setTimeout(() => setCopyState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [copyState]);

  async function nativeShare() {
    setShareFailed(false);
    try {
      const delivery = await shareLink(
        { title, text: invite, url, dialogTitle: "Share booking link" },
        () => addressRef.current !== null,
      );
      if (delivery === "copied") setCopyState("copied");
    } catch (failure) {
      if (!isShareCancellationError(failure)) setShareFailed(true);
    }
  }

  return <div className={styles.ready}>
    <DialogHeader className={styles.readyHeader}>
      <span className={styles.success} aria-hidden="true"><Check className="size-5" /></span>
      <DialogTitle>Booking link ready</DialogTitle>
      <DialogDescription>{title} · {linkSummary(link)}</DialogDescription>
    </DialogHeader>
    <textarea rows={2} ref={addressRef} className={styles.address} aria-label="Booking link" readOnly value={url}
      onFocus={event => event.currentTarget.select()} onClick={event => event.currentTarget.select()} />
    <div className={styles.shareActions}>
      <Button type="button" onClick={() => void copyWhenReady(Promise.resolve(url)).then(ok => setCopyState(ok ? "copied" : "failed"))}>
        {copyState === "copied" ? <>Copied <Check aria-hidden="true" /></> : <><Copy aria-hidden="true" />Copy</>}
      </Button>
      <Button type="button" variant="outline" aria-expanded={sharing} aria-controls={sharing ? trayId : undefined} onClick={() => setSharing(open => !open)}>
        <Share2 aria-hidden="true" />Share
      </Button>
    </div>
    <div className="sr-only" role="status">{copyState === "copied" ? "Link copied" : ""}</div>
    {copyState === "failed" && <p className={styles.error} role="alert">Copy is unavailable. Select the link to copy it.</p>}
    {sharing && <div id={trayId} className={styles.tray} role="group" aria-label="Share booking link">
      {targets.map(({ label, Icon, href }) => <a key={label} className={styles.shareApp} href={href}
        target={label === "Email" ? undefined : "_blank"} rel="noopener noreferrer">
        <span className={styles.shareTile} data-app={label}><Icon aria-hidden="true" className="size-5" /></span>{label}
      </a>)}
      {(Capacitor.isNativePlatform() || typeof navigator.share === "function") && <button type="button" className={styles.shareApp} onClick={() => void nativeShare()}>
        <span className={styles.shareTile}><MoreHorizontal aria-hidden="true" className="size-5" /></span>More
      </button>}
    </div>}
    {sharing && shareFailed && <p className={styles.error} role="alert">Choose a share app above or copy the link.</p>}
    <div className={styles.readyFooter}>
      {manage ? (
        <button
          type="button"
          className={styles.manageToggle}
          aria-expanded={showManage}
          aria-controls={showManage ? manageId : undefined}
          onClick={() => setShowManage(open => !open)}
        >
          Manage links{manageCount ? ` (${manageCount})` : ""}
        </button>
      ) : <span />}
      <Button type="button" variant="ghost" onClick={onClose}>Done</Button>
    </div>
    {manage && showManage ? <div id={manageId} className={styles.manageBody}>{manage}</div> : null}
  </div>;
}

function DurationRow({ value, onChange }: { value: LinkDuration; onChange: (minutes: LinkDuration) => void }) {
  const name = useId();
  const rail = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: true, end: false });

  useLayoutEffect(() => {
    const row = rail.current;
    if (!row) return;
    const updateEdges = () => {
      if (!row.clientWidth) return;
      const start = row.scrollLeft <= 1;
      const end = row.scrollLeft + row.clientWidth >= row.scrollWidth - 1;
      setEdges(previous => previous.start === start && previous.end === end ? previous : { start, end });
    };
    // Keep native inertia and snapping on the browser's scroll thread.
    // React only needs to know when an endpoint enters or leaves the rail.
    const ends = typeof IntersectionObserver === "undefined" ? null :
      new IntersectionObserver(updateEdges, { root: row, threshold: [0, .99, 1] });
    if (ends && row.firstElementChild && row.lastElementChild) {
      ends.observe(row.firstElementChild);
      ends.observe(row.lastElementChild);
    } else {
      row.addEventListener("scroll", updateEdges, { passive: true });
    }
    // A keyboard user can focus a duration without choosing it. A late
    // resize must keep that focus visible even if the selection differs.
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      const target = row.querySelector<HTMLInputElement>("input:focus") ?? row.querySelector<HTMLInputElement>("input:checked");
      const choice = target?.parentElement;
      if (choice && choice.offsetLeft < row.scrollLeft) row.scrollLeft = choice.offsetLeft;
      else if (choice && choice.offsetLeft + choice.offsetWidth > row.scrollLeft + row.clientWidth) {
        row.scrollLeft = choice.offsetLeft + choice.offsetWidth - row.clientWidth;
      }
      updateEdges();
    });
    observer?.observe(row);
    return () => {
      observer?.disconnect();
      ends?.disconnect();
      row.removeEventListener("scroll", updateEdges);
    };
  }, []);

  const page = (direction: -1 | 1) => {
    const row = rail.current;
    if (!row) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    row.scrollBy({ left: direction * row.clientWidth, behavior: reduced ? "instant" : "smooth" });
  };
  return <div className={styles.durations} data-no-route-swipe data-swipe-views-horizontal-scroll>
    <button type="button" className={styles.page} aria-label="Shorter durations" disabled={edges.start} onClick={() => page(-1)}><ChevronLeft aria-hidden size={18} /></button>
    <div ref={rail} className={styles.scrolling} data-swipe-views-horizontal-scroll>
      {LINK_DURATIONS.map((minutes, index) => <label key={minutes} className={styles.choice}>
        <input type="radio" name={name} value={minutes} checked={value === minutes} onChange={() => onChange(minutes)}
          onKeyDown={event => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1
              : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
            if (!step) return;
            // WebKit can stop at the end of a scrolled radio group.
            event.preventDefault();
            const choices = rail.current?.querySelectorAll<HTMLInputElement>("input");
            if (!choices?.length) return;
            const next = choices.item((index + step + choices.length) % choices.length);
            next.focus({ preventScroll: true });
            next.click();
          }}
          onFocus={event => event.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })} />
        <span>{durationLabel(minutes)}</span>
      </label>)}
    </div>
    <button type="button" className={styles.page} aria-label="Longer durations" disabled={edges.end} onClick={() => page(1)}><ChevronRight aria-hidden size={18} /></button>
  </div>;
}

export function BookingLinkDialog({
  busy, error, canCreate, unavailableMessage, link, startSharing, onSubmit, onClose, onRestoreFocus, manage, manageCount = 0,
}: BookingLinkDialogProps) {
  const ids = useId();
  const [view, setView] = useState<"create" | "manage">("create");
  const [duration, setDuration] = useState<LinkDuration>(30);
  // Until the owner types a title, it follows the duration.
  const [typed, setTyped] = useState<string | null>(null);
  const [kind, setKind] = useState<LinkPlaceKind>("google_meet");
  const [detail, setDetail] = useState("");
  const [single, setSingle] = useState(false);
  const title = typed ?? defaultLinkTitle(duration);
  const needsDetail = kind !== "google_meet";
  const ready = canCreate && Boolean(title.trim()) && (!needsDetail || Boolean(detail.trim()));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready || busy) return;
    onSubmit({ title: title.trim(), duration_minutes: duration, location_config: { kind, value: needsDetail ? detail.trim() : "" }, ...(single ? { max_uses: 1 as const } : {}) });
  };

  return <Dialog modal open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent className={`${styles.dialog} ${presentationStyles.portal} ${connectTypography.surface}`} data-one-type-scale="16-14-12" data-connect-type-scale="page"
      onCloseAutoFocus={event => { event.preventDefault(); onRestoreFocus(); }}
      onEscapeKeyDown={event => { if (busy) event.preventDefault(); }} onInteractOutside={event => { if (busy) event.preventDefault(); }}>
      {link ? <LinkReady key={link.id} link={link} startSharing={startSharing} onClose={onClose} manage={manage} manageCount={manageCount} /> : <>
      <DialogHeader className={styles.header}>
        <DialogTitle>{view === "manage" ? "Manage booking links" : "New booking link"}</DialogTitle>
        <DialogDescription>{view === "manage" ? "Copy, share, or revoke your existing links." : "Guests pick a time that is free on your calendar."}</DialogDescription>
      </DialogHeader>
      {manage ? <div className={styles.tabs} role="tablist" aria-label="Booking link views">
        <button type="button" role="tab" aria-selected={view === "create"} className={styles.tabBtn} onClick={() => setView("create")}>New link</button>
        <button type="button" role="tab" aria-selected={view === "manage"} className={styles.tabBtn} onClick={() => setView("manage")}>Manage links{manageCount ? ` (${manageCount})` : ""}</button>
      </div> : null}
      {view === "manage" && manage ? <div className={styles.manage}><div className={styles.manageBody}>{manage}</div></div> : (
      <form className={styles.form} onSubmit={submit} aria-busy={busy}>
        <label className={styles.field} htmlFor={`${ids}-title`}><span>Title</span>
          <Input id={`${ids}-title`} autoFocus maxLength={120} value={title} disabled={busy} onChange={event => setTyped(event.target.value)} />
        </label>
        <fieldset className={styles.field} disabled={busy}><legend>Duration</legend>
          <DurationRow value={duration} onChange={setDuration} />
        </fieldset>
        <fieldset className={styles.field} disabled={busy}><legend>Location</legend>
          <div className={styles.choices} data-count={LINK_PLACES.length}>
            {LINK_PLACES.map(place => <label key={place.kind} className={styles.choice}>
              <input type="radio" name={`${ids}-place`} value={place.kind} checked={kind === place.kind} onChange={() => setKind(place.kind)} /><span>{place.label}</span>
            </label>)}
          </div>
        </fieldset>
        <label className={styles.single}>
          <span className={styles.singleCopy}><strong>Single use (one-time link)</strong><small>Expires automatically after one guest books.</small></span>
          <input type="checkbox" role="switch" checked={single} disabled={busy} onChange={event => setSingle(event.target.checked)} />
        </label>
        {needsDetail ? <label className={styles.field} htmlFor={`${ids}-detail`}><span>{DETAIL[kind].label}</span>
          <Input id={`${ids}-detail`} maxLength={500} value={detail} disabled={busy} placeholder={DETAIL[kind].placeholder} onChange={event => setDetail(event.target.value)} />
        </label> : null}
        {!canCreate ? <p className={styles.note} role="status">{unavailableMessage}</p> : null}
        {error ? <p className={styles.error} role="alert">{error}</p> : null}
        <div className={styles.actions}>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button type="submit" size="flow" disabled={busy || !ready}>{busy ? "Creating" : "Create link"}</Button>
        </div>
      </form>
      )}
      </>}
    </DialogContent>
  </Dialog>;
}
