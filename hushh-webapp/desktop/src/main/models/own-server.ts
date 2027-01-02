// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { once } from "node:events";
import { request as postLocal, type IncomingMessage } from "node:http";

import { LocalInferenceError, type LocalChatRequest } from "../../../../lib/desktop/local-inference-engine";
import { readChatStream } from "./chat-stream";

export interface ServerSelection {
  port: number;
  id: string;
}

export function serverSelection(port: unknown, id: unknown): ServerSelection {
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error("Invalid local server port.");
  if (typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/.test(id))
    throw new Error("Invalid local model name.");
  return { port, id };
}

/** Only the unlocked desktop agent can select this engine. Never shared with a phone. */
export class OwnServer {
  constructor(private readonly server: ServerSelection) {}

  async listModels() {
    return [{ id: this.server.id, format: "unknown" as const, state: "loaded" as const }];
  }

  /** A literal address, no proxy, no redirects and no retries through a different model. */
  async *streamChat({
    messages, tools, toolChoice, responseFormat, temperature, maxTokens, signal: cancel, model,
  }: LocalChatRequest) {
    const { port, id } = this.server;
    if (model !== undefined && model !== id) throw new LocalInferenceError("no_model");
    const timeout = AbortSignal.timeout(10 * 60 * 1000);
    const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
    signal.throwIfAborted();
    const call = postLocal({
      host: "127.0.0.1", port, path: "/v1/chat/completions", method: "POST",
      agent: false, signal, headers: { "content-type": "application/json" },
    });
    try {
      call.end(JSON.stringify({
        model: id, messages, tools, tool_choice: toolChoice, response_format: responseFormat,
        temperature, max_tokens: maxTokens, stream: true,
      }));
      const [answer] = (await once(call, "response")) as [IncomingMessage];
      if (answer.statusCode !== 200) throw new Error("Server refused the request.");
      yield* readChatStream(answer);
    } catch {
      cancel?.throwIfAborted();
      throw new LocalInferenceError("server_unavailable");
    } finally {
      call.destroy();
    }
  }
}
