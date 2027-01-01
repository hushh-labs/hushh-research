// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { load } from "./load.mjs";

function makeFakeProcess(onMessage) {
  const proc = new EventEmitter();
  const sent = [];
  let killed = false;
  proc.postMessage = (message) => {
    sent.push(message);
    onMessage?.(proc, message);
  };
  proc.kill = () => {
    if (killed) return false;
    killed = true;
    queueMicrotask(() => proc.emit("exit"));
    return true;
  };
  proc.sent = sent;
  proc.isKilled = () => killed;
  return proc;
}

test("vault lock cancels agent streams while keeping the model alive when relay is active", async () => {
  const { ModelHost } = await load("models/model-host.ts");
  const procs = [];
  const statuses = [];
  const host = new ModelHost({
    fork: () => {
      const proc = makeFakeProcess((p, msg) => {
        if ("id" in msg && msg.method === "model:stop") {
          p.emit("message", { id: msg.id, value: undefined });
        }
      });
      procs.push(proc);
      return proc;
    },
    onStatus: (status) => statuses.push(status),
    keepAlive: () => true,
  });

  const agentChunks = [];
  const relayChunks = [];
  const agentDone = (async () => {
    for await (const chunk of host.engineFor("agent").streamChat({ messages: [{ role: "user", content: "vault" }] })) {
      agentChunks.push(chunk.text);
    }
  })();
  const relayDone = (async () => {
    for await (const chunk of host.engineFor("relay").streamChat({ messages: [{ role: "user", content: "phone" }] })) {
      relayChunks.push(chunk.text);
    }
  })();

  await new Promise((r) => setImmediate(r));
  assert.equal(procs.length, 1);
  const proc = procs[0];
  const agentStreamId = proc.sent[0].streamId;
  const relayStreamId = proc.sent[1].streamId;

  // Lock the vault while both streams are running.
  await host.releaseForVaultLock();

  await assert.rejects(agentDone, { code: "engine_stopped", message: "CANCELLED" });
  assert.equal(proc.isKilled(), false);
  assert.equal(host.isRunning, true);
  assert.deepEqual(
    proc.sent.filter((m) => "op" in m && m.op === "cancel").map((m) => m.streamId),
    [agentStreamId],
  );
  assert.equal(proc.sent.some((m) => "method" in m && m.method === "model:stop"), false);

  // Relay stream still finishes cleanly.
  proc.emit("message", { streamId: relayStreamId, chunk: { text: "hello phone" } });
  proc.emit("message", { streamId: relayStreamId, done: true });
  await relayDone;
  assert.deepEqual(relayChunks, ["hello phone"]);
  assert.deepEqual(agentChunks, []);

  // App quit always sends model:stop and kills the process even when keepAlive is true.
  await host.shutdown();
  assert.equal(proc.sent.some((m) => "method" in m && m.method === "model:stop"), true);
  assert.equal(proc.isKilled(), true);
  assert.equal(host.isRunning, false);
  assert.deepEqual(statuses.at(-1), { state: "off", processor: null });
});

test("vault lock stops the model process when relay is off", async () => {
  const { ModelHost } = await load("models/model-host.ts");
  let proc;
  const host = new ModelHost({
    fork: () => {
      proc = makeFakeProcess((p, msg) => {
        if ("id" in msg && msg.method === "model:stop") {
          p.emit("message", { id: msg.id, value: undefined });
        }
        if ("id" in msg && msg.method === "model:list") {
          p.emit("message", { id: msg.id, value: [] });
        }
      });
      return proc;
    },
    keepAlive: () => false,
  });

  await host.engineFor("agent").listModels();
  assert.equal(host.isRunning, true);

  await host.releaseForVaultLock();
  assert.equal(proc.sent.some((m) => "method" in m && m.method === "model:stop"), true);
  assert.equal(proc.isKilled(), true);
  assert.equal(host.isRunning, false);
});

test("cancelling a stream aborts it without stopping the model process", async () => {
  const { ModelHost } = await load("models/model-host.ts");
  let proc;
  const host = new ModelHost({
    fork: () => {
      proc = makeFakeProcess();
      return proc;
    },
    keepAlive: () => true,
  });

  const controller = new AbortController();
  const iter = (async () => {
    for await (const _chunk of host.engineFor("relay").streamChat({
      messages: [{ role: "user", content: "hi" }],
      signal: controller.signal,
    })) {
      // no chunks expected
    }
  })();

  await new Promise((r) => setImmediate(r));
  const streamId = proc.sent[0].streamId;
  controller.abort(new Error("USER_STOP"));
  await assert.rejects(iter, { message: "USER_STOP" });
  assert.deepEqual(proc.sent.at(-1), { streamId, op: "cancel" });
  assert.equal(proc.isKilled(), false);
  assert.equal(host.isRunning, true);
});

test("unexpected model process exit fails pending work and reports off status", async () => {
  const { ModelHost } = await load("models/model-host.ts");
  let proc;
  const statuses = [];
  const host = new ModelHost({
    fork: () => {
      proc = makeFakeProcess();
      return proc;
    },
    onStatus: (status) => statuses.push(status),
    keepAlive: () => true,
  });

  const rpc = host.engineFor("relay").healthCheck();
  const stream = (async () => {
    for await (const _chunk of host.engineFor("relay").streamChat({
      messages: [{ role: "user", content: "hi" }],
    })) {
      // none
    }
  })();

  await new Promise((r) => setImmediate(r));
  proc.emit("exit");

  await assert.rejects(rpc, { code: "engine_stopped" });
  await assert.rejects(stream, { code: "engine_stopped" });
  assert.equal(host.isRunning, false);
  assert.deepEqual(statuses.at(-1), { state: "off", processor: null });
});

test("serialized engine errors keep their LocalInferenceError code", async () => {
  const { serializeEngineError, deserializeEngineError } = await load("models/model-protocol.ts");
  const { LocalInferenceError } = await load("../../../lib/desktop/local-inference-engine.ts");
  const original = new LocalInferenceError("out_of_memory", "not enough VRAM");
  const restored = deserializeEngineError(serializeEngineError(original));
  assert.equal(restored.code, "out_of_memory");
  assert.equal(restored.message, "not enough VRAM");
});

test("vault lock resets local-chat KV context when relay keeps model alive", async () => {
  const { ModelHost } = await load("models/model-host.ts");
  let proc;
  const host = new ModelHost({
    fork: () => {
      proc = makeFakeProcess((p, msg) => {
        if ("id" in msg && (msg.method === "model:reset" || msg.method === "model:stop")) {
          p.emit("message", { id: msg.id, value: undefined });
        }
      });
      return proc;
    },
    keepAlive: () => true,
  });

  // Agent runs a stream, then finishes before vault lock.
  const agentTurn = (async () => {
    for await (const _chunk of host.engineFor("agent").streamChat({
      messages: [{ role: "user", content: "private local text" }],
    })) {
      // ignore
    }
  })();
  await new Promise((r) => setImmediate(r));
  const agentStreamId = proc.sent[0].streamId;
  proc.emit("message", { streamId: agentStreamId, chunk: { text: "secret" } });
  proc.emit("message", { streamId: agentStreamId, done: true });
  await agentTurn;

  await host.releaseForVaultLock();
  assert.equal(proc.sent.filter((m) => "method" in m && m.method === "model:reset").length, 1);
  assert.equal(proc.isKilled(), false);
  assert.equal(host.isRunning, true);

  // Locking again without new agent activity does not reset unnecessarily.
  await host.releaseForVaultLock();
  assert.equal(proc.sent.filter((m) => "method" in m && m.method === "model:reset").length, 1);

  await host.shutdown();
});

test("vault lock defers KV context reset until an in-flight relay stream finishes", async () => {
  const { ModelHost } = await load("models/model-host.ts");
  let proc;
  const host = new ModelHost({
    fork: () => {
      proc = makeFakeProcess((p, msg) => {
        if ("id" in msg && (msg.method === "model:reset" || msg.method === "model:stop")) {
          p.emit("message", { id: msg.id, value: undefined });
        }
      });
      return proc;
    },
    keepAlive: () => true,
  });

  const agentTurn = (async () => {
    for await (const _chunk of host.engineFor("agent").streamChat({
      messages: [{ role: "user", content: "local secret" }],
    })) {
      // ignore
    }
  })();
  const relayTurn = (async () => {
    for await (const _chunk of host.engineFor("relay").streamChat({
      messages: [{ role: "user", content: "phone question" }],
    })) {
      // ignore
    }
  })();
  await new Promise((r) => setImmediate(r));
  const relayStreamId = proc.sent[1].streamId;

  await host.releaseForVaultLock();
  await assert.rejects(agentTurn, { code: "engine_stopped", message: "CANCELLED" });
  assert.equal(proc.sent.filter((m) => "method" in m && m.method === "model:reset").length, 0);

  proc.emit("message", { streamId: relayStreamId, chunk: { text: "answer" } });
  proc.emit("message", { streamId: relayStreamId, done: true });
  await relayTurn;
  await new Promise((r) => setImmediate(r));
  assert.equal(proc.sent.filter((m) => "method" in m && m.method === "model:reset").length, 1);

  await host.shutdown();
});
