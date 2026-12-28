"use client";

import { useEffect, useRef, useState, type DragEvent, type ReactNode, type RefObject } from "react";

import { Archive, FileDoc, FilePdf, FileSlides, FileText, ImageIcon, Paperclip, Table, X } from "@/components/icons";
import {
  MAX_ATTACHMENT_FILES,
  MAX_ATTACHMENT_TOTAL_BYTES,
  admit,
  canPreview,
  chosenFiles,
  formatBytes,
  typeLabel,
} from "@/lib/mail/mail-attachments";
import type { MailAttachment } from "@/lib/mail/mail-followup-model";
import styles from "./mail-draft-attachments.module.css";

type Pending = { key: string; name: string; mime: string; size: number; controller: AbortController };
type Problem = { key: string; name: string; reason: string };

/** The kinds a glance should tell apart. The rest look like the page of text they mostly are. */
const ICONS: Record<string, typeof FileText> = { PDF: FilePdf, Document: FileDoc, Slides: FileSlides, Image: ImageIcon, Spreadsheet: Table, Archive };

/** A picture still on this device shows itself. Any other file shows its kind. */
function FileFace({ name, mime, file }: { name: string; mime: string; file?: File }) {
  const [url, setUrl] = useState("");
  const picture = mime.startsWith("image/") ? file : undefined;
  useEffect(() => {
    if (!picture) return;
    const made = URL.createObjectURL(picture);
    setUrl(made);
    return () => { URL.revokeObjectURL(made); setUrl(""); };
  }, [picture]);
  const Icon = ICONS[typeLabel(name, mime)] ?? FileText;
  return (
    <span className={styles.icon} aria-hidden="true">
      {/* A type this browser cannot draw goes back to its icon. */}
      {/* eslint-disable-next-line @next/next/no-img-element -- a file on this device, never fetched */}
      {url ? <img src={url} alt="" onError={() => setUrl("")} /> : <Icon size={18} />}
    </span>
  );
}

let counter = 0;
const nextKey = () => `a${(counter += 1)}`;

/**
 * Files on an email. Choosing, dropping or picking a file hands it to the owner's own pod, which
 * holds it until the email is sent; this shows each one as a compact row (name, type, size, state)
 * with Preview where the browser can show it, and Remove. A file that cannot be attached says why
 * and is never skipped silently. The files themselves are never kept here after the page closes.
 */
export function MailDraftAttachments({
  attachments,
  disabled,
  addDisabled,
  notice,
  upload,
  discard,
  onAdd,
  onRemove,
  onBusyChange,
  tools,
  picker,
  children,
}: {
  attachments: MailAttachment[];
  /** Nothing can change now (saving or sending). */
  disabled?: boolean;
  /** Files cannot be added here, but those already on the email can still be removed. */
  addDisabled?: boolean;
  /** Shown beside the paperclip, for example why files cannot be added now. */
  notice?: string;
  upload: (file: File, signal: AbortSignal) => Promise<MailAttachment>;
  discard: (ids: string[]) => void;
  onAdd: (attachment: MailAttachment) => void;
  onRemove: (id: string) => void;
  onBusyChange?: (busy: boolean) => void;
  /** Shown before Attach, on the same line. */
  tools?: ReactNode;
  /** Lets another button open the file picker. */
  picker?: RefObject<HTMLInputElement | null>;
  /** The message area. Files dropped anywhere on it are attached. */
  children?: ReactNode;
}) {
  const ownInput = useRef<HTMLInputElement>(null);
  const input = picker ?? ownInput;
  // The chosen files, by the id the pod gave them, so Preview can open what is on this device.
  const [local, setLocal] = useState<ReadonlyMap<string, File>>(() => new Map());
  const live = useRef(true);
  const [pending, setPending] = useState<Pending[]>([]);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [dragging, setDragging] = useState(false);
  // Kept in step with `pending` by hand: uploads finish between renders.
  const pendingRef = useRef<Pending[]>([]);

  useEffect(() => {
    live.current = true;
    const waiting = pendingRef;
    return () => {
      live.current = false;
      for (const item of waiting.current) item.controller.abort();
    };
  }, []);
  useEffect(() => onBusyChange?.(pending.length > 0), [pending.length, onBusyChange]);

  function add(chosen: File[]) {
    if (disabled || addDisabled || !chosen.length) return;
    const counted = [...attachments, ...pendingRef.current.map(({ name, size }) => ({ name, size }))];
    const { accepted, refused } = admit(counted, chosen);
    if (refused.length) setProblems((rows) => [...rows, ...refused.map((item) => ({ key: nextKey(), ...item }))].slice(-3));
    for (const file of accepted) {
      const item: Pending = { key: nextKey(), name: file.name, mime: file.type, size: file.size, controller: new AbortController() };
      pendingRef.current = [...pendingRef.current, item];
      setPending(pendingRef.current);
      upload(file, item.controller.signal)
        .then((held) => {
          if (!live.current || item.controller.signal.aborted) {
            discard([held.id]);
            return;
          }
          setLocal((current) => new Map(current).set(held.id, file));
          chosenFiles.keep(held.id, file);
          onAdd(held);
        })
        .catch((error: unknown) => {
          if (item.controller.signal.aborted || !live.current) return;
          const reason = error instanceof Error && error.message ? error.message : "This file could not be attached. Try again.";
          setProblems((rows) => [...rows, { key: nextKey(), name: file.name, reason }].slice(-3));
        })
        .finally(() => {
          pendingRef.current = pendingRef.current.filter((row) => row.key !== item.key);
          if (live.current) setPending(pendingRef.current);
        });
    }
  }

  function remove(id: string) {
    setLocal((current) => {
      const next = new Map(current);
      next.delete(id);
      return next;
    });
    chosenFiles.forget([id]);
    onRemove(id);
    discard([id]);
  }

  function preview(id: string) {
    const file = local.get(id);
    if (!file) return;
    const url = URL.createObjectURL(file);
    window.open(url, "_blank", "noopener,noreferrer");
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  function drop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    add(Array.from(event.dataTransfer?.files ?? []));
  }
  const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");
  const full = attachments.length + pending.length >= MAX_ATTACHMENT_FILES;

  return (
    <div
      className={styles.zone}
      data-dragging={dragging ? "true" : undefined}
      data-testid="draft-attachments"
      onDragEnter={(event) => {
        if (disabled || addDisabled || !hasFiles(event)) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragOver={(event) => {
        if (disabled || addDisabled || !hasFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={drop}
    >
      {children}
      {dragging && <p className={styles.drop} aria-hidden="true">Drop files to attach</p>}
      {(attachments.length > 0 || pending.length > 0) && (
        <ul className={styles.list} aria-label="Attachments">
          {attachments.map((file) => (
            <li key={file.id} className={styles.row} data-testid="attachment-row">
              <FileFace name={file.name} mime={file.mime} file={local.get(file.id) ?? chosenFiles.find(file.id)} />
              <span className={styles.text}>
                <span className={styles.name}>{file.name}</span>
                <span className={styles.meta}>{typeLabel(file.name, file.mime)} · {formatBytes(file.size)}</span>
              </span>
              {canPreview(file.mime) && local.has(file.id) && (
                <button type="button" className={styles.action} onClick={() => preview(file.id)} aria-label={`Preview ${file.name}`}>
                  Preview
                </button>
              )}
              <button
                type="button"
                className={styles.remove}
                disabled={disabled}
                onClick={() => remove(file.id)}
                aria-label={`Remove ${file.name}`}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </li>
          ))}
          {pending.map((file) => (
            <li key={file.key} className={styles.row} data-testid="attachment-pending">
              <FileFace name={file.name} mime={file.mime} />
              <span className={styles.text}>
                <span className={styles.name}>{file.name}</span>
                <span className={styles.meta} role="status">Attaching… {formatBytes(file.size)}</span>
                <span className={styles.progress} role="progressbar" aria-label={`Attaching ${file.name}`} />
              </span>
              <button
                type="button"
                className={styles.remove}
                onClick={() => file.controller.abort()}
                aria-label={`Cancel ${file.name}`}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {problems.map((problem) => (
        <p key={problem.key} className={styles.problem} role="alert">
          <span><strong>{problem.name}</strong> was not attached. {problem.reason}</span>
          <button
            type="button"
            className={styles.dismiss}
            aria-label="Dismiss"
            onClick={() => setProblems((rows) => rows.filter((row) => row.key !== problem.key))}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </p>
      ))}
      <div className={styles.bar}>
        {tools}
        <button
          type="button"
          className={styles.attach}
          disabled={disabled || addDisabled || full}
          aria-label="Attach files"
          onClick={() => input.current?.click()}
        >
          <Paperclip size={18} aria-hidden="true" />
          <span>Attach</span>
        </button>
        <span className={styles.hint}>{notice || (tools || attachments.length || pending.length ? "" : `Up to ${formatBytes(MAX_ATTACHMENT_TOTAL_BYTES)} in all`)}</span>
        <input
          ref={input}
          type="file"
          multiple
          hidden
          data-testid="attach-input"
          onChange={(event) => {
            add(Array.from(event.target.files ?? []));
            event.target.value = "";
          }}
        />
      </div>
    </div>
  );
}
