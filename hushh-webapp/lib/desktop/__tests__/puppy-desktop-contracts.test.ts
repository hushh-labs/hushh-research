// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";

import { evaluateKeyringBackend } from "@/lib/desktop/keyring-policy";
import {
  buildLlamaServerLaunchSpec,
  validateLoopbackEndpoint,
} from "@/lib/desktop/local-inference-engine";
import {
  canonicalManifestBytes,
  isHarnessEligibleForRecommendation,
  ModelManifestError,
  verifySignedModelManifest,
  type SignedModelManifestPayloadV1,
} from "@/lib/desktop/model-manifest";
import {
  canonicalAadBytes,
  deriveFrameKeyDeviceSide,
  deriveFrameKeyPodSide,
  DIR_DEVICE_TO_POD,
  DIR_POD_TO_DEVICE,
  frameNonce,
  MAX_JSON_SAFE_SEQ,
  PuppyEnvelope,
  PuppyEnvelopeError,
  x25519PrivateKeyFromRaw,
  type EnvelopeDirection,
} from "@/lib/desktop/puppy-envelope";
import {
  DESKTOP_BRIDGE_VERSION,
  getDesktopBridge,
  isDesktopMarketplaceMultiDeviceEnabled,
  isDesktopRuntime,
} from "@/lib/desktop/runtime";

import goldenVectors from "./fixtures/puppy_envelope_v1_vectors.json";

describe("PuppyEnvelope v1 cross-language golden vectors (Python <-> TypeScript)", () => {
  it("matches Python-generated X25519 + HKDF-SHA256 + AES-256-GCM vectors byte-for-byte", () => {
    const podPriv = x25519PrivateKeyFromRaw(
      Uint8Array.from(goldenVectors.vectorInputs.podSeedOctets),
    );
    const devPriv = x25519PrivateKeyFromRaw(
      Uint8Array.from(goldenVectors.vectorInputs.deviceSeedOctets),
    );
    const expectedKey = Buffer.from(goldenVectors.vectorInputs.expectedFrameOctets);

    const podDerived = deriveFrameKeyPodSide(podPriv, goldenVectors.vectorInputs.devicePublicRawB64);
    const devDerived = deriveFrameKeyDeviceSide(devPriv, goldenVectors.vectorInputs.podPublicRawB64);
    expect(podDerived.equals(expectedKey)).toBe(true);
    expect(devDerived.equals(expectedKey)).toBe(true);

    const envelope = new PuppyEnvelope(expectedKey, goldenVectors.context);
    for (const vector of goldenVectors.frames) {
      const dir = vector.direction as EnvelopeDirection;
      const seq = vector.seq > Number.MAX_SAFE_INTEGER ? BigInt(vector.seq) : vector.seq;
      const aadBytes = canonicalAadBytes(
        envelope.aad(dir, seq, vector.inner.type) as unknown as Record<string, unknown>,
      );
      expect(aadBytes.toString("utf8")).toBe(vector.aadUtf8);
      expect(frameNonce(dir, seq).toString("hex")).toBe(vector.nonceHex);

      const sealed = envelope.seal(vector.inner, dir, seq);
      expect(sealed).toEqual(vector.sealed);

      const opened = envelope.open(
        vector.sealed as unknown as Record<string, unknown>,
        dir,
        seq,
      );
      expect(opened).toEqual(vector.inner);
    }
  });

  it("refuses replay, wrong direction, tampered ciphertext, nested relay profile, and invalid sequences", () => {
    const key = Buffer.from(goldenVectors.vectorInputs.expectedFrameOctets);
    const envelope = new PuppyEnvelope(key, goldenVectors.context);
    const first = goldenVectors.frames[0]!;
    const sealed = first.sealed as unknown as Record<string, unknown>;

    expect(() => envelope.open(sealed, DIR_POD_TO_DEVICE, 2)).toThrow(PuppyEnvelopeError);
    expect(() => envelope.open(sealed, DIR_DEVICE_TO_POD, 1)).toThrow(PuppyEnvelopeError);
    expect(() =>
      envelope.open({ ...sealed, aad: {}, ciphertext_b64: "abc" }, DIR_POD_TO_DEVICE, 1),
    ).toThrow("unexpected relay profile");
    expect(() =>
      envelope.open({ ...sealed, innerType: "inference.result" }, DIR_POD_TO_DEVICE, 1),
    ).toThrow("the frame did not authenticate");
    expect(() => frameNonce(DIR_POD_TO_DEVICE, 0)).toThrow(PuppyEnvelopeError);
    expect(() => frameNonce(DIR_POD_TO_DEVICE, 1n << 63n)).toThrow(PuppyEnvelopeError);
    expect(() =>
      envelope.seal({ type: "inference.delta", text: "hi" }, DIR_POD_TO_DEVICE, MAX_JSON_SAFE_SEQ + 1n),
    ).toThrow("safe JSON integer range");
  });
});

describe("Signed Model Manifest v1 verifier", () => {
  function buildValidPayload(overrides: Partial<SignedModelManifestPayloadV1> = {}): SignedModelManifestPayloadV1 {
    return {
      schemaVersion: 1,
      manifestVersion: 4,
      issuedAtMs: 1_800_000_000_000,
      expiresAtMs: 1_800_086_400_000,
      rollbackFloorVersion: 3,
      models: [
        {
          id: "gemma-4-26b-a4b-qat",
          displayName: "Gemma 4 26B QAT",
          license: "Gemma",
          engine: "llama_server",
          chatTemplate: "gemma4",
          quantization: "Q4_K_M",
          bytes: 14_500_000_000,
          sha256: "a".repeat(64),
          minRamBytes: 24 * 1024 ** 3,
          primaryUrl: "https://models.hussh.si/gguf/gemma-4-26b-a4b-qat.gguf",
          mirrorUrls: ["https://huggingface.co/hussh/gemma-4-26b-a4b-qat/resolve/main/model.gguf"],
          harness: {
            certified: true,
            suiteVersion: "2026.12",
            toolCalling: true,
            jsonSchema: true,
            streaming: true,
            semanticScorePct: 100,
          },
        },
      ],
      ...overrides,
    };
  }

  function signPayload(payload: SignedModelManifestPayloadV1) {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const sig = sign(null, canonicalManifestBytes(payload), privateKey);
    return {
      pinnedPublicKeyPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
      envelope: {
        payload,
        signatureB64: sig.toString("base64"),
        keyId: "hussh-models-ed25519-v1",
      },
    };
  }

  it("verifies a valid Ed25519-signed R2/HF manifest and checks harness eligibility", () => {
    const payload = buildValidPayload();
    const { pinnedPublicKeyPem, envelope } = signPayload(payload);
    const verified = verifySignedModelManifest(envelope, {
      pinnedPublicKeyPem,
      nowMs: 1_800_010_000_000,
      minAcceptedVersion: 3,
    });
    expect(verified.manifestVersion).toBe(4);
    expect(isHarnessEligibleForRecommendation(verified.models[0]!)).toBe(true);
  });

  it("checks every file of a model that comes in several files", () => {
    const [model] = buildValidPayload().models;
    const file = {
      bytes: 11_520_258_240,
      sha256: "b".repeat(64),
      primaryUrl: "https://huggingface.co/hussh/model/resolve/main/part-2.gguf",
      mirrorUrls: [],
    };
    const check = (changes: Partial<typeof file>) => {
      const { pinnedPublicKeyPem, envelope } = signPayload(
        buildValidPayload({ models: [{ ...model!, extraFiles: [{ ...file, ...changes }] }] }),
      );
      return verifySignedModelManifest(envelope, {
        pinnedPublicKeyPem,
        nowMs: 1_800_010_000_000,
        minAcceptedVersion: 3,
      });
    };
    expect(check({}).models[0]!.extraFiles).toHaveLength(1);
    expect(() => check({ primaryUrl: "https://example.com/part-2.gguf" })).toThrow("allowlisted");
    expect(() => check({ sha256: "b" })).toThrow("SHA-256");
    expect(() => check({ bytes: 0 })).toThrow("byte length");
  });

  it("refuses expired manifests, rollbacks, tampered payloads, untrusted hosts, and uncertified models", () => {
    const payload = buildValidPayload();
    const { pinnedPublicKeyPem, envelope } = signPayload(payload);

    expect(() =>
      verifySignedModelManifest(envelope, {
        pinnedPublicKeyPem,
        nowMs: payload.expiresAtMs,
        minAcceptedVersion: 3,
      }),
    ).toThrow(ModelManifestError);

    expect(() =>
      verifySignedModelManifest(envelope, {
        pinnedPublicKeyPem,
        nowMs: 1_800_010_000_000,
        minAcceptedVersion: 5,
      }),
    ).toThrow("rollback floor");

    expect(() =>
      verifySignedModelManifest(
        {
          ...envelope,
          payload: { ...payload, manifestVersion: 99 },
        },
        {
          pinnedPublicKeyPem,
          nowMs: 1_800_010_000_000,
          minAcceptedVersion: 3,
        },
      ),
    ).toThrow("signature failed");

    const untrustedPayload = buildValidPayload({
      models: [
        {
          ...payload.models[0]!,
          primaryUrl: "https://untrusted.example/model.gguf",
        },
      ],
    });
    const signedUntrusted = signPayload(untrustedPayload);
    expect(() =>
      verifySignedModelManifest(signedUntrusted.envelope, {
        pinnedPublicKeyPem: signedUntrusted.pinnedPublicKeyPem,
        nowMs: 1_800_010_000_000,
        minAcceptedVersion: 3,
      }),
    ).toThrow("not allowlisted");

    expect(
      isHarnessEligibleForRecommendation({
        ...payload.models[0]!,
        harness: {
          certified: true,
          suiteVersion: "2026.12",
          toolCalling: false,
          jsonSchema: true,
          streaming: true,
          semanticScorePct: 0,
        },
      }),
    ).toBe(false);

    // Reject invalid verifier clocks, invalid rollback floors, and non-Ed25519 trust roots.
    for (const badClock of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5]) {
      expect(() =>
        verifySignedModelManifest(envelope, {
          pinnedPublicKeyPem,
          nowMs: badClock,
          minAcceptedVersion: 3,
        }),
      ).toThrow("nowMs");
    }
    for (const badFloor of [Number.NaN, Number.POSITIVE_INFINITY, 0, -2, 2.5]) {
      expect(() =>
        verifySignedModelManifest(envelope, {
          pinnedPublicKeyPem,
          nowMs: 1_800_010_000_000,
          minAcceptedVersion: badFloor,
        }),
      ).toThrow("minAcceptedVersion");
    }
    const { publicKey: ecPub } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const ecPem = ecPub.export({ format: "pem", type: "spki" }).toString();
    expect(() =>
      verifySignedModelManifest(envelope, {
        pinnedPublicKeyPem: ecPem,
        nowMs: 1_800_010_000_000,
        minAcceptedVersion: 3,
      }),
    ).toThrow("Ed25519");
  });
});

describe("OS Keyring fail-closed policy and llama-server hardening", () => {
  it("accepts verified OS keyrings and hard-refuses Linux basic_text, unknown, and locked stores", () => {
    expect(evaluateKeyringBackend("macos_keychain").allowed).toBe(true);
    expect(evaluateKeyringBackend("windows_dpapi").allowed).toBe(true);
    expect(evaluateKeyringBackend("linux_libsecret").allowed).toBe(true);

    const basicText = evaluateKeyringBackend("basic_text");
    expect(basicText.allowed).toBe(false);
    expect(basicText.code).toBe("KEYRING_PLAINTEXT_REFUSED");

    const locked = evaluateKeyringBackend("locked");
    expect(locked.allowed).toBe(false);
    expect(locked.code).toBe("KEYRING_LOCKED");

    const unknown = evaluateKeyringBackend("unknown");
    expect(unknown.allowed).toBe(false);
    expect(unknown.code).toBe("KEYRING_UNAVAILABLE");
  });

  it("binds llama-server strictly to loopback with bearer secret in env (never CLI argv), one model, and CPU fallback", () => {
    expect(validateLoopbackEndpoint("http://127.0.0.1:41234/v1").hostname).toBe("127.0.0.1");
    expect(() => validateLoopbackEndpoint("https://api.openai.com/v1")).toThrow("loopback");
    expect(() => validateLoopbackEndpoint("http://user:pass@127.0.0.1:1234/v1")).toThrow(
      "credentials",
    );

    const token = "tok_random_per_launch_secret_123456";
    const launch = buildLlamaServerLaunchSpec({
      port: 49200,
      apiKey: token,
      modelPath: "/tmp/hussh-models/one.gguf",
      extraPaths: ["/tmp/a, b/two.gguf"],
      modelId: "one",
      processorOnly: true,
    });
    expect(launch.args).toContain("--host");
    expect(launch.args).toContain("127.0.0.1");
    expect(launch.args).not.toContain("--api-key");
    expect(launch.args).not.toContain(token);
    expect(launch.env.LLAMA_API_KEY).toBe(token);
    expect(launch.args).toContain("--offline");
    expect(launch.args).toContain("--no-slots");
    expect(launch.args).toContain("/tmp/hussh-models/one.gguf");
    expect(launch.args).toContain("--jinja");
    expect(launch.args[launch.args.indexOf("--shard") + 1]).toBe('"/tmp/a, b/two.gguf"');
    expect(launch.args).toContain("--n-gpu-layers");
    expect(launch.args).toContain("0");
  });

  it("detects desktop bridge and keeps Marketplace auto-registration disabled by default", () => {
    const target = window as unknown as { __HUSHH_DESKTOP__?: Record<string, unknown> };
    const original = target.__HUSHH_DESKTOP__;
    try {
      delete target.__HUSHH_DESKTOP__;
      expect(isDesktopRuntime()).toBe(false);
      expect(getDesktopBridge()).toBeNull();

      target.__HUSHH_DESKTOP__ = {
        bridgeVersion: DESKTOP_BRIDGE_VERSION,
        platform: "linux",
        appVersion: "0.1.0",
        getExecutionTarget: async () => "local",
        setExecutionTarget: async () => "local",
        getLocalPrincipalState: async () => ({
          mode: "local_only",
          localProfileId: "loc_1",
          vaultUnlocked: false,
          cloudPlacement: "none",
        }),
        getKeyringStatus: async () => ({
          backend: "linux_libsecret",
          secureAvailable: true,
          ephemeralSessionOnly: false,
        }),
        openExternalAuth: async () => undefined,
      };
      expect(isDesktopRuntime()).toBe(true);
      expect(getDesktopBridge()?.platform).toBe("linux");
      expect(isDesktopMarketplaceMultiDeviceEnabled()).toBe(false);
    } finally {
      if (original === undefined) delete target.__HUSHH_DESKTOP__;
      else target.__HUSHH_DESKTOP__ = original;
    }
  });
});
