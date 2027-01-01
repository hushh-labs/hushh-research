// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { NextAction } from "../agent/follow-up-suggestions";
import type { LocalEngineTiming } from "./local-inference-engine";
import type { WebSearchChoice, WebSearchRecord, WebSearchService } from "./web-search";

/** One Morphy-One A2UI v1.0 message, for applyA2uiMessage in lib/a2ui/surface-store.ts. */
export type LocalSurfaceMessage = Record<string, unknown>;

export type LocalReplyStatus = "running" | "done" | "stopped" | "interrupted" | "failed";

export interface LocalChatSummary {
  id: string;
  title: string;
  updatedAt: string;
}

/** A file added to a question, as text, or a picture. The page reads it, so the file itself is never kept. */
export interface LocalAttachment {
  name: string;
  text: string;
  /** Only the first part fit. */
  cut?: boolean;
  /** A picture as a data address, on its way into the vault. */
  picture?: string;
  /** A picture in the vault, for readPicture. */
  pictureId?: string;
}

export const LOCAL_PICTURES_MAX = 4;
/** One picture as a data address. The page makes larger ones smaller. */
export const LOCAL_PICTURE_CHARS = 3_000_000;

/** Everything attached to one question, in characters. Leaves the model room for the chat. */
export const LOCAL_ATTACHMENTS_MAX = 40_000;

export type LocalRating = "up" | "down" | null;

export interface LocalChatMessage {
  id: string;
  chatId: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
  status: LocalReplyStatus;
  /** What One is doing right now, in plain words. */
  activity?: string;
  /** Why a reply failed. The page picks the words. */
  errorCode?: string;
  /** The model that answered, as the engine reported it. */
  model?: string;
  /** How fast the model was, over all its steps. Missing until the first step is over. */
  timing?: LocalReplyTiming;
  cards: LocalCard[];
  /** The web searches behind this answer. */
  searches?: WebSearchRecord[];
  attachments?: LocalAttachment[];
  /** What the model thought before it answered, as it wrote it. */
  thinking?: string;
  /** How long it thought. Null while it still does. */
  thinkingMs?: number | null;
  /** Next steps to tap. Each one sends its own words. */
  followUps?: NextAction[];
  /** The person's like or dislike. It stays on this computer. */
  rating?: LocalRating;
}

export interface LocalReplyTiming extends LocalEngineTiming {
  /** From the start of the answer to the model's first token, which is mostly a thought nobody sees. */
  firstTokenMs: number;
  steps: number;
}

/** The newest message of a chat that has the words, or only the chat when its title has them. */
export interface LocalSearchResult {
  chat: LocalChatSummary;
  messageId: string | null;
  excerpt: string;
  createdAt: string;
}

/** What was typed but not sent. Without a chat id it is for a new chat. */
export interface LocalDraft {
  chatId: string | null;
  text: string;
}

export interface LocalCard {
  id: string;
  surface: LocalSurfaceMessage;
}

export const LOCAL_FILE_NAMES = ["memory.md", "identity.md", "soul.md", "style.md"] as const;
export type LocalFileName = (typeof LOCAL_FILE_NAMES)[number];

export interface LocalFile {
  name: LocalFileName;
  text: string;
  /** Goes up with every save. A save names the version it started from. */
  version: number;
}

export type LocalFileSave =
  | { status: "saved"; file: LocalFile }
  | { status: "changed"; file: LocalFile }
  | { status: "refused"; reason: "secret" | "too_long" };

export interface LocalTask {
  id: string;
  title: string;
  /** A day, or a day and a time, in this computer's time. Empty without a date. */
  dueAt: string;
  completed: boolean;
}

export const LOCAL_REPEATS = ["once", "daily", "weekdays", "weekly"] as const;
export type LocalRepeat = (typeof LOCAL_REPEATS)[number];

/** A prompt One runs by itself, while the vault is open. */
export interface LocalSchedule {
  paused?: boolean;
  id: string;
  title: string;
  prompt: string;
  repeat: LocalRepeat;
  /** The next run, in this computer's time. */
  nextAt: string;
}

export interface LocalPlans {
  tasks: LocalTask[];
  schedules: LocalSchedule[];
}

/** An idea for the Feed, made on this computer. It fits PodForYouCard in lib/services/pod-feed-for-you.ts. */
export interface LocalFeedCard {
  id: string;
  kind: "idea";
  title: string;
  summary: string;
  why: string;
  topic: string;
  url: null;
  source: null;
  image: null;
}

export interface LocalFeed {
  /** "none": never made yet. */
  status: "ready" | "failed" | "no_memory" | "none";
  generatedAt: string | null;
  /** Today's ideas come as soon as One has a quiet moment. */
  preparing: boolean;
  cards: LocalFeedCard[];
}

/** Something happened that the person didn't just ask for. */
export type LocalNotice = "task_due" | "feed_ready" | "schedule_done" | "schedule_failed";

export interface LocalAgentBridge {
  listChats(): Promise<LocalChatSummary[]>;
  openChat(chatId: string): Promise<LocalChatMessage[]>;
  renameChat(chatId: string, title: string): Promise<void>;
  deleteChat(chatId: string): Promise<void>;
  /** Newest first, one for each chat. */
  searchChats(query: string): Promise<LocalSearchResult[]>;
  /** Without a chat id, starts a new chat. The reply arrives through onMessage. */
  send(text: string, chatId?: string, attachments?: LocalAttachment[]): Promise<LocalChatMessage[]>;
  /** The picture as a data address, or null when it is gone. */
  readPicture(pictureId: string): Promise<string | null>;
  /** Answers the last question of a chat again. The new exchange takes the place of the old one. */
  regenerate(replyId: string): Promise<LocalChatMessage[]>;
  /** Removes a question with its reply. A chat goes with its last exchange. */
  deleteExchange(messageId: string): Promise<void>;
  rateReply(replyId: string, rating: LocalRating): Promise<void>;
  stop(): Promise<void>;
  /** A button on a card. The changed message arrives through onMessage. */
  cardAction(messageId: string, intent: string): Promise<void>;
  /** Newest first. */
  listDrafts(): Promise<LocalDraft[]>;
  /** Empty text removes it. */
  saveDraft(chatId: string | null, text: string): Promise<void>;
  listFiles(): Promise<LocalFile[]>;
  saveFile(name: LocalFileName, text: string, version: number): Promise<LocalFileSave>;
  listPlans(): Promise<LocalPlans>;
  setTaskCompleted(id: string, completed: boolean): Promise<void>;
  /** A schedule that moved to the cloud is paused here. */
  setSchedulePaused(id: string, paused: boolean): Promise<void>;
  /** Removes a task or a scheduled prompt. */
  removePlan(id: string): Promise<void>;
  getFeed(): Promise<LocalFeed>;
  hideFeedCard(id: string): Promise<void>;
  /** A scheduled prompt ran, a task is due or the Feed is new, so the lists may be different. */
  getWebSearch(): Promise<WebSearchChoice>;
  /** Null turns it off. A key is kept in the vault, and an empty one is removed. */
  setWebSearch(service: WebSearchService | null, key?: string): Promise<WebSearchChoice>;
  /** A scheduled prompt ran or a task is due, so the lists may be different. */
  onNotice(listener: (notice: LocalNotice) => void): () => void;
  /** Always the whole message, so a missed one does no harm. */
  onMessage(listener: (message: LocalChatMessage) => void): () => void;
}
