// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { LocalFile, LocalReplyTiming } from "../../../../lib/desktop/agent";
import type {
  LocalEngineTiming,
  LocalInferenceEngine,
} from "../../../../lib/desktop/local-inference-engine";
import type { Change, OpenVault } from "../vault/store";
import { filesFirst, instructions, turnContext } from "./instructions";
import { nextSteps, withoutNextSteps } from "./next-steps";
import { picturesOf, readFiles } from "./records";
import type { StoredMessage } from "./records";
import { runTool, toolList, TOOLS } from "./tools";
import { readChoice } from "./web-search";

export type ChatEngine = Pick<LocalInferenceEngine, "listModels" | "streamChat">;

type ModelMessage = Record<string, unknown>;

/** The same limit the cloud agent gives a local model, in text_runtime.py. */
const MODEL_CALLS = 16;
/** Includes what the model thinks before it answers. */
const REPLY_TOKENS = 4_096;
const CONTEXT_TOKENS = 32_768;
const CHARS_PER_TOKEN = 3;
const OLD_MESSAGE_CHARS = 4_000;
/** Room for one picture in the context. Gemma 4 uses up to 1,120 tokens. */
const PICTURE_CHARS = 3_400;
/** Kept with the reply for the person. The model never gets it back. */
const THINKING_CHARS = 40_000;
const REVIEW = `This is not from the person. The chat has ended. Look at what the person said about their life: who is close to them, health, home, work, tastes, plans. A detail inside a question counts. If memory.md lacks one that will still matter in a month, save the most useful one with add_to_memory. Leave out questions, one-time requests, guesses, anything from an <attachment> and anything they asked you to forget. If there is nothing, answer "Nothing to save".`;

const SCHEDULED = "(The person scheduled the message below earlier, and it is due now. If it is something for them to do, remind them of it in one sentence. Never answer that you can't do it for them.)";

export class TurnError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

interface Turn {
  /** The way to the internet, for web_search only. */
  request: typeof fetch;
  engine: ChatEngine;
  vault: OpenVault;
  /** Everything before this turn, oldest first. */
  history: StoredMessage[];
  question: StoredMessage;
  reply: StoredMessage;
  signal: AbortSignal;
  /** The model is still working, with nothing new to show. */
  alive(): void;
  /** The reply changed on screen. */
  show(): void;
  /** Saves the reply together with what a tool changed, all or nothing. */
  save(changes: Change[]): Promise<void>;
}

/** Answers one message. Fills `reply` as it goes, so whatever exists survives a stop or a crash. */
export async function runTurn({ request: reach, engine, vault, question, reply, signal, alive, show, save, history }: Turn) {
  const started = performance.now();
  let firstTokenMs = 0;
  let thoughtMs = 0;
  let thinkingFrom: number | null = null;
  const model = await modelInUse(engine);
  const pictures = picturesOf(question);
  if (pictures.length && !model.vision) throw new TurnError("no_vision");
  const files = await readFiles(vault);
  const { start, tools } = await opening(vault, files);
  const words = [
    turnContext(files, question.text, new Date()),
    ...(question.scheduled ? [SCHEDULED] : []),
    withFiles(question, question.text),
  ].join("\n\n");
  const newest = { role: "user", content: await withPictures(pictures, words, vault) };
  const steps: ModelMessage[] = (reply.steps = []);
  const answered = new Map<string, Record<string, unknown>>();

  for (let call = 0; call < MODEL_CALLS; call += 1) {
    const before = reply.text ? `${reply.text}\n\n` : "";
    let said = "";
    const toolCalls: { id: string; name: string; argumentsJson: string }[] = [];
    const messages = [
      ...start,
      ...(await fitHistory(history, [...start, newest, ...steps], tools, model, vault)),
      newest,
      ...steps,
    ];
    const request = { messages, tools, maxTokens: REPLY_TOKENS, signal };
    for await (const chunk of engine.streamChat(request)) {
      signal.throwIfAborted();
      alive();
      if (chunk.text || chunk.reasoning || chunk.toolCalls) firstTokenMs ||= performance.now() - started;
      if (chunk.timing) reply.timing = addTiming(reply.timing, chunk.timing, firstTokenMs);
      if (chunk.finishReason === "length") throw new TurnError("too_long");
      if (chunk.reportedModel) reply.model = chunk.reportedModel;
      if (chunk.toolCalls) toolCalls.push(...chunk.toolCalls);
      if (chunk.reasoning) {
        const earlier = thinkingFrom === null && reply.thinking ? `${reply.thinking}\n\n` : (reply.thinking ?? "");
        thinkingFrom ??= performance.now();
        reply.thinking = (earlier + chunk.reasoning).slice(0, THINKING_CHARS);
        reply.thinkingMs = null;
        show();
      } else if (thinkingFrom !== null) {
        thoughtMs += performance.now() - thinkingFrom;
        thinkingFrom = null;
        reply.thinkingMs = Math.round(thoughtMs);
      }
      if (!chunk.text) continue;
      said += chunk.text;
      reply.activity = undefined;
      reply.text = before + withoutNextSteps(said);
      show();
    }
    signal.throwIfAborted();
    if (!toolCalls.length) {
      const followUps = nextSteps(said);
      if (followUps) reply.followUps = followUps;
      reply.text = (before + withoutNextSteps(said, true)).trimEnd();
      if (!reply.text.trim() && !reply.cards.length) throw new TurnError("empty_reply");
      return;
    }

    steps.push({
      role: "assistant",
      content: said,
      tool_calls: toolCalls.map(({ id, name, argumentsJson }) => ({
        id,
        type: "function",
        function: { name, arguments: argumentsJson },
      })),
    });
    for (const { id, name, argumentsJson } of toolCalls) {
      signal.throwIfAborted();
      const asked = `${name} ${argumentsJson}`;
      let result = answered.get(asked);
      if (!result) {
        reply.activity = Object.hasOwn(TOOLS, name) ? TOOLS[name].activity : undefined;
        show();
        const outcome = await runTool(name, argumentsJson, vault, { request: reach, signal });
        if (outcome.card) reply.cards.push(outcome.card);
        if (outcome.search) reply.searches = [...(reply.searches ?? []), outcome.search];
        Object.assign(reply.offers, outcome.offers);
        await save(outcome.changes ?? []);
        show();
        ({ result } = outcome);
        answered.set(asked, result);
      }
      steps.push({ role: "tool", tool_call_id: id, content: JSON.stringify(result) });
    }
    reply.activity = undefined;
  }
  throw new TurnError("too_many_steps");
}

function addTiming(
  before: LocalReplyTiming | undefined,
  step: LocalEngineTiming,
  firstTokenMs: number,
): LocalReplyTiming {
  const sum = (name: keyof LocalEngineTiming) => (before?.[name] ?? 0) + step[name];
  return {
    firstTokenMs,
    steps: (before?.steps ?? 0) + 1,
    readTokens: sum("readTokens"),
    readMs: sum("readMs"),
    cachedTokens: sum("cachedTokens"),
    writtenTokens: sum("writtenTokens"),
    writeMs: sum("writeMs"),
  };
}

/** What every request starts with. One place, so the model can reuse what it read. */
async function opening(vault: OpenVault, files: LocalFile[]) {
  const webSearch = (await readChoice(vault)).service !== null;
  const start: ModelMessage[] = [{ role: "system", content: instructions(webSearch) }, ...filesFirst(files)];
  return { start, tools: toolList(webSearch) };
}

/** A model on the processor needs many seconds for this part, and keeps it afterwards. */
export async function warmUp(engine: ChatEngine, vault: OpenVault, files: LocalFile[], signal: AbortSignal) {
  const { start, tools } = await opening(vault, files);
  const messages = [...start, { role: "user", content: "Hi" }];
  const request = { messages, tools, maxTokens: 1, signal };
  for await (const _ of engine.streamChat(request));
}

/**
 * Looks for a lasting fact in a finished chat, as arguments for add_to_memory. Like memory_review.py, it only ever adds. The request
 * starts like the chat did, so the model has most of it read already.
 */
export async function reviewChat(
  engine: ChatEngine,
  vault: OpenVault,
  history: StoredMessage[],
  signal: AbortSignal,
) {
  const said = history.filter(({ role }) => role === "user").map(({ text }) => text).join("\n");
  const files = await readFiles(vault);
  const { start, tools } = await opening(vault, files);
  const review = { role: "user", content: `${turnContext(files, said, new Date())}\n\n${REVIEW}` };
  const messages = [
    ...start,
    ...(await fitHistory(history, [...start, review], tools, await modelInUse(engine), vault)),
    review,
  ];
  const request = { messages, tools, maxTokens: REPLY_TOKENS, signal };
  for await (const { toolCalls } of engine.streamChat(request)) {
    const call = toolCalls?.find(({ name }) => name === "add_to_memory");
    if (call) return call.argumentsJson;
  }
  return null;
}

interface ModelInUse {
  contextTokens: number;
  vision: boolean;
}

async function modelInUse(engine: ChatEngine): Promise<ModelInUse> {
  const models = await engine.listModels();
  const model = models.find(({ state }) => state === "loaded") ?? models[0];
  return { contextTokens: model?.contextTokens ?? CONTEXT_TOKENS, vision: model?.vision ?? false };
}

/** Puts pictures from the vault in front of the words. */
async function withPictures(ids: string[], text: string, vault: OpenVault) {
  if (!ids.length) return text;
  const found = await Promise.all(ids.map((id) => vault.get<string>(id)));
  const shown = found.flatMap((url) => (url ? [{ type: "image_url", image_url: { url } }] : []));
  return [...shown, { type: "text", text }];
}

/** In the form text_attachments.py gives a model. A file can't close its own tag. */
function withFiles({ attachments = [] }: StoredMessage, text: string) {
  const files = attachments.map(({ name, text: words, cut, pictureId }) => {
    const label = name.replace(/["<>\n]/g, " ");
    if (pictureId) return `(Picture: ${label})`;
    const note = cut ? "\n(Only the first part of this file fit.)" : "";
    return `<attachment name="${label}">\n${words.replaceAll("</attachment>", "<\\/attachment>")}${note}\n</attachment>`;
  });
  return [...files, text].join("\n\n").trim();
}

/** Drops the oldest messages four at a time, so the start stays the same for several turns. */
async function fitHistory(
  history: StoredMessage[],
  others: ModelMessage[],
  tools: unknown[],
  { contextTokens, vision }: ModelInUse,
  vault: OpenVault,
): Promise<ModelMessage[]> {
  const fixed = JSON.stringify(tools).length + sizeOf(others);
  const room = (contextTokens - 2 * REPLY_TOKENS) * CHARS_PER_TOKEN - fixed;
  let turns = history.map((message) => ({
    steps: withResults(message.steps ?? []),
    role: message.role,
    text: withFiles(message, message.text.slice(0, OLD_MESSAGE_CHARS)) || unsaid(message),
    pictures: vision ? picturesOf(message) : [],
  }));
  const size = () =>
    JSON.stringify(turns).length + turns.reduce((sum, { pictures }) => sum + pictures.length * PICTURE_CHARS, 0);
  while (turns.length && size() > room) turns = turns.slice(4);
  const messages = await Promise.all(
    turns.map(async ({ steps, role, text, pictures }) => [
      ...steps,
      { role, content: await withPictures(pictures, text, vault) },
    ]),
  );
  return messages.flat();
}

/** In characters. A picture takes the same room however large its file is. */
const sizeOf = (messages: ModelMessage[]) =>
  JSON.stringify(messages, (key, value) => (key === "image_url" ? "" : value)).length +
  messages
    .flatMap(({ content }) => (Array.isArray(content) ? content : []))
    .filter(({ type }) => type === "image_url").length *
    PICTURE_CHARS;

const unsaid = ({ status }: StoredMessage) =>
  status === "done" ? "Done." : "I didn't finish this answer.";

/** A stop or a crash can come between a tool call and its result. The model must not take that for done. */
function withResults(steps: ModelMessage[]) {
  const answered = new Set(steps.map(({ tool_call_id: id }) => id));
  const calls = steps.flatMap(({ tool_calls: made }) => (made ?? []) as { id: string }[]);
  const content = JSON.stringify({ status: "unknown", message: "This was cut off. Check before you say it was done." });
  return [
    ...steps,
    ...calls.filter(({ id }) => !answered.has(id)).map(({ id }) => ({ role: "tool", tool_call_id: id, content })),
  ];
}
