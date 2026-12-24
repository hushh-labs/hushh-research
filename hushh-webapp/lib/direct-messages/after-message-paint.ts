/** Wait for a committed message to get a paint opportunity before announcing it. */
export function afterMessagePaint(show: () => void, isCurrent: () => boolean): () => void {
  let second: number | null = null;
  let cancelled = false;
  const first = requestAnimationFrame(() => {
    if (cancelled || !isCurrent()) return;
    second = requestAnimationFrame(() => { if (!cancelled && isCurrent()) show(); });
  });
  return () => { cancelled = true; cancelAnimationFrame(first); if (second !== null) cancelAnimationFrame(second); };
}
