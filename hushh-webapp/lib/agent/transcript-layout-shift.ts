// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

/** Where a scroller stood at one scroll event. */
export type ScrollSample = { scrollTop: number; maxScrollTop: number };

/**
 * Whether a scroll event moved because rows above changed height, not because the
 * reader turned round. Loading earlier messages, or a row taking its real height,
 * pushes scrollTop down while the finger is still pulling up; read as a gesture,
 * that hides the header and the bottom bar for a frame and then brings them back.
 *
 * Growth above keeps the distance to the end, growth below keeps scrollTop. When the
 * two readings point in opposite directions the event says nothing about the reader.
 */
export function isTranscriptLayoutShift(previous: ScrollSample | null, next: ScrollSample): boolean {
  if (!previous) return false;
  const moved = next.scrollTop - previous.scrollTop;
  const grew = next.maxScrollTop - previous.maxScrollTop;
  if (Math.abs(grew) < 1 || Math.abs(moved) < 1) return false;
  const towardEnd = moved - grew;
  // Same distance to the end: a layout change, unless the reader is following the end itself.
  if (Math.abs(towardEnd) < 1) return next.maxScrollTop - next.scrollTop > 2;
  return moved > 0 !== towardEnd > 0;
}
