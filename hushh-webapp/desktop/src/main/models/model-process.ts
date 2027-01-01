// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/**
 * Dedicated local model engine process. Owns llama-server independently from
 * the vault process so locking the vault clears vault memory without stopping
 * an active phone relay. Stopped explicitly when relay is off and before quit.
 */
import { createLocalEngine } from "./engine";
import {
  serializeEngineError,
  type FromModelProcess,
  type ModelRpcMethod,
  type SerializableChatRequest,
  type ToModelProcess,
} from "./model-protocol";

const [dataDir, engineDir] = process.argv.slice(2);
const post = (message: FromModelProcess) => process.parentPort.postMessage(message);

const engine = createLocalEngine({
  dataDir,
  engineDir,
  onStatus: (status) => post({ status }),
});

const streams = new Map<number, AbortController>();

function abortAllStreams() {
  for (const controller of streams.values()) {
    controller.abort(new Error("ENGINE_STOPPED"));
  }
  streams.clear();
}

const text = (value: unknown) => {
  if (typeof value !== "string") throw new Error("ARGUMENT_INVALID");
  return value;
};

const handlers: Record<ModelRpcMethod, (...args: unknown[]) => unknown> = {
  "model:list": () => engine.listModels(),
  "model:load": (id) => engine.loadModel(text(id)),
  "model:unload": () => engine.unloadModel(),
  "model:reset": async () => {
    await engine.stop();
  },
  "model:stop": async () => {
    abortAllStreams();
    await engine.stop();
  },
  "model:capacity": () => engine.getCapacity(),
  "model:health": () => engine.healthCheck(),
};

async function runStream(streamId: number, request: SerializableChatRequest) {
  const controller = new AbortController();
  streams.set(streamId, controller);
  try {
    for await (const chunk of engine.streamChat({ ...request, signal: controller.signal })) {
      if (controller.signal.aborted) break;
      post({ streamId, chunk });
    }
    if (!controller.signal.aborted) {
      post({ streamId, done: true });
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      post({ streamId, error: serializeEngineError(error) });
    }
  } finally {
    if (streams.get(streamId) === controller) {
      streams.delete(streamId);
    }
  }
}

process.parentPort.on("message", async ({ data }) => {
  const message = data as ToModelProcess;
  if ("streamId" in message) {
    if (message.op === "cancel") {
      const controller = streams.get(message.streamId);
      if (controller) {
        streams.delete(message.streamId);
        controller.abort(new Error("CANCELLED"));
      }
      return;
    }
    void runStream(message.streamId, message.request);
    return;
  }
  try {
    const value = await handlers[message.method](...message.args);
    post({ id: message.id, value });
  } catch (error) {
    post({ id: message.id, error: serializeEngineError(error) });
  }
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  abortAllStreams();
  void engine.stop().finally(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
