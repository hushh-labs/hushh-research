// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** Runs a model through One's real instructions, tools and engine. See test-model.mjs. */

import type { LocalFile } from "../../lib/desktop/agent";
import { fileId, pictureChange, readFiles } from "../src/main/agent/records";
import type { Schedule, StoredMessage, Task } from "../src/main/agent/records";
import { runTurn, warmUp } from "../src/main/agent/turn";
import { toolList } from "../src/main/agent/tools";
import { createLocalEngine } from "../src/main/models/engine";
import type { OpenVault } from "../src/main/vault/store";
import { CASES } from "./model-cases";
import type { Case, Outcome } from "./model-cases";

type Engine = ReturnType<typeof createLocalEngine>;
type Kind = "picture" | "file" | "task" | "message" | "schedule";

export async function testModel(options: { dataDir: string; engineDir: string }, only?: string) {
  const engine = createLocalEngine(options);
  const failed: string[] = [];
  const seconds: number[] = [];
  const cases = Object.entries(CASES).filter(([name]) => !only || name.includes(only));
  const [model] = await engine.listModels();
  try {
    const probes = only ? null : await probe(engine);
    for (const [name, item] of cases.filter(([, { picture }]) => !picture || model?.vision)) {
      const started = performance.now();
      const outcome = await run(engine, item);
      seconds.push((performance.now() - started) / 1000);
      const passed = !outcome.error && item.passes(outcome);
      if (!passed) failed.push(name);
      const said = outcome.error ?? outcome.text.replaceAll("\n", " ").slice(0, 160);
      console.log(`${passed ? "✓" : "✗"} ${name} (${seconds.at(-1)!.toFixed(1)} s) [${outcome.tools}] ${said}`);
    }
    const of = seconds.length;
    const passed = of - failed.length;
    const semanticScorePct = Math.floor((100 * passed) / of);
    const median = seconds.sort((a, b) => a - b)[Math.floor(seconds.length / 2)];
    return { ...probes, semanticScorePct, passed, of, failed, medianSeconds: median };
  } finally {
    await engine.stop();
  }
}

/** Whether tool calls, JSON answers and streaming work at all with this model. */
async function probe(engine: Engine) {
  const ask = async (content: string, extra: object) => {
    const chunks = [];
    const messages = [{ role: "user", content }];
    for await (const chunk of engine.streamChat({ messages, maxTokens: 1_024, ...extra })) chunks.push(chunk);
    return chunks;
  };
  const called = await ask("Add a task to buy stamps.", { tools: toolList(false) });
  const call = called.at(-1)?.toolCalls?.[0];
  const schema = {
    type: "object",
    properties: { city: { type: "string" }, people: { type: "integer" } },
    required: ["city", "people"],
    additionalProperties: false,
  };
  const responseFormat = { type: "json_schema", json_schema: { name: "city", schema } };
  const json = await ask("Which city is the capital of France, and how many people live there?", { responseFormat });
  const text = json.map((chunk) => chunk.text ?? "").join("");
  return {
    toolCalling: call?.name === "create_task" && /stamps/i.test(call.argumentsJson),
    jsonSchema: isCity(text),
    streaming: json.filter((chunk) => chunk.text).length > 3,
  };
}

function isCity(text: string) {
  try {
    const { city, people } = JSON.parse(text);
    return /paris/i.test(city) && Number.isInteger(people);
  } catch {
    return false;
  }
}

async function run(engine: Engine, item: Case): Promise<Outcome & { error?: string }> {
  const vault = new Notebook();
  if (item.memory) vault.put("file", fileId("memory.md"), { name: "memory.md", text: item.memory, version: 1 });
  for (const title of item.tasks ?? []) {
    vault.put("task", `task:${title}`, { id: `task:${title}`, title, dueAt: "", completed: false, version: 1 });
  }
  const chat = (item.chat ?? []).map((text, index) => message(text, index));
  (item.earlier ?? []).map(message).forEach((entry, index) => vault.put("message", `earlier:${index}`, entry));
  const question = message(item.say, 0);
  if (item.attached) question.attachments = [{ name: "file.txt", text: item.attached }];
  if (item.picture) {
    await vault.write([pictureChange("picture:1", "chat", item.picture)]);
    question.attachments = [{ name: "note.png", text: "", pictureId: "picture:1" }];
  }
  const reply = message("", 1);
  const tools: string[] = [];
  const watched = Object.assign(Object.create(engine) as Engine, {
    async *streamChat(request: Parameters<Engine["streamChat"]>[0]) {
      for await (const chunk of engine.streamChat(request)) {
        tools.push(...(chunk.toolCalls ?? []).map(({ name }) => name));
        yield chunk;
      }
    },
  });
  // As the app does after unlocking.
  await warmUp(engine, await readFiles(vault as unknown as OpenVault), AbortSignal.timeout(300_000));
  let error: string | undefined;
  try {
    await runTurn({
      engine: watched,
      vault: vault as unknown as OpenVault,
      history: chat,
      question,
      reply,
      signal: AbortSignal.timeout(180_000),
      show() {},
      alive() {},
      save: (changes) => vault.write(changes),
    });
  } catch (problem) {
    error = String(problem);
  }
  const memory = vault.entries.get(fileId("memory.md"))?.value as LocalFile | undefined;
  return {
    text: reply.text,
    tools,
    memory: memory?.text ?? "",
    tasks: await vault.list<Task>("task"),
    schedules: await vault.list<Schedule>("schedule"),
    cards: reply.cards.length,
    error,
  };
}

const message = (text: string, index: number): StoredMessage => ({
  id: `m${index}`,
  chatId: "chat",
  role: index % 2 ? "assistant" : "user",
  text,
  createdAt: new Date().toISOString(),
  status: "done",
  cards: [],
  offers: {},
});

/** The vault without the encryption. */
class Notebook {
  readonly entries = new Map<string, { kind: Kind; value: unknown }>();

  put(kind: Kind, id: string, value: unknown) {
    this.entries.set(id, { kind, value });
  }
  async get(id: string) {
    return this.entries.get(id)?.value;
  }
  async list<Value>(kind: Kind) {
    return [...this.entries.values()].filter((entry) => entry.kind === kind).map(({ value }) => value as Value);
  }
  async write(changes: Parameters<OpenVault["write"]>[0]) {
    for (const change of changes) {
      if ("remove" in change) this.entries.delete(change.id);
      else this.put(change.kind as Kind, change.id, change.value);
    }
  }
}
