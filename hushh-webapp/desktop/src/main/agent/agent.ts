// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { containsSecretSpan } from "@/lib/pkm/secret-patterns";

import { LOCAL_ATTACHMENTS_MAX, LOCAL_FILE_NAMES } from "../../../../lib/desktop/agent";
import type {
  LocalAttachment,
  LocalChatMessage,
  LocalChatSummary,
  LocalFileName,
  LocalFileSave,
  LocalPlans,
} from "../../../../lib/desktop/agent";
import type { LocalInferenceEngine } from "../../../../lib/desktop/local-inference-engine";
import type { Change } from "../vault/store";
import type { LocalVault } from "../vault/vault";
import { card } from "./cards";
import { fileChange, messageChange, readFile, readFiles, taskChange } from "./records";
import type { Offer, Schedule, StoredChat, StoredMessage, Task } from "./records";
import { FILE_MAX, runTool } from "./tools";
import { reviewChat, runTurn, warmUp } from "./turn";

const SHOW_EVERY = 40;
const SAVE_EVERY = 1_000;
const QUIET_LIMIT = 180_000;
const MESSAGE_MAX = 8_000;
const TITLE_MAX = 48;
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
  private changing: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly vault: LocalVault,
    private readonly engine: LocalInferenceEngine,
    private readonly tell: (message: LocalChatMessage) => void,
  ) {}

  /** Lets the model read the fixed instructions before the first question. */
  async warmUp() {
    await warmUp(this.engine, this.background.signal).catch(() => {});
  }

  async listChats() {
    const chats = await this.opened.list<LocalChatSummary>("chat");
    return chats.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async openChat(chatId: string) {
    return (await this.messages(chatId)).map(forPage);
  }

  async deleteChat(chatId: string) {
    if (this.active?.reply.chatId === chatId) await this.stop();
    await this.change([{ id: chatId, remove: true }]);
  }

  async send(given: string, chatId?: string, attachments: LocalAttachment[] = [], title?: string) {
    const text = given.trim().slice(0, MESSAGE_MAX);
    if (!text && !attachments.length) throw new Error("MESSAGE_EMPTY");
    if (attachments.reduce((sum, file) => sum + file.text.length, 0) > LOCAL_ATTACHMENTS_MAX)
      throw new Error("ATTACHMENTS_TOO_LONG");
    if (this.active) throw new Error("AGENT_BUSY");
    const now = new Date().toISOString();
    const chat: StoredChat = (chatId &&
      (await this.opened.get<StoredChat>(chatId))) || {
      id: `chat:${crypto.randomUUID()}`,
      title: title ?? titleOf(text || attachments[0].name),
      updatedAt: now,
    };
    const history = await this.messages(chat.id);
    if (this.active) throw new Error("AGENT_BUSY");
    const question = message(chat.id, "user", text, "done");
    if (attachments.length) question.attachments = attachments;
    const reply = message(chat.id, "assistant", "", "running");
    const stop = new AbortController();
    const turn: ActiveTurn = { reply, stop, finished: Promise.resolve() };
    this.active = turn;
    this.background.abort();
    try {
      await this.change([
        { id: chat.id, kind: "chat", value: { ...chat, updatedAt: now } },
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
    const [, { id }] = await this.send(prompt, undefined, [], title);
    await this.active?.finished;
    return (await this.opened.get<StoredMessage>(id))?.status === "done";
  }

  /** Saves lasting facts from one finished chat, on a card that can be undone. */
  async reviewOne(now: Date) {
    const chats = await this.opened.list<StoredChat>("chat");
    const chat = chats.find(
      ({ updatedAt, reviewedAt }) =>
        reviewedAt !== updatedAt && now.getTime() - Date.parse(updatedAt) > REVIEW_AFTER,
    );
    if (!chat || this.active) return;
    this.background = new AbortController();
    const { signal } = this.background;
    const history = await this.messages(chat.id);
    const reply = history.findLast(({ role }) => role === "assistant");
    const found = reply?.status === "done" ? await reviewChat(this.engine, this.opened, history, signal) : null;
    await this.inOrder(async () => {
      if (signal.aborted || !(await this.opened.get(chat.id))) return;
      const changes = [{ id: chat.id, kind: "chat" as const, value: { ...chat, reviewedAt: chat.updatedAt } }];
      const saved = found ? await runTool("add_to_memory", found, this.opened) : null;
      if (!reply || !saved?.card) return this.opened.write(changes);
      reply.cards.push(saved.card);
      Object.assign(reply.offers, saved.offers);
      await this.opened.write([...changes, ...(saved.changes ?? []), messageChange(reply)]);
      this.tell(forPage(reply));
    });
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
  }

  listFiles() {
    return readFiles(this.opened);
  }

  async saveFile(name: LocalFileName, text: string, version: number): Promise<LocalFileSave> {
    if (!LOCAL_FILE_NAMES.includes(name)) throw new Error("FILE_UNKNOWN");
    if (text.length > FILE_MAX) return { status: "refused", reason: "too_long" };
    if (containsSecretSpan(text)) return { status: "refused", reason: "secret" };
    return this.inOrder(async () => {
      const file = await readFile(this.opened, name);
      if (file.version !== version) return { status: "changed", file };
      await this.opened.write([fileChange(file, text)]);
      return { status: "saved", file: await readFile(this.opened, name) };
    });
  }

  private get opened() {
    if (!this.vault.opened) throw new Error("VAULT_LOCKED");
    return this.vault.opened;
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
    const messages = await this.opened.list<StoredMessage>("message", chatId);
    const running = this.active?.reply;
    const broken = messages.filter(({ id, status }) => status === "running" && id !== running?.id);
    for (const reply of broken) Object.assign(reply, { status: "interrupted", activity: undefined });
    if (broken.length) await this.change(broken.map(messageChange));
    return messages.map((saved) => (saved.id === running?.id ? running : saved));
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
    try {
      await this.change([], reply);
    } catch {
      Object.assign(reply, { status: "failed", errorCode: "not_saved" });
    }
    this.active = null;
    this.tell(forPage(reply));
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

const forPage = ({ offers: _offers, steps: _steps, ...shown }: StoredMessage): LocalChatMessage => shown;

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
