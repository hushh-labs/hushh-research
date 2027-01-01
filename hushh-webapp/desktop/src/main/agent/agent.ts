// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { containsSecretSpan } from "@/lib/pkm/secret-patterns";

import {
  LOCAL_ATTACHMENTS_MAX,
  LOCAL_FILE_NAMES,
  LOCAL_PICTURE_CHARS,
  LOCAL_PICTURES_MAX,
} from "../../../../lib/desktop/agent";
import type {
  LocalAttachment,
  LocalChatMessage,
  LocalChatSummary,
  LocalDraft,
  LocalFileName,
  LocalFileSave,
  LocalPlans,
  LocalRating,
  LocalSearchResult,
} from "../../../../lib/desktop/agent";
import type { LocalInferenceEngine } from "../../../../lib/desktop/local-inference-engine";
import type { Change } from "../vault/store";
import type { LocalVault } from "../vault/vault";
import { card } from "./cards";
import { hideCard, makeFeed, readFeed } from "./feed";
import {
  fileChange,
  messageChange,
  pictureChange,
  picturesOf,
  readFile,
  readFiles,
  scheduleChange,
  taskChange,
} from "./records";
import type { Draft, Offer, Schedule, StoredChat, StoredMessage, Task } from "./records";
import { excerpt, oneLine } from "./text";
import { FILE_MAX, runTool } from "./tools";
import { reviewChat, runTurn, warmUp } from "./turn";
import { choose, readChoice } from "./web-search";

const SHOW_EVERY = 40;
const SAVE_EVERY = 1_000;
const QUIET_LIMIT = 180_000;
const MESSAGE_MAX = 8_000;
const TITLE_MAX = 48;
const RENAMED_MAX = 160;
const SEARCH_MAX = 128;
const FOUND_MAX = 50;
const PICTURE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
/** A chat this quiet counts as finished. */
const REVIEW_AFTER = 120_000;

interface ActiveTurn {
  reply: StoredMessage;
  stop: AbortController;
  finished: Promise<void>;
}

/** One without the internet: the chats, the files and the turn that is running. */
export class LocalAgent {
  private active: ActiveTurn | null = null;
  /** Work nobody waits for. A question ends it. */
  private background = new AbortController();
  /** The versions of the files that the model has read. */
  private read = "";
  private changing: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly vault: LocalVault,
    private readonly engine: LocalInferenceEngine,
    private readonly tell: (message: LocalChatMessage) => void,
    private readonly request: typeof fetch = fetch,
  ) {}

  /** Lets the model read the instructions and the files before the next question. */
  async warmUp() {
    const files = await this.listFiles();
    const { service } = await readChoice(this.opened);
    const versions = [service !== null, ...files.map(({ version }) => version)].join();
    if (this.active || versions === this.read) return;
    this.read = versions;
    // The model reads one thing at a time, so an older version would hold this one up.
    this.background.abort();
    await warmUp(this.engine, this.opened, files, this.whenIdle()).catch(() => {
      if (this.read === versions) this.read = "";
    });
  }

  private whenIdle() {
    if (this.background.signal.aborted) this.background = new AbortController();
    return this.background.signal;
  }

  /** The answer is out already, so nobody waits for this. */
  private readFilesAgain() {
    void this.warmUp().catch(() => {});
  }

  async listChats() {
    const chats = await this.opened.list<LocalChatSummary>("chat");
    return chats.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async openChat(chatId: string) {
    return (await this.messages(chatId)).map(forPage);
  }

  async renameChat(chatId: string, given: string) {
    const title = oneLine(given, RENAMED_MAX);
    if (!title) throw new Error("ARGUMENT_INVALID");
    await this.inOrder(async () => {
      const chat = await this.opened.get<StoredChat>(chatId);
      if (!chat || !chatId.startsWith("chat:")) return;
      await this.opened.write([{ id: chatId, kind: "chat", value: { ...chat, title } }]);
    });
  }

  async searchChats(query: string): Promise<LocalSearchResult[]> {
    const wanted = oneLine(query, SEARCH_MAX).toLowerCase();
    if (!wanted) return [];
    const has = (text: string) => oneLine(text, text.length).toLowerCase().includes(wanted);
    const newest = new Map<string, StoredMessage>();
    for (const message of await this.opened.list<StoredMessage>("message"))
      if (has(message.text)) newest.set(message.chatId, message);
    return (await this.listChats())
      .filter(({ id, title }) => newest.has(id) || has(title))
      .slice(0, FOUND_MAX)
      .map((chat) => {
        const message = newest.get(chat.id);
        return {
          chat,
          messageId: message?.id ?? null,
          excerpt: message ? excerpt(message.text, wanted) : "",
          createdAt: message?.createdAt ?? chat.updatedAt,
        };
      });
  }

  async deleteChat(chatId: string) {
    if (this.active?.reply.chatId === chatId) await this.stop();
    await this.change([{ id: chatId, remove: true }]);
  }

  async deleteExchange(messageId: string) {
    const { chatId, exchange } = await this.exchangeOf(messageId);
    if (exchange.some(({ id }) => id === this.active?.reply.id)) await this.stop();
    // A memory review may be reading these words.
    this.background.abort();
    await this.inOrder(async () => {
      const left = (await this.opened.list("message", chatId)).length - exchange.length;
      await this.opened.write(left > 0 ? exchange.flatMap(removal) : [{ id: chatId, remove: true }]);
    });
  }

  async readPicture(id: string) {
    return id.startsWith("picture:") ? this.opened.get<string>(id) : null;
  }

  /** Not for a reply with cards: what its tools did would be done twice. */
  async regenerate(replyId: string) {
    const { chatId, exchange, isLast } = await this.exchangeOf(replyId);
    const [question, reply] = exchange;
    if (!isLast || !reply || reply.cards.length) throw new Error("REPLY_KEPT");
    return this.send(question.text, chatId, question.attachments, undefined, exchange);
  }

  async rateReply(replyId: string, rating: LocalRating) {
    await this.inOrder(async () => {
      const reply = await this.opened.get<StoredMessage>(replyId);
      if (reply?.role !== "assistant" || reply.status === "running") return;
      await this.opened.write([messageChange({ ...reply, rating })]);
    });
  }

  async send(
    given: string,
    chatId?: string,
    attachments: LocalAttachment[] = [],
    title?: string,
    replaced: StoredMessage[] = [],
    scheduled = false,
  ) {
    const text = given.trim().slice(0, MESSAGE_MAX);
    if (!text && !attachments.length) throw new Error("MESSAGE_EMPTY");
    if (attachments.reduce((sum, file) => sum + file.text.length, 0) > LOCAL_ATTACHMENTS_MAX)
      throw new Error("ATTACHMENTS_TOO_LONG");
    const pictures = await this.takePictures(attachments);
    if (this.active) throw new Error("AGENT_BUSY");
    const now = new Date().toISOString();
    const found = chatId ? await this.opened.get<StoredChat>(chatId) : null;
    if (chatId && !found) throw new Error("CHAT_UNKNOWN");
    const chat: StoredChat = found ?? {
      id: `chat:${crypto.randomUUID()}`,
      title: title ?? titleOf(text || attachments[0].name),
      updatedAt: now,
    };
    const gone = new Set(replaced.map(({ id }) => id));
    const history = (await this.messages(chat.id)).filter(({ id }) => !gone.has(id));
    if (this.active) throw new Error("AGENT_BUSY");
    const question = message(chat.id, "user", text, "done");
    if (attachments.length) question.attachments = pictures.attachments;
    if (scheduled) question.scheduled = true;
    const reply = message(chat.id, "assistant", "", "running");
    const stop = new AbortController();
    const turn: ActiveTurn = { reply, stop, finished: Promise.resolve() };
    this.active = turn;
    this.background.abort();
    try {
      await this.change([
        ...replaced.flatMap(removal),
        { id: chat.id, kind: "chat", value: { ...chat, updatedAt: now } },
        ...pictures.found.map(({ id, data }) => pictureChange(id, chat.id, data)),
        messageChange(question),
        messageChange(reply),
      ]);
    } catch (error) {
      this.active = null;
      throw error;
    }
    turn.finished = this.answer(turn, history, question);
    return [forPage(question), forPage(reply)];
  }

  get busy() {
    return this.active !== null;
  }

  /** Runs in a chat of its own. Says whether an answer came. */
  async runScheduled({ title, prompt }: Schedule) {
    const [, { id }] = await this.send(prompt, undefined, [], title, [], true);
    await this.active?.finished;
    return (await this.opened.get<StoredMessage>(id))?.status === "done";
  }

  /** Saves lasting facts from one finished chat, on a card that can be undone. False when no chat waits for that. */
  async reviewOne(now: Date) {
    const chats = await this.opened.list<StoredChat>("chat");
    const chat = chats.find(
      ({ updatedAt, reviewedAt }) =>
        reviewedAt !== updatedAt && now.getTime() - Date.parse(updatedAt) > REVIEW_AFTER,
    );
    if (!chat || this.active) return false;
    const signal = this.whenIdle();
    const history = await this.messages(chat.id);
    const last = history.findLast(({ role }) => role === "assistant");
    const found = last?.status === "done" ? await this.review(history, signal) : null;
    await this.inOrder(async () => {
      const now = await this.opened.get<StoredChat>(chat.id);
      if (signal.aborted || !now) return;
      const reply = last && (await this.opened.get<StoredMessage>(last.id));
      const changes = [{ id: chat.id, kind: "chat" as const, value: { ...now, reviewedAt: chat.updatedAt } }];
      const saved = found ? await runTool("add_to_memory", found, this.opened) : null;
      if (!reply || !saved?.card) return this.opened.write(changes);
      reply.cards.push(saved.card);
      Object.assign(reply.offers, saved.offers);
      await this.opened.write([...changes, ...(saved.changes ?? []), messageChange(reply)]);
      this.tell(forPage(reply));
    });
    return true;
  }

  getFeed() {
    return readFeed(this.opened, new Date());
  }

  async hideFeedCard(id: string) {
    await this.inOrder(async () => this.opened.write(await hideCard(this.opened, id)));
  }

  /** Makes today's ideas when they are missing. Says whether the Feed is different now. */
  async makeFeed(now: Date) {
    if (this.active) return false;
    this.background = new AbortController();
    const { signal } = this.background;
    // A question or a lock ends this, and it starts again in the next quiet moment.
    const change = await makeFeed(this.engine, this.opened, now, signal).catch(() => null);
    if (!change || signal.aborted) return false;
    await this.change([change]);
    return true;
  }

  /** A question that comes first ends it, and that is not an error. */
  private async review(history: StoredMessage[], signal: AbortSignal) {
    try {
      return await reviewChat(this.engine, this.opened, history, signal);
    } catch (error) {
      if (signal.aborted) return null;
      throw error;
    }
  }

  async listPlans(): Promise<LocalPlans> {
    const tasks = await this.opened.list<Task>("task");
    const schedules = await this.opened.list<Schedule>("schedule");
    return {
      tasks: tasks.sort((a, b) => (a.dueAt || "9999").localeCompare(b.dueAt || "9999")),
      schedules: schedules.sort((a, b) => a.nextAt.localeCompare(b.nextAt)),
    };
  }

  async setTaskCompleted(id: string, completed: boolean) {
    await this.inOrder(async () => {
      const task = await this.opened.get<Task>(id);
      if (!task || !id.startsWith("task:")) return;
      await this.opened.write([taskChange({ ...task, completed, version: task.version + 1 })]);
    });
  }

  async setSchedulePaused(id: string, paused: boolean) {
    if (!/^schedule:[a-f0-9-]{36}$/.test(id)) throw new Error("ARGUMENT_INVALID");
    const opened = this.opened;
    await this.inOrder(async () => {
      const schedule = await opened.get<Schedule>(id);
      if (!schedule || schedule.id !== id) throw new Error("SCHEDULE_MISSING");
      if ((schedule.paused ?? false) === paused) return;
      await opened.write([scheduleChange({ ...schedule, paused, version: schedule.version + 1 })]);
    });
  }

  async removePlan(id: string) {
    if (!/^(task|schedule):/.test(id)) throw new Error("ARGUMENT_INVALID");
    await this.change([{ id, remove: true }]);
  }

  async stop() {
    this.background.abort();
    this.active?.stop.abort("stopped");
    await this.active?.finished;
  }

  async cardAction(messageId: string, intent: string) {
    await this.inOrder(async () => {
      const running = this.active?.reply.id === messageId ? this.active.reply : null;
      const found = running ?? (await this.opened.get<StoredMessage>(messageId));
      const offer = found && Object.hasOwn(found.offers, intent) ? found.offers[intent] : undefined;
      if (!found || !offer) return;
      const changes = await this.fulfil(offer);
      const at = found.cards.findIndex((shown) => JSON.stringify(shown).includes(`"${intent}"`));
      const intents = Object.keys(found.offers).filter((other) =>
        JSON.stringify(found.cards[at]).includes(`"${other}"`),
      );
      const settled = structuredClone({ cards: found.cards, offers: found.offers });
      settled.cards[at] = changes
        ? offer.then
        : card({ title: "This changed in the meantime", text: "Nothing was changed. Ask again." });
      for (const other of intents) delete settled.offers[other];
      await this.opened.write([
        ...(changes ?? []),
        messageChange({ ...found, ...settled }),
      ]);
      Object.assign(found, settled);
      this.tell(forPage(found));
    });
    this.readFilesAgain();
  }

  /** Newest first. */
  async listDrafts(): Promise<LocalDraft[]> {
    const drafts = await this.opened.list<Draft>("draft");
    return drafts
      .sort((a, b) => b.savedAt.localeCompare(a.savedAt))
      .map(({ chatId, text }) => ({ chatId, text }));
  }

  async saveDraft(chatId: string | null, text: string) {
    await this.inOrder(async () => {
      if (chatId && !(await this.opened.get<StoredChat>(chatId))) return;
      const id = `draft:${chatId ?? "new"}`;
      const value: Draft = { chatId, text: text.slice(0, MESSAGE_MAX), savedAt: new Date().toISOString() };
      await this.opened.write([
        text ? { id, kind: "draft", parent: chatId ?? "", value } : { id, remove: true },
      ]);
    });
  }

  listFiles() {
    return readFiles(this.opened);
  }

  async saveFile(name: LocalFileName, text: string, version: number): Promise<LocalFileSave> {
    if (!LOCAL_FILE_NAMES.includes(name)) throw new Error("FILE_UNKNOWN");
    if (text.length > FILE_MAX) return { status: "refused", reason: "too_long" };
    if (containsSecretSpan(text)) return { status: "refused", reason: "secret" };
    const result = await this.inOrder<LocalFileSave>(async () => {
      const file = await readFile(this.opened, name);
      if (file.version !== version) return { status: "changed", file };
      await this.opened.write([fileChange(file, text)]);
      return { status: "saved", file: await readFile(this.opened, name) };
    });
    this.readFilesAgain();
    return result;
  }

  getWebSearch() {
    return readChoice(this.opened);
  }

  setWebSearch(service: unknown, key?: unknown) {
    return this.inOrder(async () => {
      const before = await readChoice(this.opened);
      await this.opened.write([await choose(this.opened, service, key)]);
      const now = await readChoice(this.opened);
      // The instructions differ now, and reading them takes a slow computer many seconds.
      if (Boolean(before.service) !== Boolean(now.service) && !this.active) void this.warmUp();
      return now;
    });
  }

  private get opened() {
    if (!this.vault.opened) throw new Error("VAULT_LOCKED");
    return this.vault.opened;
  }

  /** Gives each picture its own place in the vault, also one that is sent a second time. */
  private async takePictures(attachments: LocalAttachment[]) {
    const found: { id: string; data: string }[] = [];
    const kept: LocalAttachment[] = [];
    for (const { picture, pictureId, ...file } of attachments) {
      if (picture === undefined && !pictureId) {
        kept.push(file);
        continue;
      }
      const data = picture ?? (await this.readPicture(pictureId!));
      if (!data || data.length > LOCAL_PICTURE_CHARS || !PICTURE.test(data)) throw new Error("PICTURE_INVALID");
      const id = `picture:${crypto.randomUUID()}`;
      found.push({ id, data });
      kept.push({ ...file, pictureId: id });
    }
    if (found.length > LOCAL_PICTURES_MAX) throw new Error("TOO_MANY_PICTURES");
    return { attachments: kept, found };
  }

  /** The changes behind a button, or null when what it would change is different by now. */
  private async fulfil({ expects, changes, edit }: Offer): Promise<Change[] | null> {
    if (expects) {
      const now = await this.opened.get<{ version: number }>(expects.id);
      if ((now?.version ?? 0) !== expects.version) return null;
    }
    if (!edit) return changes;
    const file = await readFile(this.opened, edit.name);
    if (!file.text.includes(edit.from)) return null;
    return [...changes, fileChange(file, file.text.replace(edit.from, () => edit.to))];
  }

  /** The chat as saved. A reply that was running when the app died is marked, never run again. */
  private async messages(chatId: string) {
    const read = () => this.opened.list<StoredMessage>("message", chatId);
    const isBroken = ({ id, status }: StoredMessage) => status === "running" && id !== this.active?.reply.id;
    let messages = await read();
    if (messages.some(isBroken))
      await this.inOrder(async () => {
        // An answer that ended meanwhile is saved by now, and must not be written over.
        messages = await read();
        const broken = messages.filter(isBroken);
        for (const reply of broken) Object.assign(reply, { status: "interrupted", activity: undefined });
        if (broken.length) await this.opened.write(broken.map(messageChange));
      });
    const running = this.active?.reply;
    return messages.map((saved) => (saved.id === running?.id ? running : saved));
  }

  private async exchangeOf(messageId: string) {
    const found = await this.opened.get<StoredMessage>(messageId);
    if (!found || !messageId.startsWith("message:")) throw new Error("MESSAGE_UNKNOWN");
    const messages = await this.messages(found.chatId);
    const at = messages.findIndex(({ id }) => id === messageId);
    const start = found.role === "user" ? at : at - 1;
    return {
      chatId: found.chatId,
      exchange: messages.slice(start, start + 2),
      isLast: start + 2 === messages.length,
    };
  }

  private async answer({ reply, stop }: ActiveTurn, history: StoredMessage[], question: StoredMessage) {
    const { signal } = stop;
    let shown: NodeJS.Timeout | undefined;
    let savedAt = Date.now();
    const quiet = setTimeout(() => stop.abort("quiet"), QUIET_LIMIT).unref();
    const show = () => {
      shown ??= setTimeout(() => {
        shown = undefined;
        this.tell(forPage(reply));
      }, SHOW_EVERY);
      if (Date.now() - savedAt < SAVE_EVERY) return;
      savedAt = Date.now();
      // A failed checkpoint is not the end of the answer. The last save below reports it.
      this.change([], reply).catch(() => {});
    };
    try {
      await runTurn({
        request: this.request,
        engine: this.engine,
        vault: this.opened,
        history,
        question,
        reply,
        signal,
        alive: () => quiet.refresh(),
        show,
        save: (changes) => this.change(changes, reply),
      });
      reply.status = "done";
    } catch (error) {
      const stopped = signal.aborted && signal.reason === "stopped";
      reply.status = stopped ? "stopped" : "failed";
      if (!stopped) reply.errorCode = signal.aborted ? "no_answer" : codeOf(error);
    }
    clearTimeout(quiet);
    clearTimeout(shown);
    reply.activity = undefined;
    // Stopped in the middle of a thought.
    if (reply.thinkingMs === null) delete reply.thinkingMs;
    try {
      await this.change([], reply);
    } catch {
      Object.assign(reply, { status: "failed", errorCode: "not_saved" });
    }
    this.active = null;
    this.tell(forPage(reply));
    this.readFilesAgain();
  }

  private change(changes: Change[], reply?: StoredMessage) {
    return this.inOrder(() =>
      this.opened.write(reply ? [...changes, messageChange(reply)] : changes),
    );
  }

  /** One change after another, for everyone who reads and then writes. */
  inOrder<Result>(work: () => Promise<Result>): Promise<Result> {
    const result = this.changing.then(work);
    this.changing = result.catch(() => {});
    return result;
  }
}

function message(
  chatId: string,
  role: StoredMessage["role"],
  text: string,
  status: StoredMessage["status"],
): StoredMessage {
  const createdAt = new Date().toISOString();
  return { id: `message:${crypto.randomUUID()}`, chatId, role, text, createdAt, status, cards: [], offers: {} };
}

const removal = (message: StoredMessage): Change[] =>
  [message.id, ...picturesOf(message)].map((id) => ({ id, remove: true }));

const forPage = ({ offers: _offers, steps: _steps, scheduled: _scheduled, ...shown }: StoredMessage): LocalChatMessage => shown;

/** The first words of the chat. Cut between words. */
function titleOf(text: string) {
  const line = text.replace(/\s+/g, " ");
  if (line.length <= TITLE_MAX) return line;
  return line.slice(0, line.lastIndexOf(" ", TITLE_MAX) + 1 || TITLE_MAX).trim();
}

const codeOf = (error: unknown) =>
  typeof (error as { code?: unknown })?.code === "string"
    ? (error as { code: string }).code
    : "unknown";
