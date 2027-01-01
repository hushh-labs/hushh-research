import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { canonicalJson, OwnerPodEnrollmentError } from "@/lib/services/owner-pod-crypto";
import { agentChatRequest, isOwnerPodRoute, ownerPodRequest } from "@/lib/services/pod-app-access";
import { requestPkmMemoryPreparation } from "@/lib/agent/agent-pkm-memory-preparation";
import { canonical, openAsAgent } from "../lib/one/open-ai-selection";
import { RECEIPT_TOOL_DECLARATIONS } from "@/lib/mail/receipt-analysis";
// @ts-expect-error The canonical Node reviewer guard has no TypeScript declaration.
import { admitPrivateReviewerRequest } from "../../../.agents/skills/reviewer-app-testing/scripts/reviewer-private-request-admission.mjs";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const pod = vi.hoisted(() => ({
  reviewerReadConnection: vi.fn(),
  currentPodConnection: vi.fn(),
  pin: vi.fn(async () => ({ hushhId: "ha1_owner", url: "https://owner.a.run.app", endpointVersion: 1 })),
  refreshEndpointFromHub: vi.fn(async () => ({ hushhId: "ha1_owner", url: "https://owner.a.run.app", endpointVersion: 1 })),
  openPodSession: vi.fn(async () => ({ session: "pst1_reopened", role: "app", scopes: ["files.read", "files.manage", "pkm.read", "pod.status"] })),
}));
const memory = vi.hoisted(() => ({ fetch: vi.fn(), shared: vi.fn() }));

const legacyChatCapabilities = {
  identity: { type: "google-adk" }, transport: { streaming: true }, tools: { clientProvided: true },
};

async function receiptChatProbe(capabilities: unknown, options: {
  status?: number; retire?: "owner" | "abort"; continuation?: boolean; forged?: boolean;
} = {}) {
  let current = true;
  const controller = new AbortController();
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/capabilities")) {
      if (options.retire === "owner") current = false;
      if (options.retire === "abort") controller.abort();
      return Response.json(capabilities, { status: options.status ?? 200 });
    }
    if (!(capabilities as { receiptToolVersion?: unknown })?.receiptToolVersion &&
        JSON.parse(String(init.body)).tools.some((tool: { name: string }) =>
          RECEIPT_TOOL_DECLARATIONS.some(item => item.name === tool.name))) {
      return Response.json({ detail: { code: "AGENT_TOOL_NOT_ADMITTED" } }, { status: 400 });
    }
    return Response.json({ accepted: true });
  });
  pod.currentPodConnection.mockResolvedValue({
    endpoint: { hushhId: "ha1_owner", url: "https://receipt-owner.a.run.app" },
    session: { session: "synthetic-receipt-session", role: "app", scopes: [] },
    directVerifiedAt: Date.now(),
  });
  const action = { name: "hussh_action_open", description: "Existing action", parameters: { type: "object" } };
  const body = JSON.stringify({
    tools: [action, ...RECEIPT_TOOL_DECLARATIONS.map(tool => options.forged ? { ...tool, description: "Changed" } : tool)],
    messages: [{ id: "synthetic-message", role: "user", content: "Synthetic" }],
    forwardedProps: { timezone: "UTC", ...(options.continuation ? { receiptToolResults: [] } : {}) },
  });
  const ports = { transport: async () => ({}), fetch, isCurrent: () => current } as Parameters<typeof ownerPodRequest>[2];
  const result = ownerPodRequest("agent-chat", { method: "POST", body, signal: controller.signal }, ports);
  return { result, fetch, body, action };
}

it.each([3, 2, 1, 0] as const)("negotiates receipt tools with installed pod protocol %s before one chat dispatch", async version => {
  const { result, fetch, body, action } = await receiptChatProbe({
    ...legacyChatCapabilities, ...(version ? { receiptToolVersion: version } : {}),
  });
  expect((await result).ok).toBe(true);
  const posts = fetch.mock.calls.filter(([, init]) => init.method === "POST");
  expect(posts).toHaveLength(1);
  const sent = JSON.parse(String(posts[0]![1].body));
  const original = JSON.parse(body);
  expect(sent).toEqual({ ...original, forwardedProps: { ...original.forwardedProps, dataDoorGrants: {} },
    tools: version ? original.tools : [action] });
  expect(fetch.mock.calls[0]![0]).toMatch(/\/capabilities$/);
});

it("negotiates higher additive receipt protocols forward-compatibly and isolates malformed optional tool families", async () => {
  const higher = await receiptChatProbe({
    ...legacyChatCapabilities,
    receiptToolVersion: 1,
    toolProtocols: { receipt: 5 },
  });
  expect((await higher.result).ok).toBe(true);
  const higherPosts = higher.fetch.mock.calls.filter(([, init]) => init.method === "POST");
  expect(higherPosts).toHaveLength(1);
  expect(JSON.parse(String(higherPosts[0]![1].body)).tools).toEqual(JSON.parse(higher.body).tools);

  const legacyBump = await receiptChatProbe({
    ...legacyChatCapabilities,
    receiptToolVersion: 4,
  });
  expect((await legacyBump.result).ok).toBe(true);

  const malformedReceipt = await receiptChatProbe({
    ...legacyChatCapabilities,
    receiptToolVersion: "bad",
    toolProtocols: { receipt: "bad" },
  });
  expect((await malformedReceipt.result).ok).toBe(true);
  const isolatedPosts = malformedReceipt.fetch.mock.calls.filter(([, init]) => init.method === "POST");
  expect(isolatedPosts).toHaveLength(1);
  expect(JSON.parse(String(isolatedPosts[0]![1].body)).tools).toEqual([malformedReceipt.action]);
});

it.each([
  { capabilities: {}, status: 200 },
  { capabilities: legacyChatCapabilities, status: 403 },
])("refuses unverified core pod capability before POST: $status/$capabilities", async ({ capabilities, status }) => {
  const { result, fetch } = await receiptChatProbe(capabilities, { status });
  await expect(result).rejects.toThrow(/POD_CHAT_CAPABILITIES/);
  expect(fetch.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(0);
});

it.each(["owner", "abort"] as const)("does not send after %s changes during receipt discovery", async retire => {
  const { result, fetch } = await receiptChatProbe({ ...legacyChatCapabilities, receiptToolVersion: 1 }, { retire });
  await expect(result).rejects.toThrow();
  expect(fetch.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(0);
});

it.each([{ continuation: true }, { forged: true }])("never drops unsupported receipt continuation or altered declaration: %s", async options => {
  const { result, fetch } = await receiptChatProbe(legacyChatCapabilities, options);
  await expect(result).rejects.toThrow(/POD_(RECEIPT_UPDATE_REQUIRED|CHAT_RECEIPT_DECLARATION_INVALID)/);
  expect(fetch.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(0);
});

it("downgrades non-v1 ISO-4217 receipt continuations on v1 pods and preserves them verbatim on v2 pods", async () => {
  const { legacyReceiptResult } = await import("@/lib/mail/receipt-availability");
  const kwdSpending = {
    schema: "receipt_analysis.v1",
    operation: "receipt_spending",
    status: "ok",
    requested_range: { from: "2026-10-01", to: "2026-11-01", end_exclusive: true, timezone: "UTC" },
    currency_totals: [{ currency: "KWD", paid_amount: "12.500", paid_transaction_count: 1, refund_amount: null, net_amount: "12.500" }],
    results: [{ label: "Kuwait Roasters", currency: "KWD", paid_amount: "12.500", paid_transaction_count: 1, rank: 1, refund_amount: null, net_amount: "12.500" }],
  };
  const downgraded = legacyReceiptResult(kwdSpending) as { status: string; code: string };
  expect(downgraded.status).toBe("unavailable");
  expect(downgraded.code).toBe("receipt_snapshot_unavailable");

  const usdSpending = {
    ...kwdSpending,
    currency_totals: [{ currency: "USD", paid_amount: "12.50", paid_transaction_count: 1, refund_amount: null, net_amount: "12.50" }],
    results: [{ label: "Shop", currency: "USD", paid_amount: "12.50", paid_transaction_count: 1, rank: 1, refund_amount: null, net_amount: "12.50" }],
  };
  expect(legacyReceiptResult(usdSpending)).toBe(usdSpending);

  // Version 2 pods allow KWD/ISO-4217 but validate the legacy 10-category set; coerce dynamic categories safely.
  const dynamicRecords = {
    schema: "receipt_analysis.v1",
    operation: "receipt_records",
    status: "ok",
    requested_range: { from: "2026-10-01", to: "2026-11-01", end_exclusive: true, timezone: "UTC" },
    results: [
      { merchant: "Cursor", currency: "USD", amount: "20.00", category: "AI Tools" },
      { merchant: "Kuwait Roasters", currency: "KWD", amount: "12.500", category: "Food" },
    ],
  };
  const v2Safe = legacyReceiptResult(dynamicRecords, 2) as { results: Array<{ category: string; currency: string }> };
  expect(v2Safe.results[0]!.category).toBe("Uncategorized");
  expect(v2Safe.results[1]).toMatchObject({ currency: "KWD", category: "Food" });
});
vi.mock("@/lib/services/api-service", () => ({ ApiService: {
  getPersonalAgentStatus: async () => ({ hostingMode: "byoc" }),
  apiFetch: memory.shared,
  ownerPodRequest: (path: string, init: RequestInit, _streaming: boolean,
    _onAdmission: unknown, _expectedPod: unknown, isCurrent?: () => boolean) =>
    ownerPodRequest(path, init, { transport: async () => ({}), fetch: memory.fetch, isCurrent } as Parameters<typeof ownerPodRequest>[2]),
} }));
vi.mock("@/lib/services/auth-service", () => ({ AuthService: { getCurrentUser: () => ({ uid: "owner" }) } }));
vi.mock("@/lib/services/owner-pod-endpoint", () => ({
  reviewerReadConnection: pod.reviewerReadConnection,
  loadPinnedEndpoint: pod.pin,
  currentPodConnection: pod.currentPodConnection,
  refreshEndpointFromHub: pod.refreshEndpointFromHub,
  openPodSession: pod.openPodSession,
}));

it("requires owner app authority for scheduled work and permits only exact read/control methods", async () => {
  const fetch = vi.fn(async () => Response.json({ tasks: [] }));
  const ports = { transport: async () => ({}), fetch } as Parameters<typeof ownerPodRequest>[2];
  const connection = { endpoint: { hushhId: "ha1_owner", url: "https://owner.a.run.app" },
    session: { session: "synthetic", role: "device", scopes: ["pod.status", "pod.act", "files.manage"] } };
  pod.currentPodConnection.mockResolvedValue(connection);
  await expect(ownerPodRequest("tasks", { method: "POST" }, ports)).rejects.toThrow("SCHEDULE_GRANT_REFUSED");
  expect(fetch).not.toHaveBeenCalled();
  connection.session.role = "app";
  await ownerPodRequest("tasks", { method: "POST" }, ports);
  expect(fetch).toHaveBeenCalledOnce();
  fetch.mockClear();
  await expect(ownerPodRequest("tasks/control", { method: "GET" }, ports)).rejects.toThrow("SCHEDULE_ROUTE_REFUSED");
  await expect(ownerPodRequest("tasks", { method: "DELETE" }, ports)).rejects.toThrow("SCHEDULE_ROUTE_REFUSED");
  connection.session.scopes = ["pod.status", "pod.act"];
  await expect(ownerPodRequest("tasks", { method: "POST" }, ports)).rejects.toThrow("SCHEDULE_GRANT_REFUSED");
  expect(fetch).not.toHaveBeenCalled();
});

it("lets only the owner's app session with pod.act change an invitation, an offer or a hold, and only by POST", async () => {
  const fetch = vi.fn(async () => Response.json({ calendar: "declined" }));
  const ports = { transport: async () => ({}), fetch } as Parameters<typeof ownerPodRequest>[2];
  const connection = { endpoint: { hushhId: "ha1_owner", url: "https://owner.a.run.app" },
    session: { session: "synthetic", role: "device", scopes: ["pod.act"] } };
  pod.currentPodConnection.mockResolvedValue(connection);
  const routes = ["actions/calendar/invitation-response", "actions/calendar/invitation-offer", "actions/calendar/holds", "actions/calendar/holds/release", `actions/gcal_${"a".repeat(24)}/cancel`];
  for (const route of routes) {
    connection.session.role = "device"; connection.session.scopes = ["pod.act"];
    await expect(ownerPodRequest(route, { method: "POST", body: "{}" }, ports)).rejects.toThrow("POD_ACTION_REQUEST_REFUSED");
    connection.session.role = "app";
    connection.session.scopes = ["pkm.read", "pod.status"];
    await expect(ownerPodRequest(route, { method: "POST", body: "{}" }, ports)).rejects.toThrow("POD_ACTION_REQUEST_REFUSED");
    connection.session.scopes = ["pod.act"];
    await expect(ownerPodRequest(route, { method: "GET" }, ports)).rejects.toThrow("POD_ACTION_REQUEST_REFUSED");
  }
  expect(fetch).not.toHaveBeenCalled();
  for (const route of routes) await ownerPodRequest(route, { method: "POST", body: "{}" }, ports);
  expect(fetch).toHaveBeenCalledTimes(routes.length);
});

it("writes the memory copy only from the owner's app session", async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}"));
  const ports = { transport: async () => ({}), fetch, isCurrent: () => true } as Parameters<typeof ownerPodRequest>[2];
  const connection = { endpoint: { hushhId: "ha1_owner", url: "https://owner.a.run.app" }, session: { session: "synthetic", role: "app", scopes: ["pkm.read"] } };
  pod.currentPodConnection.mockResolvedValue(connection);
  const put = () => ownerPodRequest("memory/document", { method: "PUT", body: "{}" }, ports);
  await expect(put()).rejects.toThrow("POD_MEMORY_DOCUMENT_REQUEST_REFUSED");
  Object.assign(connection.session, { role: "device", scopes: ["pod.config"] });
  await expect(put()).rejects.toThrow("POD_MEMORY_DOCUMENT_REQUEST_REFUSED");
  connection.session.role = "app";
  await expect(ownerPodRequest("memory/document", { method: "GET" }, ports)).rejects.toThrow("POD_MEMORY_DOCUMENT_REQUEST_REFUSED");
  expect(fetch).not.toHaveBeenCalled();
  await put();
  const exchange = (flag: string) => ownerPodRequest(`memory/document?pending_facts=${flag}`, { method: "PUT", body: "{}" }, ports);
  await expect(exchange("1")).rejects.toThrow("POD_MEMORY_DOCUMENT_REQUEST_REFUSED");
  connection.session.scopes.push("pkm.read");
  await expect(exchange("1&pending_facts=0")).rejects.toThrow("POD_MEMORY_DOCUMENT_REQUEST_REFUSED");
  expect(fetch).toHaveBeenCalledOnce();
  await exchange("1");
  expect(fetch.mock.calls[1]?.[0]).toContain("memory/document?pending_facts=1");

  // Read-only capability check: exact owner app GET with pod.config, no query, no body.
  expect(isOwnerPodRoute("memory/document/capabilities")).toBe(true);
  expect(isOwnerPodRoute("memory/document/capabilities/extra")).toBe(false);
  await expect(ownerPodRequest("memory/document/capabilities/extra", { method: "GET" }, ports)).rejects.toThrow("POD_APP_ROUTE_REFUSED");
  await expect(ownerPodRequest("memory/document/capabilities?x=1", { method: "GET" }, ports)).rejects.toThrow("POD_MEMORY_DOCUMENT_REQUEST_REFUSED");
  await expect(ownerPodRequest("memory/document/capabilities", { method: "POST" }, ports)).rejects.toThrow("POD_MEMORY_DOCUMENT_REQUEST_REFUSED");
  await expect(ownerPodRequest("memory/document/capabilities", { method: "PUT", body: "{}" }, ports)).rejects.toThrow("POD_MEMORY_DOCUMENT_REQUEST_REFUSED");
  await expect(ownerPodRequest("memory/document/capabilities", { method: "GET", body: "{}" }, ports)).rejects.toThrow("POD_MEMORY_DOCUMENT_REQUEST_REFUSED");
  Object.assign(connection.session, { role: "device", scopes: ["pod.config"] });
  await expect(ownerPodRequest("memory/document/capabilities", { method: "GET" }, ports)).rejects.toThrow("POD_MEMORY_DOCUMENT_REQUEST_REFUSED");
  Object.assign(connection.session, { role: "app", scopes: ["pkm.read"] });
  await expect(ownerPodRequest("memory/document/capabilities", { method: "GET" }, ports)).rejects.toThrow("POD_MEMORY_DOCUMENT_REQUEST_REFUSED");
  Object.assign(connection.session, { role: "app", scopes: ["pod.config"] });
  await ownerPodRequest("memory/document/capabilities", { method: "GET" }, ports);
  expect(fetch.mock.calls.at(-1)?.[0]).toContain("memory/document/capabilities");
});

it("delivers a Plaid result only to the admitted Dev/UAT Chat Pod with the original app scope", async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 204 }));
  const ports = { transport: async () => ({}), fetch, isCurrent: () => true } as Parameters<typeof ownerPodRequest>[2];
  const route = "agent-chat/plaid-context";
  const endpoint = { hushhId: "ha1_owner", url: "https://owner.a.run.app" };
  const session = { session: "synthetic", role: "app", scopes: ["pkm.read"] };
  const request = {
    method: "POST",
    body: JSON.stringify({ threadId: "thread", runId: "run", requestId: "request", result: { status: "unavailable" } }),
  };
  pod.currentPodConnection.mockResolvedValue({ endpoint, session });
  try {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
    await expect(ownerPodRequest(route, request, ports, endpoint.hushhId)).rejects.toThrow("POD_APP_ROUTE_REFUSED");
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "development");
    await expect(ownerPodRequest(route + "/other", request, ports, endpoint.hushhId)).rejects.toThrow("POD_APP_ROUTE_REFUSED");
    await expect(ownerPodRequest(route, request, ports)).rejects.toThrow("POD_CHAT_REQUEST_INVALID");
    await expect(ownerPodRequest(route, request, ports, "ha1_other")).rejects.toThrow("POD_DIRECT_OWNER_MISMATCH");
    await expect(ownerPodRequest(route, { method: "GET" }, ports, endpoint.hushhId)).rejects.toThrow("POD_CHAT_REQUEST_INVALID");
    session.role = "device";
    await expect(ownerPodRequest(route, request, ports, endpoint.hushhId)).rejects.toThrow("POD_CHAT_REQUEST_INVALID");
    session.role = "app";
    session.scopes = [];
    await expect(ownerPodRequest(route, request, ports, endpoint.hushhId)).rejects.toThrow("POD_CHAT_REQUEST_INVALID");
    expect(fetch).not.toHaveBeenCalled();
    session.scopes = ["pkm.read"];
    const response = await ownerPodRequest(route, request, ports, endpoint.hushhId);
    expect(response.status).toBe(204);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      endpoint.url + "/api/one/pod/" + route,
      expect.objectContaining({ ...request, cache: "no-store", credentials: "omit" }),
    );
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat");
    const uatResponse = await ownerPodRequest(route, request, ports, endpoint.hushhId);
    expect(uatResponse.status).toBe(204);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("delivers a receipt result only to the admitted Chat Pod with the original app scope, in every environment", async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 204 }));
  const ports = { transport: async () => ({}), fetch, isCurrent: () => true } as Parameters<typeof ownerPodRequest>[2];
  const route = "agent-chat/receipt-context";
  const endpoint = { hushhId: "ha1_owner", url: "https://owner.a.run.app" };
  const session = { session: "synthetic", role: "app", scopes: ["pkm.read"] };
  const request = { method: "POST", body: "{}" };
  pod.currentPodConnection.mockResolvedValue({ endpoint, session });
  await expect(ownerPodRequest(route, request, ports)).rejects.toThrow("POD_CHAT_REQUEST_INVALID");
  await expect(ownerPodRequest(route, request, ports, "ha1_other")).rejects.toThrow("POD_DIRECT_OWNER_MISMATCH");
  await expect(ownerPodRequest(route, { method: "GET" }, ports, endpoint.hushhId)).rejects.toThrow("POD_CHAT_REQUEST_INVALID");
  session.role = "device";
  await expect(ownerPodRequest(route, request, ports, endpoint.hushhId)).rejects.toThrow("POD_CHAT_REQUEST_INVALID");
  Object.assign(session, { role: "app", scopes: [] });
  await expect(ownerPodRequest(route, request, ports, endpoint.hushhId)).rejects.toThrow("POD_CHAT_REQUEST_INVALID");
  expect(fetch).not.toHaveBeenCalled();
  session.scopes = ["pkm.read"];
  try {
    for (const environment of ["development", "uat", "production"]) {
      vi.stubEnv("NEXT_PUBLIC_APP_ENV", environment);
      expect((await ownerPodRequest(route, request, ports, endpoint.hushhId)).status).toBe(204);
    }
  } finally {
    vi.unstubAllEnvs();
  }
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("admits typed Calendar/Mail reads only with app pkm.read authority and exact methods", async () => {
  const fetch = vi.fn(async () => Response.json({ items: [] }));
  const ports = { transport: async () => ({}), fetch } as Parameters<typeof ownerPodRequest>[2];
  const connection = { endpoint: { hushhId: "ha1_owner", url: "https://owner.a.run.app" },
    session: { session: "synthetic", role: "device", scopes: ["pkm.read", "pod.status"] } };
  pod.currentPodConnection.mockResolvedValue(connection);
  for (const [path, method] of [["calendar/events", "POST"], ["calendar/schedule/today", "POST"], ["calendar/schedule/availability", "POST"], ["calendar/schedule/event", "POST"], ["calendar/schedule/brief", "POST"], ["calendar/insights", "POST"], ["calendar/meetings/library", "POST"], ["calendar/meetings/files", "POST"], ["calendar/meetings/file-link", "POST"], ["calendar/meetings/workspace", "POST"], ["calendar/sync", "POST"], ["calendar/invitations", "POST"], ["calendar/invitations/decision", "POST"], ["calendar/invitations/draft", "POST"], ["gmail/todos", "GET"]]) {
    await expect(ownerPodRequest(path!, { method }, ports)).rejects.toThrow("POD_TASK_SOURCE_READ_REFUSED");
  }
  connection.session.role = "app";
  connection.session.scopes = ["pod.status"];
  await expect(ownerPodRequest("gmail/todos", { method: "GET" }, ports)).rejects.toThrow("POD_TASK_SOURCE_READ_REFUSED");
  expect(fetch).not.toHaveBeenCalled();
  connection.session.scopes = ["pkm.read"];
  await ownerPodRequest("calendar/events", { method: "POST", body: "{}" }, ports);
  await ownerPodRequest("calendar/schedule/today", { method: "POST", body: "{}" }, ports);
  await ownerPodRequest("calendar/schedule/availability", { method: "POST", body: "{}" }, ports);
  await ownerPodRequest("calendar/insights", { method: "POST", body: "{}" }, ports);
  await ownerPodRequest("gmail/todos", { method: "GET" }, ports);
  expect(fetch).toHaveBeenCalledTimes(5);
  fetch.mockClear();
  await expect(ownerPodRequest("calendar/schedule/today", { method: "GET" }, ports)).rejects.toThrow("POD_TASK_SOURCE_READ_REFUSED");
  await expect(ownerPodRequest("calendar/schedule/availability", { method: "GET" }, ports)).rejects.toThrow("POD_TASK_SOURCE_READ_REFUSED");
  await expect(ownerPodRequest("calendar/insights", { method: "GET" }, ports)).rejects.toThrow("POD_TASK_SOURCE_READ_REFUSED");
  await expect(ownerPodRequest("gmail/todos", { method: "POST" }, ports)).rejects.toThrow("POD_TASK_SOURCE_READ_REFUSED");
  await expect(ownerPodRequest("calendar/events", { method: "GET" }, ports)).rejects.toThrow("POD_TASK_SOURCE_READ_REFUSED");
  expect(fetch).not.toHaveBeenCalled();
});

it("refuses a retired Stop before hosting dispatch and after deferred pod admission", async () => {
  let current = true;
  const fetch = vi.fn(async () => Response.json({ stopped: true }));
  const direct = vi.fn(async () => { current = false; return Response.json({ stopped: true }); });
  current = false;
  await expect(agentChatRequest("/api/one/agent-chat/runs/old/stop", { method: "POST" }, {
    hosting: async () => ({ hostingMode: "byoc" }), fetch, direct, isCurrent: () => current,
  })).rejects.toThrow("POD_OWNER_CHANGED");
  expect(direct).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();

  current = true;
  const selecting = agentChatRequest("/api/one/agent-chat/runs/old/stop", { method: "POST" }, {
    hosting: async () => ({ hostingMode: "byoc" }), fetch, direct, isCurrent: () => current,
  });
  current = false;
  await expect(selecting).rejects.toThrow("POD_OWNER_CHANGED");
  expect(direct).not.toHaveBeenCalled();
  current = true;
  let admitted!: (connection: unknown) => void;
  pod.currentPodConnection.mockReturnValue(new Promise((resolve) => { admitted = resolve; }));
  const ports = { transport: async () => ({}), fetch, isCurrent: () => current } as Parameters<typeof ownerPodRequest>[2];
  const stop = ownerPodRequest("agent-chat/runs/old/stop", { method: "POST" }, ports);
  await vi.waitFor(() => expect(admitted).toBeTypeOf("function"));
  current = false;
  admitted({ endpoint: { hushhId: "ha1_owner", url: "https://owner.a.run.app" }, session: { session: "synthetic-session" } });
  await expect(stop).rejects.toThrow("POD_OWNER_CHANGED");
  expect(fetch).not.toHaveBeenCalled();
  current = true;
  await ownerPodRequest("agent-chat/runs/old/stop", { method: "POST" }, ports);
  expect(fetch).toHaveBeenCalledOnce();
});

it("does not process a retired Memory review after same-owner pod admission", async () => {
  let current = true;
  let admitted!: (connection: unknown) => void;
  const cancellation = new AbortController();
  memory.fetch.mockReset().mockResolvedValue(Response.json({}));
  memory.shared.mockClear();
  pod.currentPodConnection.mockClear().mockReturnValue(new Promise(resolve => { admitted = resolve; }));
  const preparation = requestPkmMemoryPreparation({
    userId: "owner", message: "Synthetic library role", currentDomains: [],
    vaultOwnerToken: "synthetic-owner-token", signal: cancellation.signal,
    isEffectCurrent: () => current,
  });
  const refused = expect(preparation).rejects.toThrow();
  await vi.waitFor(() => expect(pod.currentPodConnection).toHaveBeenCalledOnce());
  current = false;
  admitted({ endpoint: { hushhId: "ha1_owner", url: "https://owner.a.run.app" },
    session: { session: "synthetic-session" } });
  await refused;
  expect(cancellation.signal.aborted).toBe(false);
  expect(memory.fetch).not.toHaveBeenCalled();
  expect(memory.shared).not.toHaveBeenCalled();
});

it("refuses a cancelled chat while preserving another caller's shared admission", async () => {
  let admitted!: (connection: unknown) => void;
  const admission = new Promise((resolve) => { admitted = resolve; });
  pod.currentPodConnection.mockReturnValue(admission);
  const hub = vi.fn();
  const fetch = vi.fn(async () => new Response("{}"));
  const ports = { transport: async () => ({ hub }), fetch } as Parameters<typeof ownerPodRequest>[2];
  const caller = new AbortController();
  const cancelled = ownerPodRequest("agent-chat", {
    method: "POST", body: JSON.stringify({ messages: [], forwardedProps: {} }), signal: caller.signal,
  }, ports);
  const refused = expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  await vi.waitFor(() => expect(pod.currentPodConnection).toHaveBeenCalledOnce());
  caller.abort(new DOMException("Owner cancelled", "AbortError"));
  admitted({ endpoint: { hushhId: "ha1_owner", url: "https://owner.a.run.app" }, session: { session: "synthetic-session" } });
  await refused;
  expect(hub).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  await ownerPodRequest("agent-chat/conversations/owner", { method: "GET" }, ports);
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0][0]).toBe("https://owner.a.run.app/api/one/pod/agent-chat/conversations/owner");
});

it("seals an AI selection to the hub-signed key of the addressed pod, and refuses another pod's key", async () => {
  const issuer = generateKeyPairSync("ed25519");
  const issuerRaw = issuer.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  const x25519 = { name: "X25519" } as unknown as AlgorithmIdentifier;
  const agent = await crypto.subtle.generateKey(x25519, true, ["deriveBits"]) as CryptoKeyPair;
  const agentRaw = new Uint8Array(await crypto.subtle.exportKey("raw", agent.publicKey));
  const endpoint = { hushhId: "ha1_owner", url: "https://owner.a.run.app", podKeyId: "podk_1", environment: "dev", verificationVersion: 1 };
  let boundPodKeyId = "podk_1";
  let boundRole = 'app';
  const hub = vi.fn(async (path: string) => {
    if (path.endsWith("/verification-keys")) return new Response(JSON.stringify({ kind: "pod_verification_keys_v1", keys: { kid: issuerRaw } }));
    const binding = {
      kind: "pod_binding_v1", user_id: "owner", hushh_id: "ha1_owner", pod_key_id: boundPodKeyId,
      pod_public_key: Buffer.from(agentRaw).toString("base64"), url: endpoint.url, environment: "dev",
      subject_id: "tdv_app_1", expires_at_ms: Date.now() + 60_000,
      subject_kind: 'app', role: boundRole, deployment_target: 'user_gcp', scopes: ['pod.config', 'pod.status'],
    };
    const signature = `ed25519.kid.${nodeSign(null, Buffer.from(canonicalJson(binding)), issuer.privateKey).toString("base64url")}`;
    return new Response(JSON.stringify({ binding, signature }));
  });
  pod.currentPodConnection.mockResolvedValue({ endpoint, session: { session: "synthetic-session", subjectId: "tdv_app_1",
    role: 'app', scopes: ['pod.config', 'pod.status'], expiresAt: Date.now() + 60_000 } });
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ status: "active" })));
  const ports = { transport: async () => ({ hub, direct: vi.fn() }), fetch } as unknown as Parameters<typeof ownerPodRequest>[2];
  const selection = { provider: "openai", model: null, apiKey: "sk-fixture-not-a-real-key", transport: null, vertexProject: null, vertexLocation: null };

  await ownerPodRequest("ai-selection", { method: "PUT", body: JSON.stringify(selection) }, ports);
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe("https://owner.a.run.app/api/one/pod/ai-selection");
  expect(String(init.body)).not.toContain("sk-fixture");
  const envelope = JSON.parse(String(init.body));
  expect(envelope.aad).toMatchObject({ hushhId: "ha1_owner", podKeyId: "podk_1" });
  expect(await openAsAgent(envelope, agent.privateKey, agentRaw)).toBe(canonical(selection));

  // Negative control: a signed binding for a different pod key never receives the key.
  boundPodKeyId = "podk_other";
  fetch.mockClear();
  await expect(ownerPodRequest("ai-selection", { method: "PUT", body: JSON.stringify(selection) }, ports)).rejects.toThrow("AGENT_KEY_MISMATCH");
  expect(fetch).not.toHaveBeenCalled();

  boundPodKeyId = 'podk_1';
  const login = { kind: 'authorization_code', clientProfile: 'hussh_ios',
    clientId: '123456789012-abcdefghijklmnop.apps.googleusercontent.com', code: 'synthetic-provider-code',
    codeVerifier: 'v'.repeat(64), redirectUri: 'com.googleusercontent.apps.123456789012-abcdefghijklmnop:/oauth2redirect',
    scopes: ['openid', 'email', 'https://www.googleapis.com/auth/gmail.modify'] };
  await ownerPodRequest('connectors/gmail', { method: 'PUT', body: JSON.stringify(login) }, ports);
  expect(fetch).toHaveBeenCalledOnce();
  const envelopeBody = String(fetch.mock.calls[0][1].body);
  expect(envelopeBody).not.toContain(login.code);
  expect(envelopeBody).not.toContain(login.codeVerifier);
  expect(JSON.parse(envelopeBody).aad).toMatchObject({ purpose: 'connector_credential', connectorId: 'gmail' });
  expect(await openAsAgent(JSON.parse(envelopeBody), agent.privateKey, agentRaw, 'hussh/connector-credential/v1')).toBe(canonical(login));

  const transition = { id: `gct_${'a'.repeat(32)}`, nonce: 'b'.repeat(43) };
  fetch.mockClear();
  await ownerPodRequest('connectors/gmail', { method: 'PUT', body: JSON.stringify({ ...login, transition }) }, ports);
  const wrapped = JSON.parse(String(fetch.mock.calls[0][1].body));
  expect(wrapped.transition).toEqual(transition);
  expect(Object.keys(wrapped).sort()).toEqual(['envelope', 'transition']);
  expect(await openAsAgent(wrapped.envelope, agent.privateKey, agentRaw, 'hussh/connector-credential/v1')).toBe(canonical(login));
  expect(String(fetch.mock.calls[0][1].body)).not.toContain(login.code);
  // Transition metadata cannot smuggle authorization material outside the seal.
  fetch.mockClear();
  await expect(ownerPodRequest('connectors/gmail', { method: 'PUT',
    body: JSON.stringify({ ...login, transition: { ...transition, code: login.code } }) }, ports)).rejects.toThrow('GOOGLE_TRANSITION_INVALID');
  expect(fetch).not.toHaveBeenCalled();
  // A signed key alone cannot authorize a connector write. The binding must
  // independently grant the owner's app role and configuration authority.
  boundRole = 'device';
  fetch.mockClear();
  await expect(ownerPodRequest('connectors/gmail', { method: 'PUT', body: JSON.stringify(login) }, ports))
    .rejects.toThrow('OWNER_SESSION_REQUIRED');
  expect(fetch).not.toHaveBeenCalled();
  await expect(ownerPodRequest('connectors/gmail', { method: 'POST', body: JSON.stringify(login) }, ports))
    .rejects.toThrow('POD_CONNECTOR_REQUEST_REFUSED');
  await expect(ownerPodRequest('connectors/gmail?x', { method: 'GET', body: JSON.stringify(login) }, ports))
    .rejects.toThrow('POD_CONNECTOR_REQUEST_REFUSED');
});

it("enforces unified ACE Private Sandbox custody across iOS, Android, and Web and auto-refreshes stale bindings", async () => {
  const issuer = generateKeyPairSync("ed25519");
  const issuerRaw = issuer.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  const x25519 = { name: "X25519" } as unknown as AlgorithmIdentifier;
  const agent = await crypto.subtle.generateKey(x25519, true, ["deriveBits"]) as CryptoKeyPair;
  const agentRaw = new Uint8Array(await crypto.subtle.exportKey("raw", agent.publicKey));
  const endpoint = {
    hushhId: "ha1_ace_owner",
    url: "https://ace.sandbox.hussh.ai",
    podKeyId: "podk_fresh",
    environment: "production",
    verificationVersion: 1,
  };
  let getPodKeyId = "podk_stale";
  let postPodKeyId = "podk_fresh";
  let postCount = 0;

  const signBinding = (podKeyId: string, deploymentTarget: string) => {
    const binding = {
      kind: "pod_binding_v1",
      user_id: "owner",
      hushh_id: endpoint.hushhId,
      pod_key_id: podKeyId,
      pod_public_key: Buffer.from(agentRaw).toString("base64"),
      url: endpoint.url,
      environment: endpoint.environment,
      subject_id: "tdv_ios_1",
      expires_at_ms: Date.now() + 60_000,
      subject_kind: "app",
      role: "app",
      deployment_target: deploymentTarget,
      scopes: ["pod.config", "pod.status"],
    };
    const signature = `ed25519.kid.${nodeSign(null, Buffer.from(canonicalJson(binding)), issuer.privateKey).toString("base64url")}`;
    return new Response(JSON.stringify({ binding, signature }));
  };

  let activeTarget = "ace";
  const hub = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith("/verification-keys")) {
      return new Response(JSON.stringify({ kind: "pod_verification_keys_v1", keys: { kid: issuerRaw } }));
    }
    if ((init?.method ?? "GET").toUpperCase() === "POST") {
      postCount += 1;
      return signBinding(postPodKeyId, activeTarget);
    }
    return signBinding(getPodKeyId, activeTarget);
  });
  pod.currentPodConnection.mockResolvedValue({
    endpoint,
    session: {
      session: "synthetic-session",
      subjectId: "tdv_ios_1",
      role: "app",
      scopes: ["pod.config", "pod.status"],
      expiresAt: Date.now() + 60_000,
    },
  });
  const fetch = vi.fn(async () => new Response(JSON.stringify({ status: "connected" })));
  const ports = { transport: async () => ({ hub, direct: vi.fn() }), fetch } as unknown as Parameters<typeof ownerPodRequest>[2];

  const baseLogin = (clientProfile: "hussh_ios" | "hussh_android" | "hussh_web", scope: string) => ({
    kind: "authorization_code",
    clientProfile,
    clientId: "123456789012-abcdefghijklmnop.apps.googleusercontent.com",
    code: "synthetic-provider-code",
    codeVerifier: clientProfile === "hussh_web" ? null : "v".repeat(64),
    redirectUri:
      clientProfile === "hussh_web"
        ? "https://stage.one.hussh.ai"
        : "com.googleusercontent.apps.123456789012-abcdefghijklmnop:/oauth2redirect",
    scopes: ["openid", "email", scope],
  });

  // 1. Stale GET binding auto-refreshes via POST and allows iOS Gmail on ACE Private Sandbox.
  await ownerPodRequest(
    "connectors/gmail",
    { method: "PUT", body: JSON.stringify(baseLogin("hussh_ios", "https://www.googleapis.com/auth/gmail.modify")) },
    ports,
  );
  expect(postCount).toBe(1);
  expect(fetch).toHaveBeenCalledOnce();

  // 2. Fresh GET binding allows Android Calendar and Web Drive on ACE Private Sandbox with no POST refresh.
  getPodKeyId = "podk_fresh";
  fetch.mockClear();
  await ownerPodRequest(
    "connectors/calendar",
    { method: "PUT", body: JSON.stringify(baseLogin("hussh_android", "https://www.googleapis.com/auth/calendar.events")) },
    ports,
  );
  await ownerPodRequest(
    "connectors/drive",
    { method: "PUT", body: JSON.stringify(baseLogin("hussh_web", "https://www.googleapis.com/auth/drive.readonly")) },
    ports,
  );
  expect(postCount).toBe(1);
  expect(fetch).toHaveBeenCalledTimes(2);

  // 3. Negative control: Contacts remains owner-cloud only and is refused cleanly on ACE.
  fetch.mockClear();
  await expect(
    ownerPodRequest(
      "connectors/contacts",
      { method: "PUT", body: JSON.stringify(baseLogin("hussh_ios", "https://www.googleapis.com/auth/contacts.readonly")) },
      ports,
    ),
  ).rejects.toThrow("CONTACTS_OWNER_CLOUD_ONLY");
  expect(fetch).not.toHaveBeenCalled();

  // 4. Negative control: a persistent key mismatch even after POST refresh throws AGENT_KEY_MISMATCH and never seals.
  getPodKeyId = "podk_wrong";
  postPodKeyId = "podk_still_wrong";
  fetch.mockClear();
  await expect(
    ownerPodRequest(
      "connectors/gmail",
      { method: "PUT", body: JSON.stringify(baseLogin("hussh_ios", "https://www.googleapis.com/auth/gmail.modify")) },
      ports,
    ),
  ).rejects.toThrow("AGENT_KEY_MISMATCH");
  expect(postCount).toBe(2);
  expect(fetch).not.toHaveBeenCalled();

  // 5. Negative control: hosted-non-ACE target is refused with CONNECTOR_CUSTODY_UNSUPPORTED.
  activeTarget = "gcp";
  getPodKeyId = "podk_fresh";
  postPodKeyId = "podk_fresh";
  fetch.mockClear();
  await expect(
    ownerPodRequest(
      "connectors/gmail",
      { method: "PUT", body: JSON.stringify(baseLogin("hussh_ios", "https://www.googleapis.com/auth/gmail.modify")) },
      ports,
    ),
  ).rejects.toThrow("CONNECTOR_CUSTODY_UNSUPPORTED");
  expect(fetch).not.toHaveBeenCalled();
});

// Fixtures represent an admitted application owner, not merely an SDK identity.
beforeEach(() => publishValidatedAuthSessionPrincipal({ firebaseUid: "owner", ownerId: "owner", accountGeneration: 0 }));

it("routes unpinned managed chat directly and never retries the hub on failure", async () => {
  pod.pin.mockResolvedValueOnce(null as never);
  const hub = vi.fn();
  const direct = vi.fn().mockRejectedValue(new Error("POD_UNAVAILABLE"));
  await expect(agentChatRequest("/api/one/agent-chat", { method: "POST", body: "synthetic" }, {
    hosting: async () => ({ hostingMode: "hussh_pods" }), fetch: hub, direct,
  })).rejects.toThrow("POD_UNAVAILABLE");
  expect(direct).toHaveBeenCalledOnce();
  expect(hub).not.toHaveBeenCalled();
});

it("admits reviewed owner pod wiki file routes and refuses unreviewed wiki paths", async () => {
  const fetch = vi.fn(async () => Response.json({ ok: true }));
  const ports = { transport: async () => ({}), fetch } as Parameters<typeof ownerPodRequest>[2];
  pod.currentPodConnection.mockResolvedValue({
    endpoint: { hushhId: "ha1_owner", url: "https://owner.a.run.app" },
    session: { session: "synthetic-session", role: "app", scopes: ["files.read", "files.manage"] },
  });
  for (const route of [
    "files/wiki/overview",
    "files/wiki/page?page_id=work%2Fcareer.md",
    "files/wiki/opt-in",
    "files/wiki/confirm",
    "files/wiki/projection/derive",
    "files/wiki/forget",
    "files/wiki/migrate",
    "files/wiki/rollback",
    "files/wiki/import",
    "files/wiki/optimize",
    "files/workspaces/status",
    "files/workspaces/execute",
    "files/workspaces/control",
    "files/workspaces/forget",
  ]) {
    const response = await ownerPodRequest(route, { method: route.startsWith("files/wiki/overview") || route.startsWith("files/workspaces/status") || route.includes("?") ? "GET" : "POST" }, ports);
    expect(response.ok).toBe(true);
  }
  expect(fetch).toHaveBeenCalledTimes(14);
  await expect(ownerPodRequest("files/wiki/unreviewed", { method: "GET" }, ports)).rejects.toThrow("POD_APP_ROUTE_REFUSED");

  fetch.mockClear();
  for (const [route, method] of [
    ["files/chat-staging/create", "POST"],
    ["files/chat-staging/chunk?file_id=aabbcc&index=0", "PUT"],
    ["files/chat-staging/complete", "POST"],
    ["files/chat-staging/content?file_id=aabbcc&download=true", "GET"],
    ["files/chat-staging/promote", "POST"],
  ] as const) {
    const response = await ownerPodRequest(route, { method }, ports);
    expect(response.ok).toBe(true);
  }
  expect(fetch).toHaveBeenCalledTimes(5);
  await expect(ownerPodRequest("files/chat-staging/unreviewed", { method: "POST" }, ports)).rejects.toThrow("POD_APP_ROUTE_REFUSED");
});

it("admits task-independent Browser Forget only with current app control authority and the exact POST route", async () => {
  const fetch = vi.fn(async () => Response.json({ ok: true }));
  const ports = { transport: async () => ({}), fetch } as Parameters<typeof ownerPodRequest>[2];
  const connection = { endpoint: { hushhId: "ha1_owner", url: "https://owner.a.run.app" },
    session: { session: "synthetic-session", role: "app", scopes: ["browser.control"] } };
  const route = "browser/sessions/forget";
  for (const session of [{ ...connection.session, role: "device" }, { ...connection.session, scopes: ["browser.observe"] }]) {
    pod.currentPodConnection.mockResolvedValueOnce({ ...connection, session });
    await expect(ownerPodRequest(route, { method: "POST", body: "{}" }, ports)).rejects.toThrow("POD_BROWSER_REQUEST_REFUSED");
  }
  pod.currentPodConnection.mockResolvedValue(connection);
  await expect(ownerPodRequest(route, { method: "GET" }, ports)).rejects.toThrow("POD_BROWSER_REQUEST_REFUSED");
  await expect(ownerPodRequest("browser/sessions/forget/all", { method: "POST", body: "{}" }, ports)).rejects.toThrow("POD_APP_ROUTE_REFUSED");
  expect(fetch).not.toHaveBeenCalled();
  const body = JSON.stringify({ sec_id: "sec_" + "a".repeat(16), origins: ["https://example.com"] });
  expect((await ownerPodRequest(route, { method: "POST", body }, ports)).ok).toBe(true);
  expect(fetch).toHaveBeenCalledOnce();

  // Re-admits once when a reincarnated pod rejects a stale-epoch session on Forget (403),
  // and admits post-takeover captured-login claim/dismiss only with browser.control.
  fetch
    .mockResolvedValueOnce(Response.json({ detail: { code: "BROWSER_OWNER_REFUSED" } }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ fenced: true, persisted: true, deletion_requested: true }));
  pod.openPodSession.mockClear();
  pod.currentPodConnection
    .mockResolvedValueOnce(connection)
    .mockResolvedValueOnce({
      ...connection,
      session: { session: "reopened-epoch-session", role: "app", scopes: ["browser.control"] },
    });
  const retriedForget = await ownerPodRequest(route, { method: "POST", body }, ports);
  expect(retriedForget.ok).toBe(true);
  expect(pod.openPodSession).toHaveBeenCalledOnce();

  for (const suffix of ["captured-login/claim", "captured-login/dismiss"] as const) {
    const captureRoute = `browser/tasks/browser_${"c".repeat(32)}/${suffix}`;
    pod.currentPodConnection.mockResolvedValueOnce({
      ...connection,
      session: { session: "synthetic-session", role: "app", scopes: ["browser.observe"] },
    });
    await expect(ownerPodRequest(captureRoute, { method: "POST" }, ports)).rejects.toThrow("POD_BROWSER_REQUEST_REFUSED");
    pod.currentPodConnection.mockResolvedValueOnce(connection);
    expect((await ownerPodRequest(captureRoute, { method: "POST" }, ports)).ok).toBe(true);
  }
});

it("admits owner pod browser download save route only when browser.control and files scopes are held", async () => {
  const fetch = vi.fn(async () => Response.json({ verified: true }));
  const ports = { transport: async () => ({}), fetch } as Parameters<typeof ownerPodRequest>[2];
  const downloadRoute = `browser/tasks/browser_${"a".repeat(32)}/downloads/${"b".repeat(32)}`;

  pod.currentPodConnection.mockResolvedValueOnce({
    endpoint: { hushhId: "ha1_owner", url: "https://owner.a.run.app" },
    session: { session: "synthetic-session", role: "app", scopes: ["browser.control"] },
  });
  await expect(ownerPodRequest(downloadRoute, { method: "POST", body: "{}" }, ports)).rejects.toThrow("POD_BROWSER_REQUEST_REFUSED");

  pod.currentPodConnection.mockResolvedValueOnce({
    endpoint: { hushhId: "ha1_owner", url: "https://owner.a.run.app" },
    session: { session: "synthetic-session", role: "app", scopes: ["browser.control", "files.read", "files.manage"] },
  });
  const ok = await ownerPodRequest(downloadRoute, { method: "POST", body: "{}" }, ports);
  expect(ok.ok).toBe(true);
  expect(fetch).toHaveBeenCalledOnce();
});

it("admits status, config, and circle-rules routes only with app role and exact scopes", async () => {
  const fetch = vi.fn(async () => Response.json({ ok: true }));
  const ports = { transport: async () => ({}), fetch } as Parameters<typeof ownerPodRequest>[2];
  const connection = {
    endpoint: { hushhId: "ha1_owner", url: "https://owner.a.run.app" },
    session: { session: "synthetic-session", role: "device", scopes: ["pod.status", "pod.config"] },
  };
  pod.currentPodConnection.mockResolvedValue(connection);

  await expect(ownerPodRequest("status", { method: "GET" }, ports)).rejects.toThrow("POD_STATUS_REQUEST_REFUSED");
  await expect(ownerPodRequest("config", { method: "POST", body: "{}" }, ports)).rejects.toThrow("POD_CONFIG_REQUEST_REFUSED");
  await expect(ownerPodRequest("circle-rules", { method: "GET" }, ports)).rejects.toThrow("POD_CIRCLE_RULES_REQUEST_REFUSED");
  expect(fetch).not.toHaveBeenCalled();

  connection.session.role = "app";
  connection.session.scopes = ["pod.status"];
  expect((await ownerPodRequest("status", { method: "GET" }, ports)).ok).toBe(true);
  expect((await ownerPodRequest("circle-rules", { method: "GET" }, ports)).ok).toBe(true);
  expect((await ownerPodRequest("circle-rules/preview", { method: "POST", body: "{}" }, ports)).ok).toBe(true);
  await expect(ownerPodRequest("circle-rules", { method: "PUT", body: "{}" }, ports)).rejects.toThrow("POD_CIRCLE_RULES_REQUEST_REFUSED");
  await expect(ownerPodRequest("config", { method: "POST", body: "{}" }, ports)).rejects.toThrow("POD_CONFIG_REQUEST_REFUSED");

  connection.session.scopes = ["pod.status", "pod.config"];
  expect((await ownerPodRequest("config", { method: "POST", body: "{}" }, ports)).ok).toBe(true);
  expect((await ownerPodRequest("circle-rules", { method: "PUT", body: "{}" }, ports)).ok).toBe(true);
  expect((await ownerPodRequest("circle-rules/rule_abcd1234ef/toggle", { method: "POST", body: "{}" }, ports)).ok).toBe(true);
  expect((await ownerPodRequest("circle-rules/rule_abcd1234ef", { method: "DELETE" }, ports)).ok).toBe(true);
  await expect(ownerPodRequest("circle-rules/not-a-valid-id", { method: "DELETE" }, ports)).rejects.toThrow("POD_APP_ROUTE_REFUSED");
  expect(fetch).toHaveBeenCalledTimes(7);
});


it("keeps only exact credential prepare/lease routes behind browser.control", async () => {
  const fetch = vi.fn(async () => Response.json({ accepted: true }));
  const ports = { transport: async () => ({}), fetch } as Parameters<typeof ownerPodRequest>[2];
  const root = `browser/tasks/browser_${"a".repeat(32)}/credentials`;
  const connection = { endpoint: { hushhId: "ha1_owner", url: "https://owner.a.run.app" },
    session: { session: "synthetic-session", role: "app", scopes: ["browser.observe"] } };
  pod.currentPodConnection.mockResolvedValue(connection);
  for (const [route, method] of [[root + "/use", "POST"], [root + "/transient", "POST"]]) {
    await expect(ownerPodRequest(route, { method, body: method === "POST" ? "{}" : undefined }, ports)).rejects.toThrow("POD_BROWSER_REQUEST_REFUSED");
  }
  expect(fetch).not.toHaveBeenCalled();
  connection.session.scopes = ["browser.control"];
  for (const [route, method] of [[root + "/use", "POST"], [root + "/transient", "POST"]]) {
    expect((await ownerPodRequest(route, { method, body: method === "POST" ? "{}" : undefined }, ports)).ok).toBe(true);
  }
  connection.session.scopes = ["browser.observe"];
  const eventsRoute = `browser/tasks/browser_${"a".repeat(32)}/events`;
  expect((await ownerPodRequest(eventsRoute, { method: "GET" }, ports)).ok).toBe(true);
  await expect(ownerPodRequest(eventsRoute, { method: "POST", body: "{}" }, ports)).rejects.toThrow("POD_BROWSER_REQUEST_REFUSED");
  expect(fetch).toHaveBeenCalledTimes(3);
  await expect(ownerPodRequest(root, { method: "GET" }, ports)).rejects.toThrow("POD_APP_ROUTE_REFUSED");
  await expect(ownerPodRequest("credentials/cred_" + "a".repeat(32), { method: "GET" }, ports)).rejects.toThrow("POD_APP_ROUTE_REFUSED");
  await expect(ownerPodRequest(root + "/unreviewed", { method: "POST", body: "{}" }, ports)).rejects.toThrow("POD_APP_ROUTE_REFUSED");
});

it("stops stale 401 recovery when endpoint refresh refuses enrollment", async () => {
  const refusal = new OwnerPodEnrollmentError("AUTH_INDEPENDENT_SIGN_IN_REQUIRED");
  pod.currentPodConnection.mockResolvedValue({ ...credentialRetryConnection(), directVerifiedAt: Date.now() });
  pod.refreshEndpointFromHub.mockClear().mockRejectedValueOnce(refusal);
  pod.openPodSession.mockClear();
  const fetch = vi.fn(async () => Response.json({}, { status: 401 }));
  const ports = { transport: async () => ({}), fetch } as Parameters<typeof ownerPodRequest>[2];
  await expect(ownerPodRequest("agent-chat/capabilities", { method: "GET" }, ports)).rejects.toBe(refusal);
  expect(pod.refreshEndpointFromHub).toHaveBeenCalledOnce();
  expect(pod.openPodSession).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledOnce();
});

it("re-opens pod session transparently on 401 when pooled sandbox recycles without endpointVersion bump", async () => {
  pod.openPodSession.mockClear();
  let activeSession = "pst1_expired_after_idle_recycle";
  pod.currentPodConnection.mockImplementation(async () => ({
    endpoint: { hushhId: "ha1_owner", url: "https://owner.a.run.app", endpointVersion: 1 },
    session: { session: activeSession, role: "app", scopes: ["files.read", "files.manage", "pkm.read", "pod.status"] },
    directVerifiedAt: Date.now(),
  }));
  pod.openPodSession.mockImplementation(async () => {
    activeSession = "pst1_fresh_sandbox_session";
    return { session: activeSession, role: "app", scopes: ["files.read", "files.manage", "pkm.read", "pod.status"] };
  });

  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const auth = new Headers(init.headers).get("Authorization");
    if (auth === "Bearer pst1_expired_after_idle_recycle") {
      return Response.json({ detail: "session_expired" }, { status: 401 });
    }
    if (url.endsWith("/capabilities")) {
      return Response.json({ ...legacyChatCapabilities, receiptToolVersion: 1 });
    }
    return Response.json({ ok: true, sessionUsed: auth });
  });
  const ports = { transport: async () => ({}), fetch } as Parameters<typeof ownerPodRequest>[2];

  const filesResp = await ownerPodRequest("files/list", { method: "GET" }, ports);
  expect(filesResp.ok).toBe(true);
  expect(await filesResp.json()).toMatchObject({ ok: true, sessionUsed: "Bearer pst1_fresh_sandbox_session" });
  expect(pod.openPodSession).toHaveBeenCalledTimes(1);

  activeSession = "pst1_expired_after_idle_recycle";
  const chatResp = await ownerPodRequest(
    "agent-chat",
    {
      method: "POST",
      body: JSON.stringify({
        tools: [],
        messages: [{ id: "m1", role: "user", content: "what about the core files" }],
        forwardedProps: { timezone: "UTC" },
      }),
    },
    ports,
  );
  expect(chatResp.ok).toBe(true);
  expect(pod.openPodSession).toHaveBeenCalledTimes(2);
});

it("admits sovereign pod plaid vault routes only for app POST requests with pkm.read", async () => {
  const fetch = vi.fn(async () => Response.json({ ok: true }));
  const ports = { transport: async () => ({}), fetch } as Parameters<typeof ownerPodRequest>[2];
  const connection = {
    endpoint: { hushhId: "ha1_owner", url: "https://owner.a.run.app", endpointVersion: 1 },
    session: { session: "pst1_valid", role: "device", scopes: ["pkm.read"] },
  };
  pod.currentPodConnection.mockResolvedValue(connection);

  await expect(ownerPodRequest("plaid/vault/snapshot", { method: "POST", body: "{}" }, ports)).rejects.toThrow(
    "POD_PLAID_VAULT_REQUEST_REFUSED",
  );
  connection.session.role = "app";
  connection.session.scopes = ["pod.status"];
  await expect(ownerPodRequest("plaid/vault/snapshot", { method: "POST", body: "{}" }, ports)).rejects.toThrow(
    "POD_PLAID_VAULT_REQUEST_REFUSED",
  );
  connection.session.scopes = ["pkm.read"];
  await expect(ownerPodRequest("plaid/vault/snapshot", { method: "GET" }, ports)).rejects.toThrow(
    "POD_PLAID_VAULT_REQUEST_REFUSED",
  );
  for (const route of [
    "plaid/vault/link-token",
    "plaid/vault/exchange",
    "plaid/vault/snapshot",
    "plaid/vault/remove",
  ]) {
    const res = await ownerPodRequest(route, { method: "POST", body: "{}" }, ports);
    expect(res.ok).toBe(true);
  }
  expect(fetch).toHaveBeenCalledTimes(4);
});


const credentialRetryRoute = `browser/tasks/browser_${"a".repeat(32)}/credentials/transient`;
function credentialRetryConnection(role = "app", scopes = ["browser.control", "pod.status", "pkm.read", "browser.observe"], hushhId = "ha1_owner") {
  return { endpoint: { hushhId, url: `https://${hushhId}.a.run.app`, endpointVersion: 1 },
    session: { session: "synthetic-renewed-session", role, scopes } };
}

it("retries an admitted credential write once with its original sealed body", async () => {
  pod.currentPodConnection.mockReset().mockResolvedValueOnce(credentialRetryConnection()).mockResolvedValue(credentialRetryConnection());
  pod.openPodSession.mockReset().mockResolvedValue(credentialRetryConnection().session);
  let requests = 0;
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({}, { status: ++requests === 1 ? 401 : 200 }));
  const body = JSON.stringify({ sealed: "synthetic-envelope" });
  const ports = { transport: async () => ({}), fetch } as Parameters<typeof ownerPodRequest>[2];
  expect((await ownerPodRequest(credentialRetryRoute, { method: "POST", body }, ports, "ha1_owner")).ok).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls.map(([, init]) => init.body)).toEqual([body, body]);
  expect(pod.openPodSession).toHaveBeenCalledOnce();
});

it.each([
  { label: "Browser scope", route: credentialRetryRoute, next: credentialRetryConnection("app", ["browser.observe"]), error: "POD_BROWSER_REQUEST_REFUSED" },
  { label: "Browser role", route: credentialRetryRoute, next: credentialRetryConnection("device"), error: "POD_BROWSER_REQUEST_REFUSED" },
  { label: "activity app scope", route: "agent-chat/browser-activity", next: credentialRetryConnection("app", ["browser.control"]), error: "POD_CHAT_REQUEST_INVALID" },
  { label: "pod identity", route: credentialRetryRoute, next: credentialRetryConnection("app", ["browser.control"], "ha1_other"), error: "POD_DIRECT_OWNER_MISMATCH" },
])("refuses renewed $label before retransmitting a credential write", async ({ route, next, error }) => {
  pod.currentPodConnection.mockReset().mockResolvedValueOnce(credentialRetryConnection()).mockResolvedValue(next);
  pod.openPodSession.mockReset().mockResolvedValue(next.session);
  const fetch = vi.fn(async () => Response.json({}, { status: 401 }));
  const ports = { transport: async () => ({}), fetch } as Parameters<typeof ownerPodRequest>[2];
  await expect(ownerPodRequest(route, { method: "POST", body: "{}" }, ports, "ha1_owner")).rejects.toThrow(error);
  expect(fetch).toHaveBeenCalledOnce();
});

it.each(["caller", "owner", "vault"] as const)("refuses a retired %s after credential session renewal", async retired => {
  let current = true;
  pod.currentPodConnection.mockReset().mockResolvedValue(credentialRetryConnection());
  pod.openPodSession.mockReset().mockImplementation(async () => {
    if (retired === "caller") current = false;
    if (retired === "owner") publishValidatedAuthSessionPrincipal({ firebaseUid: "other", ownerId: "other", accountGeneration: 1 });
    if (retired === "vault") advanceVaultSessionEpoch();
    return credentialRetryConnection().session;
  });
  const fetch = vi.fn(async () => Response.json({}, { status: 401 }));
  const ports = { transport: async () => ({}), fetch, isCurrent: () => current } as Parameters<typeof ownerPodRequest>[2];
  await expect(ownerPodRequest(credentialRetryRoute, { method: "POST", body: "{}" }, ports, "ha1_owner")).rejects.toThrow(/POD_(OWNER|VAULT_SESSION)_CHANGED/);
  expect(fetch).toHaveBeenCalledOnce();
});

it("admits receipt resolve (POST) and sync-hint (GET) only with app pkm.read authority and refuses wrong methods or unreviewed paths", async () => {
  const fetch = vi.fn(async () => Response.json({ ok: true }));
  const ports = { transport: async () => ({}), fetch } as Parameters<typeof ownerPodRequest>[2];
  const accountId = "a".repeat(32);
  const resolveRoute = `connectors/gmail/accounts/${accountId}/receipts/resolve`;
  const hintRoute = `connectors/gmail/accounts/${accountId}/receipts/sync-hint?credential_id=cred_1`;
  const connection = {
    endpoint: { hushhId: "ha1_owner", url: "https://owner.a.run.app", endpointVersion: 1 },
    session: { session: "pst1_valid", role: "device", scopes: ["pkm.read"] },
  };
  pod.currentPodConnection.mockResolvedValue(connection);

  // Wrong role and missing scope refused before any network dispatch.
  await expect(ownerPodRequest(resolveRoute, { method: "POST", body: "{}" }, ports)).rejects.toThrow("POD_MAIL_RECEIPT_READ_REFUSED");
  await expect(ownerPodRequest(hintRoute, { method: "GET" }, ports)).rejects.toThrow("POD_MAIL_RECEIPT_READ_REFUSED");
  connection.session.role = "app";
  connection.session.scopes = ["pod.status"];
  await expect(ownerPodRequest(resolveRoute, { method: "POST", body: "{}" }, ports)).rejects.toThrow("POD_MAIL_RECEIPT_READ_REFUSED");
  await expect(ownerPodRequest(hintRoute, { method: "GET" }, ports)).rejects.toThrow("POD_MAIL_RECEIPT_READ_REFUSED");

  // Exact method enforcement + unreviewed receipt path rejection.
  connection.session.scopes = ["pkm.read"];
  await expect(ownerPodRequest(resolveRoute, { method: "GET" }, ports)).rejects.toThrow("POD_MAIL_RECEIPT_READ_REFUSED");
  await expect(ownerPodRequest(hintRoute, { method: "POST", body: "{}" }, ports)).rejects.toThrow("POD_MAIL_RECEIPT_READ_REFUSED");
  await expect(ownerPodRequest(hintRoute, { method: "GET", body: "{}" }, ports)).rejects.toThrow("POD_MAIL_RECEIPT_READ_REFUSED");
  await expect(ownerPodRequest(`connectors/gmail/accounts/${accountId}/receipts/unreviewed`, { method: "POST", body: "{}" }, ports)).rejects.toThrow("POD_APP_ROUTE_REFUSED");
  expect(fetch).not.toHaveBeenCalled();

  // Admitted routes forward cleanly with exact query string preserved.
  expect((await ownerPodRequest(resolveRoute, { method: "POST", body: JSON.stringify({ source_id: "grs1_x" }) }, ports)).ok).toBe(true);
  expect((await ownerPodRequest(hintRoute, { method: "GET" }, ports)).ok).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[0]?.[0]).toBe(`https://owner.a.run.app/api/one/pod/${resolveRoute}`);
  expect(fetch.mock.calls[1]?.[0]).toBe(`https://owner.a.run.app/api/one/pod/${hintRoute}`);

  // Older pods returning 404 on optional sync-hint probe must NOT spam refreshEndpointFromHub.
  pod.refreshEndpointFromHub.mockClear();
  fetch.mockResolvedValueOnce(Response.json({ detail: "Not Found" }, { status: 404 }));
  const missingHint = await ownerPodRequest(hintRoute, { method: "GET" }, ports);
  expect(missingHint.status).toBe(404);
  expect(pod.refreshEndpointFromHub).not.toHaveBeenCalled();
});

it("requires the exact Information Exchange POST path and an app read grant", async () => {
  const fetch = vi.fn(async () => Response.json({ status: "ready" }));
  const ports = { transport: async () => ({}), fetch } as Parameters<typeof ownerPodRequest>[2];
  const connection = { endpoint: { hushhId: "ha1_owner", url: "https://owner.a.run.app" },
    session: { session: "synthetic", role: "device", scopes: ["pkm.read"] } };
  pod.currentPodConnection.mockResolvedValue(connection);
  const path = "information-exchange/prepare";
  const post = { method: "POST", body: JSON.stringify({ query: "statement" }) };
  await expect(ownerPodRequest(path, post, ports)).rejects.toThrow("POD_EXCHANGE_REQUEST_REFUSED");
  connection.session.role = "app";
  connection.session.scopes = [];
  await expect(ownerPodRequest(path, post, ports)).rejects.toThrow("POD_EXCHANGE_REQUEST_REFUSED");
  connection.session.scopes = ["pkm.read"];
  await expect(ownerPodRequest(path, { method: "GET" }, ports)).rejects.toThrow("POD_EXCHANGE_REQUEST_REFUSED");
  await expect(ownerPodRequest(path + "?other=1", post, ports)).rejects.toThrow("POD_EXCHANGE_REQUEST_REFUSED");
  expect(fetch).not.toHaveBeenCalled();
  await ownerPodRequest(path, post, ports);
  expect(fetch).toHaveBeenCalledOnce();
});

it.each(["calendar", "drive", "contacts", "gmail"])("binds %s account inventory and disconnect to distinct owner grants", async provider => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ accounts: [] }));
  const ports = { transport: async () => ({}), fetch } as Parameters<typeof ownerPodRequest>[2];
  const session = { session: "pst1_valid", role: "app", scopes: ["pod.status"] };
  pod.currentPodConnection.mockResolvedValue({
    endpoint: { hushhId: "ha1_owner", url: "https://owner.a.run.app", endpointVersion: 1 },
    session,
  });
  const list = `connectors/${provider}/accounts`;
  const account = `${list}/${"a".repeat(32)}`;
  const credential = "22222222-2222-4222-8222-222222222222";
  const disconnect = `${account}?credential_id=${credential}`;
  await ownerPodRequest(list, { method: "GET" }, ports);
  expect(fetch).toHaveBeenCalledWith(`https://owner.a.run.app/api/one/pod/${list}`, expect.objectContaining({ method: "GET" }));
  fetch.mockClear();
  await expect(ownerPodRequest(disconnect, { method: "DELETE" }, ports)).rejects.toThrow("POD_CONNECTOR_REQUEST_REFUSED");
  session.scopes = ["pod.config"];
  await expect(ownerPodRequest(list, { method: "GET" }, ports)).rejects.toThrow("POD_CONNECTOR_REQUEST_REFUSED");
  expect(fetch).not.toHaveBeenCalled();
  await ownerPodRequest(disconnect, { method: "DELETE" }, ports);
  expect(fetch).toHaveBeenCalledWith(`https://owner.a.run.app/api/one/pod/${disconnect}`, expect.objectContaining({ method: "DELETE" }));
  fetch.mockClear();
  session.scopes = ["pod.config", "pod.status", "pkm.read", "pod.act"];
  for (const path of [account, `${account}?credential_id=hub-calendar:default:ref`,
    `${account}?credential_id=${credential.replace("-4222-", "-1222-")}`,
    `${disconnect}&credential_id=${credential}`, `${disconnect}&extra=1`, list]) {
    await expect(ownerPodRequest(path, { method: "DELETE" }, ports)).rejects.toThrow("POD_CONNECTOR_REQUEST_REFUSED");
  }
  for (const [path, method, body] of [[list, "POST"], [list, "GET", "{}"], [list + "?extra=1", "GET"],
    [disconnect, "GET"], [disconnect, "DELETE", "{}"]] as const) {
    await expect(ownerPodRequest(path, { method, body }, ports)).rejects.toThrow("POD_CONNECTOR_REQUEST_REFUSED");
  }
  for (const path of ["connectors/unknown/accounts", `${list}/bad-id`, `${list}/`, `${account}/extra`,
    ...(provider === "gmail" ? [] : [`${account}/receipts/resolve`, `${account}/state/tracking/read`])]) {
    await expect(ownerPodRequest(path, { method: "POST" }, ports)).rejects.toThrow("POD_APP_ROUTE_REFUSED");
  }
  session.role = "device";
  await expect(ownerPodRequest(list, { method: "GET" }, ports)).rejects.toThrow("POD_CONNECTOR_REQUEST_REFUSED");
  await expect(ownerPodRequest(disconnect, { method: "DELETE" }, ports)).rejects.toThrow("POD_CONNECTOR_REQUEST_REFUSED");
  expect(fetch).not.toHaveBeenCalled();
});

it("binds the five reviewer POSTs to one current owner, request and proof without retry", async () => {
  const previous = window.__HUSHH_NATIVE_TEST__;
  window.__HUSHH_NATIVE_TEST__ = { enabled: true, autoReviewerLogin: true,
    reviewerMutationPolicy: "read_only", expectedUserId: "owner", bootstrapUserId: "owner", bootstrapState: "vault_unlocked" };
  const bridge = window.__HUSHH_NATIVE_TEST__;
  const endpoint = { hushhId: "ha1_owner", url: "https://pod.invalid/u/ha1_owner" };
  const session = { session: "pst1.synthetic", expiresAt: Date.now() + 90_000 };
  pod.reviewerReadConnection.mockResolvedValue({ endpoint, session });
  const body = JSON.stringify({ query: "synthetic" });
  const init = { method: "POST", body };
  const fetch = vi.fn(async (url: string, options: RequestInit) => {
    expect(options).toMatchObject({ method: "POST", redirect: "error", credentials: "omit", body });
    const appOrigin = "https://app.invalid";
    const frame = { url: () => appOrigin, evaluate: (fn: (input: string) => boolean, input: string) => fn(input) };
    const admit = (data: string) => admitPrivateReviewerRequest({
      method: () => options.method, url: () => url, frame: () => frame,
      postData: () => data, allHeaders: async () => Object.fromEntries(new Headers(options.headers)),
      resourceType: () => "fetch", isNavigationRequest: () => false, redirectedFrom: () => null,
    }, { appOrigin, currentReviewerPage: () => ({ mainFrame: () => frame }), reviewerUid: "owner" });
    expect(await admit("changed")).toBe(false);
    expect(await admit(body)).toBe(true);
    expect(await admit(body)).toBe(false);
    return Response.json({}, { status: 401 });
  });
  const ports = { transport: async () => ({}), fetch } as Parameters<typeof ownerPodRequest>[2];
  try {
    const before = [pod.currentPodConnection, pod.openPodSession, pod.refreshEndpointFromHub]
      .map(fn => fn.mock.calls.length);
    for (const path of ["calendar/events", "calendar/schedule/today", "calendar/schedule/availability",
      "gmail/followups/account", "gmail/followups/inbox"]) {
      const response = await ownerPodRequest(path, init, ports);
      expect(response.status).toBe(401);
      expect(fetch.mock.calls.at(-1)?.[0]).toBe(`${endpoint.url}/api/one/pod/read-only/${path}`);
      expect(bridge.consumeReviewerGoogleRead).toBeUndefined();
    }
    await expect(ownerPodRequest("calendar/events?extra", init, ports)).rejects.toThrow("ROUTE_REFUSED");
    await expect(ownerPodRequest("calendar/events", init, ports, "other")).rejects.toThrow("OWNER_MISMATCH");
    pod.reviewerReadConnection.mockRejectedValueOnce(new Error("expired"));
    await expect(ownerPodRequest("calendar/events", init, ports)).rejects.toThrow("expired");
    pod.reviewerReadConnection.mockImplementationOnce(async () => {
      advanceVaultSessionEpoch();
      return { endpoint, session };
    });
    await expect(ownerPodRequest("calendar/events", init, ports)).rejects.toThrow("OWNER_CHANGED");
    bridge.bootstrapState = "authenticated";
    await expect(ownerPodRequest("calendar/events", init, ports)).rejects.toThrow("REVIEWER_READ_UNAVAILABLE");
    bridge.bootstrapState = "vault_unlocked";
    bridge.expectedUserId = "different";
    await expect(ownerPodRequest("calendar/events", init, ports)).rejects.toThrow("ROUTE_REFUSED");
    expect(fetch).toHaveBeenCalledTimes(5);
    expect([pod.currentPodConnection, pod.openPodSession, pod.refreshEndpointFromHub]
      .map(fn => fn.mock.calls.length)).toEqual(before);
  } finally {
    window.__HUSHH_NATIVE_TEST__ = previous;
  }
});

it("keeps address review and grant changes on exact owner routes", async () => {
  const fetch = vi.fn(async () => Response.json({}));
  const ports = { transport: async () => ({}), fetch } as Parameters<typeof ownerPodRequest>[2];
  const session = { session: "synthetic", role: "app", scopes: ["pkm.read"] };
  pod.currentPodConnection.mockResolvedValue({
    endpoint: { hushhId: "ha1_owner", url: "https://owner.a.run.app" }, session,
  });
  const change = { method: "PUT", body: "{}" };
  const review = "agent-chat/conversations/chat/review-address";
  await expect(ownerPodRequest("agent-chat/approvals", change, ports)).rejects.toThrow("POD_CHAT_REQUEST_INVALID");
  await expect(ownerPodRequest(review, { method: "GET" }, ports)).rejects.toThrow("POD_CHAT_REQUEST_INVALID");
  await expect(ownerPodRequest(review + "/extra", { method: "POST" }, ports)).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  session.scopes.push("pod.config");
  await ownerPodRequest("agent-chat/approvals", change, ports);
  await ownerPodRequest(review, { method: "POST", body: "{}" }, ports);
  expect(fetch).toHaveBeenCalledTimes(2);
});
