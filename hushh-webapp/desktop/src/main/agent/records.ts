// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type {
  LocalCard,
  LocalChatMessage,
  LocalChatSummary,
  LocalFile,
  LocalFileName,
  LocalSchedule,
  LocalTask,
} from "../../../../lib/desktop/agent";
import { LOCAL_FILE_NAMES } from "../../../../lib/desktop/agent";
import type { Change, OpenVault } from "../vault/store";

/** What a button on a card does. It is prepared with the card, so pressing it asks no model. */
export interface Offer {
  /** Skipped when this entry changed since the card was made. */
  expects?: { id: string; version: number };
  changes: Change[];
  /** Replaces words in a file as it is by then, so other changes to it stay. */
  edit?: { name: LocalFileName; from: string; to: string };
  /** Takes the place of the card. */
  then: LocalCard;
}

/** A message as the vault keeps it. The page never gets the offers and steps. */
export type StoredMessage = LocalChatMessage & {
  offers: Record<string, Offer>;
  /** Tool calls and results as the model saw them, so later turns know what was really done. */
  steps?: Record<string, unknown>[];
  /** Sent by a schedule, not typed just now. */
  scheduled?: boolean;
};

/** `reviewedAt` is the `updatedAt` that the memory review has seen. */
export type StoredChat = LocalChatSummary & { reviewedAt?: string };
/** What was typed but not sent. It goes with its chat. */
export interface Draft {
  chatId: string | null;
  text: string;
  savedAt: string;
}

export type Task = LocalTask & { version: number; reminded?: boolean };
export type Schedule = LocalSchedule & { version: number };

export const fileId = (name: LocalFileName) => `file:${name}`;

export async function readFile(vault: OpenVault, name: LocalFileName): Promise<LocalFile> {
  return (await vault.get<LocalFile>(fileId(name))) ?? { name, text: "", version: 0 };
}

export const readFiles = (vault: OpenVault) =>
  Promise.all(LOCAL_FILE_NAMES.map((name) => readFile(vault, name)));

/** The words worth looking for: the longer ones, unless there are none. */
export function wordsOf(text: string, shortest = 4) {
  const all = [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean))];
  const long = all.filter((word) => word.length >= shortest);
  return long.length ? long : all;
}

/** The lines that share words with `question`, best first. A word that few lines have counts for more. */
export function rank(lines: string[], question: string) {
  const lower = lines.map((line) => line.toLowerCase());
  const scores = lines.map(() => 0);
  for (const word of wordsOf(question, 3)) {
    // The start of a word is enough: "allergies" also finds "allergic".
    const stem = word.slice(0, Math.max(4, Math.ceil(word.length * 0.6)));
    const having = lower.flatMap((line, index) => (line.includes(stem) ? [index] : []));
    for (const index of having) scores[index] += 1 / having.length;
  }
  return lines
    .map((line, index) => ({ line, index, score: scores[index] }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || b.index - a.index);
}

/** The change that gives a file new text, on top of the version it had. */
export function fileChange(file: LocalFile, text: string): Change {
  const value: LocalFile = { ...file, text, version: file.version + 1 };
  return { id: fileId(file.name), kind: "file", value };
}

export const taskChange = (task: Task): Change => ({ id: task.id, kind: "task", value: task });

export const scheduleChange = (schedule: Schedule): Change => ({
  id: schedule.id,
  kind: "schedule",
  value: schedule,
});

/** Kept apart from its message, because a chat is read whole each time. */
export const pictureChange = (id: string, chatId: string, data: string): Change => ({
  id,
  kind: "picture",
  parent: chatId,
  value: data,
});

export const picturesOf = ({ attachments = [] }: LocalChatMessage) =>
  attachments.flatMap(({ pictureId }) => pictureId ?? []);

export function messageChange(message: StoredMessage): Change {
  return { id: message.id, kind: "message", parent: message.chatId, value: message };
}
