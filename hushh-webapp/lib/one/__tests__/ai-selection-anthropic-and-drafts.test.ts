import { beforeEach, describe, expect, it, vi } from "vitest";

const { loadRuntimeSecretMock, removeRuntimeSecretMock, storeRuntimeSecretMock } =
  vi.hoisted(() => ({
    loadRuntimeSecretMock: vi.fn(),
    removeRuntimeSecretMock: vi.fn(),
    storeRuntimeSecretMock: vi.fn(),
  }));

vi.mock("@/lib/services/personal-knowledge-model-service", () => ({
  GEMINI_RUNTIME_CREDENTIAL_REF: "pkm:runtime_secrets.llm.gemini_api_key",
  GEMINI_RUNTIME_TRANSPORT_REF: "pkm:runtime_secrets.llm.gemini_transport",
  GEMINI_VERTEX_LOCATION_REF: "pkm:runtime_secrets.llm.gemini_vertex_location",
  GEMINI_VERTEX_PROJECT_REF: "pkm:runtime_secrets.llm.gemini_vertex_project",
  OPENAI_RUNTIME_CREDENTIAL_REF: "pkm:runtime_secrets.llm.openai_api_key",
  RUNTIME_CREDENTIAL_MODE_REF: "pkm:runtime_secrets.llm.credential_mode",
  PersonalKnowledgeModelService: {
    loadRuntimeSecret: (...args: unknown[]) => loadRuntimeSecretMock(...args),
    storeRuntimeSecret: (...args: unknown[]) => storeRuntimeSecretMock(...args),
    removeRuntimeSecret: (...args: unknown[]) =>
      removeRuntimeSecretMock(...args),
  },
}));

import {
  base64UrlEncode,
  normalizeAiSelection,
  sealAiSelection,
} from "@/lib/one/ai-selection-seal";
import {
  AI_ACTIVE_CONFIG_ID_REF,
  AI_BYOK_CONFIGS_REF,
  AI_SELECTED_PROVIDER_REF,
  hasSavedAnthropicKey,
  loadSavedAiConfigurations,
  parseSavedAiConfigurations,
  recordAnthropicSelection,
  removeAnthropicSelection,
} from "@/lib/one/ai-selection-vault";
import { resolveRuntimeProviderCatalog } from "@/lib/connections/runtime-provider-catalog-client";
import { PreVaultSensitiveDraftService } from "@/lib/services/pre-vault-sensitive-draft-service";

const BOB_PUBLIC = Uint8Array.from(
  "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f"
    .match(/../g)!
    .map((b) => parseInt(b, 16)),
);

describe("Anthropic Claude BYOK seal, catalog, vault, and pre-vault drafts", () => {
  const store = new Map<string, string>();
  const vault = {
    userId: "user-claude",
    vaultKey: "vault-key",
    vaultOwnerToken: "owner-token",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    store.clear();
    PreVaultSensitiveDraftService.clearForUser("user-claude");
    loadRuntimeSecretMock.mockImplementation(
      async ({ credentialRef }: { credentialRef: string }) =>
        store.get(credentialRef) ?? null,
    );
    storeRuntimeSecretMock.mockImplementation(
      async ({
        credentialRef,
        secret,
      }: {
        credentialRef: string;
        secret: string;
      }) => {
        store.set(credentialRef, secret);
        return { success: true };
      },
    );
    removeRuntimeSecretMock.mockImplementation(
      async ({ credentialRef }: { credentialRef: string }) => {
        store.delete(credentialRef);
        return { success: true };
      },
    );
  });

  it("marks anthropic own_key configurable in runtime provider catalog", () => {
    const resolved = resolveRuntimeProviderCatalog({
      version: 1,
      providers: [
        {
          id: "anthropic",
          name: "Claude",
          availability: "available",
          methods: ["own_key"],
          defaultModel: "claude-sonnet-4-5",
        },
      ],
    });
    expect(resolved).toEqual([
      expect.objectContaining({
        id: "anthropic",
        name: "Claude",
        state: "configurable",
        defaultModel: "claude-sonnet-4-5",
      }),
    ]);
  });

  it("normalizes and seals anthropic selections while rejecting vertex_api_key transport", async () => {
    const normalized = normalizeAiSelection({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      apiKey: "sk-ant-fixture",
      transport: null,
      vertexProject: null,
      vertexLocation: null,
    });
    expect(normalized.provider).toBe("anthropic");
    expect(normalized.model).toBe("claude-sonnet-4-5");

    const envelope = await sealAiSelection(normalized, {
      hushhId: "ha1_owner",
      podKeyId: "podk_1",
      publicKey: base64UrlEncode(BOB_PUBLIC),
    });
    expect(JSON.stringify(envelope)).not.toContain("sk-ant-fixture");

    expect(() =>
      normalizeAiSelection({
        provider: "anthropic",
        model: null,
        apiKey: "sk-ant-fixture",
        transport: "vertex_api_key",
        vertexProject: "proj",
        vertexLocation: "us-central1",
      }),
    ).toThrow();
  });

  it("stores and removes Claude configurations cleanly inside AI_BYOK_CONFIGS_REF without uncatalogued refs", async () => {
    expect(await hasSavedAnthropicKey(vault)).toBe(false);

    await recordAnthropicSelection({
      ...vault,
      apiKey: "sk-ant-saved",
      model: "claude-sonnet-4-5",
    });

    expect(await hasSavedAnthropicKey(vault)).toBe(true);
    expect(store.get(AI_SELECTED_PROVIDER_REF)).toBe("anthropic");
    const parsed = parseSavedAiConfigurations(store.get(AI_BYOK_CONFIGS_REF));
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      provider: "anthropic",
      label: "Claude",
      apiKey: "sk-ant-saved",
      model: "claude-sonnet-4-5",
    });

    const loaded = await loadSavedAiConfigurations(vault);
    expect(loaded.activeConfigId).toBe(parsed[0]!.id);
    expect(loaded.selectedProvider).toBe("anthropic");

    await removeAnthropicSelection(vault);
    expect(await hasSavedAnthropicKey(vault)).toBe(false);
    expect(store.has(AI_ACTIVE_CONFIG_ID_REF)).toBe(false);
  });

  it("flushes staged pre-vault Claude configurations on Vault creation and clears stale Gemini drafts", async () => {
    PreVaultSensitiveDraftService.stageGeminiRuntime("user-claude", {
      transport: "developer_api",
      credential: "stale-gemini-key",
      vertexProject: null,
      vertexLocation: null,
    });

    const draft = PreVaultSensitiveDraftService.setAiConfigDraft(
      "user-claude",
      {
        provider: "anthropic",
        label: "Work Claude",
        apiKey: "sk-ant-prevault",
        model: "claude-sonnet-4-5",
      },
      { activate: true },
    );

    expect(PreVaultSensitiveDraftService.hasGeminiRuntime("user-claude")).toBe(
      false,
    );
    expect(
      PreVaultSensitiveDraftService.hasActiveStagedAiConfiguration(
        "user-claude",
      ),
    ).toBe(true);

    await PreVaultSensitiveDraftService.flushToVault(vault);

    expect(store.get(AI_SELECTED_PROVIDER_REF)).toBe("anthropic");
    expect(store.get(AI_ACTIVE_CONFIG_ID_REF)).toBe(draft.id);
    expect(parseSavedAiConfigurations(store.get(AI_BYOK_CONFIGS_REF))).toEqual([
      expect.objectContaining({
        id: draft.id,
        provider: "anthropic",
        label: "Work Claude",
        apiKey: "sk-ant-prevault",
      }),
    ]);
    expect(
      PreVaultSensitiveDraftService.hasActiveStagedAiConfiguration(
        "user-claude",
      ),
    ).toBe(false);
  });
});
