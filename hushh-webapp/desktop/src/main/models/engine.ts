// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { existsSync } from "node:fs";
import { freemem } from "node:os";
import { json } from "node:stream/consumers";

import { LocalInferenceError } from "../../../../lib/desktop/local-inference-engine";
import type {
  LocalChatRequest,
  LocalChatStreamChunk,
  LocalInferenceEngine,
  LocalModelSummary,
} from "../../../../lib/desktop/local-inference-engine";
import type { LocalEngineStatus } from "../../../../lib/desktop/models";
import { readChatStream } from "./chat-stream";
import { LlamaServer } from "./llama-server";
import { filesOf, modelFile, readSelection } from "./selection";
import type { SelectedModel } from "./selection";

const CONTEXT_TOKENS = 32_768;
/** Part of maxTokens, so a model that thinks for too long still has room to answer. */
const THINKING_TOKENS = 1_024;

export interface LocalEngineOptions {
  /** Where the models and the person's choice are kept. */
  dataDir: string;
  /** Where llama-server is. */
  engineDir: string;
  onStatus?: (status: LocalEngineStatus) => void;
  /** The running server's process, or null once it has ended. */
  onServer?: (pid: number | null) => void;
}

interface Running {
  sha256: string;
  visionPath?: string;
  onProcessor: boolean;
  server: LlamaServer;
  ready: Promise<void>;
  stopped: boolean;
}

/** Answers with the selected model on this computer. It never asks another one. */
export class LocalEngine implements LocalInferenceEngine {
  readonly kind = "llama_server";
  private running: Running | null = null;
  /** Set once the graphics card failed. The processor does the work from then on. */
  private onProcessor = false;

  constructor(private readonly options: LocalEngineOptions) {}

  async listModels() {
    const model = this.selected();
    if (!model) return [];
    const summary: LocalModelSummary = {
      id: model.id,
      format: "gguf",
      state: this.running ? "loaded" : "unloaded",
      contextTokens: CONTEXT_TOKENS,
      sizeBytes: model.bytes,
      vision: Boolean(this.visionPath(model)),
    };
    return [summary];
  }

  async loadModel(id: string) {
    await this.serve(this.need(id));
  }

  async unloadModel() {
    await this.stop();
  }

  async *streamChat({ signal, ...request }: LocalChatRequest): AsyncGenerator<LocalChatStreamChunk> {
    const model = this.need(request.model);
    for (;;) {
      const used = await untilAborted(this.serve(model), signal);
      let answered = false;
      try {
        for await (const chunk of this.ask(used.server, model, request, signal)) {
          // An empty chunk only says that the model is still reading.
          answered ||= Object.keys(chunk).length > 0;
          yield chunk;
        }
        return;
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof LocalInferenceError) throw error;
        await used.server.closedSoon();
        if (used.server.running) throw error;
        if (used.stopped || used.onProcessor || answered) throw used.server.failure("engine_stopped");
        this.onProcessor = true;
      }
    }
  }

  async getCapacity() {
    return {
      engine: this.kind,
      maxLoadedModels: 1,
      loadedModels: this.running ? 1 : 0,
      gpuAccelerated: !this.onProcessor,
      availableRamBytes: freemem(),
    } as const;
  }

  async healthCheck() {
    const model = this.selected();
    return {
      ok: model !== null,
      engine: this.kind,
      endpointUrl: "http://127.0.0.1",
      activeModelId: this.running ? model?.id : undefined,
    } as const;
  }

  /** Ends the server at once, and with it everything it had read. */
  async stop() {
    const { running } = this;
    if (!running) return;
    running.stopped = true;
    this.running = null;
    await running.server.stop();
    this.tell("off");
  }

  private async *ask(
    server: LlamaServer,
    { reasoningEffort }: SelectedModel,
    { messages, tools, toolChoice, responseFormat, temperature, maxTokens }: LocalChatRequest,
    signal?: AbortSignal,
  ) {
    const answer = await server.post(
      "/v1/chat/completions",
      {
        messages,
        tools,
        tool_choice: toolChoice,
        response_format: responseFormat,
        temperature,
        max_tokens: maxTokens,
        reasoning_effort: reasoningEffort,
        reasoning_budget_tokens: THINKING_TOKENS,
        stream: true,
        return_progress: true,
      },
      signal,
    );
    if (answer.statusCode !== 200) {
      const { error } = (await json(answer)) as { error: { type: string; message: string } };
      if (error.type === "exceed_context_size_error") throw new LocalInferenceError("context_full");
      throw new Error(error.message);
    }
    yield* readChatStream(answer);
  }

  private selected() {
    const { dataDir } = this.options;
    const model = readSelection(dataDir);
    return model && filesOf(model).every((sha256) => existsSync(modelFile(dataDir, sha256)))
      ? model
      : null;
  }

  private need(id?: string) {
    const model = this.selected();
    if (!model || (id !== undefined && id !== model.id)) throw new LocalInferenceError("no_model");
    return model;
  }

  private async serve(model: SelectedModel): Promise<Running> {
    const { sha256, visionPath } = this.running ?? {};
    if (this.running && (sha256 !== model.sha256 || visionPath !== this.visionPath(model)))
      await this.stop();
    const running = this.running ?? this.launch(model);
    try {
      await running.ready;
      return running;
    } catch (error) {
      if (running.stopped || running.onProcessor) throw error;
      this.onProcessor = true;
      return this.serve(model);
    }
  }

  /** Only once it is on this computer. */
  private visionPath({ vision }: SelectedModel) {
    const file = vision && modelFile(this.options.dataDir, vision);
    return file && existsSync(file) ? file : undefined;
  }

  private launch(model: SelectedModel) {
    const { id, sha256, extra = [] } = model;
    const visionPath = this.visionPath(model);
    const { dataDir, engineDir } = this.options;
    const server = new LlamaServer({
      engineDir,
      modelPath: modelFile(dataDir, sha256),
      extraPaths: extra.map((part) => modelFile(dataDir, part)),
      visionPath,
      modelId: id,
      contextTokens: CONTEXT_TOKENS,
      processorOnly: this.onProcessor,
    });
    const running: Running = {
      sha256,
      visionPath,
      onProcessor: this.onProcessor,
      server,
      ready: server.ready(),
      stopped: false,
    };
    this.running = running;
    this.tell("starting");
    running.ready.then(
      () => this.running === running && this.tell("ready"),
      () => {},
    );
    this.options.onServer?.(server.pid);
    void server.closed.then(() => {
      if (!this.running || this.running === running) this.options.onServer?.(null);
      if (this.running !== running) return;
      this.running = null;
      this.tell("failed");
    });
    return running;
  }

  private tell(state: LocalEngineStatus["state"]) {
    const working = state === "starting" || state === "ready";
    this.options.onStatus?.({
      state,
      processor: working ? (this.onProcessor ? "cpu" : "graphics") : null,
    });
  }
}

export const createLocalEngine = (options: LocalEngineOptions) => new LocalEngine(options);

function untilAborted<Value>(value: Promise<Value>, signal?: AbortSignal) {
  if (!signal) return value;
  signal.throwIfAborted();
  return new Promise<Value>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    value.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
