// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

export type InferenceEngineKind = "llama_server" | "mlx_swift" | "byo_loopback";

export interface LocalModelSummary {
  id: string;
  format: "gguf" | "mlx" | "unknown";
  state: "loaded" | "loading" | "unloaded";
  contextTokens?: number;
  sizeBytes?: number;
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
}

export interface LocalChatRequest {
  model: string;
  messages: Array<Record<string, unknown>>;
  tools?: Array<Record<string, unknown>>;
  toolChoice?: "auto" | "required" | "none";
  responseFormat?: Record<string, unknown>;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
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

export interface LlamaServerRouterConfig {
  port: number;
  apiKey: string;
  modelsDir: string;
  modelsMax?: number;
  sleepIdleSeconds?: number;
  forceCpuFallback?: boolean;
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

export function buildLlamaServerRouterArgs(config: LlamaServerRouterConfig): string[] {
  return buildLlamaServerLaunchSpec(config).args;
}

/**
 * Builds the process launch spec for llama-server router mode.
 * Passes the per-launch bearer token exclusively via LLAMA_API_KEY in child
 * process env rather than CLI argv so secrets never appear in process listings
 * or crash diagnostics.
 */
export function buildLlamaServerLaunchSpec(config: LlamaServerRouterConfig): LlamaServerLaunchSpec {
  if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535) {
    throw new Error("llama-server port must be an unprivileged integer port (1024-65535).");
  }
  const token = String(config.apiKey ?? "").trim();
  if (token.length < 24) {
    throw new Error("llama-server requires a per-launch random bearer token (>= 24 chars).");
  }
  if (!config.modelsDir || !config.modelsDir.trim()) {
    throw new Error("llama-server router mode requires a non-empty models directory.");
  }
  const modelsMax = config.modelsMax ?? 1;
  if (!Number.isInteger(modelsMax) || modelsMax < 1 || modelsMax > 4) {
    throw new Error("llama-server modelsMax must be an integer between 1 and 4.");
  }
  const sleepIdleSeconds = config.sleepIdleSeconds ?? 300;
  if (!Number.isInteger(sleepIdleSeconds) || sleepIdleSeconds < 30 || sleepIdleSeconds > 3600) {
    throw new Error("llama-server sleepIdleSeconds must be between 30 and 3600.");
  }

  const args = [
    "--host",
    "127.0.0.1",
    "--port",
    String(config.port),
    "--models-dir",
    config.modelsDir,
    "--models-max",
    String(modelsMax),
    "--sleep-idle-seconds",
    String(sleepIdleSeconds),
    "--jinja",
  ];
  if (config.forceCpuFallback) {
    args.push("--n-gpu-layers", "0");
  }
  return {
    args,
    env: Object.freeze({ LLAMA_API_KEY: token }),
  };
}
