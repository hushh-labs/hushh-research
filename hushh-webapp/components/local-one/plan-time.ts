// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** A task's day, with its time when it has one. */
export function planTime(at: string) {
  const timed = at.includes("T");
  return new Date(timed ? at : `${at}T12:00`).toLocaleString(undefined, {
    dateStyle: "medium",
    ...(timed && { timeStyle: "short" }),
  });
}
