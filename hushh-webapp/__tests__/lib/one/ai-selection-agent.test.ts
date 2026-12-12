/**
 * The agent client for Bring your own AI: the C3 capability decides what the
 * person is offered, C2 refusals arrive as stable codes, and clearing is scoped
 * so removing one provider's key never ends another provider's active choice.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";

import {
  activateAgentAiSelection,
  agentAiReadiness,
  clearAgentAiSelectionFor,
  clearAgentAiSelectionProvider,
  sendAiSelectionToAgent,
  shareGeminiSelectionWithAgent,
  verifyAgentCloudAi,
} from "@/lib/one/ai-selection-agent";

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  pod: vi.fn(),
  record: vi.fn(),
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    getPersonalAgentStatus: mocks.status,
    ownerPodRequest: mocks.pod,
  },
}));
vi.mock("@/lib/one/ai-selection-vault", () => ({
  recordSelectedAiProvider: mocks.record,
}));

const CAPABLE = {
  hostingMode: "byoc",
  state: "active",
  aiSelection: { version: 1, providers: ["gemini", "openai"] },
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });
const OPENAI = {
  provider: "openai",
  model: null,
  apiKey: "sk-fixture",
  transport: null,
  vertexProject: null,
  vertexLocation: null,
} as const;

beforeEach(() => {
  vi.clearAllMocks();
  publishValidatedAuthSessionOwner(null);
  publishValidatedAuthSessionOwner("owner-1");
  mocks.record.mockResolvedValue(undefined);
});

describe("ai-selection agent client", () => {
  it("does not change cloud AI after the owning visit retires during the status read", async () => {
    let finish!: (value: unknown) => void;
    mocks.status.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    let current = true;
    const result = verifyAgentCloudAi(() => current);
    current = false;
    finish({ ...CAPABLE, deploymentTarget: "user_gcp" });
    expect(await result).toEqual({ ok: false, code: "AGENT_UNREACHABLE" });
    expect(mocks.pod).not.toHaveBeenCalled();
  });

  it("does not clear a provider after the owning visit retires during the status read", async () => {
    let finish!: (value: unknown) => void;
    mocks.status.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    let current = true;
    const result = clearAgentAiSelectionFor(null, false, () => current);
    current = false;
    finish({ ...CAPABLE, deploymentTarget: "user_gcp" });
    expect(await result).toBe("failed");
    expect(mocks.pod).not.toHaveBeenCalled();
  });

  it("checks the admitted cloud default when the hub heartbeat advert is missing", async () => {
    mocks.status.mockResolvedValue({ hostingMode: "byoc", state: "active", deploymentTarget: "user_azure", aiSelection: null });
    mocks.pod.mockResolvedValueOnce(json({ status: "cleared", defaultProvider: "azure_openai", defaultModel: "owner-deployment", checkedAtMs: 1 }));
    expect(await verifyAgentCloudAi()).toEqual({ ok: true, provider: "azure_openai", model: "owner-deployment", checkedAtMs: 1 });
    mocks.pod.mockResolvedValueOnce(json({}, 404));
    expect(await verifyAgentCloudAi()).toEqual({ ok: false, code: "PROVIDER_UNSUPPORTED" });
    mocks.pod.mockClear();
    mocks.status.mockResolvedValueOnce({ hostingMode: "unplaced", state: "none" });
    expect(await verifyAgentCloudAi()).toEqual({ ok: false, code: "AGENT_UNREACHABLE" });
    expect(mocks.pod).not.toHaveBeenCalled();
    mocks.status.mockResolvedValueOnce({ hostingMode: "hussh_pods", state: "active", deploymentTarget: "azure", aiSelection: null });
    mocks.pod.mockResolvedValueOnce(json({ status: "cleared", defaultProvider: "azure_openai", defaultModel: "managed-azure", checkedAtMs: 2 }));
    expect(await verifyAgentCloudAi()).toEqual({ ok: true, provider: "azure_openai", model: "managed-azure", checkedAtMs: 2 });
    mocks.pod.mockClear();
    mocks.status.mockResolvedValueOnce({ hostingMode: "byoc", state: "active", deploymentTarget: "unknown" });
    expect(await verifyAgentCloudAi()).toEqual({ ok: false, code: "AGENT_UNREACHABLE" });
    expect(mocks.pod).not.toHaveBeenCalled();
  });
  it("retains cloud quota refusal and refuses a provider-mismatched success", async () => {
    publishValidatedAuthSessionOwner(null);
    publishValidatedAuthSessionOwner("fixture-owner");
    mocks.status.mockResolvedValue({ ...CAPABLE, deploymentTarget: "user_azure",
      aiSelection: { ...CAPABLE.aiSelection, defaultVerification: true } });
    mocks.pod.mockResolvedValueOnce(json({ detail: { code: "QUOTA_EXCEEDED" } }, 422));
    expect(await verifyAgentCloudAi()).toEqual({ ok: false, code: "QUOTA_EXCEEDED" });
    mocks.pod.mockResolvedValueOnce(json({ status: "cleared", defaultProvider: "gemini",
      defaultModel: "fixture", checkedAtMs: 1 }));
    expect(await verifyAgentCloudAi()).toEqual({ ok: false, code: "AGENT_UNREACHABLE" });
    mocks.pod.mockResolvedValueOnce(json({ status: "cleared", defaultProvider: "azure_openai",
      defaultModel: "fixture", checkedAtMs: 1 }));
    expect(await verifyAgentCloudAi()).toEqual({ ok: true, provider: "azure_openai", model: "fixture", checkedAtMs: 1 });
    mocks.pod.mockClear();
    mocks.status.mockImplementationOnce(async () => {
      publishValidatedAuthSessionOwner("another-owner");
      return CAPABLE;
    });
    expect(await verifyAgentCloudAi()).toEqual({ ok: false, code: "AGENT_UNREACHABLE" });
    expect(mocks.pod).not.toHaveBeenCalled();
  });
  it("reads the C3 capability: no agent, too old (with the offered update), or ready", () => {
    expect(agentAiReadiness({ hostingMode: "unplaced" }, "openai")).toEqual({
      kind: "no_agent",
    });
    expect(
      agentAiReadiness(
        { hostingMode: "byoc", state: "active", aiSelection: null },
        "openai",
      ),
    ).toEqual({
      kind: "needs_update",
      update: {
        releaseId: null,
        deploymentTarget: null,
        installable: false,
        working: false,
      },
    });
    const older = agentAiReadiness(
      {
        hostingMode: "byoc",
        state: "active",
        deploymentTarget: "user_gcp",
        updateInstallable: true,
        aiSelection: { version: 1, providers: ["gemini"] },
        update: {
          releaseId: "rel_fixture",
          summary: "",
          presentationState: "ready",
        },
      },
      "openai",
    );
    expect(older).toMatchObject({
      kind: "needs_update",
      update: { releaseId: "rel_fixture", installable: true },
    });
    expect(agentAiReadiness(CAPABLE as never, "openai")).toEqual({
      kind: "ready",
    });
    expect(
      agentAiReadiness(
        { hostingMode: "byoc", state: "failed", aiSelection: null },
        "openai",
      ),
    ).toEqual({
      kind: "unknown",
    });
  });

  it("maps C2 refusals to stable codes", async () => {
    mocks.pod.mockResolvedValueOnce(
      json({ detail: { code: "KEY_REFUSED" } }, 422),
    );
    expect(await sendAiSelectionToAgent(OPENAI)).toEqual({
      ok: false,
      code: "KEY_REFUSED",
    });
    mocks.pod.mockResolvedValueOnce(json({ code: "QUOTA_EXCEEDED" }, 422));
    expect(await sendAiSelectionToAgent(OPENAI)).toEqual({
      ok: false,
      code: "QUOTA_EXCEEDED",
    });
    mocks.pod.mockResolvedValueOnce(json({ detail: "Not Found" }, 404));
    expect(await sendAiSelectionToAgent(OPENAI)).toEqual({
      ok: false,
      code: "PROVIDER_UNSUPPORTED",
    });
    mocks.pod.mockRejectedValueOnce(new Error("AGENT_KEY_MISMATCH"));
    expect(await sendAiSelectionToAgent(OPENAI)).toEqual({
      ok: false,
      code: "AGENT_KEY_CHANGED",
    });
    mocks.pod.mockResolvedValueOnce(
      json({
        status: "active",
        provider: "openai",
        model: "gpt-fixture",
        checkedAtMs: 5,
      }),
    );
    expect(await sendAiSelectionToAgent(OPENAI)).toEqual({
      ok: true,
      provider: "openai",
      model: "gpt-fixture",
      checkedAtMs: 5,
    });
  });

  it("removing the Gemini key clears only a Gemini selection, never an active OpenAI one", async () => {
    mocks.status.mockResolvedValue(CAPABLE);
    mocks.pod.mockResolvedValueOnce(
      json({
        configured: true,
        provider: "openai",
        model: null,
        checkedAtMs: 1,
        lastFailure: null,
      }),
    );
    expect(await clearAgentAiSelectionFor("gemini")).toBe("not_needed");
    expect(mocks.pod).toHaveBeenCalledTimes(1);
    expect(mocks.pod.mock.calls[0][1]).toMatchObject({ method: "GET" });

    mocks.pod.mockReset();
    mocks.pod
      .mockResolvedValueOnce(
        json({
          configured: true,
          provider: "gemini",
          model: null,
          checkedAtMs: 1,
          lastFailure: null,
        }),
      )
      .mockResolvedValueOnce(json({ status: "cleared" }));
    expect(await clearAgentAiSelectionFor("gemini")).toBe("cleared");
    expect(mocks.pod.mock.calls[1][1]).toMatchObject({ method: "DELETE" });
  });

  it("seals a saved Gemini key only to an agent that takes sealed selections", async () => {
    const input = {
      userId: "owner-1",
      vaultKey: "k",
      vaultOwnerToken: "t",
      credential: "gemini-fixture",
      transport: "developer_api" as const,
      vertexProject: "p",
      vertexLocation: "l",
    };
    mocks.status.mockResolvedValueOnce({
      hostingMode: "byoc",
      state: "active",
    });
    expect(await shareGeminiSelectionWithAgent(input)).toBeNull();
    expect(mocks.pod).not.toHaveBeenCalled();

    mocks.status.mockResolvedValueOnce(CAPABLE);
    mocks.pod.mockResolvedValueOnce(
      json({
        status: "active",
        provider: "gemini",
        model: null,
        checkedAtMs: 1,
      }),
    );
    expect(await shareGeminiSelectionWithAgent(input)).toBeNull();
    expect(JSON.parse(String(mocks.pod.mock.calls[0][1].body))).toEqual({
      provider: "gemini",
      model: null,
      apiKey: "gemini-fixture",
      transport: "developer_api",
      vertexProject: null,
      vertexLocation: null,
    });
    expect(mocks.record).toHaveBeenCalledWith(input, "gemini", null, expect.any(Function));
  });
});

it("requires a provider-verified receipt when returning an Azure pod to its default", async () => {
  mocks.status.mockResolvedValue({
    ...CAPABLE,
    deploymentTarget: "user_azure",
    aiSelection: {
      version: 1,
      providers: ["azure_openai"],
      defaultVerification: true,
    },
  });
  mocks.pod.mockResolvedValueOnce(json({ status: "cleared" }));
  expect(await clearAgentAiSelectionFor(null, true)).toBe("failed");
  mocks.pod.mockResolvedValueOnce(
    json({
      status: "cleared",
      defaultProvider: "gemini",
      defaultModel: "fixture",
      checkedAtMs: 1,
    }),
  );
  expect(await clearAgentAiSelectionFor(null, true)).toBe("failed");
  mocks.pod.mockResolvedValueOnce(
    json({
      status: "cleared",
      defaultProvider: "azure_openai",
      defaultModel: "fixture",
      checkedAtMs: 1,
    }),
  );
  expect(await clearAgentAiSelectionFor(null, true)).toBe("cleared");
});

it.each(["clear", "share"])("refuses %s after an owner change during status lookup", async operation => {
  mocks.status.mockImplementationOnce(async () => {
    publishValidatedAuthSessionOwner("other-owner");
    return CAPABLE;
  });
  const result = operation === "clear" ? await clearAgentAiSelectionFor("gemini") : await shareGeminiSelectionWithAgent({
    userId: "owner-1", vaultKey: "fixture-key", vaultOwnerToken: "fixture-token", credential: "synthetic-key",
    transport: "developer_api", vertexProject: null, vertexLocation: null,
  });
  expect(result).toBe(operation === "clear" ? "failed" : "Your account changed. Try again.");
  expect(mocks.pod).not.toHaveBeenCalled();
  expect(mocks.record).not.toHaveBeenCalled();
});

it("skips DELETE when clearAgentAiSelectionFor(null) sees configured=false, and treats non-failed ace readiness as ready", async () => {
  expect(
    agentAiReadiness(
      { hostingMode: "hussh_pods", deploymentTarget: "ace", state: "reserved" },
      "openai",
    ),
  ).toEqual({ kind: "ready" });
  expect(
    agentAiReadiness(
      { hostingMode: "hussh_pods", deploymentTarget: "ace", state: "failed" },
      "openai",
    ),
  ).toEqual({ kind: "unknown" });

  mocks.status.mockResolvedValue(CAPABLE);
  mocks.pod.mockResolvedValueOnce(json({ configured: false }));
  expect(await clearAgentAiSelectionFor(null)).toBe("not_needed");
  expect(mocks.pod).toHaveBeenCalledTimes(1);
  expect(mocks.pod.mock.calls[0][1]).toMatchObject({ method: "GET" });
});

it("retries boundedly when the pod responds 503 with x-hussh-pod-state=waking", async () => {
  mocks.pod
    .mockResolvedValueOnce(
      new Response("waking", {
        status: 503,
        headers: { "x-hussh-pod-state": "waking" },
      }),
    )
    .mockResolvedValueOnce(
      json({
        status: "active",
        provider: "openai",
        model: "gpt-5",
        checkedAtMs: 9,
      }),
    );
  const outcome = await sendAiSelectionToAgent(OPENAI);
  expect(outcome).toEqual({
    ok: true,
    provider: "openai",
    model: "gpt-5",
    checkedAtMs: 9,
  });
  expect(mocks.pod).toHaveBeenCalledTimes(2);
});

it("activateAgentAiSelection sends metadata only without plaintext apiKey and supports clearInactiveSlot", async () => {
  mocks.pod.mockResolvedValueOnce(
    json({ status: "active", provider: "openai", model: "gpt-5", checkedAtMs: 11 }),
  );
  const activated = await activateAgentAiSelection({
    configId: "cfg_openai_1",
    selection: OPENAI,
  });
  expect(activated).toEqual({
    ok: true,
    provider: "openai",
    model: "gpt-5",
    checkedAtMs: 11,
  });
  expect(mocks.pod).toHaveBeenCalledWith(
    "ai-selection/activate",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ provider: "openai", configId: "cfg_openai_1" }),
    }),
    false,
    undefined,
    undefined,
    expect.any(Function),
  );
  const sentBody = JSON.parse(String(mocks.pod.mock.calls[0][1].body));
  expect("apiKey" in sentBody).toBe(false);

  mocks.pod.mockReset();
  mocks.status.mockResolvedValue(CAPABLE);
  mocks.pod.mockResolvedValueOnce(
    json({ configured: true, provider: "openai", model: null, checkedAtMs: 1, lastFailure: null }),
  );
  expect(await clearAgentAiSelectionProvider("gemini")).toBe("not_needed");
  expect(mocks.pod).toHaveBeenCalledTimes(1);

  mocks.pod.mockReset();
  mocks.pod
    .mockResolvedValueOnce(
      json({ configured: true, provider: "openai", model: null, checkedAtMs: 1, lastFailure: null }),
    )
    .mockResolvedValueOnce(json({ status: "cleared" }));
  expect(await clearAgentAiSelectionProvider("gemini", () => true, { clearInactiveSlot: true })).toBe("cleared");
  expect(mocks.pod.mock.calls[1][0]).toBe("ai-selection?provider=gemini");
  expect(mocks.pod.mock.calls[1][1]).toMatchObject({ method: "DELETE" });
});
