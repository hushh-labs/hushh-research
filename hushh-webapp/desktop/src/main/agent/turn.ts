// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { LocalReplyTiming } from "../../../../lib/desktop/agent";
import type {
  LocalEngineTiming,
  LocalInferenceEngine,
} from "../../../../lib/desktop/local-inference-engine";
import type { Change, OpenVault } from "../vault/store";
import { instructions, turnContext } from "./instructions";
import { readFiles } from "./records";
import type { StoredMessage } from "./records";
import { runTool, toolList, TOOLS } from "./tools";
import { readChoice } from "./web-search";

type ModelMessage = Record<string, unknown>;

/** The same limit the cloud agent gives a local model, in text_runtime.py. */
const MODEL_CALLS = 16;
/** Includes what the model thinks before it answers. */
const REPLY_TOKENS = 4_096;
const CONTEXT_TOKENS = 32_768;
const CHARS_PER_TOKEN = 3;
const OLD_MESSAGE_CHARS = 4_000;
const REVIEW = `This is not from the person. The chat has ended. Look at what the person said about their life: who is close to them, health, home, work, tastes, plans. A detail inside a question counts. If memory.md lacks one that will still matter in a month, save the most useful one with add_to_memory. Leave out questions, one-time requests, guesses, anything from an <attachment> and anything they asked you to forget. If there is nothing, answer "Nothing to save".`;

export class TurnError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

interface Turn {
  /** The way to the internet, for web_search only. */
  request: typeof fetch;
  engine: LocalInferenceEngine;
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

/** What every request starts with. One place, so the model can reuse what it read. */
async function fixedStart(vault: OpenVault) {
  const webSearch = (await readChoice(vault)).service !== null;
  return { system: { role: "system", content: instructions(webSearch) }, tools: toolList(webSearch) };
}

/** Answers one message. Fills `reply` as it goes, so whatever exists survives a stop or a crash. */
export async function runTurn({ request: reach, engine, vault, question, reply, signal, alive, show, save, history }: Turn) {
  const started = performance.now();
  let firstTokenMs = 0;
  const { system, tools } = await fixedStart(vault);
  const context = turnContext(await readFiles(vault), new Date());
  const newest = { role: "user", content: `${context}\n\n${withFiles(question, question.text)}` };
  const messages: ModelMessage[] = [
    system,
    ...fitHistory(history, sizeOf(system, tools, newest.content), await contextTokens(engine)),
    newest,
  ];
  const steps: ModelMessage[] = (reply.steps = []);
  const add = (message: ModelMessage) => void (messages.push(message), steps.push(message));
  const answered = new Map<string, Record<string, unknown>>();

  for (let call = 0; call < MODEL_CALLS; call += 1) {
    const before = reply.text ? `${reply.text}\n\n` : "";
    let said = "";
    const toolCalls: { id: string; name: string; argumentsJson: string }[] = [];
    const request = { messages, tools, maxTokens: REPLY_TOKENS, signal };
    for await (const chunk of engine.streamChat(request)) {
      signal.throwIfAborted();
      alive();
      firstTokenMs ||= performance.now() - started;
      if (chunk.timing) reply.timing = addTiming(reply.timing, chunk.timing, firstTokenMs);
      if (chunk.finishReason === "length") throw new TurnError("too_long");
      if (chunk.reportedModel) reply.model = chunk.reportedModel;
      if (chunk.toolCalls) toolCalls.push(...chunk.toolCalls);
      if (!chunk.text) continue;
      said += chunk.text;
      reply.activity = undefined;
      reply.text = before + said;
      show();
    }
    signal.throwIfAborted();
    if (!toolCalls.length) {
      if (!reply.text.trim() && !reply.cards.length) throw new TurnError("empty_reply");
      return;
    }

    add({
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
      add({ role: "tool", tool_call_id: id, content: JSON.stringify(result) });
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

/** A model on the processor needs many seconds for this part, and keeps it afterwards. */
export async function warmUp(engine: LocalInferenceEngine, vault: OpenVault, signal: AbortSignal) {
  const { system, tools } = await fixedStart(vault);
  const messages = [
    system,
    { role: "user", content: "Hi" },
  ];
  const request = { messages, tools, maxTokens: 1, signal };
  for await (const _ of engine.streamChat(request));
}

/**
 * Looks for a lasting fact in a finished chat, as arguments for add_to_memory. Like memory_review.py, it only ever adds. The request
 * starts like the chat did, so the model has most of it read already.
 */
export async function reviewChat(
  engine: LocalInferenceEngine,
  vault: OpenVault,
  history: StoredMessage[],
  signal: AbortSignal,
) {
  const { system, tools } = await fixedStart(vault);
  const review = `${turnContext(await readFiles(vault), new Date())}\n\n${REVIEW}`;
  const messages = [
    system,
    ...fitHistory(history, sizeOf(system, tools, review), await contextTokens(engine)),
    { role: "user", content: review },
  ];
  const request = { messages, tools, maxTokens: REPLY_TOKENS, signal };
  for await (const { toolCalls } of engine.streamChat(request)) {
    const call = toolCalls?.find(({ name }) => name === "add_to_memory");
    if (call) return call.argumentsJson;
  }
  return null;
}

async function contextTokens(engine: LocalInferenceEngine) {
  const models = await engine.listModels();
  const model = models.find(({ state }) => state === "loaded") ?? models[0];
  return model?.contextTokens ?? CONTEXT_TOKENS;
}

/** In the form text_attachments.py gives a model. A file can't close its own tag. */
function withFiles({ attachments = [] }: StoredMessage, text: string) {
  const files = attachments.map(({ name, text: words, cut }) => {
    const label = name.replace(/["<>\n]/g, " ");
    const note = cut ? "\n(Only the first part of this file fit.)" : "";
    return `<attachment name="${label}">\n${words.replaceAll("</attachment>", "<\\/attachment>")}${note}\n</attachment>`;
  });
  return [...files, text].join("\n\n").trim();
}

const sizeOf = (...parts: unknown[]) => JSON.stringify(parts).length;

/** Drops the oldest messages four at a time, so the start stays the same for several turns. */
function fitHistory(history: StoredMessage[], taken: number, context: number): ModelMessage[] {
  const room = (context - 2 * REPLY_TOKENS) * CHARS_PER_TOKEN - taken;
  let turns = history.map((message) => [
    ...(message.steps ?? []),
    {
      role: message.role,
      content: withFiles(message, message.text.slice(0, OLD_MESSAGE_CHARS)) || "Done.",
    },
  ]);
  while (turns.length && JSON.stringify(turns).length > room) turns = turns.slice(4);
  return turns.flat();
}
