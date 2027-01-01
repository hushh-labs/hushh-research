// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { load } from "./load.mjs";

function makeX25519Pair() {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  return {
    privateKey,
    publicKeyB64: spki.subarray(spki.length - 32).toString("base64"),
  };
}

/** Deterministic in-memory mock pod WebSocket (zero TCP port binding). */
function createInMemoryPod() {
  const clients = [];
  let onConnect;

  function createSocket(options, handlers) {
    const waiters = [];
    const queue = [];
    const closeWaiters = [];
    let closedInfo = null;
    let open = false;
    const parsedUrl = new URL(options.url);

    const resolveClose = (code, reason = "") => {
      if (closedInfo) return;
      closedInfo = { code, reason };
      open = false;
      while (closeWaiters.length) closeWaiters.shift()(closedInfo);
      queueMicrotask(() => handlers.onClose(code, reason));
    };

    const serverSide = {
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      authorization: options.headers?.Authorization ?? "",
      sendJson(value) {
        if (closedInfo) return;
        const text = JSON.stringify(value);
        queueMicrotask(() => {
          if (!closedInfo) handlers.onMessage(text);
        });
      },
      close(code, reason = "") {
        resolveClose(code, reason);
      },
      nextJson(timeoutMs = 5_000) {
        if (queue.length > 0) return Promise.resolve(queue.shift());
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Timed out waiting for frame")), timeoutMs);
          waiters.push((value) => {
            clearTimeout(timer);
            resolve(value);
          });
        });
      },
      waitClose(timeoutMs = 5_000) {
        if (closedInfo) return Promise.resolve(closedInfo);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Timed out waiting for close")), timeoutMs);
          closeWaiters.push((info) => {
            clearTimeout(timer);
            resolve(info);
          });
        });
      },
    };

    clients.push(serverSide);
    queueMicrotask(() => {
      if (closedInfo) return;
      open = true;
      handlers.onOpen?.();
      onConnect?.(serverSide);
    });

    return {
      get isOpen() {
        return open && !closedInfo;
      },
      sendText(text) {
        if (!open || closedInfo) throw new Error("WebSocket is not open.");
        const parsed = JSON.parse(text);
        if (waiters.length > 0) waiters.shift()(parsed);
        else queue.push(parsed);
      },
      close(code = 1000, reason = "") {
        resolveClose(code, reason);
      },
    };
  }

  return {
    clients,
    createSocket,
    nextClient() {
      return new Promise((resolve) => {
        onConnect = resolve;
      });
    },
  };
}

function makeFakeVault() {
  return {
    encryptString: (text) => Buffer.from(`enc:${Buffer.from(text, "utf8").toString("base64")}`, "utf8"),
    decryptString: (cipher) => {
      const raw = cipher.toString("utf8");
      if (!raw.startsWith("enc:")) throw new Error("corrupt");
      return Buffer.from(raw.slice(4), "base64").toString("utf8");
    },
  };
}

function makeModelsStatus(overrides = {}) {
  return {
    computer: { memoryBytes: 16e9, freeMemoryBytes: 8e9, freeDiskBytes: 50e9, graphics: null },
    selectedId: "gemma-4-test",
    engine: { state: "off", processor: null },
    models: [
      {
        id: "gemma-4-test",
        displayName: "Gemma 4 Test",
        summary: "",
        license: "Apache-2.0",
        bytes: 4e9,
        fit: "recommended",
        speed: "fast",
        needsMemoryBytes: 6e9,
        closeApps: false,
        tested: true,
        state: "ready",
        receivedBytes: 4e9,
      },
    ],
    ...overrides,
  };
}

test("relay settings default off and open at login supports mac/win and linux autostart", async () => {
  const { RelaySettingsStore, applyOpenAtLogin, linuxAutostartPath, shouldHideOnClose, detectTrayAvailability } =
    await load("relay/settings.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "one-relay-settings-"));
  try {
    const store = new RelaySettingsStore(dir);
    assert.deepEqual(store.current, {
      enabled: false,
      openAtLogin: false,
      openAtLoginOffered: false,
    });
    store.update({ enabled: true });
    const reloaded = new RelaySettingsStore(dir);
    assert.equal(reloaded.current.enabled, true);
    assert.equal(reloaded.current.openAtLogin, false);

    const calls = [];
    applyOpenAtLogin(true, {
      platform: "darwin",
      executablePath: "/Applications/One.app",
      setLoginItemSettings: (s) => calls.push(s),
    });
    assert.deepEqual(calls, [{ openAtLogin: true }]);

    applyOpenAtLogin(true, {
      platform: "linux",
      executablePath: "/usr/bin/one-dev",
      configHomeDir: dir,
    });
    const autostart = linuxAutostartPath(dir);
    assert.equal(existsSync(autostart), true);
    assert.match(readFileSync(autostart, "utf8"), /Exec="\/usr\/bin\/one-dev"/);
    applyOpenAtLogin(false, {
      platform: "linux",
      executablePath: "/usr/bin/one-dev",
      configHomeDir: dir,
    });
    assert.equal(existsSync(autostart), false);

    // Close-window policy across platforms.
    assert.equal(shouldHideOnClose({ platform: "darwin", relayEnabled: false, trayAvailable: false }), true);
    assert.equal(shouldHideOnClose({ platform: "win32", relayEnabled: false, trayAvailable: false }), true);
    assert.equal(shouldHideOnClose({ platform: "linux", relayEnabled: false, trayAvailable: true }), false);
    assert.equal(shouldHideOnClose({ platform: "linux", relayEnabled: true, trayAvailable: false }), false);
    assert.equal(shouldHideOnClose({ platform: "linux", relayEnabled: true, trayAvailable: true }), true);
    assert.equal(detectTrayAvailability({ platform: "linux", trayCreated: false }).supported, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("linux pairing refuses basic_text, unknown, and locked keyrings without writing files", async () => {
  const { RelayPairingStore, RelayKeyringError, validateRelayPodUrl } = await load("relay/pairing.ts");
  const pod = makeX25519Pair();
  const sample = {
    podUrl: "https://pod.example.hussh.ai",
    podPublicKey: pod.publicKeyB64,
    podKeyId: "pk_1",
    hushhId: "hushh_1",
    deviceId: "tdv_desktop_1",
    sessionId: "sid_1",
    sessionToken: "pst1.secret.token",
    epoch: 1,
  };

  for (const [backend, expectedCode] of [
    ["basic_text", "KEYRING_PLAINTEXT_REFUSED"],
    ["locked", "KEYRING_LOCKED"],
    ["unknown", "KEYRING_UNAVAILABLE"],
  ]) {
    const dir = mkdtempSync(path.join(tmpdir(), "one-relay-keyring-"));
    try {
      const store = new RelayPairingStore(dir, () => backend, makeFakeVault());
      assert.throws(
        () => store.save(sample),
        (err) => err instanceof RelayKeyringError && err.code === expectedCode,
      );
      assert.equal(existsSync(path.join(dir, "relay-pairing.enc")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Allowed backend stores only encrypted blob (no plaintext token on disk).
  const dir = mkdtempSync(path.join(tmpdir(), "one-relay-keyring-ok-"));
  try {
    const store = new RelayPairingStore(dir, () => "linux_libsecret", makeFakeVault());
    const summary = store.save(sample);
    assert.equal(summary.deviceId, "tdv_desktop_1");
    assert.equal(summary.podUrl, "wss://pod.example.hussh.ai");
    const raw = readFileSync(path.join(dir, "relay-pairing.enc"), "utf8");
    assert.equal(raw.includes("pst1.secret.token"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  assert.throws(() => validateRelayPodUrl("ws://pod.example.hussh.ai"));
  assert.equal(validateRelayPodUrl("ws://127.0.0.1:8080"), "ws://127.0.0.1:8080");
});

test("eligibility gate rejects slow, missing-model, and insecure-keyring setups", async () => {
  const { evaluateRelayEligibility } = await load("relay/eligibility.ts");
  const relayConstants = await load("../../../lib/desktop/relay.ts");
  assert.equal(relayConstants.RELAY_FIRST_OUTPUT_TIMEOUT_MS, 95_000);
  assert.equal(relayConstants.RELAY_TOTAL_TIMEOUT_MS, 120_000);
  assert.ok(relayConstants.RELAY_HEARTBEAT_INTERVAL_MS < 120_000);

  assert.equal(evaluateRelayEligibility(makeModelsStatus(), "macos_keychain").eligible, true);
  assert.equal(evaluateRelayEligibility(null, "macos_keychain").reason, "no_model");

  const slow = makeModelsStatus();
  slow.models[0].fit = "slow";
  slow.models[0].speed = "slow";
  assert.equal(evaluateRelayEligibility(slow, "macos_keychain").reason, "model_too_slow");

  assert.equal(evaluateRelayEligibility(makeModelsStatus(), "basic_text").reason, "keyring_plaintext_refused");
  assert.equal(evaluateRelayEligibility(makeModelsStatus(), "locked").reason, "keyring_locked");
  assert.equal(evaluateRelayEligibility(makeModelsStatus(), "unknown").reason, "keyring_unavailable");
});

test("relay streams sealed answers, honors cancel, enforces timeout, rejects non-inference, and cuts off revoked devices", async () => {
  const { RelayClient } = await load("relay/relay-client.ts");
  const env = await load("../../../lib/desktop/puppy-envelope.ts");
  const podKey = makeX25519Pair();
  const deviceKey = makeX25519Pair();

  const mockPod = createInMemoryPod();
  const { clients } = mockPod;
  const baseUrl = "wss://pod.example.hussh.ai";

  const pairing = {
    podUrl: baseUrl,
    podPublicKey: podKey.publicKeyB64,
    podKeyId: "pk_test",
    hushhId: "hushh_owner",
    deviceId: "tdv_mac_1",
    sessionId: "sid_test",
    sessionToken: "pst1.device.bearer",
    epoch: 3,
    deviceKeySeedB64: deviceKey.publicKeyB64,
    pairedAtMs: Date.now(),
  };

  async function handshake(client) {
    assert.equal(client.path, "/api/one/puppy/relay");
    assert.equal(client.authorization, "Bearer pst1.device.bearer");
    const hello = await client.nextJson();
    assert.equal(hello.type, "relay.hello");
    assert.equal(hello.role, "device");
    assert.equal(hello.deviceId, "tdv_mac_1");
    assert.equal(hello.model, "gemma-4-test");
    assert.deepEqual(hello.capabilities, ["tool_calling", "json_schema", "streaming"]);

    const frameKey = env.deriveFrameKeyPodSide(podKey.privateKey, hello.deviceEphemeralPublicKey);
    const envelope = new env.PuppyEnvelope(frameKey, {
      hushhId: pairing.hushhId,
      deviceId: pairing.deviceId,
      sessionId: pairing.sessionId,
      epoch: pairing.epoch,
    });
    client.sendJson({
      type: "relay.ready",
      role: "device",
      epoch: pairing.epoch,
      podKeyId: pairing.podKeyId,
      sessionExpiresAt: Date.now() + 3600_000,
      sealed: true,
      idleGraceSeconds: null,
    });
    let inSeq = 1;
    let outSeq = 0;
    const readSealed = async () => {
      const raw = await client.nextJson();
      const inner = envelope.open(raw, env.DIR_DEVICE_TO_POD, inSeq);
      inSeq += 1;
      return inner;
    };
    const sendSealed = (frame) => {
      outSeq += 1;
      client.sendJson(envelope.seal(frame, env.DIR_POD_TO_DEVICE, outSeq));
    };
    const catalog = await readSealed();
    assert.equal(catalog.type, "model.catalog");
    assert.equal(catalog.status, "available");
    assert.equal(catalog.defaultModel, "gemma-4-test");
    return { readSealed, sendSealed };
  }

  {
    // 1. Streaming, tool calls, cancel, timeout, heartbeat, and revocation.
    let cancelObserved = false;
    const states = [];
    const revokedReasons = [];
    const engine = {
      kind: "llama_server",
      async *streamChat({ messages, signal }) {
        const prompt = String(messages.at(-1)?.content ?? "");
        if (prompt === "stream") {
          yield { text: "Hello " };
          yield { text: "phone." };
          return;
        }
        if (prompt === "tool") {
          yield { toolCalls: [{ id: "tc_1", name: "list_tasks", argumentsJson: '{"limit":2}' }] };
          return;
        }
        if (prompt === "cancel" || prompt === "timeout") {
          await new Promise((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => {
                if (prompt === "cancel") cancelObserved = true;
                reject(signal.reason);
              },
              { once: true },
            );
          });
        }
      },
    };

    const podReady = mockPod.nextClient();
    const client = new RelayClient({
      pairing,
      engine,
      getModelId: () => "gemma-4-test",
      onState: (s) => states.push(s),
      onRevoked: (r) => revokedReasons.push(r),
      heartbeatIntervalMs: 80,
      firstOutputTimeoutMs: 120,
      totalTimeoutMs: 300,
      reconnectBaseMs: 50,
      createSocket: mockPod.createSocket,
    });
    client.start();
    const socket1 = await podReady;
    const { readSealed, sendSealed } = await handshake(socket1);

    // Heartbeat arrives inside contract.
    const beat = await readSealed();
    assert.equal(beat.type, "relay.heartbeat");
    assert.equal(beat.status, "ready");

    // Stream answer.
    sendSealed({
      type: "inference.request",
      requestId: "r_stream",
      deviceId: pairing.deviceId,
      messages: [{ role: "user", text: "stream" }],
    });
    const frames = [];
    while (frames.length < 3) {
      const next = await readSealed();
      if (next.type !== "relay.heartbeat") frames.push(next);
    }
    assert.deepEqual(
      frames.map((f) => [f.type, f.text]),
      [
        ["inference.delta", "Hello "],
        ["inference.delta", "phone."],
        ["inference.done", undefined],
      ],
    );

    // Tool call completes as inference.result.
    sendSealed({
      type: "inference.request",
      requestId: "r_tool",
      deviceId: pairing.deviceId,
      messages: [{ role: "user", text: "tool" }],
    });
    let toolFrame;
    for (;;) {
      const f = await readSealed();
      if (f.type !== "relay.heartbeat") {
        toolFrame = f;
        break;
      }
    }
    assert.equal(toolFrame.type, "inference.result");
    assert.deepEqual(toolFrame.functionCalls, [{ id: "tc_1", name: "list_tasks", args: { limit: 2 } }]);

    // Cancel request aborts local engine immediately without dropping link.
    sendSealed({
      type: "inference.request",
      requestId: "r_cancel",
      deviceId: pairing.deviceId,
      messages: [{ role: "user", text: "cancel" }],
    });
    await new Promise((r) => setTimeout(r, 30));
    sendSealed({ type: "inference.cancel", requestId: "r_cancel" });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(cancelObserved, true);

    // Timeout request emits PUPPY_TIMEOUT.
    sendSealed({
      type: "inference.request",
      requestId: "r_timeout",
      deviceId: pairing.deviceId,
      messages: [{ role: "user", text: "timeout" }],
    });
    let timeoutFrame;
    for (;;) {
      const f = await readSealed();
      if (f.type === "inference.error") {
        timeoutFrame = f;
        break;
      }
    }
    assert.equal(timeoutFrame.requestId, "r_timeout");
    assert.equal(timeoutFrame.code, "PUPPY_TIMEOUT");

    // Revocation cuts off immediately and never reconnects.
    const countBeforeRevoke = clients.length;
    socket1.close(1008, "revoked");
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(revokedReasons.length, 1);
    assert.equal(states.at(-1), "revoked");
    assert.equal(clients.length, countBeforeRevoke);
    client.stop();

    // 2. Non-inference frame closes fail-closed with 1008.
    const podReady2 = mockPod.nextClient();
    const client2 = new RelayClient({
      pairing,
      engine,
      getModelId: () => "gemma-4-test",
      onState: () => {},
      onRevoked: () => {},
      heartbeatIntervalMs: 5_000,
      createSocket: mockPod.createSocket,
    });
    client2.start();
    const socket2 = await podReady2;
    const ch2 = await handshake(socket2);
    ch2.sendSealed({ type: "machine.exec", command: "whoami" });
    const closeInfo = await socket2.waitClose();
    assert.equal(closeInfo.code, 1008);
    client2.stop();
  }
});

test("relay controller keeps model alive only while enabled and stops it when toggled off while locked", async () => {
  const { RelayController } = await load("relay/relay-controller.ts");
  const { RelayPairingStore } = await load("relay/pairing.ts");
  const { RelaySettingsStore } = await load("relay/settings.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "one-relay-ctrl-"));
  try {
    const pod = makeX25519Pair();
    const settings = new RelaySettingsStore(dir);
    const pairing = new RelayPairingStore(dir, () => "macos_keychain", makeFakeVault());
    let stopCount = 0;
    const models = makeModelsStatus();

    const controller = new RelayController({
      settings,
      pairing,
      engine: { kind: "llama_server", async *streamChat() {} },
      getModelsStatus: async () => models,
      getCachedModelsStatus: () => models,
      getKeyringBackend: () => "macos_keychain",
      isVaultUnlocked: () => false,
      stopModel: async () => {
        stopCount += 1;
      },
      applyOpenAtLogin: () => {},
      getTrayAvailability: () => ({ supported: true, reason: null }),
      onStatus: () => {},
    });

    assert.equal(controller.enabled, false);
    assert.equal(controller.keepsModelAlive, false);

    await controller.pair({
      podUrl: "https://pod.example.hussh.ai",
      podPublicKey: pod.publicKeyB64,
      podKeyId: "pk_1",
      hushhId: "hushh_1",
      deviceId: "tdv_1",
      sessionId: "sid_1",
      sessionToken: "pst1.tok",
      epoch: 1,
    });
    assert.equal(controller.keepsModelAlive, false);

    settings.update({ enabled: true });
    assert.equal(controller.keepsModelAlive, true);

    await controller.setEnabled(false);
    assert.equal(controller.keepsModelAlive, false);
    assert.equal(stopCount, 1);
    controller.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
