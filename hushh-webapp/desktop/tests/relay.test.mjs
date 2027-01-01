// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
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

test("ws-client matches RFC 6455 Section 1.3 accept key and encodes masked client frames", async () => {
  const { computeWebSocketAcceptKey, encodeClientFrame } = await load("relay/ws-client.ts");
  assert.equal(
    computeWebSocketAcceptKey("dGhlIHNhbXBsZSBub25jZQ=="),
    "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=",
  );

  function decodeClientFrame(frame) {
    assert.equal(frame[0] & 0x80, 0x80);
    const opcode = frame[0] & 0x0f;
    assert.equal(frame[1] & 0x80, 0x80);
    let len = frame[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      len = frame.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      len = Number(frame.readBigUInt64BE(2));
      offset = 10;
    }
    const mask = frame.subarray(offset, offset + 4);
    const out = Buffer.alloc(len);
    for (let i = 0; i < len; i += 1) {
      out[i] = frame[offset + 4 + i] ^ mask[i & 3];
    }
    return { opcode, payload: out };
  }

  for (const size of [5, 200, 70_000]) {
    const payload = Buffer.alloc(size, 0x42);
    const decoded = decodeClientFrame(encodeClientFrame(0x1, payload));
    assert.equal(decoded.opcode, 0x1);
    assert.deepEqual(decoded.payload, payload);
  }
});

test("linux tray detection checks StatusNotifierWatcher and autostart prefers APPIMAGE", async () => {
  const {
    applyOpenAtLogin,
    detectTrayAvailability,
    linuxAutostartPath,
    probeLinuxStatusNotifierWatcher,
  } = await load("relay/settings.ts");

  assert.equal(
    await probeLinuxStatusNotifierWatcher({
      platform: "linux",
      env: { DISPLAY: ":0" },
      run: async () => "   boolean true\n",
    }),
    true,
  );
  assert.equal(
    await probeLinuxStatusNotifierWatcher({
      platform: "linux",
      env: { DISPLAY: ":0" },
      run: async () => "   boolean false\n",
    }),
    false,
  );
  assert.equal(
    await probeLinuxStatusNotifierWatcher({
      platform: "linux",
      env: { DISPLAY: ":0" },
      run: async () => {
        throw new Error("timeout");
      },
    }),
    false,
  );
  assert.equal(
    detectTrayAvailability({
      platform: "linux",
      trayCreated: true,
      env: { DISPLAY: ":0" },
      hasStatusNotifierWatcher: false,
    }).supported,
    false,
  );
  assert.equal(
    detectTrayAvailability({
      platform: "linux",
      trayCreated: true,
      env: { DISPLAY: ":0" },
      hasStatusNotifierWatcher: true,
    }).supported,
    true,
  );

  const dir = mkdtempSync(path.join(tmpdir(), "one-relay-appimage-"));
  try {
    applyOpenAtLogin(true, {
      platform: "linux",
      executablePath: "/tmp/.mount_One123/one-desktop",
      env: { APPIMAGE: "/home/user/Apps/One.AppImage" },
      configHomeDir: dir,
    });
    const content = readFileSync(linuxAutostartPath(dir), "utf8");
    assert.match(content, /Exec="\/home\/user\/Apps\/One\.AppImage"/);
    assert.equal(content.includes("/tmp/.mount_"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("enrollment signs P-256 challenge, exchanges binding for device session, and checks the approved platform and key", async () => {
  const {
    canonicalJson,
    enrollAndPairDevice,
    generateDeviceP256KeyPair,
    RelayEnrollmentError,
  } = await load("relay/enrollment.ts");

  const podKey = makeX25519Pair();
  const deviceKeys = generateDeviceP256KeyPair();
  const calls = [];
  const binding = {
    kind: "pod_binding_v1",
    hushh_id: "hushh_1",
    user_id: "uid_1",
    environment: "dev",
    pod_key_id: "pk_1",
    pod_public_key: podKey.publicKeyB64,
    url: "https://pod.example.hussh.ai",
    subject_id: "tdv_mac_1",
    subject_kind: "device",
    subject_public_key: deviceKeys.publicKeySpkiB64,
    platform: "macos",
    role: "device",
    scopes: ["puppy.inference"],
    version: 2,
    issued_at_ms: Date.now() - 1000,
    expires_at_ms: Date.now() + 86_400_000,
  };

  const fakeFetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET" });
    if (String(url).endsWith("/puppy-access")) {
      return new Response(JSON.stringify({ enabled: true }), { status: 200 });
    }
    if (String(url).endsWith("/pod-binding") && init.method === "GET") {
      return new Response(JSON.stringify({ detail: { code: "POD_BINDING_NOT_ISSUED" } }), { status: 404 });
    }
    if (String(url).endsWith("/pod-binding") && init.method === "POST") {
      return new Response(
        JSON.stringify({
          binding,
          signature: "hub-sig",
          version: 2,
          role: "device",
          scopes: ["puppy.inference"],
        }),
        { status: 200 },
      );
    }
    if (String(url).endsWith("/api/one/pod/session/challenge")) {
      const signingPayload = canonicalJson({
        challenge_id: "psc_123",
        epoch: 4,
        hushh_id: "hushh_1",
        nonce: "nonce_abc",
        pod_key_id: "pk_1",
        purpose: "pod-session-admission",
        subject_id: "tdv_mac_1",
      });
      return new Response(
        JSON.stringify({
          challengeId: "psc_123",
          nonce: "nonce_abc",
          epoch: 4,
          podKeyId: "pk_1",
          expiresAt: Date.now() + 60_000,
          signingPayload,
        }),
        { status: 200 },
      );
    }
    if (String(url).endsWith("/api/one/pod/session/admit")) {
      const body = JSON.parse(String(init.body));
      const pub = createPublicKey({
        key: Buffer.from(deviceKeys.publicKeySpkiB64, "base64"),
        format: "der",
        type: "spki",
      });
      const expectedPayload = canonicalJson({
        challenge_id: "psc_123",
        epoch: 4,
        hushh_id: "hushh_1",
        nonce: "nonce_abc",
        pod_key_id: "pk_1",
        purpose: "pod-session-admission",
        subject_id: "tdv_mac_1",
      });
      const verifier = createVerify("SHA256");
      verifier.update(expectedPayload, "utf8");
      verifier.end();
      assert.equal(verifier.verify(pub, Buffer.from(body.proof, "base64")), true);
      return new Response(
        JSON.stringify({
          session: "pst1.fresh.session",
          sid: "sid_99",
          role: "device",
          scopes: ["puppy.inference"],
          epoch: 4,
          expiresAt: Date.now() + 12 * 3600_000,
          version: 2,
        }),
        { status: 200 },
      );
    }
    return new Response(null, { status: 404 });
  };

  const paired = await enrollAndPairDevice(
    { hubOrigin: "https://one.example", fetchFn: fakeFetch },
    {
      idToken: "firebase-id-token",
      vaultOwnerToken: "vault-owner-token",
      deviceId: "tdv_mac_1",
      platform: "macos",
      keyPair: deviceKeys,
    },
  );
  assert.equal(paired.podUrl, "wss://pod.example.hussh.ai");
  assert.equal(paired.sessionToken, "pst1.fresh.session");
  assert.equal(paired.sessionId, "sid_99");
  assert.equal(paired.epoch, 4);
  assert.equal(paired.devicePrivateKeyPkcs8B64, deviceKeys.privateKeyPkcs8B64);
  assert.deepEqual(
    calls.map((c) => `${c.method} ${new URL(c.url).pathname}`),
    [
      "PUT /api/account/trusted-devices/tdv_mac_1/puppy-access",
      "GET /api/account/trusted-devices/tdv_mac_1/pod-binding",
      "POST /api/account/trusted-devices/tdv_mac_1/pod-binding",
      "POST /api/one/pod/session/challenge",
      "POST /api/one/pod/session/admit",
    ],
  );

  await assert.rejects(
    enrollAndPairDevice(
      { hubOrigin: "https://one.example", fetchFn: fakeFetch },
      { idToken: "id", deviceId: "tdv_lin_1", platform: "linux", keyPair: deviceKeys },
    ),
    (err) => err instanceof RelayEnrollmentError && err.code === "POD_BINDING_MISMATCH",
  );
  for (const platform of ["windows", "linux"]) {
    binding.platform = platform;
    const result = await enrollAndPairDevice(
      { hubOrigin: "https://one.example", fetchFn: fakeFetch },
      { idToken: "id", deviceId: binding.subject_id, keyPair: deviceKeys, platform },
    );
    assert.equal(result.devicePublicKeySpkiB64, deviceKeys.publicKeySpkiB64);
  }
});

test("relay clears busy immediately, renews expired session without wiping pairing, enters standby on idle close, updates model catalog live, and backs off on transient 1008", async () => {
  const { RelayClient } = await load("relay/relay-client.ts");
  const env = await load("../../../lib/desktop/puppy-envelope.ts");
  const podKey = makeX25519Pair();
  const deviceKey = makeX25519Pair();
  const mockPod = createInMemoryPod();

  const pairing = {
    podUrl: "wss://pod.example.hussh.ai",
    podPublicKey: podKey.publicKeyB64,
    podKeyId: "pk_test",
    hushhId: "hushh_owner",
    deviceId: "tdv_mac_2",
    sessionId: "sid_1",
    sessionToken: "pst1.old.token",
    epoch: 1,
    deviceKeySeedB64: deviceKey.publicKeyB64,
    pairedAtMs: Date.now(),
  };

  async function accept(socket, sessionExpiresAt = Date.now() + 3600_000) {
    const hello = await socket.nextJson();
    const frameKey = env.deriveFrameKeyPodSide(podKey.privateKey, hello.deviceEphemeralPublicKey);
    const envelope = new env.PuppyEnvelope(frameKey, {
      hushhId: pairing.hushhId,
      deviceId: pairing.deviceId,
      sessionId: pairing.sessionId,
      epoch: pairing.epoch,
    });
    socket.sendJson({
      type: "relay.ready",
      role: "device",
      epoch: pairing.epoch,
      podKeyId: pairing.podKeyId,
      sessionExpiresAt,
      sealed: true,
      idleGraceSeconds: 60,
    });
    let inSeq = 1;
    let outSeq = 0;
    const readSealed = async () => {
      const raw = await socket.nextJson();
      const inner = envelope.open(raw, env.DIR_DEVICE_TO_POD, inSeq);
      inSeq += 1;
      return inner;
    };
    const sendSealed = (frame) => {
      outSeq += 1;
      socket.sendJson(envelope.seal(frame, env.DIR_POD_TO_DEVICE, outSeq));
    };
    const initialCatalog = await readSealed();
    return { initialCatalog, readSealed, sendSealed };
  }

  let currentModel = "model-a";
  let renewCount = 0;
  let revokeCount = 0;
  const states = [];
  const pollCalls = [];
  let wakeResolve;
  const wakeGate = new Promise((r) => {
    wakeResolve = r;
  });

  const engine = {
    kind: "llama_server",
    async *streamChat() {
      yield { text: "Quick reply." };
    },
  };

  let nextSock = mockPod.nextClient();
  const client = new RelayClient({
    pairing,
    engine,
    getModelId: () => currentModel,
    onState: (s) => states.push(s),
    onRevoked: () => {
      revokeCount += 1;
    },
    renewSession: async (cur) => {
      renewCount += 1;
      return { ...cur, sessionToken: `pst1.renewed.${renewCount}` };
    },
    checkDeviceStatus: async (afterActivationId) => {
      pollCalls.push(afterActivationId);
      if (pollCalls.length === 1) {
        return {
          deviceId: pairing.deviceId,
          status: "active",
          puppyActivation: null,
          puppyModelSelection: null,
          serverTimeMs: Date.now(),
        };
      }
      await wakeGate;
      return {
        deviceId: pairing.deviceId,
        status: "active",
        puppyActivation: { id: "act_2", expiresAt: Date.now() + 60_000 },
        puppyModelSelection: null,
        serverTimeMs: Date.now(),
      };
    },
    heartbeatIntervalMs: 60_000,
    reconnectBaseMs: 25,
    createSocket: mockPod.createSocket,
  });

  client.start();
  const s1 = await nextSock;
  const ch1 = await accept(s1);
  assert.equal(ch1.initialCatalog.defaultModel, "model-a");

  // Bug 4: immediate ready heartbeat right after answer finishes (60s timer won't fire).
  ch1.sendSealed({
    type: "inference.request",
    requestId: "r_quick",
    deviceId: pairing.deviceId,
    messages: [{ role: "user", text: "hi" }],
  });
  const f1 = await ch1.readSealed();
  const f2 = await ch1.readSealed();
  const f3 = await ch1.readSealed();
  assert.deepEqual(
    [f1.type, f2.type, f3.type, f3.status],
    ["inference.delta", "inference.done", "relay.heartbeat", "ready"],
  );

  // Bug 6: live model switch pushes updated catalog frame without reconnecting.
  currentModel = "model-b";
  client.updateModelCatalog();
  const updatedCatalog = await ch1.readSealed();
  assert.equal(updatedCatalog.type, "model.catalog");
  assert.equal(updatedCatalog.defaultModel, "model-b");

  // Bug 3: "Puppy relay session ended" renews session and reconnects instead of revoking.
  nextSock = mockPod.nextClient();
  s1.close(1008, "Puppy relay session ended");
  const s2 = await nextSock;
  assert.equal(revokeCount, 0);
  assert.equal(renewCount, 1);
  assert.equal(s2.authorization, "Bearer pst1.renewed.1");
  await accept(s2);

  // Bug 5: clean idle close enters standby and does NOT tight-loop reconnect.
  const socketsBeforeIdle = mockPod.clients.length;
  nextSock = mockPod.nextClient();
  s2.close(1000, "Puppy relay idle");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(states.includes("standby"), true);
  assert.equal(mockPod.clients.length, socketsBeforeIdle);
  wakeResolve();
  const s3 = await nextSock;
  await accept(s3);

  // Bug 7: transient 1008 refusal recovers via backoff reconnect instead of stopping.
  nextSock = mockPod.nextClient();
  s3.close(1008, "Puppy relay unavailable");
  const s4 = await nextSock;
  assert.equal(revokeCount, 0);
  await accept(s4);

  // Bug 3: admission refused while Hub reports active renews instead of wiping pairing.
  nextSock = mockPod.nextClient();
  s4.close(1008, "Puppy relay admission refused");
  const s5 = await nextSock;
  assert.equal(revokeCount, 0);
  assert.equal(renewCount, 2);
  assert.equal(s5.authorization, "Bearer pst1.renewed.2");

  client.stop();
});

test("relay enters proactive renewal before sessionExpiresAt", async () => {
  const { RelayClient } = await load("relay/relay-client.ts");
  const env = await load("../../../lib/desktop/puppy-envelope.ts");
  const podKey = makeX25519Pair();
  const deviceKey = makeX25519Pair();
  const mockPod = createInMemoryPod();

  const pairing = {
    podUrl: "wss://pod.example.hussh.ai",
    podPublicKey: podKey.publicKeyB64,
    podKeyId: "pk_test",
    hushhId: "hushh_owner",
    deviceId: "tdv_mac_3",
    sessionId: "sid_1",
    sessionToken: "pst1.initial",
    epoch: 1,
    deviceKeySeedB64: deviceKey.publicKeyB64,
    pairedAtMs: Date.now(),
  };

  let renewed = 0;
  let nextSock = mockPod.nextClient();
  const client = new RelayClient({
    pairing,
    engine: { kind: "llama_server", async *streamChat() {} },
    getModelId: () => "model-a",
    onState: () => {},
    onRevoked: () => {
      throw new Error("Should not revoke");
    },
    renewSession: async (cur) => {
      renewed += 1;
      return { ...cur, sessionToken: "pst1.proactive" };
    },
    heartbeatIntervalMs: 60_000,
    createSocket: mockPod.createSocket,
  });

  client.start();
  const s1 = await nextSock;
  const hello = await s1.nextJson();
  assert.equal(hello.type, "relay.hello");
  const frameKey = env.deriveFrameKeyPodSide(podKey.privateKey, hello.deviceEphemeralPublicKey);
  assert.ok(frameKey.length === 32);

  nextSock = mockPod.nextClient();
  s1.sendJson({
    type: "relay.ready",
    role: "device",
    epoch: 1,
    podKeyId: pairing.podKeyId,
    sessionExpiresAt: Date.now() + 200,
    sealed: true,
    idleGraceSeconds: null,
  });

  const s2 = await nextSock;
  assert.equal(renewed, 1);
  assert.equal(s2.authorization, "Bearer pst1.proactive");
  client.stop();
});

test("a ready frame for another key or an older session is refused before anything is sealed", async () => {
  const { RelayClient } = await load("relay/relay-client.ts");
  const pairing = {
    podUrl: "wss://pod.example.hussh.ai", podPublicKey: makeX25519Pair().publicKeyB64, podKeyId: "pk_1",
    hushhId: "hushh_owner", deviceId: "tdv_1", sessionId: "sid_1", sessionToken: "pst1.initial", epoch: 4,
  };
  for (const [change, accepted] of [[{}, true], [{ epoch: 3 }, false], [{ podKeyId: "pk_2" }, false]]) {
    const pod = createInMemoryPod();
    const connected = pod.nextClient();
    const states = [];
    const client = new RelayClient({
      pairing, engine: { kind: "llama_server", async *streamChat() {} }, getModelId: () => "model-a",
      onState: (state) => states.push(state), onRevoked: () => {}, createSocket: pod.createSocket,
    });
    client.start();
    const socket = await connected;
    await socket.nextJson();
    socket.sendJson({
      type: "relay.ready", role: "device", epoch: 4, podKeyId: "pk_1", sealed: true,
      sessionExpiresAt: Date.now() + 3600_000, idleGraceSeconds: null, ...change,
    });
    await new Promise((done) => setTimeout(done, 20));
    assert.equal(states.includes("connected"), accepted, JSON.stringify(change));
    client.stop();
  }
});

test("renewal retries with backoff when pod refuses but hub says active", async () => {
  const { RelayClient, DeviceRevokedError } = await load("relay/relay-client.ts");
  const podKey = makeX25519Pair();
  const deviceKey = makeX25519Pair();
  const mockPod = createInMemoryPod();

  const pairing = {
    podUrl: "wss://pod.example.hussh.ai",
    podPublicKey: podKey.publicKeyB64,
    podKeyId: "pk_test",
    hushhId: "hushh_owner",
    deviceId: "tdv_mac_4",
    sessionId: "sid_1",
    sessionToken: "pst1.initial",
    epoch: 1,
    deviceKeySeedB64: deviceKey.publicKeyB64,
    pairedAtMs: Date.now(),
  };

  let renewAttempts = 0;
  let statusChecks = 0;
  let revoked = false;
  let nextSock = mockPod.nextClient();
  const client = new RelayClient({
    pairing,
    engine: { kind: "llama_server", async *streamChat() {} },
    getModelId: () => "model-a",
    onState: () => {},
    onRevoked: () => {
      revoked = true;
    },
    checkDeviceStatus: async () => {
      statusChecks += 1;
      return { status: "active" };
    },
    renewSession: async (cur) => {
      renewAttempts += 1;
      if (renewAttempts === 1) throw new DeviceRevokedError("pod refused transiently");
      return { ...cur, sessionToken: "pst1.recovered" };
    },
    reconnectBaseMs: 25,
    heartbeatIntervalMs: 60_000,
    createSocket: mockPod.createSocket,
  });

  client.start();
  const s1 = await nextSock;
  await s1.nextJson();

  nextSock = mockPod.nextClient();
  s1.close(1008, "Puppy relay session ended");

  const s2 = await nextSock;
  assert.equal(revoked, false);
  assert.equal(statusChecks, 1);
  assert.equal(renewAttempts, 2);
  assert.equal(s2.authorization, "Bearer pst1.recovered");
  client.stop();
});

test("pairing redeems PKCE only at the hub and keeps identity exchange out of the page", async () => {
  const { exchangePairApproval } = await load("relay/enrollment.ts");
  const calls = [];
  const deps = {
    hubOrigin: "https://one.example",
    fetchFn: async (url, init) => {
      calls.push([url, JSON.parse(init.body)]);
      assert.equal(init.redirect, "error");
      assert.equal(init.credentials, "omit");
      return Response.json(calls.length === 1
        ? { device_id: "tdv_test", firebase_custom_token: "synthetic-grant" }
        : { idToken: "synthetic-session", refreshToken: "synthetic-refresh" });
    },
  };
  const grant = await exchangePairApproval(deps, {
    code: "tdc_test", verifier: "synthetic-verifier", signal: new AbortController().signal,
  }, "public-config");
  assert.deepEqual(grant, {
    deviceId: "tdv_test", idToken: "synthetic-session",
    signIn: { refreshToken: "synthetic-refresh", apiKey: "public-config" },
  });
  assert.deepEqual(calls, [
    ["https://one.example/api/account/trusted-device-authorizations/exchange",
      { code: "tdc_test", code_verifier: "synthetic-verifier" }],
    ["https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=public-config",
      { token: "synthetic-grant", returnSecureToken: true }],
  ]);
});

// Guards device removal: a token lasts an hour, and after a restart there is none in memory.
test("disconnecting after a restart still removes the computer from the account", async () => {
  const { RelayController } = await load("relay/relay-controller.ts");
  const { RelayPairingStore } = await load("relay/pairing.ts");
  const { RelaySettingsStore } = await load("relay/settings.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "one-relay-signin-"));
  try {
    const store = () => new RelayPairingStore(dir, () => "macos_keychain", makeFakeVault());
    store().save({
      podUrl: "https://pod.example.hussh.ai", podPublicKey: makeX25519Pair().publicKeyB64, podKeyId: "pk_1",
      hushhId: "hushh_1", deviceId: "tdv_1", sessionId: "sid_1", sessionToken: "expired", epoch: 1,
      signIn: { refreshToken: "refresh-1", apiKey: "public-config" },
    });
    const calls = [];
    const models = makeModelsStatus();
    const controller = new RelayController({
      settings: new RelaySettingsStore(dir), pairing: store(), hubOrigin: "https://one.example",
      engine: { kind: "llama_server", async *streamChat() {} },
      getModelsStatus: async () => models, getCachedModelsStatus: () => models,
      getKeyringBackend: () => "macos_keychain", isVaultUnlocked: () => true, stopModel: async () => {},
      applyOpenAtLogin: () => {}, getTrayAvailability: () => ({ supported: true, reason: null }), onStatus: () => {},
      fetchFn: async (url, init) => {
        calls.push([init.method, String(url), init.headers.Authorization ?? String(init.body)]);
        return Response.json({ id_token: "fresh", refresh_token: "refresh-2" });
      },
    });
    assert.equal(JSON.stringify(controller.status()).includes("refresh-1"), false);
    await controller.unpair();
    assert.deepEqual(calls, [
      ["POST", "https://securetoken.googleapis.com/v1/token?key=public-config",
        "grant_type=refresh_token&refresh_token=refresh-1"],
      ["DELETE", "https://one.example/api/account/trusted-devices/tdv_1", "Bearer fresh"],
    ]);
    assert.equal(store().load(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disconnecting forgets the sign-in before any request, and nothing late brings it back", async () => {
  const { RelayController } = await load("relay/relay-controller.ts");
  const { RelayPairingStore } = await load("relay/pairing.ts");
  const { RelaySettingsStore } = await load("relay/settings.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "one-relay-unpair-"));
  try {
    const store = () => new RelayPairingStore(dir, () => "macos_keychain", makeFakeVault());
    const settings = new RelaySettingsStore(dir);
    settings.update({ enabled: true, openAtLogin: true, openAtLoginOffered: true });
    store().save({
      podUrl: "ws://127.0.0.1:1", podPublicKey: makeX25519Pair().publicKeyB64, podKeyId: "pk_1",
      hushhId: "hushh_1", deviceId: "tdv_1", sessionId: "sid_1", sessionToken: "old", epoch: 1,
      signIn: { refreshToken: "refresh-1", apiKey: "public-config" },
    });
    const models = makeModelsStatus();
    const told = [];
    const atLogin = [];
    let answerRenewal;
    const atRequest = [];
    const controller = new RelayController({
      settings, pairing: store(), hubOrigin: "https://one.example",
      engine: { kind: "llama_server", async *streamChat() {} },
      getModelsStatus: async () => models, getCachedModelsStatus: () => models,
      getKeyringBackend: () => "macos_keychain", isVaultUnlocked: () => true, stopModel: async () => {},
      applyOpenAtLogin: (on) => atLogin.push(on), getTrayAvailability: () => ({ supported: true, reason: null }),
      onStatus: ({ state }) => told.push(state),
      fetchFn: async (url) => {
        if (String(url).endsWith("/session/renew")) return new Promise((resolve) => (answerRenewal = resolve));
        atRequest.push(store().load());
        controller.handleModelsStatus(models); // The model stops or changes while this waits.
        return Response.json({ id_token: "fresh", refresh_token: "refresh-2" });
      },
    });
    await controller.start();
    const renewing = controller.client.options.renewSession(controller.options.pairing.load());
    const refused = assert.rejects(renewing, /unpaired/);
    const status = await controller.unpair();
    answerRenewal(Response.json({
      role: "device", scopes: ["puppy.inference"], session: "new", sid: "sid_2", epoch: 1, expiresAt: Date.now() + 1e6,
    }));
    await refused;
    assert.deepEqual(atRequest, [null, null]);
    assert.equal(store().load(), null);
    assert.equal(controller.client, null);
    assert.equal(told.at(-1), "unpaired");
    assert.deepEqual([status.paired, status.state, status.openAtLogin], [false, "unpaired", false]);
    assert.deepEqual(atLogin, [false]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
