// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type {
  LocalChatStreamChunk,
  LocalEngineTiming,
} from "../../../../lib/desktop/local-inference-engine";

interface ToolCallPart {
  index: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

/** llama-server's names. */
interface Timings {
  prompt_n: number;
  prompt_ms: number;
  cache_n: number;
  predicted_n: number;
  predicted_ms: number;
}

interface StreamEvent {
  model?: string;
  timings?: Timings;
  error?: { message?: string };
  prompt_progress?: object;
  choices?: {
    delta?: { content?: string; reasoning_content?: string; tool_calls?: ToolCallPart[] };
    finish_reason?: string | null;
  }[];
}

const timingOf = (timings: Timings): LocalEngineTiming => ({
  readTokens: timings.prompt_n,
  readMs: timings.prompt_ms,
  cachedTokens: timings.cache_n,
  writtenTokens: timings.predicted_n,
  writeMs: timings.predicted_ms,
});

async function* dataLines(body: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder();
  let rest = "";
  let received = 0;
  for await (const bytes of body) {
    received += bytes.byteLength;
    if (received > 16 * 1024 ** 2) throw new Error("The model response was too large.");
    const lines = (rest + decoder.decode(bytes, { stream: true })).split("\n");
    rest = lines.pop()!;
    for (const line of lines) if (line.startsWith("data: ")) yield line.slice(6).trimEnd();
  }
}

/** Reads a streamed chat completion. Tool calls come out whole, with the last chunk. */
export async function* readChatStream(
  body: AsyncIterable<Uint8Array>,
): AsyncGenerator<LocalChatStreamChunk> {
  const calls: { id: string; name: string; argumentsJson: string }[] = [];
  for await (const data of dataLines(body)) {
    if (data === "[DONE]") return;
    const event = JSON.parse(data) as StreamEvent;
    if (event.error) throw new Error(event.error.message);
    // Reading a long question can take minutes on a slow computer. Without a sign of life it looks stuck.
    if (event.prompt_progress) yield {};
    const choice = event.choices?.[0];
    if (!choice) continue;
    const { content, reasoning_content: reasoning, tool_calls: parts = [] } = choice.delta ?? {};
    for (const part of parts) {
      if (!Number.isSafeInteger(part.index) || part.index < 0 || part.index >= 128)
        throw new Error("Invalid model tool call.");
      const call = (calls[part.index] ??= { id: "", name: "", argumentsJson: "" });
      call.id ||= part.id ?? "";
      call.name += part.function?.name ?? "";
      call.argumentsJson += part.function?.arguments ?? "";
    }
    if (content) yield { text: content };
    if (reasoning) yield { reasoning };
    if (choice.finish_reason) {
      yield {
        finishReason: choice.finish_reason,
        reportedModel: event.model,
        ...(calls.length > 0 && { toolCalls: calls }),
        ...(event.timings && { timing: timingOf(event.timings) }),
      };
    }
  }
  throw new Error("The stream ended early.");
}
