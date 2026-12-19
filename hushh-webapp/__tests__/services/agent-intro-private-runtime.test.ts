/**
 * An own-cloud person's words never reach the hub.
 *
 * Before unlock, the agent bar used to send every typed message to the hub's public
 * intro tier, even for a person whose private agent runs in their own cloud. Their
 * chat is browser to agent, so the intro answers them on this device instead. The
 * old hub turn and close relays have no client at all.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishPendingAuthSessionIdentity, publishValidatedAuthSessionOwner, publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";

const state = vi.hoisted(() => ({
  uid: null as string | null,
  native: false,
  pinned: null as unknown,
  hosting: vi.fn(),
  agents: [] as Array<{ url: string }>,
  streamFetch: vi.fn(),
}));

vi.mock("@capacitor/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("@capacitor/core")>();
  return { ...real, Capacitor: { ...real.Capacitor, isNativePlatform: () => state.native } };
});

vi.mock("@/lib/services/auth-service", () => ({
  AuthService: { getCurrentUser: () => (state.uid ? { uid: state.uid } : null) },
}));
vi.mock("@/lib/services/owner-pod-endpoint", () => ({
  loadPinnedEndpoint: async () => state.pinned,
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: { getPersonalAgentStatusForRouting: (options: unknown) => state.hosting(options) },
}));
vi.mock("@/lib/services/native-sse-fetch", () => ({ nativeStreamFetch: state.streamFetch }));
vi.mock("@ag-ui/client", () => ({
  HttpAgent: class {
    use() { return this; }
    constructor(config: { url: string }) {
      state.agents.push(config);
    }
    abortRun() {}
    async runAgent(_parameters: unknown, subscriber: Record<string, (input: unknown) => void>) {
      subscriber.onRunStartedEvent?.({ event: { type: "RUN_STARTED" } });
      subscriber.onTextMessageContentEvent?.({ event: { delta: "Hello" } });
      subscriber.onRunFinishedEvent?.({ event: { type: "RUN_FINISHED" } });
    }
  },
}));

import { introMayReachHub } from "@/lib/services/pod-app-access";
import { PRIVATE_AGENT_INTRO_REPLY, streamAgentIntro } from "@/lib/services/agent-chat-client";

beforeEach(() => {
  publishValidatedAuthSessionPrincipal({ firebaseUid: "owner", ownerId: "owner", accountGeneration: 0 });
  state.uid = "owner";
  state.native = false;
  state.pinned = null;
  state.agents = [];
  state.hosting.mockReset();
  state.streamFetch.mockReset();
});

afterEach(() => publishValidatedAuthSessionPrincipal(null));

describe("introMayReachHub", () => {
  it("does not send a signed-in identity to the hub without an admitted application principal", async () => {
    publishValidatedAuthSessionOwner("owner");
    state.hosting.mockResolvedValue({ hostingMode: "hussh_pods", deploymentTarget: "ace", state: "active" });
    await expect(introMayReachHub(state.hosting)).resolves.toBe(false);
    await expect(streamAgentIntro({ message: "Private before admission" })).resolves.toMatchObject({ text: PRIVATE_AGENT_INTRO_REPLY });
    expect(state.agents).toEqual([]);
    expect(state.hosting).not.toHaveBeenCalled();
  });
  it("lets an anonymous visitor use the public tier without reading hosting", async () => {
    state.uid = null;
    publishValidatedAuthSessionPrincipal(null);
    await expect(introMayReachHub(state.hosting)).resolves.toBe(true);
    expect(state.hosting).not.toHaveBeenCalled();
  });

  it("requires settled guest state on native and keeps pending sign-in local", async () => {
    state.native = true;
    state.uid = null;
    publishValidatedAuthSessionPrincipal(null);
    await expect(introMayReachHub(state.hosting)).resolves.toBe(false);
    await expect(introMayReachHub(state.hosting, true)).resolves.toBe(true);
    publishPendingAuthSessionIdentity("pending-owner");
    await expect(introMayReachHub(state.hosting, true)).resolves.toBe(false);
    expect(state.hosting).not.toHaveBeenCalled();
  });

  it("keeps an admitted native owner off the hub even without a Firebase JS user", async () => {
    state.native = true;
    state.uid = null;
    state.hosting.mockResolvedValue({ hostingMode: "hussh_pods", deploymentTarget: "ace", state: "active" });
    await expect(introMayReachHub(state.hosting)).resolves.toBe(false);
    state.pinned = { hushhId: "ha1_owner" };
    await expect(introMayReachHub(state.hosting)).resolves.toBe(false);
    expect(state.hosting).not.toHaveBeenCalled();
  });

  it("keeps a pinned private agent's words on this device", async () => {
    state.pinned = { hushhId: "ha1_owner" };
    await expect(introMayReachHub(state.hosting)).resolves.toBe(false);
    expect(state.hosting).not.toHaveBeenCalled();
  });

  it.each([
    ["byoc", false],
    ["pending", false],
    ["unknown", false],
    [undefined, false],
    ["unplaced", false],
    ["hussh_pods", false],
  ])("signed-in hosting %s may reach the hub: %s", async (hostingMode, expected) => {
    state.hosting.mockResolvedValue({ hostingMode });
    await expect(introMayReachHub(state.hosting)).resolves.toBe(expected);
  });

  it("fails closed when hosting cannot be read", async () => {
    state.hosting.mockRejectedValue(new Error("AGENT_STATUS_UNAVAILABLE:503"));
    await expect(introMayReachHub(state.hosting)).resolves.toBe(false);
  });
});

describe("streamAgentIntro", () => {
  it("answers an own-cloud person on this device and never dials the hub", async () => {
    state.hosting.mockResolvedValue({ hostingMode: "byoc" });
    const onToken = vi.fn();
    const onComplete = vi.fn();

    const result = await streamAgentIntro({
      message: "my private words",
      handlers: { onToken, onComplete },
    });

    expect(result).toEqual({ conversationId: null, model: null, text: PRIVATE_AGENT_INTRO_REPLY });
    expect(onToken).toHaveBeenCalledWith(PRIVATE_AGENT_INTRO_REPLY);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(state.agents).toEqual([]);
    expect(state.streamFetch).not.toHaveBeenCalled();
  });

  it("still uses the public tier for an anonymous visitor", async () => {
    state.uid = null;
    publishValidatedAuthSessionPrincipal(null);
    const result = await streamAgentIntro({ message: "What is Hussh?" });
    expect(result.text).toBe("Hello");
    expect(state.hosting).not.toHaveBeenCalled();
    expect(state.agents.map((agent) => agent.url)).toEqual(["/api/one/agent-chat"]);
  });
});

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

describe("the hub turn relay has no client", () => {
  it("no webapp source composes /api/one/u/{id}/turn or its close door", () => {
    const root = join(__dirname, "..", "..");
    const door = /\/api\/one\/u\/\$\{[^}]*\}\/(?:turn\b|conversation\/)/;
    const offenders = ["lib", "components", "app", "hooks", "packages"]
      .flatMap((dir) => sources(join(root, dir)))
      .filter((path) => door.test(readFileSync(path, "utf8")));
    expect(offenders).toEqual([]);
  });
});
