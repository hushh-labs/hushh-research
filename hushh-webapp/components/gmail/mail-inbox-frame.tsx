"use client";

import { useState, type ReactNode, type Ref } from "react";

import { CheckCircle2, PencilLine, RefreshCw, Search } from "@/components/icons";
import { mailList, mailSection, placeLabel, type MailPlace } from "@/lib/mail/mail-inbox-sections";
import { openExternalUrl } from "@/lib/utils/browser-navigation";
import { gmailUrl, MailComposeButton } from "./mail-compose-button";
import { MailLine } from "./mail-hero";
import { openGmailInbox } from "./mail-inbox-gmail";
import { MailMessageListSkeleton } from "./mail-message-list";
import { MailControl, MailControls, MailTabs } from "./mail-sections";
import styles from "./mail-inbox.module.css";
import search from "./mail-search.module.css";

const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

/** The line above a list: what Gmail counted as unread, or which other list is open, and when that was read. */
export function MailInboxBanner({ place = "inbox", label, heading, unread = null, checkedAt = null, checking = false, onCheck }: {
  /** The list on screen, or null for the results of a search. */
  place?: MailPlace | null;
  /** The name of the owner's label that is open. */
  label?: string | null;
  heading?: Ref<HTMLHeadingElement>;
  /** Null when Gmail or an older agent gave no number. */
  unread?: number | null;
  checkedAt?: number | null;
  checking?: boolean;
  onCheck?: () => void;
}) {
  return (
    <MailLine variant="inbox" chip={checkedAt ? <p>Checked {clock(checkedAt)}</p> : null} action={
      <button type="button" disabled={checking || !onCheck} onClick={onCheck}>
        Check for new mail <RefreshCw aria-hidden="true" className={`size-4 ${checking ? "motion-safe:animate-spin" : ""}`} />
      </button>
    }>
      <h2 ref={heading} tabIndex={-1} title={(place === "label" && label) || undefined} className="line-clamp-1 break-all outline-none">{place !== "inbox" ? place ? (place === "label" && label) || placeLabel(place) : "Search results" : unread === null ? "Your inbox" : unread ? `${unread.toLocaleString()} unread in your inbox` : "Nothing unread in your inbox"}</h2>
    </MailLine>
  );
}

/** Mail's tabs around something that is not a list yet: a first load, or a mailbox to connect. */
export function MailFrame({ place, onPlace, children }: {
  place: MailPlace;
  onPlace: (place: MailPlace) => void;
  children?: ReactNode;
}) {
  return (
    <>
      <MailTabs value={place} onChange={onPlace} />
      {mailList(place) ? <section aria-label={placeLabel(place)} className={styles.place}>{children}</section> : null}
    </>
  );
}

export function MailInboxLoading({ place, onPlace }: { place: MailPlace; onPlace: (place: MailPlace) => void }) {
  const list = mailList(place);
  return (
    <MailFrame place={place} onPlace={onPlace}>
      <MailInboxBanner place={place} />
      <MailControls value={list} onChange={onPlace} compose={<button type="button" disabled className={styles.compose}><PencilLine aria-hidden="true" className="size-4" /><span>Compose</span></button>}
        tools={<MailControl label="Select" icon={CheckCircle2} disabled />}>
        <div className={search.field} aria-hidden="true" />
      </MailControls>
      {list === "sent" || list === "drafts" || list === "label" ? <div className={styles.bar} /> : null}
      <div className={styles.card}><MailMessageListSkeleton message={`Loading ${placeLabel(place)}`} /></div>
    </MailFrame>
  );
}

/** Without a mailbox on the private agent, every list opens in Gmail. The other places are still kept here. */
export function MailInboxInGmail({ address, place, onPlace, onCompose }: {
  address: string | null;
  place: MailPlace;
  onPlace: (place: MailPlace) => void;
  onCompose?: () => void;
}) {
  const [query, setQuery] = useState("");
  const gmail = gmailUrl(address);
  const list = mailList(place);
  return (
    <MailFrame place={place} onPlace={onPlace}>
      <MailLine variant="inbox"><h2>{list === "inbox" ? "Your inbox" : placeLabel(place)}</h2></MailLine>
      <MailControls value={list} onChange={onPlace}
        compose={<MailComposeButton boxes={[]} address={address} onCompose={onCompose} className={styles.compose} />}>
        <form role="search" className={search.field} onSubmit={(event) => {
          event.preventDefault();
          if (gmail && query.trim()) openExternalUrl(`${gmail}#search/${encodeURIComponent(query.trim())}`);
        }}>
          <Search aria-hidden="true" />
          <input type="search" enterKeyHint="search" autoComplete="off" aria-label="Search in Gmail" placeholder="Search in Gmail" maxLength={512}
            disabled={!gmail} value={query} onChange={(event) => setQuery(event.target.value)} />
        </form>
      </MailControls>
      {list ? (
        <div className={`${styles.card} ${styles.empty}`}>
          <p>{list === "inbox" ? "Your inbox opens in Gmail." : `${placeLabel(list)} opens in Gmail.`}</p>
          <button type="button" className={styles.link} disabled={!address} onClick={() => openGmailInbox(address, mailSection(list)!.gmail)}>Open Gmail</button>
        </div>
      ) : null}
    </MailFrame>
  );
}
