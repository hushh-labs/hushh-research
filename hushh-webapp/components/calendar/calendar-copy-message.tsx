"use client";

import { useState } from "react";
import boardStyles from "./calendar-invitations-board.module.css";
import styles from "./calendar-proposal.module.css";

/**
 * The way out when Mail cannot send the email: the words are still the owner's, so they can be copied
 * and sent by any other means. If the browser will not copy, the text is shown selected so it can be
 * copied by hand. It reads and changes nothing, asks for no access, and touches no calendar.
 */
export function CopyMessage({ text, disabled, label = "Copy message" }: { text: string; disabled?: boolean; label?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "manual">("idle");
  const copy = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("no clipboard");
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch { setState("manual"); }
  };
  return <span className={styles.copy}>
    <button type="button" className={boardStyles.inlineLink} disabled={disabled || !text} onClick={() => void copy()}>{state === "copied" ? "Copied" : label}</button>
    {state === "manual" ? <textarea readOnly rows={4} aria-label="Message to copy" value={text} onFocus={focused => focused.currentTarget.select()} /> : null}
  </span>;
}
