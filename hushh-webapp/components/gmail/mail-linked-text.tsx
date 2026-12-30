"use client";

import { Fragment, useMemo, type ReactNode } from "react";

import { emailTextParts, type EmailTextPart } from "@/lib/mail/email-links";
import styles from "./mail-brief.module.css";

/** A readable label may wrap after a slash, never letter by letter. */
function Label({ text }: { text: string }) {
  const pieces = text.split("/");
  return (
    <>
      {pieces.map((piece, index) => (
        <Fragment key={index}>
          {piece}
          {index < pieces.length - 1 ? (
            <>
              /<wbr />
            </>
          ) : null}
        </Fragment>
      ))}
    </>
  );
}

const WORD = /[\p{L}\p{N}]/u;

function Piece({ part, text }: { part: EmailTextPart; text: string }) {
  if (part.kind === "text") return <>{part.text}</>;
  // A link the sender ran straight into a word still reads as its own word.
  const before = WORD.test(text[part.start - 1] ?? "") ? " " : "";
  const after = WORD.test(text[part.end] ?? "") ? " " : "";
  return (
    <>
      {before}
      <a
        className={styles.mailLink}
        href={part.href}
        target="_blank"
        rel="noopener noreferrer"
        title={part.host ? part.href : undefined}
      >
        <Label text={part.label} />
      </a>
      {after}
    </>
  );
}

/**
 * An email's text with each link shown as a short blue link that opens the full address. A range
 * can be marked (the words a card quotes) without splitting a link in two.
 */
export function MailLinkedText({
  text,
  mark,
  renderMark,
}: {
  text: string;
  mark?: { start: number; end: number } | null;
  renderMark?: (children: ReactNode) => ReactNode;
}) {
  const groups = useMemo(() => {
    const parts = emailTextParts(text);
    const out: Array<{ inside: boolean; parts: EmailTextPart[] }> = [];
    const add = (part: EmailTextPart, inside: boolean) => {
      const last = out[out.length - 1];
      if (last && last.inside === inside) last.parts.push(part);
      else out.push({ inside, parts: [part] });
    };
    for (const part of parts) {
      if (!mark || part.end <= mark.start || part.start >= mark.end) {
        add(part, false);
      } else if (part.kind === "link") {
        add(part, true);
      } else {
        const from = Math.max(part.start, mark.start);
        const to = Math.min(part.end, mark.end);
        const slice = (start: number, end: number): EmailTextPart => ({
          kind: "text",
          text: part.text.slice(start - part.start, end - part.start),
          start,
          end,
        });
        if (from > part.start) add(slice(part.start, from), false);
        add(slice(from, to), true);
        if (to < part.end) add(slice(to, part.end), false);
      }
    }
    return out;
  }, [text, mark]);

  return (
    <>
      {groups.map((group) => {
        const content = group.parts.map((part) => <Piece key={part.start} part={part} text={text} />);
        const key = group.parts[0]?.start ?? 0;
        if (!group.inside) return <Fragment key={key}>{content}</Fragment>;
        return <Fragment key={key}>{renderMark ? renderMark(content) : <mark>{content}</mark>}</Fragment>;
      })}
    </>
  );
}
