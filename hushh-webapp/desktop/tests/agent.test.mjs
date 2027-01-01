// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** The vault and the agent on a real database file, with a scripted model. */

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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
        export { LocalLibrary } from "./src/main/agent/library";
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
  const toolNames = [];
  const starts = [];
  return {
    starts,
    requests,
    warmUps,
    toolNames,
    listModels: async () => [],
    async *streamChat({ messages, tools, signal, maxTokens }) {
      starts.push({ first: structuredClone(messages[0]), names: (tools ?? []).map((tool) => tool.function.name) });
      if (maxTokens === 1) return void warmUps.push(structuredClone(messages));
      requests.push(structuredClone(messages));
      toolNames.push((tools ?? []).map((tool) => tool.function.name));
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

test("a chat opened just as its answer ends keeps the answer", async () => {
  const { agent, vault } = await start(scripted([say("All of it.")]));
  const [, { chatId }] = await agent.send("Hi");
  const { list } = vault.opened;
  let early = true;
  vault.opened.list = async (...asked) => {
    const found = await list.call(vault.opened, ...asked);
    if (early && asked[0] === "message") {
      early = false;
      await agent.active?.finished;
    }
    return found;
  };
  for (const time of ["first", "second"]) {
    const reply = (await agent.openChat(chatId)).at(-1);
    assert.deepEqual([reply.status, reply.text], ["done", "All of it."], time);
  }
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

test("the model hears of web search only while it is on, and always reads the same start", async () => {
  const engine = scripted();
  const { agent } = await start(engine);
  const lastStart = () => JSON.stringify(engine.starts.at(-1));
  await agent.warmUp();
  const off = lastStart();
  assert.doesNotMatch(off, /web.?search/i);
  assert.match(off, /add_to_memory/);
  await ask(agent, "What is the capital of Norway?");
  assert.equal(lastStart(), off);

  await agent.setWebSearch("wikipedia");
  await ask(agent, "Any news?");
  const on = lastStart();
  assert.match(on, /use web_search/);
  assert.ok(engine.toolNames.at(-1).includes("web_search"));
  await agent.warmUp();
  assert.equal(lastStart(), on);

  // Turning it off after a chat lets the model read the new start right away.
  await agent.setWebSearch(null);
  await new Promise((next) => setTimeout(next, 50));
  assert.equal(engine.warmUps.at(-1).at(-1).content, "Hi");
  assert.equal(lastStart(), off);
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

test("the thought is kept for the person, and the last line becomes buttons", async () => {
  const engine = scripted(
    [{ reasoning: "Short is " }, { reasoning: "best." }, say("Here is a draft. "), say("[[ne"), say("xt: Make it shorter | Add a joke]]")],
    [say("Shorter.")],
  );
  const { agent } = await start(engine);
  const shown = [];
  agent.tell = (message) => shown.push(message.text);
  const reply = await ask(agent, "Write a draft");
  assert.equal(reply.text, "Here is a draft.");
  assert.equal(reply.thinking, "Short is best.");
  assert.ok(reply.thinkingMs >= 0);
  assert.deepEqual(reply.followUps.map(({ label, prompt }) => [label, prompt]), [
    ["Make it shorter", "Make it shorter"],
    ["Add a joke", "Add a joke"],
  ]);
  assert.ok(shown.every((text) => !text.includes("[[")));
  await ask(agent, "Make it shorter", reply.chatId);
  assert.doesNotMatch(JSON.stringify(engine.requests[1]), /Short is best|\[\[next: Make it shorter \| Add a joke/);
});

test("one button, or an unfinished line, shows nothing", async () => {
  const { agent } = await start(scripted([say("Fine. [[next: Only one]]")], [say("Fine. [[next: A | ")]));
  for (const question of ["One", "Two"]) {
    const reply = await ask(agent, question);
    assert.equal(reply.text, "Fine.");
    assert.equal(reply.followUps, undefined);
  }
});

const PIXEL = "data:image/png;base64,iVBORw0KGgo=";

test("a picture stays in the vault, reaches a model that can see, and goes with its question", async () => {
  const engine = { ...scripted([say("A cat.")], [say("Black.")], [say("Still a cat.")]) };
  engine.listModels = async () => [{ state: "loaded", contextTokens: 32_768, vision: true }];
  const { agent, vault, file } = await start(engine);
  const [{ chatId, attachments }] = await agent.send("What is this?", undefined, [
    { name: "cat.png", text: "", picture: PIXEL },
  ]);
  await agent.active?.finished;
  const [{ pictureId, picture }] = attachments;
  assert.equal(picture, undefined);
  assert.equal(await agent.readPicture(pictureId), PIXEL);
  assert.equal(await agent.readPicture("file:memory.md"), null);
  await ask(agent, "What colour?", chatId);
  for (const messages of engine.requests)
    assert.equal(JSON.stringify(messages).split(PIXEL).length, 2);
  assert.ok(!(await readFile(file)).includes("iVBORw0KGgo"));

  const [first] = await agent.openChat(chatId);
  await agent.deleteExchange(first.id);
  assert.equal(await agent.readPicture(pictureId), null);
  assert.deepEqual(await vault.opened.list("picture"), []);
});

test("asking again keeps the picture, and a model without vision says so", async () => {
  const engine = { ...scripted([say("A cat.")]) };
  engine.listModels = async () => [{ state: "loaded", vision: true }];
  const { agent, vault } = await start(engine);
  const [, reply] = await agent.send("", undefined, [{ name: "cat.png", text: "", picture: PIXEL }]);
  await agent.active?.finished;
  engine.listModels = async () => [];
  const [question] = await agent.regenerate(reply.id);
  await agent.active?.finished;
  assert.equal(await agent.readPicture(question.attachments[0].pictureId), PIXEL);
  assert.equal((await vault.opened.list("picture")).length, 1);
  assert.equal((await agent.openChat(question.chatId))[1].errorCode, "no_vision");
  await assert.rejects(
    agent.send("Hi", undefined, [{ name: "x", text: "", picture: "https://example.com/a.png" }]),
    /PICTURE_INVALID/,
  );
});

async function startLibrary(engine = scripted()) {
  const { agent, vault, file } = await start(engine);
  const library = new parts.LocalLibrary(vault, (work) => agent.inOrder(work));
  const add = (name, words = "", folderId = null, bytes = Buffer.from(words)) =>
    library.add({ name, mimeType: "text/plain", bytes: new Uint8Array(bytes), words, folderId });
  const names = async () => (await library.list()).map(({ name }) => name);
  return { agent, vault, file, library, add, names };
}

test("a file comes back byte for byte, sealed on disk, and a taken name gets a number", async () => {
  const { library, add, file } = await startLibrary();
  const bytes = Buffer.alloc(7_000_001, "heliotrope!");
  const first = await add("notes.txt", "The heliotrope blooms.", null, bytes);
  assert.ok(bytes.equals(Buffer.from(await library.read(first.id))));
  assert.equal((await add("Notes.txt")).name, "Notes (2).txt");
  assert.ok(!(await readFile(file)).includes(Buffer.from("heliotrope!heliotrope!").toString("base64").slice(0, 20)));
  assert.ok(!(await readFile(file)).includes("notes.txt"));
});

test("folders hold files, can't hold themselves, and take their files along", async () => {
  const { library, add, names, vault } = await startLibrary();
  const outer = await library.createFolder("Home", null);
  const inner = await library.createFolder("Lease", outer.id);
  const lease = await add("lease.txt", "Deposit is due March 3.", inner.id);
  const old = await add("old.txt", "Old lease", inner.id);
  await assert.rejects(library.move(outer.id, inner.id), /FOLDER_INVALID/);
  await assert.rejects(library.move(lease.id, old.id), /FOLDER_INVALID/);

  await library.trash(old.id);
  await library.trash(outer.id);
  assert.deepEqual(await library.search("deposit"), []);
  await library.restore(outer.id);
  const [hit] = await library.search("deposit");
  assert.equal(hit.item.id, lease.id);
  assert.match(hit.excerpt, /March 3/);

  await library.remove(outer.id);
  assert.deepEqual(await names(), ["old.txt"]);
  await library.restore(old.id);
  assert.equal((await library.list())[0].folderId, null);
  assert.equal((await vault.opened.list("content")).length, 1);
});

test("One finds a file and reads it", async () => {
  const engine = scripted(
    [call("search_files", { query: "deposit" })],
    [call("read_file", { name: "Home/lease.txt" })],
    [say("March 3.")],
  );
  const { agent, library, add } = await startLibrary(engine);
  const home = await library.createFolder("Home", null);
  await add("lease.txt", "The deposit is due March 3.", home.id);
  await add("photo.jpg");
  assert.equal((await ask(agent, "When is the deposit due?")).text, "March 3.");
  const [, found, read] = engine.requests.map((messages) => JSON.parse(messages.at(-1).content.replace(/^<context>[^]*$/, "null")));
  assert.deepEqual([found.files_in_total, found.results[0].name, found.results[0].folder], [2, "lease.txt", "Home"]);
  assert.equal(read.content, "The deposit is due March 3.");
});

test("a backup restores everything, and the vault that was there is kept", async () => {
  const { agent, vault, add } = await startLibrary(scripted([say("Hello.")]));
  await ask(agent, "Hi");
  await add("lease.txt", "Deposit");
  const backup = path.join(folder, "My 'own' backup.onebackup");
  await writeFile(backup, "an older backup");
  assert.equal(await vault.lastBackup(), null);
  assert.equal(await vault.backUp(backup), await vault.lastBackup());
  await add("later.txt");
  vault.close();
  assert.ok(!(await readFile(backup)).includes("lease.txt"));

  const other = path.join(folder, "other", "one.db");
  await mkdir(path.dirname(other));
  const there = new parts.LocalVault(other);
  await there.create("another password");
  await assert.rejects(there.restore(backup, { password: PASSWORD }), /VAULT_UNLOCKED/);
  there.close();

  const again = new parts.LocalVault(other);
  assert.equal(await again.restore(backup, { password: "wrong password" }), false);
  assert.equal(again.state, "locked");
  assert.equal(await again.restore(backup, { password: PASSWORD }), true);
  const restored = new parts.LocalLibrary(again, (work) => work());
  const [lease, ...more] = await restored.list();
  assert.deepEqual([lease.name, more.length], ["lease.txt", 0]);
  assert.equal(Buffer.from(await restored.read(lease.id)).toString(), "Deposit");
  assert.equal((await again.opened.list("message")).length, 2);
  again.close();
  const [aside, ...rest] = (await readdir(path.dirname(other))).filter((name) => name !== "one.db");
  assert.match(aside, /^one-before-\d+\.db$/);
  assert.deepEqual(rest, []);
  const kept = new parts.LocalVault(path.join(folder, "other", aside));
  assert.equal(await kept.unlock("another password"), true);
  kept.close();
});

test("a recovery key opens a backup, and other files are refused", async () => {
  const from = new parts.LocalVault(path.join(folder, "from.db"));
  const { recoveryKey } = await from.create(PASSWORD);
  const backup = path.join(folder, "key.onebackup");
  await from.backUp(backup);
  from.close();
  const to = new parts.LocalVault(path.join(folder, "to.db"));
  const junk = path.join(folder, "junk.onebackup");
  await writeFile(junk, "not a database, only words ".repeat(200));
  await assert.rejects(to.restore(junk, { password: PASSWORD }), /BACKUP_INVALID/);
  await assert.rejects(to.restore(path.join(folder, "gone"), { password: PASSWORD }), /BACKUP_INVALID/);
  const stamp = (format) => {
    const db = new DatabaseSync(backup);
    db.exec(`PRAGMA user_version = ${format}`);
    db.close();
  };
  stamp(2);
  await assert.rejects(to.restore(backup, { password: PASSWORD }), /BACKUP_NEWER/);
  stamp(1);
  assert.equal(to.state, "none");
  assert.equal(await to.restore(backup, { recoveryKey, newPassword: "a new password" }), true);
  to.close();
  const opened = new parts.LocalVault(path.join(folder, "to.db"));
  assert.equal(await opened.unlock("a new password"), true);
  opened.close();
});

test("the Feed gets ideas once a day, from memory without private lines", async () => {
  const idea = (title) => ({ title, summary: "Do it.", why: "Because you like tea", topic: "Tea" });
  const answer = (...titles) => [say(JSON.stringify({ ideas: titles.map(idea) }))];
  const engine = scripted(answer("Try oolong", "Visit a tea garden"), [say("broken")], answer("Try oolong", "Brew cold tea"));
  const { agent, vault } = await start(engine);
  const told = [];
  const planner = new parts.Planner(vault, agent, (notice) => told.push(notice));
  assert.equal((await agent.getFeed()).status, "no_memory");
  await planner.look();
  assert.equal(engine.requests.length, 0);

  await agent.saveFile("memory.md", "# Memory\n\n- Likes tea\n- Takes medication for diabetes\n", 0);
  assert.equal((await agent.getFeed()).preparing, true);
  await planner.look();
  await planner.look();
  assert.deepEqual([engine.requests.length, told], [1, ["feed_ready"]]);
  assert.match(engine.requests[0][1].content, /Likes tea/);
  assert.doesNotMatch(engine.requests[0][1].content, /diabetes/);
  const feed = await agent.getFeed();
  assert.deepEqual([feed.status, feed.preparing, feed.cards.length], ["ready", false, 2]);
  await agent.hideFeedCard(feed.cards[1].id);

  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  await planner.look(tomorrow);
  assert.deepEqual((await agent.getFeed()).cards.map(({ title }) => title), ["Try oolong"]);
  await planner.look(new Date(tomorrow.getTime() + 2 * 60 * 60 * 1000));
  assert.deepEqual((await agent.getFeed()).cards.map(({ title }) => title), ["Brew cold tea"]);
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

test("a migrated schedule stays paused after unlock and cannot pause other records", async () => {
  const engine = scripted(
    [call("schedule_prompt", { title: "Brief", prompt: "List my tasks", first_run_at: "2090-01-06T08:00", repeat: "daily" })],
    [say("Done.")],
  );
  const { agent, vault, file } = await start(engine);
  await ask(agent, "Brief me");
  const [plan] = (await agent.listPlans()).schedules;
  await assert.rejects(agent.setSchedulePaused("task:other", true), /ARGUMENT_INVALID/);
  await agent.setSchedulePaused(plan.id, true);
  await agent.setSchedulePaused(plan.id, true);
  vault.close();
  const reopened = await start(engine, file);
  const planner = new parts.Planner(reopened.vault, reopened.agent, () => {});
  await planner.look(new Date("2090-01-06T10:00"));
  const [paused] = (await reopened.agent.listPlans()).schedules;
  assert.equal(paused.paused, true);
  assert.equal(paused.nextAt, plan.nextAt);
  assert.equal((await reopened.agent.listChats()).length, 1);
  await reopened.agent.setSchedulePaused(plan.id, false);
  assert.equal((await reopened.agent.listPlans()).schedules[0].paused, false);
});
