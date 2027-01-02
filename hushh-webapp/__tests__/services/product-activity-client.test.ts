import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ reset: null as null | ((owner: string) => void), token: vi.fn(), fetch: vi.fn() }));
vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => false, getPlatform: () => "web" },
  registerPlugin: () => ({}),
}));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { getFirebaseIdTokenForOwner: mocks.token, apiFetch: mocks.fetch } }));
vi.mock("@/lib/services/secure-durable-resource-service", () => ({ subscribeDurableOwnerReset: (fn: (owner: string) => void) => { mocks.reset = fn; return () => {}; } }));

beforeEach(() => { vi.resetModules(); vi.clearAllMocks(); mocks.token.mockResolvedValue("synthetic-firebase-token");
  mocks.fetch.mockImplementation(async (_url, options) => new Response(JSON.stringify(options.method === "POST" ? { recorded: true } : { enabled: true, generation: "12345678-1234-1234-1234-123456789012" })));
});
const posts = () => mocks.fetch.mock.calls.filter((call) => call[1].method === "POST");
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
async function fixture() {
  const identity = await import("@/lib/auth/session-owner");
  identity.publishValidatedAuthSessionOwner("owner-a");
  const client = await import("@/lib/observability/product-activity-client");
  return { ...identity, ...client };
}
describe("private product observation lifecycle", () => {
  it.each(["success", "error", "expected_error"])("carries only explicit %s with wire support", async result => {
    mocks.fetch.mockImplementation(async (_url, options) => new Response(JSON.stringify(options.method === "POST"
      ? { recorded: true } : { enabled: true, generation: "12345678-1234-1234-1234-123456789012", resultVersion: 1 })));
    const f = await fixture();
    f.observeProductEvent("one_memory_action", "detail_edited", result);
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0][1].body).result).toBe(result);
    expect(JSON.stringify(posts())).not.toContain("owner-a");
  });

  it.each([undefined, null, "PRIVATE_RESULT", { secret: "PRIVATE_RESULT" }])("leaves nonliteral results unknown: %j", async result => {
    mocks.fetch.mockImplementation(async (_url, options) => new Response(JSON.stringify(options.method === "POST"
      ? { recorded: true } : { enabled: true, generation: "12345678-1234-1234-1234-123456789012", resultVersion: 1 })));
    const f = await fixture();
    f.observeProductEvent("one_memory_action", "detail_edited", result);
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0][1].body)).not.toHaveProperty("result");
    expect(JSON.stringify(posts())).not.toContain("PRIVATE_RESULT");
  });

  it("omits explicit result for an older strict server", async () => {
    const f = await fixture();
    f.observeProductEvent("one_memory_action", "detail_edited", "success");
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0][1].body)).not.toHaveProperty("result");
  });


  it.each([
    ["gmail_connect_started", "full", "started"],
    ["gmail_connect_result", "complete", "returned"],
    ["gmail_disconnect_result", undefined, "returned"],
    ["gmail_sync_requested", "manual", "returned"],
    ["gmail_sync_result", "queue", "returned"],
    ["gmail_receipts_loaded", undefined, "returned"],
    ["import_upload_started", undefined, "started"],
    ["import_parse_completed", undefined, "returned"],
    ["import_quality_gate_passed", undefined, "returned"],
    ["import_quality_gate_failed", undefined, "blocked"],
    ["import_save_completed", undefined, "returned"],
    ["consent_action_submitted", "approve", "returned"],
    ["consent_action_result", "revoke", "returned"],
    ["desktop_engine_start", "under_10s", "returned"],
    ["desktop_first_word", "under_3s", "returned"],
    ["desktop_download", "under_1h", "returned"],
    ["desktop_update", "under_2m", "returned"],
  ] as const)("records reviewed feature observation %s through the existing private path", async (event, action, phase) => {
    const client = await fixture();
    client.observeProductEvent(event, action, event === "import_quality_gate_failed" ? "expected_error" : "success");
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    const body = JSON.parse(posts()[0][1].body);
    expect(body).toMatchObject({ actionId: `observation:${event}${action ? `:${action}` : ""}`, phase });
    expect(Object.keys(body).sort()).toEqual(["actionId", "generation", "operationId", "phase"]);
  });

  it.each([
    ["expected_error", "blocked"], ["error", "failed"], [undefined, "returned"],
  ] as const)("keeps %s as the recorded %s phase without claiming business success", async (result, phase) => {
    const client = await fixture();
    client.observeProductEvent("gmail_sync_result", "queue", result);
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0][1].body)).toMatchObject({ actionId: "observation:gmail_sync_result:queue", phase });
    expect(JSON.stringify(posts())).not.toMatch(/succeeded|confirmed|technical_failed/);
  });

  it("excludes auth/system families and private undeclared action text before admission", async () => {
    const client = await fixture();
    client.observeProductEvent("auth_started", "google", "success");
    client.observeProductEvent("api_request_completed", undefined, "success");
    client.observeProductEvent("gmail_connect_result", "PRIVATE_CONTACT", "success");
    client.observeProductEvent("consent_action_result", "PRIVATE_QUESTION", "success");
    await Promise.resolve();
    expect(mocks.token).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("sends the desktop app's health to nobody without an account", async () => {
    const client = await import("@/lib/observability/product-activity-client");
    client.observeProductEvent("desktop_engine_start", "under_3s", "success");
    await Promise.resolve();
    expect(mocks.token).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("records the Mail connection prompt under its governed identifier", async () => {
    const client = await fixture();
    client.observeProductEvent("hushh_mail_signin_screen_view", undefined, "success");
    client.observeProductEvent("account_reset_requested", undefined, "success");
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0][1].body)).toMatchObject({
      actionId: "observation:hushh_mail_signin_screen_view",
      phase: "returned",
    });
  });

  it("records the declared Calendar booking result through the private projection", async () => {
    const client = await fixture();
    client.observeProductEvent("one_calendar_action", "booking_create", "success");
    client.observeProductEvent("one_calendar_action", "PRIVATE_MEETING_TITLE", "success");
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0][1].body)).toMatchObject({
      actionId: "observation:one_calendar_action:booking_create",
      phase: "returned",
    });
    expect(JSON.stringify(posts())).not.toContain("PRIVATE_MEETING_TITLE");
  });

  it.each(["read_only", "preparation_only", "bounded_mutation"] as const)(
    "withholds observations during a %s reviewer run while product operations complete",
    async reviewerMutationPolicy => {
      const f = await fixture();
      vi.stubGlobal("__HUSHH_NATIVE_TEST__", {
        enabled: true, autoReviewerLogin: true, reviewerMutationPolicy,
      });
      f.observeProductAction("calendar.event.create", "started");
      f.observeProductEvent("one_memory_action", "detail_edited", "success");
      const attempt = f.captureProductAttempt("chat:agent_one", "owner-a");
      attempt.started();
      attempt.settled("returned");
      const result = { status: "succeeded" };
      expect(await f.observeDispatch("calendar.event.create", Promise.resolve(result))).toBe(result);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(mocks.token).not.toHaveBeenCalled();
      expect(mocks.fetch).not.toHaveBeenCalled();
    },
  );

  it("retires an in-flight observation when the reviewer becomes read-only", async () => {
    const f = await fixture();
    let resolveAdmission!: (response: Response) => void;
    mocks.fetch.mockImplementationOnce(() => new Promise<Response>(resolve => { resolveAdmission = resolve; }));
    f.observeProductAction("calendar.event.create", "started");
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    vi.stubGlobal("__HUSHH_NATIVE_TEST__", {
      enabled: true, autoReviewerLogin: true, reviewerMutationPolicy: "read_only",
    });
    resolveAdmission(new Response(JSON.stringify({ enabled: true, generation: "original-epoch" })));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(posts()).toHaveLength(0);
  });

  const navigation = () => ({ status: "started" as const, actionId: "setup.open_calendar", label: "Connect your calendar",
    routeBefore: "/one/setup", routeAfter: "/one/setup/calendar", screenBefore: "one_setup", screenAfter: "one_setup_calendar",
    resultSummary: "PRIVATE_RESULT", data: { privateValue: "PRIVATE_VALUE" } });
  const arrived = { getCurrentRoute: () => ({ pathname: "/one/setup/calendar", screen: "one_setup_calendar", subview: null }),
    getCurrentSurfaceMetadata: () => ({ screenId: "one_setup_calendar", title: "Calendar Setup", publisherRouteKey: "/one/setup/calendar" }) };

  it("settles the Location chat attempt when the destination publishes after Chat unmounts", async () => {
    const f = await fixture();
    const { settleChatLocationNavigation } = await import("@/lib/agent/agent-gateway-action-settlement");
    const { clearVoiceSurfaceMetadata, publishVoiceSurfaceMetadata } =
      await import("@/lib/finance/actions/voice-surface-metadata");
    const originalUrl = window.location.href;
    const actionId = "route.one_location";
    const destination = "/one/location";
    try {
      window.history.replaceState(null, "", "/");
      const result = await f.observeDispatch(actionId, Promise.resolve({
        status: "started" as const, actionId, label: "Open Location", routeBefore: "/",
        routeAfter: destination, screenBefore: "chat", resultSummary: "Opening Location",
      }));
      const settlement = settleChatLocationNavigation(result);
      await vi.waitFor(() => expect(posts()).toHaveLength(1));
      expect(JSON.parse(posts()[0][1].body)).toMatchObject({ actionId, phase: "started" });
      window.history.replaceState(null, "", destination);
      publishVoiceSurfaceMetadata("location", { screenId: "one_location", title: "Location" },
        { routeKey: destination });
      expect((await settlement).status).toBe("succeeded");
      await vi.waitFor(() => expect(posts()).toHaveLength(2));
      expect(JSON.parse(posts()[1][1].body)).toEqual({ ...JSON.parse(posts()[0][1].body), phase: "returned" });
    } finally {
      clearVoiceSurfaceMetadata("location");
      window.history.replaceState(null, "", originalUrl);
    }
  });

  it("reports a navigation terminal once only after its destination actually settles", async () => {
    const f = await fixture();
    const { settleAgentGatewayAction } = await import("@/lib/agent/agent-gateway-action-settlement");
    const value = navigation();
    const result = await f.observeDispatch(value.actionId, Promise.resolve(value));
    expect(result).toBe(value);
    await vi.waitFor(() => expect(posts().length).toBeGreaterThan(0));
    const original = JSON.parse(posts()[0][1].body);
    const settled = await settleAgentGatewayAction(result, arrived);
    expect(settled.status).toBe("succeeded");
    await vi.waitFor(() => expect(posts().some(call => JSON.parse(call[1].body).phase === "returned")).toBe(true));
    await settleAgentGatewayAction(result, arrived);
    await settleAgentGatewayAction(settled, arrived);
    await new Promise(resolve => setTimeout(resolve, 0));
    const terminals = posts().map(call => JSON.parse(call[1].body)).filter(body => body.phase === "returned");
    expect(terminals).toEqual([{ ...original, phase: "returned" }]);
    expect(JSON.stringify(posts())).not.toMatch(/PRIVATE_RESULT|PRIVATE_VALUE|\/one\/setup\/calendar/);
  });

  it("keeps route timeout unknown and retains the original attempt for later settlement", async () => {
    const f = await fixture();
    const { settleAgentGatewayAction } = await import("@/lib/agent/agent-gateway-action-settlement");
    const value = navigation();
    const result = await f.observeDispatch(value.actionId, Promise.resolve(value));
    const waiting = await settleAgentGatewayAction(result, {
      getCurrentRoute: () => ({ pathname: "/one/setup", screen: "one_setup", subview: null }),
      getCurrentSurfaceMetadata: () => null, timeoutMs: 0,
    });
    expect(waiting.status).toBe("started");
    await vi.waitFor(() => expect(posts().length).toBeGreaterThan(0));
    expect(posts().every(call => JSON.parse(call[1].body).phase === "started")).toBe(true);
    const original = JSON.parse(posts()[0][1].body);
    // Timeout describes the current screen, not the requested destination.
    // Its projection must never acquire terminal-report authority.
    await settleAgentGatewayAction(waiting, {
      getCurrentRoute: () => ({ pathname: "/one/setup", screen: "one_setup", subview: null }),
      getCurrentSurfaceMetadata: () => ({ screenId: "one_setup", title: "Setup", publisherRouteKey: "/one/setup" }),
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(posts().every(call => JSON.parse(call[1].body).phase === "started")).toBe(true);
    await settleAgentGatewayAction(result, arrived);
    await vi.waitFor(() => expect(posts().some(call => JSON.parse(call[1].body).phase === "returned")).toBe(true));
    expect(JSON.parse(posts().at(-1)![1].body)).toEqual({ ...original, phase: "returned" });
  });

  it.each(["reset", "switch"])("does not attach a delayed route terminal to an owner after %s", async change => {
    const f = await fixture();
    const { settleAgentGatewayAction } = await import("@/lib/agent/agent-gateway-action-settlement");
    const value = navigation();
    const result = await f.observeDispatch(value.actionId, Promise.resolve(value));
    await vi.waitFor(() => expect(posts().length).toBeGreaterThan(0));
    await new Promise(resolve => setTimeout(resolve, 0));
    const count = posts().length;
    if (change === "reset") mocks.reset!("owner-a");
    else f.publishValidatedAuthSessionOwner("owner-b");
    expect((await settleAgentGatewayAction(result, arrived)).status).toBe("succeeded");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(posts()).toHaveLength(count);
  });

  it("keeps a streamed attempt on its original epoch and admits only its first terminal", async () => {
    const f = await fixture();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    let epoch = "original-epoch";
    mocks.fetch.mockImplementation(async (_url, options) => new Response(JSON.stringify(
      options.method === "POST" ? { recorded: true } : { enabled: true, generation: epoch },
    )));
    const id = "12345678-1234-1234-1234-123456789012";
    const attempt = f.captureProductAttempt("chat:agent_one", "owner-a", id);
    attempt.settled("returned"); // No started run: no terminal evidence.
    attempt.started();
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    epoch = "new-epoch";
    clock.mockReturnValue(now + 60_001);
    f.observeProductEvent("one_memory_action", "detail_edited", "success");
    await vi.waitFor(() => expect(posts()).toHaveLength(2));
    attempt.started(); // A confirmation resume is still the original attempt.
    attempt.settled("returned");
    attempt.settled("failed");
    await vi.waitFor(() => expect(posts()).toHaveLength(3));
    const reports = posts().map((call) => JSON.parse(call[1].body)).filter((body) => body.operationId === id);
    expect(reports.map((body) => [body.phase, body.generation])).toEqual([
      ["started", "original-epoch"], ["returned", "original-epoch"],
    ]);
  });
  it.each(["reset", "switch"])("does not settle a streamed attempt after owner %s", async (change) => {
    const f = await fixture();
    const attempt = f.captureProductAttempt("chat:agent_one", "owner-a");
    attempt.started();
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    if (change === "reset") mocks.reset!("owner-a");
    else f.publishValidatedAuthSessionOwner("owner-b");
    attempt.settled("returned");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(posts()).toHaveLength(1);
  });
  it("refuses mismatched owners and keeps free-form message identifiers out of reports", async () => {
    const f = await fixture();
    const refused = f.captureProductAttempt("chat:agent_one", "owner-b");
    refused.started(); refused.settled("returned");
    expect(mocks.token).not.toHaveBeenCalled();
    const admitted = f.captureProductAttempt("chat:agent_one", "owner-a", "PRIVATE_MESSAGE_BODY");
    admitted.started(); admitted.settled("returned");
    await vi.waitFor(() => expect(posts()).toHaveLength(2));
    expect(JSON.stringify(posts())).not.toContain("PRIVATE_MESSAGE_BODY");
    expect(new Set(posts().map((call) => JSON.parse(call[1].body).operationId)).size).toBe(1);
  });
  it("drains a burst after four in-flight reports without delaying product results", async () => {
    const f = await fixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mocks.fetch.mockImplementation(async (_url, options) => {
      if (options.method === "POST") await gate;
      return new Response(JSON.stringify(options.method === "POST" ? { recorded: true } : { enabled: true, generation: "original-epoch" }));
    });
    const values = Array.from({ length: 6 }, () => ({ status: "succeeded" }));
    const operations = values.map((value) => f.observeDispatch("calendar.event.create", Promise.resolve(value)));
    expect(await Promise.all(operations)).toEqual(values);
    await vi.waitFor(() => expect(posts()).toHaveLength(4));
    release();
    await vi.waitFor(() => expect(posts()).toHaveLength(12));
    const bodies = posts().map((call) => JSON.parse(call[1].body));
    expect(new Set(bodies.map((body) => body.operationId)).size).toBe(6);
    for (const id of new Set(bodies.map((body) => body.operationId))) {
      expect(bodies.filter((body) => body.operationId === id).map((body) => body.phase)).toEqual(["started", "returned"]);
    }
    expect(bodies.every((body) => body.generation === "original-epoch")).toBe(true);
  });
  it.each(["switch", "reset"])("discards queued reports after owner %s", async (change) => {
    const f = await fixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mocks.fetch.mockImplementation(async (_url, options) => {
      if (options.method === "POST") await gate;
      return new Response(JSON.stringify(options.method === "POST" ? { recorded: true } : { enabled: true, generation: "capture-epoch" }));
    });
    for (let i = 0; i < 6; i++) f.observeProductAction("calendar.event.create", "started", `old-operation-${i}`);
    await vi.waitFor(() => expect(posts()).toHaveLength(4));
    if (change === "switch") f.publishValidatedAuthSessionOwner("owner-b");
    else mocks.reset!("owner-a");
    f.observeProductAction("calendar.event.create", "started", "current-operation");
    release();
    await vi.waitFor(() => expect(posts()).toHaveLength(5));
    expect(posts().map((call) => JSON.parse(call[1].body).operationId)).toEqual([
      "old-operation-0", "old-operation-1", "old-operation-2", "old-operation-3", "current-operation",
    ]);
  });
  it.each(["capacity", "expiry"])("bounds queued observation retention by %s", async (limit) => {
    const f = await fixture();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mocks.fetch.mockImplementation(async (_url, options) => {
      if (options.method === "POST") await gate;
      return new Response(JSON.stringify(options.method === "POST" ? { recorded: true } : { enabled: true, generation: "capture-epoch" }));
    });
    for (let i = 0; i < (limit === "capacity" ? 1000 : 6); i++)
      f.observeProductAction("calendar.event.create", "started", `bounded-operation-${i}`);
    await vi.waitFor(() => expect(posts()).toHaveLength(4));
    if (limit === "expiry") clock.mockReturnValue(now + 60_001);
    release();
    // A new report proves the drain finished; expired or overflowed records must
    // not reappear after the transport becomes available.
    await vi.waitFor(() => expect(posts()).toHaveLength(limit === "capacity" ? 68 : 4));
    await new Promise((resolve) => setTimeout(resolve, 0));
    f.observeProductAction("calendar.event.create", "returned", "fresh-operation");
    await vi.waitFor(() => expect(posts()).toHaveLength(limit === "capacity" ? 69 : 5));
    expect(JSON.parse(posts().at(-1)![1].body).operationId).toBe("fresh-operation");
  });
  it("refreshes admission for new operations after a remote reset without rebinding pending terminal reports", async () => {
    const f = await fixture();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    let epoch = "old-epoch";
    mocks.fetch.mockImplementation(async (_url, options) => new Response(JSON.stringify(options.method === "POST" ? { recorded: false } : { enabled: true, generation: epoch })));
    let complete!: (value: { status: string }) => void;
    const pending = f.observeDispatch("calendar.event.create", new Promise((resolve) => { complete = resolve; }));
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    epoch = "new-epoch";
    clock.mockReturnValue(now + 60_001);
    f.observeProductEvent("one_memory_action", "detail_edited", "success");
    await vi.waitFor(() => expect(posts()).toHaveLength(2));
    complete({ status: "succeeded" }); await pending;
    await vi.waitFor(() => expect(posts()).toHaveLength(3));
    expect(posts().map((call) => JSON.parse(call[1].body).generation)).toEqual(["old-epoch", "new-epoch", "old-epoch"]);
    expect(mocks.fetch.mock.calls.filter((call) => call[1].method !== "POST")).toHaveLength(2);
  });
  it("pins dispatch ownership and preserves the actual result across account switching", async () => {
    const f = await fixture();
    let complete!: (value: { status: string; privateContent: string }) => void;
    const result = f.observeDispatch("calendar.event.create", new Promise((resolve) => { complete = resolve; }));
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(mocks.token).toHaveBeenCalledWith("owner-a");
    f.publishValidatedAuthSessionOwner("owner-b");
    const value = { status: "succeeded", privateContent: "PRIVATE" };
    complete(value);
    expect(await result).toBe(value);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(posts()).toHaveLength(1);
    f.observeProductEvent("one_memory_action", "detail_edited", "success");
    await vi.waitFor(() => expect(posts()).toHaveLength(2));
    const body = JSON.parse(posts()[0][1].body);
    expect(Object.keys(body).sort()).toEqual(["actionId", "generation", "operationId", "phase"]);
    expect(JSON.stringify(posts())).not.toContain("PRIVATE");
  });
  it("fences old work on same-owner reset and acquires the next epoch for new actions", async () => {
    const f = await fixture();
    let complete!: (value: { status: string }) => void;
    const result = f.observeDispatch("calendar.event.create", new Promise((resolve) => { complete = resolve; }));
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    mocks.reset!("owner-a");
    complete({ status: "succeeded" }); await result;
    f.observeProductEvent("one_memory_action", "detail_edited", "success");
    await vi.waitFor(() => expect(posts()).toHaveLength(2));
    expect(mocks.fetch.mock.calls.filter((call) => call[1].method !== "POST")).toHaveLength(2);
  });
  it.each(["null-before-login", "same-owner-reauth"] as const)(
    "does not create discovery email touches for a %s event",
    async boundary => {
      const f = await fixture();
      const { snapshotProductActivityScope } = await import("@/lib/observability/product-activity-scope");
      const touch = await import("@/lib/observability/subagent-email-touch-client");
      touch.__resetSubagentEmailTouchForTests();
      touch.__setSubagentTouchEnabledForTests(true);
      mocks.fetch.mockImplementation(async url => new Response(JSON.stringify(
        url === "/api/account/subagent-touch"
          ? { queued: false, reason: "temporarily_unavailable" }
          : { enabled: false },
      )));
      try {
        if (boundary === "null-before-login") f.publishValidatedAuthSessionOwner(null);
        const captured = snapshotProductActivityScope();
        f.publishValidatedAuthSessionOwner(null);
        f.publishValidatedAuthSessionOwner("owner-a");
        f.observeProductEvent("one_memory_action", "detail_edited", "success", captured);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(mocks.token).not.toHaveBeenCalled();
        expect(mocks.fetch).not.toHaveBeenCalled();

        // A fresh event still reaches the production touch path.
        f.observeProductEvent("one_memory_action", "detail_edited", "success", snapshotProductActivityScope());
        await vi.waitFor(() => expect(mocks.fetch.mock.calls.filter(
          call => call[0] === "/api/account/subagent-touch",
        )).toHaveLength(1));
        const request = mocks.fetch.mock.calls.find(call => call[0] === "/api/account/subagent-touch")!;
        expect(request[1].method).toBe("POST");
        expect(JSON.parse(request[1].body)).toEqual({ subagent: "memory" });
      } finally {
        touch.__setSubagentTouchEnabledForTests(false);
        touch.__resetSubagentEmailTouchForTests();
      }
    },
  );
  it("drops deferred old-owner events, undeclared action values, and preserves failures", async () => {
    const f = await fixture();
    const { snapshotProductActivityScope } = await import("@/lib/observability/product-activity-scope");
    const scope = snapshotProductActivityScope();
    f.publishValidatedAuthSessionOwner("owner-b");
    f.observeProductEvent("one_memory_action", "detail_edited", "success", scope);
    f.observeProductEvent("one_memory_action", "PRIVATE_DYNAMIC_ACTION", "success");
    await Promise.resolve();
    expect(mocks.token).not.toHaveBeenCalled();
    const failure = new Error("PRIVATE_ERROR");
    await expect(f.observeDispatch("calendar.event.create", Promise.reject(failure))).rejects.toBe(failure);
    await vi.waitFor(() => expect(posts()).toHaveLength(2));
    expect(JSON.stringify(posts())).not.toContain("PRIVATE_ERROR");
  });
  it.each([
    new DOMException("PRIVATE_ABORT", "AbortError"),
    new DOMException("PRIVATE_TIMEOUT", "TimeoutError"),
    Object.assign(new Error("PRIVATE_ABORT"), { name: "AbortError" }),
    Object.assign(new Error("PRIVATE_TIMEOUT"), { name: "TimeoutError" }),
  ])("keeps a rejected $name dispatch unknown without changing its rejection", async (error) => {
    const f = await fixture();
    await expect(f.observeDispatch("calendar.event.create", Promise.reject(error))).rejects.toBe(error);
    await vi.waitFor(() => expect(posts().length).toBeGreaterThan(0));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(posts().map(call => JSON.parse(call[1].body).phase)).toEqual(["started"]);
    expect(JSON.stringify(posts())).not.toMatch(/PRIVATE_ABORT|PRIVATE_TIMEOUT/);
  });

  it("records agent_pkm_save_confirmation_completed through the governed observation contract", async () => {
    const f = await fixture();
    f.observeProductEvent("agent_pkm_save_confirmation_completed", undefined, "success");
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0][1].body)).toMatchObject({
      actionId: "observation:agent_pkm_save_confirmation_completed",
      phase: "returned",
    });
  });

  it("pairs started and terminal observations for shared-custody specialist chat turns without leaking payloads", async () => {
    const f = await fixture();
    const reply = await f.observeSpecialistChatTurn("chat:agent_email", async () => ({
      conversationId: "PRIVATE_CONVERSATION_ID",
      response: "PRIVATE_EMAIL_ANSWER",
      isComplete: true,
      stateChanged: false,
    }));
    expect(reply.response).toBe("PRIVATE_EMAIL_ANSWER");
    await vi.waitFor(() => expect(posts()).toHaveLength(2));
    const bodies = posts().map(call => JSON.parse(call[1].body));
    expect(bodies.map(b => [b.actionId, b.phase])).toEqual([
      ["chat:agent_email", "started"],
      ["chat:agent_email", "returned"],
    ]);
    expect(bodies[0].operationId).toBe(bodies[1].operationId);
    expect(JSON.stringify(posts())).not.toMatch(/PRIVATE_CONVERSATION_ID|PRIVATE_EMAIL_ANSWER/);

    // 500 server error -> failed
    const { ApiError } = await import("@/lib/services/api-client");
    const err = new ApiError("PRIVATE_SERVER_ERROR", 500);
    await expect(f.observeSpecialistChatTurn("chat:agent_location", async () => { throw err; })).rejects.toBe(err);
    await vi.waitFor(() => expect(posts()).toHaveLength(4));
    expect(posts().slice(2).map(call => JSON.parse(call[1].body).phase)).toEqual(["started", "failed"]);
    expect(JSON.stringify(posts())).not.toContain("PRIVATE_SERVER_ERROR");

    // Transport loss (AbortError, TimeoutError, TypeError network drop) -> uncertain (only started)
    const abortErr = new DOMException("PRIVATE_ABORT", "AbortError");
    await expect(f.observeSpecialistChatTurn("chat:agent_personal_information", async () => { throw abortErr; })).rejects.toBe(abortErr);
    await vi.waitFor(() => expect(posts()).toHaveLength(5));
    const netErr = new TypeError("Failed to fetch");
    await expect(f.observeSpecialistChatTurn("chat:agent_email", async () => { throw netErr; })).rejects.toBe(netErr);
    await vi.waitFor(() => expect(posts()).toHaveLength(6));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(posts().slice(4).map(call => JSON.parse(call[1].body).phase)).toEqual(["started", "started"]);
  });

  it("classifies chat-key and auth/lock refusals as blocked instead of failed", async () => {
    const f = await fixture();
    const { ApiError } = await import("@/lib/services/api-client");
    const { ChatKeyUnavailableError, ChatKeyRefusalError } = await import("@/lib/vault/one-chat-key");

    const cases: Error[] = [
      new ChatKeyUnavailableError(),
      new ChatKeyRefusalError("CHAT_KEY_REQUIRED", "unlock"),
      new ApiError("Unauthorized", 401),
      new ApiError("Forbidden", 403),
      new ApiError("Locked", 423),
      new ApiError("Refused", 400, { detail: { code: "CHAT_KEY_MISMATCH" } }),
    ];

    for (const err of cases) {
      const before = posts().length;
      await expect(f.observeSpecialistChatTurn("chat:agent_email", async () => { throw err; })).rejects.toBe(err);
      await vi.waitFor(() => expect(posts()).toHaveLength(before + 2));
      expect(posts().slice(before).map(call => JSON.parse(call[1].body).phase)).toEqual(["started", "blocked"]);
    }
  });

  it("is a pure no-op when unauthenticated (null scope) or during SSR (window undefined)", async () => {
    const identity = await import("@/lib/auth/session-owner");
    identity.publishValidatedAuthSessionOwner(null);
    const client = await import("@/lib/observability/product-activity-client");
    const res = await client.observeSpecialistChatTurn("chat:agent_email", async () => "ok");
    expect(res).toBe("ok");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mocks.token).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();

    identity.publishValidatedAuthSessionOwner("owner-a");
    vi.stubGlobal("window", undefined);
    const attempt = client.captureScopedProductAttempt("chat:agent_location");
    attempt.started();
    attempt.settled("returned");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mocks.token).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("drops terminal settlement when the authenticated owner switches mid-turn", async () => {
    const f = await fixture();
    let resolveTurn!: (value: string) => void;
    const pendingTurn = f.observeSpecialistChatTurn(
      "chat:agent_email",
      () => new Promise<string>((resolve) => { resolveTurn = resolve; }),
    );
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0][1].body).phase).toBe("started");

    f.publishValidatedAuthSessionOwner("owner-b");
    resolveTurn("done");
    expect(await pendingTurn).toBe("done");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(posts()).toHaveLength(1);
  });

  it("derives chat-key headers before starting shared-custody observation and skips wrapper on private custody", async () => {
    await fixture();
    const privateState = { isPrivate: false };
    const privSpy = vi.fn().mockResolvedValue({
      conversationId: "c-priv",
      response: "private answer",
      isComplete: true,
      stateChanged: false,
    });
    vi.doMock("@/lib/observability/location-events", () => ({
      trackNearbyCheckOutCompleted: vi.fn(),
    }));
    vi.doMock("@/lib/one/connector-custody", () => ({
      ownerUsesPrivateConnectorCustody: async () => privateState.isPrivate,
    }));
    vi.doMock("@/lib/services/private-agent-specialist-chat", () => ({
      ownerContentIsPrivate: async () => privateState.isPrivate,
      privateAgentSpecialistTurn: privSpy,
    }));
    const { EmailChatService } = await import("@/lib/services/email-chat-service");
    const { OneLocationService } = await import("@/lib/one-location/service");
    const { OneMarketplaceService } = await import("@/lib/one-marketplace/service");
    const { ChatKeyUnavailableError } = await import("@/lib/vault/one-chat-key");

    // Missing vaultKey on shared custody must reject before emitting started/failed.
    await expect(
      EmailChatService.chat({ vaultOwnerToken: "tok", vaultKey: null, message: "hi" }),
    ).rejects.toBeInstanceOf(ChatKeyUnavailableError);
    await expect(
      OneLocationService.chat({ vaultOwnerToken: "tok", vaultKey: "", message: "hi" }),
    ).rejects.toBeInstanceOf(ChatKeyUnavailableError);
    await expect(
      OneMarketplaceService.chat({ vaultOwnerToken: "tok", vaultKey: undefined, message: "hi" }),
    ).rejects.toBeInstanceOf(ChatKeyUnavailableError);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(posts()).toHaveLength(0);

    // Valid vaultKey on shared custody emits paired started/returned around the HTTP call.
    mocks.fetch.mockImplementation(async (url, options) => {
      if (url === "/api/one/email/chat") {
        return new Response(
          JSON.stringify({ conversationId: "c-shared", response: "shared answer", isComplete: true, stateChanged: false }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify(
          options?.method === "POST"
            ? { recorded: true }
            : { enabled: true, generation: "12345678-1234-1234-1234-123456789012" },
        ),
      );
    });
    const sharedRes = await EmailChatService.chat({
      vaultOwnerToken: "tok",
      vaultKey: "a".repeat(64),
      message: "hi",
    });
    expect(sharedRes.response).toBe("shared answer");
    await vi.waitFor(() =>
      expect(
        mocks.fetch.mock.calls.filter(
          (call) => call[0] === "/api/one/plg/activity" && call[1]?.method === "POST",
        ),
      ).toHaveLength(2),
    );
    const sharedPosts = mocks.fetch.mock.calls
      .filter((call) => call[0] === "/api/one/plg/activity" && call[1]?.method === "POST")
      .map((call) => JSON.parse(call[1].body));
    expect(sharedPosts.map((b) => [b.actionId, b.phase])).toEqual([
      ["chat:agent_email", "started"],
      ["chat:agent_email", "returned"],
    ]);

    // Private custody routes directly to privateAgentSpecialistTurn without double-wrapping.
    privateState.isPrivate = true;
    const beforePrivate = mocks.fetch.mock.calls.filter(
      (call) => call[0] === "/api/one/plg/activity" && call[1]?.method === "POST",
    ).length;
    const privRes = await EmailChatService.chat({
      vaultOwnerToken: "tok",
      vaultKey: "a".repeat(64),
      message: "hi",
    });
    expect(privRes.response).toBe("private answer");
    expect(privSpy).toHaveBeenCalledWith(expect.objectContaining({ focus: "email" }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(
      mocks.fetch.mock.calls.filter(
        (call) => call[0] === "/api/one/plg/activity" && call[1]?.method === "POST",
      ),
    ).toHaveLength(beforePrivate);
  });

  it("omits surface when server does not advertise surfaceVersion 1", async () => {
    const f = await fixture();
    const originalUrl = window.location.href;
    try {
      window.history.replaceState(null, "", "/");
      f.observeProductEvent("one_calendar_action", "booking_create", "success");
      await f.observeSpecialistChatTurn("chat:agent_email", async () => ({ ok: true }));
      await vi.waitFor(() => expect(posts()).toHaveLength(3));
      for (const call of posts()) {
        expect(JSON.parse(call[1].body)).not.toHaveProperty("surface");
      }
    } finally {
      window.history.replaceState(null, "", originalUrl);
    }
  });

  it("attributes canonical '/', Capacitor '/index.html', '/agent', explicit 'voice', and direct_ui with runtime allowlist", async () => {
    mocks.fetch.mockImplementation(async (_url, options) => new Response(JSON.stringify(
      options.method === "POST"
        ? { recorded: true }
        : { enabled: true, generation: "12345678-1234-1234-1234-123456789012", resultVersion: 1, surfaceVersion: 1 },
    )));
    const f = await fixture();
    const originalUrl = window.location.href;
    try {
      window.history.replaceState(null, "", "/one/calendar");
      f.observeProductEvent("one_calendar_action", "booking_create", "success");
      window.history.replaceState(null, "", "/");
      f.observeProductEvent("one_calendar_action", "booking_create", "success");
      window.history.replaceState(null, "", "/index.html");
      f.observeProductEvent("one_calendar_action", "booking_create", "success");
      window.history.replaceState(null, "", "/agent/private-conversation-id");
      f.observeProductEvent("one_calendar_action", "booking_create", "success");
      // Explicit "voice" overrides route pathname; invalid explicit surface falls back safely.
      window.history.replaceState(null, "", "/one/location");
      f.observeProductAction("calendar.event.create", "started", undefined, "voice");
      f.observeProductAction(
        "calendar.event.create",
        "started",
        undefined,
        "PRIVATE_SURFACE" as unknown as "chat",
      );
      await f.observeSpecialistChatTurn("chat:agent_email", async () => ({ ok: true }));
      await vi.waitFor(() => expect(posts()).toHaveLength(8));
      const bodies = posts().map(call => JSON.parse(call[1].body));
      expect(bodies.map(b => b.surface)).toEqual([
        "direct_ui",
        "chat",
        "chat",
        "chat",
        "voice",
        "direct_ui",
        "chat",
        "chat",
      ]);
      expect(JSON.stringify(posts())).not.toMatch(/private-conversation-id|PRIVATE_SURFACE/);
    } finally {
      window.history.replaceState(null, "", originalUrl);
    }
  });

  it("pins original surface across mid-flight route transitions for observeDispatch and captureProductAttempt", async () => {
    mocks.fetch.mockImplementation(async (_url, options) => new Response(JSON.stringify(
      options.method === "POST"
        ? { recorded: true }
        : { enabled: true, generation: "12345678-1234-1234-1234-123456789012", resultVersion: 1, surfaceVersion: 1 },
    )));
    const f = await fixture();
    const originalUrl = window.location.href;
    try {
      // 1. observeDispatch + settleProductDispatch started on '/' (chat), settled on '/one/location'
      window.history.replaceState(null, "", "/");
      const startedResult = { status: "started" as const };
      await f.observeDispatch("route.one_location", Promise.resolve(startedResult));
      await vi.waitFor(() => expect(posts()).toHaveLength(1));
      window.history.replaceState(null, "", "/one/location");
      f.settleProductDispatch(startedResult, { status: "succeeded" as const });
      await vi.waitFor(() => expect(posts()).toHaveLength(2));
      expect(posts().map(c => [JSON.parse(c[1].body).phase, JSON.parse(c[1].body).surface])).toEqual([
        ["started", "chat"],
        ["returned", "chat"],
      ]);

      // 2. captureProductAttempt started with explicit 'voice', settled after route change
      const attempt = f.captureProductAttempt("calendar.event.create", "owner-a", undefined, "voice");
      attempt.started();
      window.history.replaceState(null, "", "/one/calendar");
      attempt.settled("returned");
      await vi.waitFor(() => expect(posts()).toHaveLength(4));
      expect(posts().slice(2).map(c => [JSON.parse(c[1].body).phase, JSON.parse(c[1].body).surface])).toEqual([
        ["started", "voice"],
        ["returned", "voice"],
      ]);
    } finally {
      window.history.replaceState(null, "", originalUrl);
    }
  });

  it("snapshots surface synchronously in trackEvent before dynamic import and route transition", async () => {
    mocks.fetch.mockImplementation(async (_url, options) => new Response(JSON.stringify(
      options.method === "POST"
        ? { recorded: true }
        : { enabled: true, generation: "12345678-1234-1234-1234-123456789012", resultVersion: 1, surfaceVersion: 1 },
    )));
    vi.doMock("@/lib/observability/adapters/native-firebase", () => ({
      nativeFirebaseAdapter: { name: "native", isAvailable: () => false, track: vi.fn() },
    }));
    vi.doMock("@/lib/observability/adapters/web-gtm", () => ({
      webGtmAdapter: { name: "gtm", isAvailable: () => false, track: vi.fn() },
    }));
    vi.doMock("@/lib/observability/env", () => ({
      isObservabilityDebugEnabled: () => false,
      isObservabilityEnabled: () => true,
      resolveObservabilityEnvironment: () => "development",
      resolveObservabilitySampleRate: () => 0,
    }));
    await fixture();
    const { trackEvent } = await import("@/lib/observability/client");
    const originalUrl = window.location.href;
    try {
      window.history.replaceState(null, "", "/");
      trackEvent("one_memory_action", { action: "detail_edited", result: "success" });
      // Immediate navigation before the dynamic import in trackEvent resolves:
      window.history.replaceState(null, "", "/one/location");
      await vi.waitFor(() => expect(posts()).toHaveLength(1));
      expect(JSON.parse(posts()[0][1].body)).toMatchObject({
        actionId: "observation:one_memory_action:detail_edited",
        surface: "chat",
      });
    } finally {
      window.history.replaceState(null, "", originalUrl);
    }
  });
});
