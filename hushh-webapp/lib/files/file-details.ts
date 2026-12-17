/** Shown under a file's name: what it is, how big it is, and when it last changed. */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.max(1, Math.round(kb))} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

/** Shared hosting does not record a date, so the date is left out there. */
export function formatFileDetails({
  type,
  size,
  updatedAt,
}: {
  type: string;
  size: number;
  updatedAt?: number;
}): string {
  const parts = [type, formatFileSize(size)];
  if (updatedAt && Number.isFinite(updatedAt) && updatedAt > 0) {
    parts.push(
      new Date(updatedAt).toLocaleDateString(undefined, {
        day: "numeric",
        month: "short",
        year: "numeric",
      }),
    );
  }
  return parts.join(" · ");
}
