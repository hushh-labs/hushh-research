"use client";

import { useState, type CSSProperties } from "react";
import { PersonAvatar as FaceAvatar } from "@/components/app-ui/person-avatar";
import { useLongPress } from "@hushh/morphy/ui/hooks/use-long-press";
import styles from "./mail-brief.module.css";

type Identity = { label: string; initials: string; hue: number; seed?: string | null; photoUrl?: string | null };

function PersonAvatar({ identity, testId, onOpen }: {
  identity: Identity;
  testId: string;
  onOpen?: (trigger: HTMLButtonElement) => void;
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
          if (onOpen) onOpen(event.currentTarget);
          else setShow(value => !value);
        }}
        onKeyDown={event => {
          if (event.key === "Escape" && show) {
            event.stopPropagation();
            setShow(false);
          }
        }}
      >
        <FaceAvatar
          className={styles.person}
          data-testid={testId}
          style={{ "--mail-avatar-hue": identity.hue } as CSSProperties}
          name={identity.label}
          seed={identity.seed}
          initials={identity.initials}
          photoUrl={identity.photoUrl}
          decorative
        />
      </button>
      {show ? <span className={styles.avatarIdentity} aria-hidden="true">{identity.label}</span> : null}
    </span>
  );
}

export function MailCardAvatars({ sender, receiver, onOpen }: {
  sender: Identity;
  receiver: Identity;
  onOpen?: (trigger: HTMLButtonElement) => void;
}) {
  return (
    <div className={styles.people} data-testid="attention-people">
      <PersonAvatar identity={sender} testId="attention-sender-avatar" onOpen={onOpen} />
      <PersonAvatar identity={receiver} testId="attention-mailbox-avatar" onOpen={onOpen} />
    </div>
  );
}
