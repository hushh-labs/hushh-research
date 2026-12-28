"use client";

import dynamic from "next/dynamic";
import { useState } from "react";

import type { FilesMediaPreviewTarget, MediaPreviewKind } from "@/components/files/files-media-preview-sheet";
import { Paperclip } from "@/components/icons";
import { formatBytes } from "@/lib/mail/mail-attachments";
import type { MailFile } from "@/lib/mail/mail-forward";
import styles from "./mail-thread.module.css";

const FilesMediaPreviewSheet = dynamic(() => import("@/components/files/files-media-preview-sheet").then((sheet) => sheet.FilesMediaPreviewSheet), { ssr: false });

/**
 * What can be shown without running anything a sender wrote: pictures, PDFs drawn on a canvas, and
 * text as text. Never HTML or SVG. The type given to the browser is the one named here, not the sender's.
 */
const SHOWN = new Map<string, readonly [MediaPreviewKind, string]>([
  ["pdf", ["pdf", "application/pdf"]], ["txt", ["code", "text/plain"]], ["png", ["image", "image/png"]], ["jpg", ["image", "image/jpeg"]],
  ["jpeg", ["image", "image/jpeg"]], ["gif", ["image", "image/gif"]], ["webp", ["image", "image/webp"]],
]);
export function previewOf({ name, type }: MailFile) {
  const ending = name.includes(".") ? name.split(".").at(-1)!.toLowerCase() : "";
  const mime = type?.split(";")[0]!.trim().toLowerCase();
  // A name that ends in something else, such as .html, is not shown whatever type it claims.
  return SHOWN.get(ending) ?? (ending ? null : [...SHOWN.values()].find(([, known]) => known === mime) ?? null);
}

/** The files of one email, each with what can be done with it. */
export function MailThreadFiles({ files, busy, read, onDownload }: {
  files: readonly MailFile[];
  busy: boolean;
  /** The file's bytes, or null when they did not come. */
  read: (file: MailFile) => Promise<Uint8Array | null>;
  onDownload: (file: MailFile) => void;
}) {
  const [shown, setShown] = useState<{ file: MailFile; target: FilesMediaPreviewTarget<{ name: string; mimeType: string }> } | null>(null);
  if (!files.length) return null;
  async function preview(file: MailFile, [kind, mimeType]: readonly [MediaPreviewKind, string]) {
    const bytes = await read(file);
    if (bytes) setShown({ file, target: { entry: { name: file.name, mimeType }, kind, bytes } });
  }
  return (
    <>
      <ul className={styles.files} aria-label="Files">
        {files.map((file, at) => {
          const how = previewOf(file);
          return (
            <li key={file.index ?? at} className={styles.file}>
              <Paperclip size={16} aria-hidden="true" />
              <span className={styles.fileName}>{file.name}{file.size !== null ? <span className={styles.quiet}> {formatBytes(file.size)}</span> : null}</span>
              {how ? <button type="button" className={styles.link} disabled={busy} aria-label={`Preview ${file.name}`} onClick={() => void preview(file, how)}>Preview</button> : null}
              <button type="button" className={styles.link} disabled={busy} aria-label={`Download ${file.name}`} onClick={() => onDownload(file)}>Download</button>
            </li>
          );
        })}
      </ul>
      {shown ? <FilesMediaPreviewSheet target={shown.target} onClose={() => setShown(null)} onDownload={() => onDownload(shown.file)} /> : null}
    </>
  );
}
