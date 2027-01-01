// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { LocalFile, LocalReplyTiming } from "../../../../lib/desktop/agent";
import type {
  LocalEngineTiming,
  LocalInferenceEngine,
} from "../../../../lib/desktop/local-inference-engine";
import type { Change, OpenVault } from "../vault/store";
import { filesFirst, INSTRUCTIONS, turnContext } from "./instructions";
import { readFiles } from "./records";
import type { StoredMessage } from "./records";
import { runTool, TOOL_LIST, TOOLS } from "./tools";

export type ChatEngine = Pick<LocalInferenceEngine, "listModels" | "streamChat">;

type ModelMessage = Record<string, unknown>;

/** The same limit the cloud agent gives a local model, in text_runtime.py. */
const MODEL_CALLS = 16;
/** Includes what the model thinks before it answers. */
const REPLY_TOKENS = 4_096;
const CONTEXT_TOKENS = 32_768;
const CHARS_PER_TOKEN = 3;
const OLD_MESSAGE_CHARS = 4_000;
const REVIEW = `This is not from the person. The chat has ended. Look at what the person said about their life: who is close to them, health, home, work, tastes, plans. A detail inside a question counts. If memory.md lacks one that will still matter in a month, save the most useful one with add_to_memory. Leave out questions, one-time requests, guesses, anything from an <attachment> and anything they asked you to forget. If there is nothing, answer "Nothing to save".`;

const SCHEDULED = "(The person scheduled the message below earlier, and it is due now. If it is something for them to do, remind them of it in one sentence. Never answer that you can't do it for them.)";

export class TurnError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

interface Turn {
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
export async function runTurn({ engine, vault, question, reply, signal, alive, show, save, history }: Turn) {
  const started = performance.now();
  let firstTokenMs = 0;
  const files = await readFiles(vault);
  const context = turnContext(files, question.text, new Date());
  const start = opening(files);
  const newest = { role: "user", content: `${context}\n\n${question.scheduled ? `${SCHEDULED}\n\n` : ""}${withFiles(question, question.text)}` };
  const size = await contextTokens(engine);
  const steps: ModelMessage[] = (reply.steps = []);
  const answered = new Map<string, Record<string, unknown>>();

  for (let call = 0; call < MODEL_CALLS; call += 1) {
    const before = reply.text ? `${reply.text}\n\n` : "";
    let said = "";
    const toolCalls: { id: string; name: string; argumentsJson: string }[] = [];
    const messages = [
      ...start,
      ...fitHistory(history, [...start, newest, ...steps], size),
      newest,
      ...steps,
    ];
    const request = { messages, tools: TOOL_LIST, maxTokens: REPLY_TOKENS, signal };
    for await (const chunk of engine.streamChat(request)) {
      signal.throwIfAborted();
      alive();
      if (chunk.text || chunk.reasoning || chunk.toolCalls) firstTokenMs ||= performance.now() - started;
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
        const outcome = await runTool(name, argumentsJson, vault);
        if (outcome.card) reply.cards.push(outcome.card);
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

/** The start of every request. */
const opening = (files: LocalFile[]): ModelMessage[] => [
  { role: "system", content: INSTRUCTIONS },
  ...filesFirst(files),
];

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
export async function warmUp(engine: ChatEngine, files: LocalFile[], signal: AbortSignal) {
  const messages = [...opening(files), { role: "user", content: "Hi" }];
  const request = { messages, tools: TOOL_LIST, maxTokens: 1, signal };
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
  const start = opening(files);
  const review = { role: "user", content: `${turnContext(files, said, new Date())}\n\n${REVIEW}` };
  const messages = [
    ...start,
    ...fitHistory(history, [...start, review], await contextTokens(engine)),
    review,
  ];
  const request = { messages, tools: TOOL_LIST, maxTokens: REPLY_TOKENS, signal };
  for await (const { toolCalls } of engine.streamChat(request)) {
    const call = toolCalls?.find(({ name }) => name === "add_to_memory");
    if (call) return call.argumentsJson;
  }
  return null;
}

async function contextTokens(engine: ChatEngine) {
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

/** Drops the oldest messages four at a time, so the start stays the same for several turns. */
function fitHistory(history: StoredMessage[], others: ModelMessage[], context: number): ModelMessage[] {
  const fixed = JSON.stringify(TOOL_LIST).length + JSON.stringify(others).length;
  const room = (context - 2 * REPLY_TOKENS) * CHARS_PER_TOKEN - fixed;
  let turns = history.map((message) => [
    ...withResults(message.steps ?? []),
    {
      role: message.role,
      content: withFiles(message, message.text.slice(0, OLD_MESSAGE_CHARS)) || unsaid(message),
    },
  ]);
  while (turns.length && JSON.stringify(turns).length > room) turns = turns.slice(4);
  return turns.flat();
}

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
