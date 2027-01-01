// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** How many details memory.md holds: its lines without headings and blanks. */
export function countSaved(memory: string): number {
  return memory.split("\n").filter((line) => line.trim() && !/^\s*#{1,6}\s/.test(line)).length;
}
