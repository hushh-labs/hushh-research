/** List up to 3 SMS recipients verbatim; summarize larger circles to keep copy bounded. */
export function formatSosRecipientSummary(
  names: readonly string[],
  totalCount = names.length,
): string {
  const cleaned = names.map((name) => name.trim()).filter(Boolean);
  if (!cleaned.length) return "";
  const total = Math.max(cleaned.length, totalCount);
  if (total <= 3 && cleaned.length === total) {
    if (cleaned.length === 1) return cleaned[0]!;
    if (cleaned.length === 2) return `${cleaned[0]} and ${cleaned[1]}`;
    return `${cleaned[0]}, ${cleaned[1]}, and ${cleaned[2]}`;
  }
  const shown = cleaned.slice(0, 3);
  const remaining = total - shown.length;
  if (remaining <= 0) return shown.join(", ");
  if (shown.length === 1) return `${shown[0]} and ${remaining} more`;
  return `${shown.join(", ")}, and ${remaining} more`;
}
