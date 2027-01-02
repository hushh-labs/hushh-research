// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";

import { load } from "./load.mjs";

const sha256 = "a".repeat(64);
const request = { messages: [{ role: "user", content: "Hi" }] };
let createLocalEngine;
let folder;

before(async () => {
  ({ createLocalEngine } = await load("models/engine.ts"));
  folder = await mkdtemp(path.join(tmpdir(), "one-engine-"));
  const server = path.join(folder, "llama-server");
  await copyFile(path.join(import.meta.dirname, "fake-llama-server.mjs"), server);
  await chmod(server, 0o755);
  await writeFile(path.join(folder, "package.json"), '{"type":"module"}');
  await writeFile(path.join(folder, `${sha256}.gguf`), "");
  await writeFile(path.join(folder, "selected.json"), JSON.stringify({ id: "small", sha256, bytes: 1 }));
});
after(() => rm(folder, { recursive: true, force: true }));

async function withEngine(fault, use, options) {
  process.env.FAKE_ENGINE = fault;
  process.env.LLAMA_ARG_HOST = "0.0.0.0";
  const seen = [];
  const onStatus = ({ state, processor }) => seen.push(processor ? `${state} ${processor}` : state);
  const engine = createLocalEngine({ dataDir: folder, engineDir: folder, onStatus, ...options });
  try {
    await use(engine, seen);
  } finally {
    await engine.stop();
  }
}

async function answerOf(engine, extra) {
  const chunks = [];
  for await (const chunk of engine.streamChat({ ...request, ...extra })) chunks.push(chunk);
  return { text: chunks.map(({ text = "" }) => text).join(""), last: chunks.at(-1) };
}

const skip = process.platform === "win32" && "The stand-in server needs a shebang.";

test("an answer streams in, with whole tool calls at the end", { skip }, () =>
  withEngine("", async (engine, seen) => {
    const { text, last } = await answerOf(engine);
    assert.equal(text, "Grüße");
    assert.deepEqual(last, {
      finishReason: "tool_calls",
      reportedModel: "small",
      toolCalls: [{ id: "a", name: "save", argumentsJson: '{"x":1}' }],
      timing: { readTokens: 8, readMs: 40, cachedTokens: 90, writtenTokens: 5, writeMs: 50 },
    });
    assert.deepEqual(seen, ["starting graphics", "ready graphics"]);
  }),
);

for (const fault of ["graphics-start", "graphics-answer", "graphics-read"]) {
  test(`the processor takes over after ${fault} fails`, { skip }, () =>
    withEngine(fault, async (engine, seen) => {
      assert.equal((await answerOf(engine)).text, "Processor");
      assert.equal(seen.at(-1), "ready cpu");
    }),
  );
}

test("failures say what went wrong", { skip }, async () => {
  await withEngine("memory", (engine) =>
    assert.rejects(answerOf(engine), { code: "out_of_memory" }),
  );
  await withEngine("crash", (engine) =>
    assert.rejects(answerOf(engine), { code: "engine_stopped" }),
  );
  await withEngine("", (engine) =>
    assert.rejects(answerOf(engine, { model: "other" }), { code: "no_model" }),
  );
});

test("the app knows which server runs, also after a new one took over", { skip }, async () => {
  const seen = [];
  await withEngine(
    "graphics-answer",
    async (engine) => {
      await answerOf(engine);
      assert.notEqual(seen.at(-1), null);
      process.kill(seen.at(-1), 0);
    },
    { onServer: (pid) => seen.push(pid) },
  );
  assert.equal(seen.at(-1), null);
  assert.throws(() => process.kill(seen.findLast(Boolean), 0), { code: "ESRCH" });
});

test("no model server is left when the process that started it is killed", { skip }, async () => {
  const tests = JSON.stringify(path.join(import.meta.dirname, "load.mjs"));
  const places = JSON.stringify({ dataDir: folder, engineDir: folder });
  const code = `const { load } = await import(${tests});
    const { createLocalEngine } = await load("models/engine.ts");
    const engine = createLocalEngine({ ...${places}, onServer: (pid) => console.log(pid) });
    await engine.loadModel("small");
    console.log("ready");`;
  const env = { ...process.env, FAKE_ENGINE: "", LLAMA_ARG_HOST: "" };
  const owner = spawn(process.execPath, ["--input-type=module", "-e", code], { env });
  let said = "";
  for await (const text of owner.stdout) {
    said += text;
    if (said.includes("ready")) break;
  }
  const server = parseInt(said);
  process.kill(server, 0);
  owner.kill("SIGKILL");
  const isGone = () => {
    try {
      process.kill(server, 0);
      return false;
    } catch {
      return true;
    }
  };
  for (let waited = 0; !isGone() && waited < 5_000; waited += 20) await setTimeout(20);
  assert.ok(isGone());
});

test("stopping an answer ends it at once and keeps the engine", { skip }, () =>
  withEngine("slow", async (engine, seen) => {
    const signal = AbortSignal.timeout(300);
    await assert.rejects(answerOf(engine, { signal }), { name: "TimeoutError" });
    assert.equal(seen.at(-1), "ready graphics");
  }),
);
