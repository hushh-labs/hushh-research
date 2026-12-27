"use client";

import { useState, type CSSProperties } from "react";
import { PersonAvatar as FaceAvatar } from "@/components/app-ui/person-avatar";
import { useLongPress } from "@hushh/morphy/ui/hooks/use-long-press";
import styles from "./mail-brief.module.css";

type Identity = { label: string; initials: string; hue: number; photoUrl?: string | null };

function Face({ identity, testId, className = "" }: { identity: Identity; testId?: string; className?: string }) {
  return (
    <FaceAvatar
      className={`${styles.person} ${className}`}
      data-testid={testId}
      style={{ "--mail-avatar-hue": identity.hue } as CSSProperties}
      name={identity.label}
      initials={identity.initials}
      photoUrl={identity.photoUrl}
      fallback="initials"
      fallbackClassName="bg-transparent text-inherit"
      decorative
    />
  );
}

/** Who a row is about, at its start. The name is written beside it, so this is only a picture. */
export function MailRowFace({ identity }: { identity: Identity }) {
  return <Face identity={identity} testId="attention-sender-avatar" className={styles.rowFace} />;
}
/** The same picture, small enough to stand beside an address. */
export function MailSmallFace({ identity }: { identity: Identity }) {
  return <Face identity={identity} className={styles.smallFace} />;
}

function PersonAvatar({ identity, testId }: {
  identity: Identity;
  testId: string;
}) {
  const [show, setShow] = useState(false);
  const press = useLongPress(false, true, 500);
  return (
    <span className={styles.avatarSlot}>
      <button
        type="button"
        className={styles.avatarControl}
        aria-label={identity.label}
        onPointerEnter={event => { if (event.pointerType === "mouse") setShow(true); }}
        onPointerLeave={event => { press.cancel(); if (event.pointerType === "mouse") setShow(false); }}
        onFocus={event => { if (event.currentTarget.matches(":focus-visible")) setShow(true); }}
        onBlur={() => setShow(false)}
        onPointerDown={event => { setShow(false); press.start(event, () => setShow(true)); }}
        onPointerMove={press.move}
        onPointerUp={press.cancel}
        onPointerCancel={press.cancel}
        onContextMenu={event => event.preventDefault()}
        onClick={event => {
          press.consumeClick(event);
          if (event.defaultPrevented) return;
          setShow(value => !value);
        }}
        onKeyDown={event => {
          if (event.key === "Escape" && show) {
            event.stopPropagation();
            setShow(false);
          }
        }}
      >
        <Face identity={identity} testId={testId} />
      </button>
      {show ? <span className={styles.avatarIdentity} aria-hidden="true">{identity.label}</span> : null}
    </span>
  );
}

/** The sender and the mailbox it came to, in the details of a card. */
export function MailCardAvatars({ sender, receiver }: { sender: Identity; receiver: Identity }) {
  return (
    <div className={styles.people} data-testid="attention-people">
      <PersonAvatar identity={sender} testId="attention-sender-avatar" />
      <PersonAvatar identity={receiver} testId="attention-mailbox-avatar" />
    </div>
  );
}
