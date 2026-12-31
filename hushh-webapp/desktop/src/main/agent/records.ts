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
};

/** `reviewedAt` is the `updatedAt` that the memory review has seen. */
export type StoredChat = LocalChatSummary & { reviewedAt?: string };
export type Task = LocalTask & { version: number; reminded?: boolean };
export type Schedule = LocalSchedule & { version: number };

export const fileId = (name: LocalFileName) => `file:${name}`;

export async function readFile(vault: OpenVault, name: LocalFileName): Promise<LocalFile> {
  return (await vault.get<LocalFile>(fileId(name))) ?? { name, text: "", version: 0 };
}

export const readFiles = (vault: OpenVault) =>
  Promise.all(LOCAL_FILE_NAMES.map((name) => readFile(vault, name)));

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
