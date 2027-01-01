// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

export const oneLine = (text: string, limit: number) => text.replace(/\s+/g, " ").trim().slice(0, limit);

export function excerpt(text: string, wanted: string) {
  const line = oneLine(text, text.length);
  const start = Math.max(0, line.toLowerCase().indexOf(wanted) - 80);
  return line.slice(start, start + 220);
}
