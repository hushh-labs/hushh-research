#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** Stands in for llama-server with fixed answers, so tests of the app itself are quick and always the same. */

import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import { setTimeout } from "node:timers/promises";

// The app asks this first, to learn about the graphics card.
if (process.argv.includes("--list-devices")) {
  console.log("Available devices:");
  process.exit();
}

const LONG = Array.from({ length: 60 }, (_, n) => `Paragraph ${n + 1}. ${"The harbor was quiet and the boats came home. ".repeat(4)}\n\n`).join("");

/** What it does with the newest message. A tool call is `{ tool, args }`. */
function answerTo({ role, content }) {
  if (role === "tool") return JSON.parse(content).status === "refused" ? "That wasn't saved." : "Done.";
  const text = content.slice(content.lastIndexOf("</context>") + "</context>".length).trim();
  const task = /^Add a task to (.+?)\.?$/i.exec(text);
  if (task) return { tool: "create_task", args: { title: task[1] } };
  const fact = /^Remember that (.+?)\.?$/i.exec(text);
  if (fact) return { tool: "add_to_memory", args: { memory_text: fact[1] } };
  if (/long story/i.test(text)) return LONG;
  if (/crash now/i.test(text)) return null;
  const word = /the code word is (\w+)/i.exec(text);
  return word ? `The code word is ${word[1]}.` : `You said: ${text}`;
}

const server = createServer(async (request, response) => {
  if (request.headers.authorization !== `Bearer ${process.env.LLAMA_API_KEY}`)
    return response.writeHead(401).end("{}");
  const { messages } = await json(request);
  const started = performance.now();
  const answer = answerTo(messages.at(-1));
  const send = (delta, rest = {}) =>
    response.write(`data: ${JSON.stringify({ model: "scripted", choices: [{ delta, finish_reason: null, ...rest.choice }], ...rest.event })}\n\n`);
  let words = 1;
  send({ reasoning_content: "Hm" });
  if (answer === null) {
    send({ content: "One moment" });
    await setTimeout(200);
    process.exit(1);
  }
  if (typeof answer === "string") {
    const parts = answer.match(/\S+\s*/g) ?? [];
    words = parts.length;
    for (const [index, part] of parts.entries()) {
      if (response.destroyed) return;
      send({ content: part });
      if (index % 10 === 9) await setTimeout(10);
    }
  } else {
    const call = { name: answer.tool, arguments: JSON.stringify(answer.args) };
    send({ tool_calls: [{ index: 0, id: `call-${started}`, function: call }] });
  }
  const predicted_ms = performance.now() - started;
  send({}, {
    choice: { finish_reason: typeof answer === "string" ? "stop" : "tool_calls" },
    event: { timings: { prompt_n: 1, prompt_ms: 1, cache_n: 0, predicted_n: words, predicted_ms } },
  });
  response.end("data: [DONE]\n\n");
}).listen(0, "127.0.0.1", () => console.error(`listening on http://127.0.0.1:${server.address().port}`));
process.stdin.on("end", () => process.exit(1)).resume();
