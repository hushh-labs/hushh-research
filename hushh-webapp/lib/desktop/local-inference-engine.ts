// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

export type InferenceEngineKind = "llama_server" | "mlx_swift" | "byo_loopback";

export interface LocalModelSummary {
  id: string;
  format: "gguf" | "mlx" | "unknown";
  state: "loaded" | "loading" | "unloaded";
  contextTokens?: number;
  sizeBytes?: number;
  /** Whether it can see pictures. */
  vision?: boolean;
}

export interface LocalInferenceCapacity {
  engine: InferenceEngineKind;
  maxLoadedModels: number;
  loadedModels: number;
  gpuAccelerated: boolean;
  availableRamBytes?: number;
  availableVramBytes?: number;
}

export interface LocalInferenceHealth {
  ok: boolean;
  engine: InferenceEngineKind;
  endpointUrl: string;
  activeModelId?: string;
  detail?: string;
}

export interface LocalChatStreamChunk {
  text?: string;
  reasoning?: string;
  toolCalls?: Array<{ id: string; name: string; argumentsJson: string }>;
  finishReason?: string;
  reportedModel?: string;
  /** What the engine measured, with the last chunk. */
  timing?: LocalEngineTiming;
}

export interface LocalEngineTiming {
  readTokens: number;
  readMs: number;
  /** Still known from the request before, so not read again. */
  cachedTokens: number;
  /** Includes the model's thoughts. */
  writtenTokens: number;
  writeMs: number;
}

export interface LocalChatRequest {
  /** Leave out to use the model the person selected. */
  model?: string;
  messages: Array<Record<string, unknown>>;
  tools?: Array<Record<string, unknown>>;
  toolChoice?: "auto" | "required" | "none";
  responseFormat?: Record<string, unknown>;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export type LocalInferenceErrorCode =
  | "no_model"
  | "engine_start_failed"
  | "server_unavailable"
  | "engine_stopped"
  | "out_of_memory"
  | "context_full";

export class LocalInferenceError extends Error {
  readonly code: LocalInferenceErrorCode;

  constructor(code: LocalInferenceErrorCode, detail: string = code) {
    super(detail);
    this.name = "LocalInferenceError";
    this.code = code;
  }
}

export interface LocalInferenceEngine {
  readonly kind: InferenceEngineKind;
  listModels(): Promise<LocalModelSummary[]>;
  loadModel(modelId: string): Promise<void>;
  unloadModel(modelId: string): Promise<void>;
  streamChat(request: LocalChatRequest): AsyncIterable<LocalChatStreamChunk>;
  getCapacity(): Promise<LocalInferenceCapacity>;
  healthCheck(): Promise<LocalInferenceHealth>;
}

export interface LlamaServerConfig {
  /** 0 lets the system pick a free port, so no other program can take it first. */
  port: number;
  apiKey: string;
  modelPath: string;
  /** The other parts of the model, if it comes in several files. */
  extraPaths?: string[];
  /** Lets the model see pictures. */
  visionPath?: string;
  /** The part of a model that takes in sound. */
  projectorPath?: string;
  /** The name the server answers with, instead of the path. */
  modelId: string;
  contextTokens?: number;
  /** Memory for the chats it has already read. */
  cacheMib?: number;
  sleepIdleSeconds?: number;
  processorOnly?: boolean;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function validateLoopbackEndpoint(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Local inference endpoint must be a valid loopback URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Local inference endpoint must use http or https.");
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error("Local inference endpoint must resolve strictly to loopback.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Local inference endpoint must not contain credentials, queries, or fragments.");
  }
  return parsed;
}

export interface LlamaServerLaunchSpec {
  args: string[];
  env: Readonly<Record<string, string>>;
}

/**
 * Builds the process launch spec for llama-server with one model.
 * Passes the per-launch bearer token exclusively via LLAMA_API_KEY in child
 * process env rather than CLI argv so secrets never appear in process listings
 * or crash diagnostics.
 */
export function buildLlamaServerLaunchSpec(config: LlamaServerConfig): LlamaServerLaunchSpec {
  if (
    !Number.isInteger(config.port) ||
    (config.port !== 0 && config.port < 1024) ||
    config.port > 65535
  ) {
    throw new Error("llama-server port must be 0 or an unprivileged integer port (1024-65535).");
  }
  const token = String(config.apiKey ?? "").trim();
  if (token.length < 24) {
    throw new Error("llama-server requires a per-launch random bearer token (>= 24 chars).");
  }
  if (!config.modelPath?.trim() || !config.modelId?.trim()) {
    throw new Error("llama-server requires a model file and its id.");
  }
  const contextTokens = config.contextTokens ?? 32_768;
  if (!Number.isInteger(contextTokens) || contextTokens < 4_096) {
    throw new Error("llama-server contextTokens must be an integer of at least 4096.");
  }
  const cacheMib = config.cacheMib ?? 1_024;
  if (!Number.isInteger(cacheMib) || cacheMib < 0) {
    throw new Error("llama-server cacheMib must be a non-negative integer.");
  }
  const sleepIdleSeconds = config.sleepIdleSeconds ?? 300;
  if (!Number.isInteger(sleepIdleSeconds) || sleepIdleSeconds < 30 || sleepIdleSeconds > 3600) {
    throw new Error("llama-server sleepIdleSeconds must be between 30 and 3600.");
  }

  const args = [
    ["--host", "127.0.0.1"],
    ["--port", String(config.port)],
    ["--model", config.modelPath],
    // A list with commas in it, so a path has to be quoted.
    (config.extraPaths ?? []).flatMap((file) => ["--shard", `"${file.replaceAll('"', '""')}"`]),
    config.visionPath ? ["--mmproj", config.visionPath] : [],
    config.projectorPath ? ["--mmproj", config.projectorPath] : [],
    ["--alias", config.modelId],
    ["--ctx-size", String(contextTokens)],
    ["--parallel", "1"],
    ["--cache-ram", String(cacheMib)],
    ["--sleep-idle-seconds", String(sleepIdleSeconds)],
    ["--jinja", "--offline", "--no-ui", "--no-slots"],
    config.processorOnly ? ["--device", "none", "--n-gpu-layers", "0"] : [],
    config.processorOnly && config.projectorPath ? ["--no-mmproj-offload"] : [],
  ].flat();
  return {
    args,
    // With a router port set, the server refuses browsers and ends when its stdin closes, so it
    // never outlives the app. No router is started.
    env: Object.freeze({ LLAMA_API_KEY: token, LLAMA_SERVER_ROUTER_PORT: String(config.port) }),
  };
}
