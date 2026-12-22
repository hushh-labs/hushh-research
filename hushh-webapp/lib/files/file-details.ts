/** Shown under a file's name: what it is, how big it is, and when it last changed. */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  if (bytes < 1_000) return `${Math.round(bytes)} B`;
  const kb = bytes / 1_000;
  if (kb < 1_000) return `${Math.max(1, Math.round(kb))} KB`;
  const mb = kb / 1_000;
  if (mb < 1_000) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1_000).toFixed(2)} GB`;
}

export function formatFileDate(updatedAt?: number): string | null {
  if (!updatedAt || !Number.isFinite(updatedAt) || updatedAt <= 0) return null;
  return new Date(updatedAt).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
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
  const dateLabel = formatFileDate(updatedAt);
  if (dateLabel) {
    parts.push(dateLabel);
  }
  return parts.join(" · ");
}
