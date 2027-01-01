// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/**
 * The One on a computer does what contracts/agents/one_agent_parity_v1.json says.
 * consent-protocol/tests/test_one_agent_parity.py runs the same cases on the cloud One.
 */

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { load } from "./load.mjs";

const { cases } = JSON.parse(
  await readFile(path.resolve(import.meta.dirname, "../../../contracts/agents/one_agent_parity_v1.json"), "utf8"),
);
const OUTCOMES = {
  ok: "done",
  saved: "done",
  already_saved: "done",
  removed: "done",
  cancelled: "done",
  waiting_for_the_person: "waiting",
  which_one: "unclear",
};

/** This side's part of a tool, its arguments or what is expected. */
function mine(value) {
  if (value === null || typeof value !== "object" || !("desktop" in value)) return value;
  const { cloud: _cloud, desktop, ...shared } = value;
  return desktop === null || typeof desktop !== "object" ? desktop : { ...shared, ...desktop };
}

let folder, LocalVault, LocalAgent, LocalLibrary;
before(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "one-parity-"));
  ({ LocalVault } = await load("vault/vault.ts"));
  ({ LocalAgent } = await load("agent/agent.ts"));
  ({ LocalLibrary } = await load("agent/library.ts"));
});
after(() => rm(folder, { recursive: true, force: true }));

/** A model that makes the calls one after another, then answers. It ignores Stop, the agent must not. */
function engine(calls) {
  const results = [];
  return {
    results,
    listModels: async () => [],
    async *streamChat({ messages, maxTokens }) {
      if (maxTokens === 1) return;
      if (messages.at(-1).role === "tool") results.push(messages.at(-1).content);
      const call = calls.shift();
      if (call) yield { toolCalls: [{ id: `call-${calls.length}`, ...call }] };
      else yield { text: "ok" };
    },
  };
}

async function fill({ tasks = [], files = {}, core_files = {}, schedules = [] }, vault, agent) {
  await vault.opened.write([
    ...tasks.map(({ title, due_at = "", completed = false }, index) => {
      const id = `task:${index}`;
      return { id, kind: "task", value: { id, title, dueAt: due_at, completed, version: 1 } };
    }),
    ...schedules.map((title, index) => {
      const id = `schedule:${index}`;
      const value = { id, title, prompt: title, repeat: "daily", nextAt: "2099-12-20T09:00", version: 1 };
      return { id, kind: "schedule", value };
    }),
  ]);
  const library = new LocalLibrary(vault, (work) => agent.inOrder(work));
  for (const [name, words] of Object.entries(files))
    await library.add({ name, mimeType: "text/plain", bytes: Buffer.from(words), words, folderId: null });
  for (const [name, text] of Object.entries(core_files))
    assert.equal((await agent.saveFile(name, text, 0)).status, "saved");
}

for (const [index, given] of cases.entries())
  test(`${given.area}: ${given.name}`, async () => {
    const expect = mine(given.expect);
    const call = (args) => ({
      // A tool this side doesn't have is called by the other side's name.
      name: mine(given.tool) ?? given.tool.cloud,
      argumentsJson: JSON.stringify(mine(args)),
    });
    const calls = [call(given.args), ...(given.never ? [call(given.never)] : [])];
    const model = engine(calls);
    const vault = new LocalVault(path.join(folder, `${index}.db`));
    await vault.create("correct horse battery");
    const agent = new LocalAgent(vault, model, () => {});
    await fill(given.given ?? {}, vault, agent);

    if (given.never) {
      const change = agent.change.bind(agent);
      agent.change = async (changes, ...rest) => {
        const done = await change(changes, ...rest);
        if (changes.some(({ kind }) => kind === "task")) void agent.stop();
        return done;
      };
    }
    const [{ chatId }] = await agent.send("Please do it", null);
    await agent.active?.finished;
    const reply = (await agent.openChat(chatId)).at(-1);

    const seen = model.results[0] ?? "{}";
    const result = JSON.parse(seen);
    const outcome =
      reply.status === "stopped"
        ? "stopped"
        : result.code === "TOOL_UNKNOWN"
          ? "no_tool"
          : (OUTCOMES[result.status] ?? result.status);
    assert.equal(outcome, expect.outcome, seen);

    const cards = JSON.stringify(reply.cards);
    if (given.then) {
      const name = given.then === "approve" ? "confirm" : "dismiss";
      await agent.cardAction(reply.id, cards.match(new RegExp(`corefile\\.${name}:\\d+`))[0]);
    }

    if (expect.code) assert.equal(result.code, expect.code);
    // Written the way the file writes it, with a space after each colon.
    const spaced = seen.replaceAll('":', '": ');
    for (const text of expect.contains ?? []) assert.ok(spaced.includes(text), seen);
    for (const text of expect.excludes ?? []) assert.ok(!spaced.includes(text), seen);
    if (expect.undo) assert.match(cards, /"Undo"/);
    if (expect.tasks) {
      const saved = (await vault.opened.list("task")).map(({ title, dueAt, completed }) => [title, dueAt || null, completed]);
      assert.deepEqual(saved.sort(), expect.tasks.toSorted());
    }
    if (expect.schedules)
      assert.deepEqual((await vault.opened.list("schedule")).map(({ title }) => title), expect.schedules);
    const saved = Object.fromEntries((await agent.listFiles()).map(({ name, text }) => [name, text]));
    for (const [name, text] of Object.entries(expect.core_files ?? {}))
      assert.equal(saved[name].trim(), text);
    vault.close();
  });
