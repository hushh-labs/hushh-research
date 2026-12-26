/**
 * Files on a reply: what may be attached, what each one is called on screen, and how the send
 * stays the same send. Pure functions only. The bytes go to the owner's own pod and nowhere else.
 */
import type { MailAttachment } from "./mail-followup-model";
import { fingerprintOf } from "./mail-send-attempts";

/** Mirrors the pod's bounds. The pod enforces them again; these only spare a pointless upload. */
export const MAX_ATTACHMENT_FILE_BYTES = 3 * 1024 * 1024;
export const MAX_ATTACHMENT_TOTAL_BYTES = 3 * 1024 * 1024;
export const MAX_ATTACHMENT_FILES = 10;

/** Gmail refuses these as attachments. */
const BLOCKED = new Set(
  ("ade adp apk appx bat cab chm cmd com cpl dll dmg exe hta ins iso isp jar js jse lib lnk mde msc msi msix msp mst nsh pif ps1 scr sct shb sys vb vbe vbs vxd wsc wsf wsh").split(" "),
);

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
  return `${(size / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}

/** A short plain type label for a row: PDF, Image, Spreadsheet, Document, Text, File. */
export function typeLabel(name: string, mime: string): string {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  if (mime === "application/pdf" || ext === "pdf") return "PDF";
  if (mime.startsWith("image/")) return "Image";
  if (["csv", "xls", "xlsx", "ods", "numbers"].includes(ext) || mime.includes("spreadsheet") || mime === "text/csv") return "Spreadsheet";
  if (["doc", "docx", "odt", "pages", "rtf"].includes(ext) || mime.includes("wordprocessing") || mime === "application/msword") return "Document";
  if (["ppt", "pptx", "key", "odp"].includes(ext) || mime.includes("presentation")) return "Slides";
  if (mime.startsWith("text/") || ext === "txt" || ext === "md") return "Text";
  if (["zip", "gz", "tar", "7z"].includes(ext)) return "Archive";
  return "File";
}

/** The owner can look at these in the browser before sending. */
export function canPreview(mime: string): boolean {
  return mime === "application/pdf" || mime.startsWith("image/") || mime === "text/plain";
}

export type Refusal = { name: string; reason: string };

/**
 * Which of the chosen files can be attached next to what is already on the email. Files are taken
 * in the order chosen; each one that does not fit is named with the reason, never skipped silently.
 */
export function admit(
  held: ReadonlyArray<Pick<MailAttachment, "name" | "size">>,
  chosen: readonly File[],
): { accepted: File[]; refused: Refusal[] } {
  const accepted: File[] = [];
  const refused: Refusal[] = [];
  let count = held.length;
  let total = held.reduce((sum, item) => sum + item.size, 0);
  for (const file of chosen) {
    const ext = file.name.includes(".") ? file.name.split(".").slice(1).map((part) => part.toLowerCase()) : [];
    let reason = "";
    if (ext.some((part) => BLOCKED.has(part))) reason = "Gmail does not accept this type of file.";
    else if (file.size === 0) reason = "This file is empty.";
    else if (file.size > MAX_ATTACHMENT_FILE_BYTES) reason = `This file is larger than ${formatBytes(MAX_ATTACHMENT_FILE_BYTES)}.`;
    else if (count >= MAX_ATTACHMENT_FILES) reason = `An email can carry up to ${MAX_ATTACHMENT_FILES} files.`;
    else if (total + file.size > MAX_ATTACHMENT_TOTAL_BYTES) reason = `Files on one email can total up to ${formatBytes(MAX_ATTACHMENT_TOTAL_BYTES)}.`;
    if (reason) {
      refused.push({ name: file.name, reason });
      continue;
    }
    accepted.push(file);
    count += 1;
    total += file.size;
  }
  return { accepted, refused };
}

/**
 * The files the owner chose in this tab, by the id the pod gave each one. The pod holds a file in
 * memory only, so a restart of the pod loses it; with the file still here, the send puts it back
 * once (same bytes, checked by digest) instead of asking the owner to choose it again. It lives in
 * this tab's memory alone, is let go with the file's removal, and is bounded.
 */
const CHOSEN_MAX = 24;
const chosen = new Map<string, File>();
export const chosenFiles = {
  keep(id: string, file: File): void {
    chosen.delete(id);
    chosen.set(id, file);
    while (chosen.size > CHOSEN_MAX) chosen.delete(chosen.keys().next().value as string);
  },
  find: (id: string): File | undefined => chosen.get(id),
  forget(ids: Iterable<string>): void {
    for (const id of ids) chosen.delete(id);
  },
};

/** The base64 of a file's bytes, with no `data:` prefix. */
export function fileToBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("This file could not be read."));
    reader.onload = () => {
      const text = String(reader.result ?? "");
      resolve(text.slice(text.indexOf(",") + 1));
    };
    reader.readAsDataURL(file);
  });
}

/**
 * What a send is remembered by. The words alone are not the send: the same words with other files
 * is another email, so the files' digests are part of it (never the files or their names).
 */
export function attemptWords(body: string, attachments: ReadonlyArray<Pick<MailAttachment, "sha256">> | undefined): string {
  if (!attachments?.length) return body;
  return `${body.trim()}\u0001${fingerprintOf(...attachments.map((item) => item.sha256).sort())}`;
}

/** What the sent email must carry for it to be this one: the name and size of each file. */
export function sentFiles(attachments: ReadonlyArray<Pick<MailAttachment, "name" | "size">> | undefined) {
  return (attachments ?? []).map(({ name, size }) => ({ name, size }));
}

/** Stable across restaging. Mirrors the pod's ordered, owner-scoped review terms. */
export async function mailReviewHash(input: {
  owner: string;
  box: { account: string; connection: string; address: string };
  source: string;
  replyAll?: boolean;
  handOver?: boolean;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  htmlBody?: string;
  attachments?: readonly MailAttachment[];
}): Promise<string> {
  const addresses = (values: string[] = []) => values.map((value) => value.trim().toLowerCase());
  const terms = [
    input.owner, input.box.account, input.box.connection, input.box.address.toLowerCase(),
    input.source, !!input.replyAll, !!input.handOver, addresses(input.to), addresses(input.cc), addresses(input.bcc),
    input.subject, input.body, input.htmlBody ?? "",
    (input.attachments ?? []).map((file) => [file.name, file.mime, file.size, file.sha256]),
  ];
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(terms)));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Who an email goes to. A reply has one person, exactly as the email names them; a new email can have several. */
export const recipientsOf = (draft: { to: string; delegate?: boolean }) =>
  draft.delegate ? draft.to.split(",").map((address) => address.trim()).filter(Boolean) : [draft.to];

export function replyReviewHash(
  owner: string, box: import("./mail-followup-model").FollowupMailbox,
  source: string, draft: NonNullable<import("./mail-followup-model").MailFollowup["draft"]>,
) {
  return mailReviewHash({
    ...draft, owner, box, to: recipientsOf(draft), source: draft.delegate ? draft.saved?.source ?? "" : source,
  });
}
