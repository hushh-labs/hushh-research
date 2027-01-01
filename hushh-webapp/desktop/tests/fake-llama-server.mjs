#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** Stands in for llama-server. FAKE_ENGINE says what goes wrong. */

import { createServer } from "node:http";

const { FAKE_ENGINE: fault, LLAMA_API_KEY: key } = process.env;
const onGraphics = !process.argv.includes("none");
if (process.env.LLAMA_ARG_HOST) process.exit(1);
if (onGraphics && fault === "graphics-start") process.exit(1);
if (fault === "memory") {
  console.error("ggml_backend_cpu_buffer_type_alloc_buffer: failed to allocate buffer");
  process.exit(1);
}

const event = (delta, finish_reason = null, rest = {}) =>
  `data: ${JSON.stringify({ model: "small", choices: [{ delta, finish_reason }], ...rest })}\n\n`;
const timings = { prompt_n: 8, prompt_ms: 40, cache_n: 90, predicted_n: 5, predicted_ms: 50 };
const part = (index, fields) => ({ tool_calls: [{ index, ...fields }] });

const server = createServer((request, response) => {
  if (request.headers.authorization !== `Bearer ${key}`) return response.writeHead(401).end("{}");
  if (onGraphics && fault === "graphics-answer") process.exit(1);
  response.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], prompt_progress: { total: 9, processed: 3 } })}\n\n`);
  if (onGraphics && fault === "graphics-read") return setTimeout(() => process.exit(1), 50);
  response.write(event({ reasoning_content: "Hm" }));
  if (fault === "crash") return setTimeout(() => process.exit(1), 50);
  if (fault === "slow") return;
  const text = Buffer.from(event({ content: onGraphics ? "Grüße" : "Processor" }));
  const middle = text.indexOf("ü") + 1;
  response.write(text.subarray(0, middle));
  setTimeout(() => {
    response.write(text.subarray(middle));
    response.write(event(part(0, { id: "a", function: { name: "save", arguments: '{"x"' } })));
    response.write(event(part(0, { function: { arguments: ":1}" } })));
    response.end(`${event({}, "tool_calls", { timings })}data: [DONE]\n\n`);
  }, 20);
}).listen(0, "127.0.0.1", () => {
  console.error(`listening on http://127.0.0.1:${server.address().port}`);
});
process.stdin.on("end", () => process.exit(1)).resume();
