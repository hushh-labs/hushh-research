// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import {
  LocalInferenceError,
  type LocalChatRequest,
  type LocalChatStreamChunk,
  type LocalInferenceErrorCode,
} from "../../../../lib/desktop/local-inference-engine";
import type { LocalEngineStatus } from "../../../../lib/desktop/models";

export type SerializedEngineError = {
  message: string;
  code?: LocalInferenceErrorCode;
};

export type SerializableChatRequest = Omit<LocalChatRequest, "signal">;

export type ModelRpcMethod =
  | "model:list"
  | "model:load"
  | "model:unload"
  | "model:reset"
  | "model:stop"
  | "model:capacity"
  | "model:health";

export type ToModelProcess =
  | { id: number; method: ModelRpcMethod; args: unknown[] }
  | { streamId: number; op: "start"; request: SerializableChatRequest }
  | { streamId: number; op: "cancel" };

export type FromModelProcess =
  | { status: LocalEngineStatus }
  | { id: number; value: unknown }
  | { id: number; error: SerializedEngineError }
  | { streamId: number; chunk: LocalChatStreamChunk }
  | { streamId: number; done: true }
  | { streamId: number; error: SerializedEngineError };

export type EngineBridgeToMain =
  | { engineRpc: { id: number; method: Exclude<ModelRpcMethod, "model:stop" | "model:reset">; args: unknown[] } }
  | { engineStream: { streamId: number; op: "start"; request: SerializableChatRequest } }
  | { engineStream: { streamId: number; op: "cancel" } };

export type EngineBridgeFromMain =
  | { engineReply: { id: number; value: unknown } }
  | { engineReply: { id: number; error: SerializedEngineError } }
  | { engineChunk: { streamId: number; chunk: LocalChatStreamChunk } }
  | { engineDone: { streamId: number } }
  | { engineError: { streamId: number; error: SerializedEngineError } };

const ENGINE_ERROR_CODES = new Set<string>([
  "no_model",
  "engine_start_failed",
  "engine_stopped",
  "out_of_memory",
  "context_full",
]);

export function serializeEngineError(error: unknown): SerializedEngineError {
  if (error instanceof LocalInferenceError) {
    return { message: error.message, code: error.code };
  }
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" && ENGINE_ERROR_CODES.has(code)
      ? { message: error.message, code: code as LocalInferenceErrorCode }
      : { message: error.message };
  }
  return { message: String(error ?? "UNKNOWN") };
}

export function deserializeEngineError(error: SerializedEngineError): Error {
  if (error.code) {
    return new LocalInferenceError(error.code, error.message);
  }
  return new Error(error.message || "ENGINE_ERROR");
}
