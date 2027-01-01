// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { request } from "node:http";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";

import {
  buildLlamaServerLaunchSpec,
  LocalInferenceError,
} from "../../../../lib/desktop/local-inference-engine";

const LISTENING = /listening on http:\/\/\S+:(\d+)/;
const NO_MEMORY = /out of ?(device)? ?memory|(failed|unable) to allocate/i;

export interface LlamaServerOptions {
  engineDir: string;
  modelPath: string;
  extraPaths?: string[];
  visionPath?: string;
  projectorPath?: string;
  modelId: string;
  contextTokens: number;
  processorOnly: boolean;
  cacheMib?: number;
  sleepIdleSeconds?: number;
}

export function llamaServerFile(engineDir: string) {
  return path.join(engineDir, process.platform === "win32" ? "llama-server.exe" : "llama-server");
}

/** The person's own LLAMA_ settings could open the server to others, so it never sees them. */
export function cleanEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^LLAMA_/i.test(name)));
}

/** One llama-server with one model. It ends with this process, even when that one is killed. */
export class LlamaServer {
  readonly closed: Promise<void>;
  private readonly key = randomBytes(32).toString("hex");
  private readonly process: ChildProcess;
  private readonly port: Promise<number>;
  private outOfMemory = false;
  private ended = false;

  constructor(options: LlamaServerOptions) {
    const { args, env } = buildLlamaServerLaunchSpec({ port: 0, apiKey: this.key, ...options });
    this.process = spawn(llamaServerFile(options.engineDir), args, {
      env: { ...cleanEnvironment(), ...env },
      stdio: ["pipe", "ignore", "pipe"],
      windowsHide: true,
    });
    this.closed = new Promise((resolve) => {
      const end = () => {
        this.ended = true;
        resolve();
      };
      this.process.once("error", end);
      this.process.once("close", end);
    });
    this.port = new Promise((resolve) => {
      createInterface(this.process.stderr!).on("line", (line) => {
        const port = LISTENING.exec(line)?.[1];
        if (port) resolve(Number(port));
        if (NO_MEMORY.test(line)) this.outOfMemory = true;
      });
    });
  }

  get pid() {
    return this.process.pid ?? null;
  }

  get running() {
    return !this.ended;
  }

  /** Resolves once the model is loaded: only then does the server start listening. */
  async ready() {
    await this.untilClosed(this.port);
  }

  /** A broken connection is often seen a moment before the end of the process that caused it. */
  async closedSoon() {
    await Promise.race([this.closed, setTimeout(500)]);
  }

  /** Sends JSON, or a form with a file. Plain HTTP, because the server refuses the headers that fetch adds. */
  async post(address: string, body: unknown, signal?: AbortSignal) {
    const form = body instanceof FormData ? new Response(body) : null;
    const type = form?.headers.get("content-type") ?? "application/json";
    const bytes = form ? Buffer.from(await form.arrayBuffer()) : JSON.stringify(body);
    const port = await this.untilClosed(this.port);
    const call = request({
      host: "127.0.0.1",
      port,
      path: address,
      method: "POST",
      signal,
      headers: { authorization: `Bearer ${this.key}`, "content-type": type },
    });
    call.end(bytes);
    const [response] = (await once(call, "response")) as [IncomingMessage];
    return response;
  }

  failure(code: "engine_start_failed" | "engine_stopped") {
    return new LocalInferenceError(this.outOfMemory ? "out_of_memory" : code);
  }

  async stop() {
    this.process.kill("SIGKILL");
    await this.closed;
  }

  private untilClosed<Value>(value: Promise<Value>) {
    return Promise.race([
      value,
      this.closed.then(() => {
        throw this.failure("engine_start_failed");
      }),
    ]);
  }
}
