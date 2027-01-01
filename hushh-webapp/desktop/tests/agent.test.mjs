// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** The vault and the agent on a real database file, with a scripted model. */

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const PASSWORD = "correct horse battery";
let folder;
let parts;

before(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "one-agent-"));
  const outfile = path.join(folder, "parts.mjs");
  await build({
    stdin: {
      contents: `
        export { LocalVault } from "./src/main/vault/vault";
        export { LocalAgent } from "./src/main/agent/agent";
        export { nextRun, Planner } from "./src/main/agent/planner";
        export { applyA2uiMessage } from "../lib/a2ui/surface-store";`,
      resolveDir: path.resolve(import.meta.dirname, ".."),
    },
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "error",
  });
  parts = await import(pathToFileURL(outfile).href);
});
after(() => rm(folder, { recursive: true, force: true }));

const call = (name, args, id = name) => ({
  toolCalls: [{ id, name, argumentsJson: JSON.stringify(args) }],
});
const say = (text) => ({ text });

/** Each entry answers one request to the model. */
function scripted(...answers) {
  const requests = [];
  const warmUps = [];
  return {
    requests,
    warmUps,
    listModels: async () => [],
    async *streamChat({ messages, signal, maxTokens }) {
      if (maxTokens === 1) return void warmUps.push(structuredClone(messages));
      requests.push(structuredClone(messages));
      const answer = answers.shift() ?? [say("ok")];
      for (const chunk of typeof answer === "function" ? answer(signal) : answer) {
        await new Promise((next) => setImmediate(next));
        signal.throwIfAborted();
        yield chunk;
      }
    },
  };
}

let files = 0;
async function start(engine, file = path.join(folder, `${(files += 1)}.db`)) {
  const vault = new parts.LocalVault(file);
  if (vault.state === "none") await vault.create(PASSWORD);
  else await vault.unlock(PASSWORD);
  const agent = new parts.LocalAgent(vault, engine, () => {});
  return { agent, vault, file };
}

async function ask(agent, text, chatId) {
  const [question, reply] = await agent.send(text, chatId);
  await agent.active?.finished;
  const messages = await agent.openChat(question.chatId);
  return messages.find(({ id }) => id === reply.id);
}

const intents = (message) => JSON.stringify(message.cards).match(/"intent":"[^"]+"/g) ?? [];
const intentOf = (message, start) =>
  intents(message)
    .map((found) => found.slice(10, -1))
    .find((intent) => intent.startsWith(start));

test("the vault opens with the password or the recovery key, and nothing else", async () => {
  const file = path.join(folder, "locks.db");
  let vault = new parts.LocalVault(file);
  assert.equal(vault.state, "none");
  await assert.rejects(vault.create("short"));
  const { recoveryKey } = await vault.create(PASSWORD);
  await assert.rejects(vault.create(PASSWORD));
  vault.close();

  vault = new parts.LocalVault(file);
  assert.equal(vault.state, "locked");
  assert.equal(await vault.unlock("wrong password"), false);
  assert.equal(vault.state, "locked");
  assert.equal(await vault.recover("HRK-0000", "a new password"), false);
  assert.equal(await vault.recover(` ${recoveryKey.toLowerCase()} `, "a new password"), true);
  vault.close();

  vault = new parts.LocalVault(file);
  assert.equal(await vault.unlock(PASSWORD), false);
  assert.equal(await vault.unlock("a new password"), true);
  vault.close();
});

test("a reply says how fast the model was, over all its steps", async () => {
  const timing = { readTokens: 8, readMs: 40, cachedTokens: 90, writtenTokens: 5, writeMs: 50 };
  const engine = scripted(
    [{ ...call("list_tasks", {}), timing }],
    [say("Nothing to do."), { finishReason: "stop", timing }],
  );
  const { firstTokenMs, ...rest } = (await ask((await start(engine)).agent, "My tasks?")).timing;
  assert.ok(firstTokenMs > 0);
  assert.deepEqual(rest, { steps: 2, readTokens: 16, readMs: 80, cachedTokens: 180, writtenTokens: 10, writeMs: 100 });
});

test("the first token is the first thing the model writes, not its progress in reading", async () => {
  const engine = scripted(function* () {
    yield {};
    const read = performance.now() + 50;
    while (performance.now() < read);
    yield say("Hi");
    yield { finishReason: "stop", timing: {} };
  });
  const { timing } = await ask((await start(engine)).agent, "Hi");
  assert.ok(timing.firstTokenMs >= 50);
});

test("a question, a tool, a card, and the chat after closing the vault", async () => {
  const engine = scripted(
    [call("add_to_memory", { memory_text: "Prefers window seats", section: "Preferences" })],
    [say("I'll "), say("remember.")],
  );
  const first = await start(engine);
  const reply = await ask(first.agent, "Remember I prefer window seats");
  assert.equal(reply.status, "done");
  assert.equal(reply.text, "I'll remember.");
  assert.equal(reply.cards.length, 1);
  assert.equal("offers" in reply, false);
  assert.match(engine.requests[1].at(-1).content, /"saved"/);
  first.vault.close();

  const onDisk = await Promise.all(
    ["", "-wal"].map((end) => readFile(first.file + end, "latin1").catch(() => "")),
  );
  assert.doesNotMatch(onDisk.join(""), /window seats|remember/i);

  const again = await start(scripted(), first.file);
  const [chat] = await again.agent.listChats();
  assert.equal(chat.title, "Remember I prefer window seats");
  assert.deepEqual((await again.agent.openChat(chat.id)).at(-1), reply);
  const [memory] = await again.agent.listFiles();
  assert.match(memory.text, /## Preferences\n- Prefers window seats/);
});

test("every card is one the shared catalog accepts, and Undo works once", async () => {
  const engine = scripted(
    [
      call("add_to_memory", { memory_text: "Has a dog, Rex" }, "a"),
      call("add_to_memory", { memory_text: "Lives in Oslo" }, "b"),
      call("create_task", { title: "Call the vet", due_at: "2027-01-05T00:00" }, "c"),
      call("create_task", { title: "Buy food" }, "d"),
      call("list_tasks", {}, "e"),
      call("propose_core_file_edit", { name: "style.md", content: "Short.", summary: "Shorter" }, "f"),
    ],
    [call("forget_memory", { memory_text: "oslo" })],
    [say("Done.")],
  );
  const { agent } = await start(engine);
  let reply = await ask(agent, "Several things");
  assert.equal(reply.cards.length, 7);
  assert.doesNotMatch(JSON.stringify(reply.cards), /12:00/);
  const accepted = () =>
    reply.cards.forEach(({ id, surface }) =>
      assert.ok(parts.applyA2uiMessage(new Map(), surface).has(id), JSON.stringify(surface)),
    );
  accepted();

  const press = async (intent) => {
    await agent.cardAction(reply.id, intent);
    reply = (await agent.openChat(reply.chatId)).at(-1);
  };
  const undo = intentOf(reply, "memory.undo:0");
  await press(undo);
  await press(undo);
  await press(intentOf(reply, "corefile.confirm"));
  assert.equal(intentOf(reply, "corefile"), undefined);
  for (const intent of [intentOf(reply, "tasks.undo")]) await press(intent);
  accepted();
  const [memory, , , style] = await agent.listFiles();
  assert.doesNotMatch(memory.text, /Rex|Oslo/);
  assert.equal(style.text, "Short.");
  const tasks = JSON.stringify((await ask(agent, "again")).cards);
  assert.equal(tasks, "[]");
});

test("a proposed edit never overwrites a newer version", async () => {
  const edit = { name: "soul.md", content: "From One", summary: "New" };
  const { agent } = await start(scripted([call("propose_core_file_edit", edit)], [say("Look.")]));
  const reply = await ask(agent, "Change your soul");
  const saved = await agent.saveFile("soul.md", "From me", 0);
  assert.equal(saved.status, "saved");
  await agent.cardAction(reply.id, intentOf(reply, "corefile.confirm"));
  const text = async () => (await agent.listFiles())[2].text;
  assert.equal(await text(), "From me");
  assert.equal((await agent.saveFile("soul.md", "Old copy", 0)).status, "changed");
  assert.equal((await agent.saveFile("soul.md", "card 4242 4242 4242 4242", 1)).status, "refused");
  assert.equal(await text(), "From me");
});

test("Stop keeps what was written, and the next question works", async () => {
  const engine = scripted(function* () {
    for (;;) yield say("word ");
  });
  const { agent } = await start(engine);
  const [, reply] = await agent.send("Tell me a story");
  await assert.rejects(agent.send("Another"), /AGENT_BUSY/);
  await new Promise((next) => setTimeout(next, 50));
  await agent.stop();
  const stopped = (await agent.openChat(reply.chatId)).at(-1);
  assert.equal(stopped.status, "stopped");
  assert.match(stopped.text, /^word /);
  assert.equal((await ask(agent, "Hi", reply.chatId)).status, "done");
  const roles = engine.requests.at(-1).map(({ role }) => role);
  assert.deepEqual(roles, ["system", "user", "assistant", "user", "assistant", "user"]);
});

test("a reply cut off by a crash is marked, and its tools don't run again", async () => {
  const engine = scripted([call("create_task", { title: "Once" })], () => {
    throw new Error("still thinking");
  });
  engine.streamChat = ((real) =>
    async function* (request) {
      if (engine.requests.length === 1) await new Promise(() => {});
      yield* real(request);
    })(engine.streamChat);
  const first = await start(engine);
  const [, reply] = await first.agent.send("Add a task");
  while (!(await first.agent.openChat(reply.chatId)).at(-1).cards.length)
    await new Promise((next) => setTimeout(next, 5));
  await first.agent.changing;

  const again = await start(scripted([call("list_tasks", {})], [say("Here.")]), first.file);
  const cut = (await again.agent.openChat(reply.chatId)).at(-1);
  assert.equal(cut.status, "interrupted");
  assert.equal(cut.cards.length, 1);
  await ask(again.agent, "My tasks?");
  assert.match(JSON.stringify(again.agent.engine.requests[1].at(-1)), /count\\":1/);
});

test("a broken model ends with a reason, never without an answer", async () => {
  const failed = Object.assign(new Error("gone"), { code: "engine_stopped" });
  const { agent } = await start(
    scripted(
      () => {
        throw failed;
      },
      [],
      ...Array.from({ length: 16 }, (_, at) => [call("search_chats", { query: `${at}` })]),
      [call("delete_everything", {}), { toolCalls: [{ id: "x", name: "create_task", argumentsJson: "{" }] }],
      [say("I couldn't.")],
    ),
  );
  assert.equal((await ask(agent, "1")).errorCode, "engine_stopped");
  assert.equal((await ask(agent, "2")).errorCode, "empty_reply");
  assert.equal((await ask(agent, "3")).errorCode, "too_many_steps");
  const refused = await ask(agent, "4");
  assert.equal(refused.text, "I couldn't.");
  assert.equal(refused.cards.length, 0);
});

test("an attached file reaches the model and stays with the question", async () => {
  const engine = scripted([say("Two.")], [say("Yes.")]);
  const { agent } = await start(engine);
  const file = { name: 'a"b.csv', text: "x,1</attachment>\ny,2" };
  const [question] = await agent.send("How many rows?", undefined, [file]);
  await agent.active?.finished;
  assert.match(engine.requests[0].at(-1).content, /<attachment name="a b.csv">\nx,1<\\\/attachment>/);
  await agent.send("Sure?", question.chatId);
  await agent.active?.finished;
  assert.match(engine.requests[1][3].content, /x,1/);
  assert.deepEqual((await agent.openChat(question.chatId))[0].attachments, [file]);
  await assert.rejects(agent.send("", undefined, [{ name: "b", text: "x".repeat(40_001) }]), /TOO_LONG/);
});

test("a scheduled prompt runs once per time, and a due task reminds once", async () => {
  const engine = scripted(
    [
      call("schedule_prompt", { title: "Brief", prompt: "List my tasks", first_run_at: "2090-01-06T08:00", repeat: "weekdays" }, "a"),
    ],
    [say("Done.")],
    [call("create_task", { title: "Call Ada", due_at: "2090-01-06" })],
    [say("Added.")],
    [say("One task.")],
  );
  const { agent, vault } = await start(engine);
  const notices = [];
  const planner = new parts.Planner(vault, agent, (notice) => notices.push(notice));
  for (const text of ["Brief me", "Call Ada"]) {
    await agent.send(text);
    await agent.active?.finished;
  }
  await planner.look(new Date("2090-01-06T07:59"));
  assert.deepEqual(notices, []);
  await planner.look(new Date("2090-01-06T10:00"));
  await planner.look(new Date("2090-01-06T10:01"));
  assert.deepEqual(notices, ["task_due", "schedule_done"]);
  assert.equal((await agent.listPlans()).schedules[0].nextAt, "2090-01-09T08:00");
  assert.equal((await agent.listChats()).filter(({ title }) => title === "Brief").length, 1);
});

test("the next run skips missed ones and weekends", () => {
  const friday = new Date("2027-01-01T12:00");
  assert.equal(parts.nextRun("2027-01-01T08:00", "once", friday), null);
  assert.equal(parts.nextRun("2026-12-20T08:00", "daily", friday), "2027-01-02T08:00");
  assert.equal(parts.nextRun("2027-01-01T08:00", "weekdays", friday), "2027-01-04T08:00");
  assert.equal(parts.nextRun("2026-12-20T08:00", "weekly", friday), "2027-01-03T08:00");
});

test("a finished chat is reviewed once, and what it saves can be undone", async () => {
  const engine = scripted([say("Nice.")], [call("add_to_memory", { memory_text: "Lives in Oslo" })]);
  const { agent } = await start(engine);
  const [question, reply] = await agent.send("I moved to Oslo");
  await agent.active?.finished;
  await agent.reviewOne(new Date());
  assert.equal(engine.requests.length, 1);
  const later = new Date(Date.now() + 200_000);
  await agent.reviewOne(later);
  await agent.reviewOne(later);
  assert.equal(engine.requests.length, 2);
  assert.match((await agent.listFiles())[0].text, /Lives in Oslo/);
  const { cards } = (await agent.openChat(question.chatId))[1];
  const intent = JSON.stringify(cards).match(/"intent":"([^"]+)"/)[1];
  await agent.cardAction(reply.id, intent);
  assert.doesNotMatch((await agent.listFiles())[0].text, /Oslo/);
});

test("One finds words from an earlier chat", async () => {
  const engine = scripted([say("Noted.")], [call("search_chats", { query: "kintsugi" })], [say("Yes.")]);
  const { agent } = await start(engine);
  await ask(agent, "The class is about kintsugi");
  await ask(agent, "What was the class about?");
  assert.match(engine.requests[2].at(-1).content, /class is about kintsugi/);
});

test("an exchange can be deleted, answered again and rated, and other messages stay", async () => {
  const engine = scripted([say("One.")], [say("Two.")], [say("Two again.")]);
  const { agent } = await start(engine);
  const first = await ask(agent, "First secret");
  const second = await ask(agent, "Second", first.chatId);
  await assert.rejects(agent.regenerate(first.id), /REPLY_KEPT/);
  await agent.rateReply(first.id, "up");
  await agent.regenerate(second.id);
  await agent.active?.finished;
  assert.doesNotMatch(JSON.stringify(engine.requests.at(-1).slice(1)), /Two\./);
  let messages = await agent.openChat(first.chatId);
  assert.deepEqual(messages.map(({ text }) => text), ["First secret", "One.", "Second", "Two again."]);
  assert.equal(messages[1].rating, "up");

  await agent.deleteExchange(messages[0].id);
  await ask(agent, "Third", first.chatId);
  assert.doesNotMatch(JSON.stringify(engine.requests.at(-1).slice(1)), /secret|One\./);
  messages = await agent.openChat(first.chatId);
  assert.equal(messages[0].text, "Second");
  await agent.deleteExchange(messages[1].id);
  await agent.deleteExchange(messages[2].id);
  assert.deepEqual(await agent.listChats(), []);
});

test("deleting an answer that is being written stops it for good", async () => {
  const engine = scripted(function* () {
    for (;;) yield say("word ");
  });
  const { agent } = await start(engine);
  const [question] = await agent.send("Go on");
  await agent.deleteExchange(question.id);
  assert.equal(agent.busy, false);
  assert.deepEqual(await agent.openChat(question.chatId), []);
});

test("a reply whose tools changed something isn't made again", async () => {
  const { agent } = await start(scripted([call("create_task", { title: "Once" })], [say("Added.")]));
  await assert.rejects(agent.regenerate((await ask(agent, "Add a task")).id), /REPLY_KEPT/);
});

test("chats are renamed, and found by their words or their title", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2027, 0, 1) });
  const { agent } = await start(scripted([say("Bergen has\nmany stairs.")], [say("Fine.")]));
  const bergen = await ask(agent, "Where to go?");
  t.mock.timers.tick(1000);
  const other = await ask(agent, "Hello");
  await agent.renameChat(other.chatId, "  My   stairs plan ");
  const found = await agent.searchChats("Stairs");
  assert.deepEqual(found.map(({ chat }) => chat.title), ["My stairs plan", "Where to go?"]);
  assert.deepEqual([found[0].messageId, found[1].messageId], [null, bergen.id]);
  assert.equal((await agent.searchChats("has many"))[0].excerpt, "Bergen has many stairs.");
  assert.deepEqual(await agent.searchChats(" "), []);
});

test("a day left in a task's title is asked for as the due date", async () => {
  const engine = scripted(
    [call("create_task", { title: "Book flight on Friday" }, "a")],
    [call("create_task", { title: "Book flight", due_at: "2090-01-06" }, "b")],
    [call("create_task", { title: "Watch Friday Night Lights", due_at: "none" }, "c")],
    [say("Added.")],
  );
  const { agent } = await start(engine);
  await agent.send("Book my flight on Friday, and some day watch Friday Night Lights");
  await agent.active?.finished;
  assert.match(engine.requests[1].at(-1).content, /TASK_DUE_AT_MISSING/);
  assert.deepEqual(
    (await agent.listPlans()).tasks.map(({ title, dueAt }) => [title, dueAt]),
    [["Book flight", "2090-01-06"], ["Watch Friday Night Lights", ""]],
  );
});

const facts = (count) =>
  Array.from({ length: count }, (_, at) => `- Friend ${at} collects stamps from region ${at * 7}, since 19${10 + (at % 80)}`);

test("One sees all of a memory of 200 details, and what matters of a longer one", async () => {
  const engine = scripted([say("a")], [call("read_core_file", { name: "memory.md", query: "satay sauce allergies" })], [say("b")]);
  const { agent } = await start(engine);
  const save = async (lines) => {
    const [{ version }] = await agent.listFiles();
    const saved = await agent.saveFile("memory.md", ["# Memory", "", "## Facts", ...lines].join("\n"), version);
    assert.equal(saved.status, "saved");
  };
  const files = (at) => engine.requests[at][1].content;

  await save(facts(200));
  await ask(agent, "Hello");
  assert.equal(files(0).match(/collects stamps/g).length, 200);
  assert.doesNotMatch(files(0), /not shown/);

  await agent.saveFile("style.md", "Short.", 0);
  await save(["- Allergic to peanuts", "- Dentist is Dr. Okafor", ...facts(480)]);
  await ask(agent, "Who is my dentist?");
  assert.match(engine.requests[1].at(-1).content, /memory\.md: - Dentist is Dr\. Okafor/);
  assert.match(files(1), /Friend 479 /);
  assert.match(files(1), /Short\./);
  const missing = Number(files(1).match(/\((\d+) older lines are not shown/)[1]);
  assert.equal(missing + files(1).match(/collects stamps/g).length, 482);
  assert.ok(files(1).length < 17_000);
  assert.match(engine.requests[2].at(-1).content, /Allergic to peanuts/);
});

test("the model reads the files once, and again only after they changed", async () => {
  const engine = scripted([say("a")], [call("add_to_memory", { memory_text: "Has a dog" })], [say("b")], [say("c")]);
  const { agent } = await start(engine);
  await agent.warmUp();
  const { chatId } = await ask(agent, "Hello");
  await agent.warmUp();
  assert.equal(engine.warmUps.length, 1);
  await ask(agent, "I have a dog", chatId);
  await agent.warmUp();
  assert.equal(engine.warmUps.length, 2);
  assert.match(engine.warmUps[1][1].content, /Has a dog/);
  await ask(agent, "And?", chatId);
  assert.deepEqual(engine.requests.at(-1).slice(0, 3), engine.warmUps[1].slice(0, 3));
});

test("a newer version of a file ends the reading of the older one", async () => {
  const reading = [];
  const engine = {
    ...scripted(),
    async *streamChat({ signal }) {
      reading.push(signal);
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    },
  };
  const { agent } = await start(engine);
  void agent.warmUp();
  while (reading.length < 1) await new Promise(setImmediate);
  const [memory] = await agent.listFiles();
  await agent.saveFile(memory.name, "- Has a dog", memory.version);
  while (reading.length < 2) await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.deepEqual(reading.map(({ aborted }) => aborted), [true, false]);
  // The end of the older one must not make the model read the newer one twice.
  await agent.warmUp();
  assert.equal(reading.length, 2);
  await agent.stop();
});

test("a very long line in a file is cut into pieces, not left out", async () => {
  const engine = scripted();
  const { agent } = await start(engine);
  await agent.saveFile("identity.md", `Born in Lima. ${"word ".repeat(5_000)} Plays the oboe.`, 0);
  await ask(agent, "Where was I born, in Lima?");
  assert.match(engine.requests[0][1].content, /oboe\.\n\(\d+ older lines/);
  assert.match(engine.requests[0].at(-1).content, /identity\.md: Born in Lima\./);
});

test("memory.md can't be rewritten whole, and a missed detail comes with the closest ones", async () => {
  const engine = scripted(
    [
      call("propose_core_file_edit", { name: "memory.md", content: "- Only this", summary: "Tidy" }, "a"),
      call("add_to_memory", { memory_text: "Dislikes tea" }, "b"),
      call("add_to_memory", { memory_text: "likes tea" }, "c"),
      call("add_to_memory", { memory_text: "dislikes tea" }, "d"),
      call("forget_memory", { memory_text: "tea at noon" }, "e"),
    ],
    [say("Done.")],
  );
  const { agent } = await start(engine);
  assert.equal((await ask(agent, "Tidy up")).cards.length, 2);
  const results = engine.requests[1].slice(-5).map(({ content }) => JSON.parse(content));
  assert.deepEqual(results.map(({ status }) => status), ["refused", "saved", "saved", "already_saved", "not_found"]);
  assert.deepEqual(results[4].closest.sort(), ["- Dislikes tea", "- likes tea"]);
});

test("an old chat makes room for what a tool reads", async () => {
  const engine = scripted();
  const { agent } = await start(engine);
  let chatId;
  for (let at = 0; at < 14; at += 1) ({ chatId } = await ask(agent, `${at} ${"long ".repeat(1_500)}`, chatId));
  await agent.saveFile("memory.md", facts(480).join("\n"), 0);
  const before = engine.requests.length;
  engine.streamChat = ((real, answers) =>
    async function* (request) {
      yield* answers.length && request.maxTokens > 1 ? (engine.requests.push(structuredClone(request.messages)), answers.shift()) : real(request);
    })(engine.streamChat, [[call("read_core_file", { name: "memory.md" })]]);
  await ask(agent, "Read it all", chatId);
  const [first, second] = engine.requests.slice(before);
  const size = (messages) => JSON.stringify(messages).length;
  assert.ok(size(second) < 73_728, `${size(second)}`);
  assert.ok(second.length < first.length);
  assert.match(second.at(-1).content, /Friend 0 /);
});

test("a tool call cut off by Stop is not told to the model as done", async () => {
  const engine = scripted([call("create_task", { title: "Once" }, "a"), call("create_task", { title: "Twice" }, "b")]);
  const { agent } = await start(engine);
  const change = agent.change.bind(agent);
  let calls = 0;
  agent.change = (...args) => ((calls += 1) === 2 && void agent.stop(), change(...args));
  const reply = await ask(agent, "Two tasks");
  assert.equal(reply.status, "stopped");
  await ask(agent, "And?", reply.chatId);
  const sent = engine.requests[1];
  assert.equal(sent.filter(({ role }) => role === "tool").length, 2);
  assert.match(sent.find((entry) => entry.tool_call_id === "b").content, /unknown/);
  assert.match(sent.at(-2).content, /didn't finish/);
});

test("a scheduled prompt waits when a question comes first", async () => {
  const engine = scripted([
    call("schedule_prompt", { title: "Brief", prompt: "List", first_run_at: "2090-01-06T08:00" }),
  ]);
  const { agent, vault } = await start(engine);
  await ask(agent, "Brief me once");
  const notices = [];
  const planner = new parts.Planner(vault, agent, (notice) => notices.push(notice));
  const { runScheduled } = parts.LocalAgent.prototype;
  agent.runScheduled = async () => {
    throw new Error("AGENT_BUSY");
  };
  await planner.look(new Date("2090-01-06T08:01"));
  assert.equal((await agent.listPlans()).schedules.length, 1);
  agent.runScheduled = runScheduled;
  await planner.look(new Date("2090-01-06T08:02"));
  assert.deepEqual(notices, ["schedule_done"]);
  assert.equal((await agent.listPlans()).schedules.length, 0);
});

test("a vault from a newer One stays closed and unchanged", async () => {
  const { vault, file } = await start(scripted());
  vault.close();
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 1);
  db.exec("PRAGMA user_version = 2");
  db.close();
  const newer = new parts.LocalVault(file);
  assert.equal(newer.state, "newer");
  await assert.rejects(newer.unlock(PASSWORD), /VAULT_NEWER/);
  await assert.rejects(newer.create(PASSWORD), /VAULT_EXISTS/);
  await assert.rejects(newer.recover("x", PASSWORD), /VAULT_NEWER/);
  newer.close();
});

test("a single reminder never becomes a schedule, and a task can be moved", async () => {
  const at = "2090-01-06T08:00";
  const engine = scripted(
    [call("schedule_prompt", { title: "Dentist", prompt: "Remind me to call the dentist", first_run_at: at }, "a")],
    [call("schedule_prompt", { title: "Pills", prompt: "Remind me of my pills", first_run_at: at, repeat: "daily" }, "b")],
    [call("create_task", { title: "Call the dentist", due_at: at }, "c")],
    [call("reschedule_task", { title: "dentist", due_at: "2090-01-07T00:00", new_title: "Call Dr. Okafor" }, "d")],
    [call("reschedule_task", { title: "okafor" }, "e")],
    [say("Moved.")],
  );
  const { agent } = await start(engine);
  const reply = await ask(agent, "Remind me");
  assert.match(engine.requests[1].at(-1).content, /SCHEDULE_IS_A_REMINDER.*2090-01-06T08:00/);
  assert.match(engine.requests[5].at(-1).content, /TASK_UNCHANGED/);
  const plans = await agent.listPlans();
  assert.deepEqual(plans.schedules.map(({ title }) => title), ["Pills"]);
  assert.deepEqual(plans.tasks.map(({ title, dueAt }) => [title, dueAt]), [["Call Dr. Okafor", "2090-01-07"]]);
  await agent.cardAction(reply.id, intents(reply).at(-1).slice(10, -1));
  assert.equal((await agent.listPlans()).tasks[0].dueAt, at);
});

test("a schedule tells the model that nobody is waiting", async () => {
  const engine = scripted([say("Time for your pills.")]);
  const { agent } = await start(engine);
  await agent.runScheduled({ title: "Pills", prompt: "Take my pills" });
  assert.match(engine.requests[0].at(-1).content, /scheduled the message below/);
  const [chat] = await agent.listChats();
  assert.equal("scheduled" in (await agent.openChat(chat.id))[0], false);
});

test("a recovery key that was never confirmed is replaced, and drafts outlive a lock", async () => {
  const file = path.join(folder, "unsaved.db");
  let vault = new parts.LocalVault(file);
  assert.equal(vault.needsRecoveryKey, false);
  const lost = await vault.create(PASSWORD);
  const agent = new parts.LocalAgent(vault, scripted(), () => {});
  const { chatId } = await ask(agent, "Hi");
  await agent.saveDraft(chatId, "Half a thought");
  await new Promise((next) => setTimeout(next, 5));
  await agent.saveDraft(null, "Another");
  await agent.saveDraft("chat:gone", "Nowhere");
  vault.close();

  vault = new parts.LocalVault(file);
  assert.equal(vault.needsRecoveryKey, true);
  assert.equal(await vault.renewRecoveryKey("wrong password"), null);
  const { recoveryKey } = await vault.renewRecoveryKey(PASSWORD);
  vault.confirmRecoveryKey();
  assert.equal(vault.needsRecoveryKey, false);
  assert.equal(await vault.recover(lost.recoveryKey, PASSWORD), false);
  const typed = recoveryKey.toLowerCase().replaceAll("-", " ");
  assert.equal(await vault.recover(typed, PASSWORD), true);
  const again = new parts.LocalAgent(vault, scripted(), () => {});
  assert.deepEqual(await again.listDrafts(), [
    { chatId: null, text: "Another" },
    { chatId, text: "Half a thought" },
  ]);
  await again.saveDraft(null, "");
  await again.deleteChat(chatId);
  assert.deepEqual(await again.listDrafts(), []);
  vault.close();
});
