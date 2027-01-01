// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import {
  LocalInferenceError,
  type LocalChatRequest,
  type LocalChatStreamChunk,
  type LocalInferenceCapacity,
  type LocalInferenceEngine,
  type LocalInferenceHealth,
  type LocalModelSummary,
} from "../../../../lib/desktop/local-inference-engine";
import type { LocalEngineStatus } from "../../../../lib/desktop/models";
import {
  deserializeEngineError,
  type FromModelProcess,
  type ModelRpcMethod,
  type ToModelProcess,
} from "./model-protocol";

const STOP_LIMIT_MS = 2_500;

/** Minimal process contract so tests can swap Electron's UtilityProcess for a fake. */
export interface ModelChildProcess {
  postMessage(message: ToModelProcess): void;
  kill(): boolean | void;
  on(event: "message", listener: (message: FromModelProcess) => void): unknown;
  on(event: "exit", listener: () => void): unknown;
  once(event: "exit", listener: () => void): unknown;
}

export interface ModelHostOptions {
  fork: () => ModelChildProcess;
  onStatus?: (status: LocalEngineStatus) => void;
  keepAlive?: () => boolean;
}

interface PendingRpc {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface PendingStream {
  owner: string;
  pushChunk(chunk: LocalChatStreamChunk): void;
  finish(): void;
  fail(error: Error): void;
}

/**
 * Supervises the dedicated model process independently of the vault process.
 * Locking the vault cancels only the vault's streams and keeps llama-server
 * running when keepAlive() is true (phone relay enabled). App quit always
 * stops and kills the model process.
 */
export class ModelHost {
  private running: ModelChildProcess | null = null;
  private stopping: Promise<void> | null = null;
  private resetting: Promise<void> | null = null;
  private agentRanSinceLock = false;
  private pendingContextReset = false;
  private lastId = 0;
  private lastStreamId = 0;
  private readonly pendingRpcs = new Map<number, PendingRpc>();
  private readonly pendingStreams = new Map<number, PendingStream>();
  private keepAliveCheck: () => boolean;
  private status: LocalEngineStatus = { state: "off", processor: null };

  constructor(private readonly options: ModelHostOptions) {
    this.keepAliveCheck = options.keepAlive ?? (() => false);
  }

  get currentStatus(): LocalEngineStatus {
    return this.status;
  }

  get isRunning(): boolean {
    return this.running !== null;
  }

  setKeepAlive(check: () => boolean) {
    this.keepAliveCheck = check;
  }

  engineFor(owner: string): LocalInferenceEngine {
    const host = this;
    return {
      kind: "llama_server",
      listModels: () => host.rpc<LocalModelSummary[]>("model:list", []),
      loadModel: (modelId) => host.rpc<void>("model:load", [modelId]),
      unloadModel: (modelId) => host.rpc<void>("model:unload", [modelId]),
      getCapacity: () => host.rpc<LocalInferenceCapacity>("model:capacity", []),
      healthCheck: () => host.rpc<LocalInferenceHealth>("model:health", []),
      streamChat: (request) => host.stream(owner, request),
    };
  }

  cancelOwner(owner: string) {
    for (const [streamId, stream] of [...this.pendingStreams.entries()]) {
      if (stream.owner !== owner) continue;
      this.pendingStreams.delete(streamId);
      this.running?.postMessage({ streamId, op: "cancel" });
      stream.fail(new LocalInferenceError("engine_stopped", "CANCELLED"));
    }
  }

  /** Called after the vault locks; keeps the model alive only if relay needs it. */
  async releaseForVaultLock(): Promise<void> {
    this.cancelOwner("agent");
    if (!this.keepAliveCheck()) {
      this.agentRanSinceLock = false;
      this.pendingContextReset = false;
      await this.stop();
      return;
    }
    if (this.agentRanSinceLock) {
      this.agentRanSinceLock = false;
      if (this.running) {
        if (this.pendingStreams.size > 0) {
          this.pendingContextReset = true;
        } else {
          await this.resetContext();
        }
      }
    }
  }

  /** Clears residual KV context by recycling llama-server while keeping the host process alive. */
  resetContext(): Promise<void> {
    const proc = this.running;
    if (!proc) return this.resetting ?? Promise.resolve();
    this.pendingContextReset = false;
    this.resetting ??= this.sendRpc(proc, "model:reset", [])
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        this.resetting = null;
      });
    return this.resetting;
  }

  /** Stops llama-server and terminates the model process cleanly. */
  stop(): Promise<void> {
    const proc = this.running;
    if (!proc) return this.stopping ?? Promise.resolve();
    this.stopping ??= (async () => {
      const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
      const late = new Promise<void>((resolve) => setTimeout(resolve, STOP_LIMIT_MS));
      if (this.pendingRpcs.size > 0 || this.pendingStreams.size > 0) {
        for (const streamId of [...this.pendingStreams.keys()]) {
          proc.postMessage({ streamId, op: "cancel" });
        }
      }
      await Promise.race([
        this.sendRpc(proc, "model:stop", []).catch(() => {}),
        late,
      ]);
      proc.kill();
      await Promise.race([exited, late]);
      if (this.running === proc) {
        this.handleExit();
      }
      this.stopping = null;
    })();
    return this.stopping;
  }

  /** Unconditional teardown for app quit, even when keepAlive() is true. */
  async shutdown(): Promise<void> {
    this.keepAliveCheck = () => false;
    await this.stop();
  }

  private ensureRunning(): ModelChildProcess {
    if (!this.running) {
      const proc = this.options.fork();
      this.running = proc;
      proc.on("message", (message) => this.handleMessage(proc, message));
      proc.on("exit", () => {
        if (this.running === proc) this.handleExit();
      });
    }
    return this.running;
  }

  private handleMessage(proc: ModelChildProcess, message: FromModelProcess) {
    if (this.running !== proc) return;
    if ("status" in message) {
      this.status = message.status;
      this.options.onStatus?.(message.status);
      return;
    }
    if ("streamId" in message) {
      const stream = this.pendingStreams.get(message.streamId);
      if (!stream) return;
      if ("chunk" in message) {
        stream.pushChunk(message.chunk);
      } else if ("done" in message) {
        this.pendingStreams.delete(message.streamId);
        stream.finish();
        this.maybeRunPendingReset();
      } else {
        this.pendingStreams.delete(message.streamId);
        stream.fail(deserializeEngineError(message.error));
        this.maybeRunPendingReset();
      }
      return;
    }
    const call = this.pendingRpcs.get(message.id);
    if (!call) return;
    this.pendingRpcs.delete(message.id);
    if ("error" in message) {
      call.reject(deserializeEngineError(message.error));
    } else {
      call.resolve(message.value);
    }
  }

  private maybeRunPendingReset() {
    if (this.pendingContextReset && this.pendingStreams.size === 0 && this.running) {
      void this.resetContext();
    }
  }

  private handleExit() {
    this.running = null;
    this.agentRanSinceLock = false;
    this.pendingContextReset = false;
    const stopped = new LocalInferenceError("engine_stopped");
    for (const call of this.pendingRpcs.values()) call.reject(stopped);
    this.pendingRpcs.clear();
    for (const stream of this.pendingStreams.values()) stream.fail(stopped);
    this.pendingStreams.clear();
    this.status = { state: "off", processor: null };
    this.options.onStatus?.(this.status);
  }

  private async rpc<Result>(method: ModelRpcMethod, args: unknown[]): Promise<Result> {
    if (this.stopping) await this.stopping;
    if (this.resetting) await this.resetting;
    const proc = this.ensureRunning();
    return (await this.sendRpc(proc, method, args)) as Result;
  }

  private sendRpc(proc: ModelChildProcess, method: ModelRpcMethod, args: unknown[]) {
    const id = (this.lastId += 1);
    return new Promise<unknown>((resolve, reject) => {
      this.pendingRpcs.set(id, { resolve, reject });
      proc.postMessage({ id, method, args });
    });
  }

  private async *stream(
    owner: string,
    { signal, ...request }: LocalChatRequest,
  ): AsyncGenerator<LocalChatStreamChunk> {
    signal?.throwIfAborted();
    if (this.stopping) await this.stopping;
    if (this.resetting) await this.resetting;
    signal?.throwIfAborted();

    if (owner === "agent") {
      this.agentRanSinceLock = true;
    }

    const proc = this.ensureRunning();
    const streamId = (this.lastStreamId += 1);
    const queue: Array<LocalChatStreamChunk> = [];
    let ended = false;
    let failure: unknown = null;
    let wake: (() => void) | null = null;

    const notify = () => {
      const fn = wake;
      wake = null;
      fn?.();
    };

    this.pendingStreams.set(streamId, {
      owner,
      pushChunk(chunk) {
        queue.push(chunk);
        notify();
      },
      finish() {
        ended = true;
        notify();
      },
      fail(error) {
        failure = error;
        ended = true;
        notify();
      },
    });

    const onAbort = () => {
      if (this.pendingStreams.has(streamId)) {
        this.pendingStreams.delete(streamId);
        this.running?.postMessage({ streamId, op: "cancel" });
        this.maybeRunPendingReset();
      }
      failure = signal?.reason ?? new Error("CANCELLED");
      ended = true;
      notify();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      proc.postMessage({ streamId, op: "start", request });
      for (;;) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        if (ended) {
          if (failure !== null) throw failure;
          return;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (this.pendingStreams.has(streamId)) {
        this.pendingStreams.delete(streamId);
        this.running?.postMessage({ streamId, op: "cancel" });
        this.maybeRunPendingReset();
      }
    }
  }
}
