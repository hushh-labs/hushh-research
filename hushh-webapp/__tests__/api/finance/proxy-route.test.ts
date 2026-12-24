import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/app/api/_utils/backend", () => ({
  getPythonApiUrl: () => "http://backend.test",
}));

type FinanceRouteModule = {
  GET: (
    req: NextRequest,
    ctx: { params: Promise<{ path: string[] }> },
  ) => Promise<Response>;
  POST: (
    req: NextRequest,
    ctx: { params: Promise<{ path: string[] }> },
  ) => Promise<Response>;
  PATCH: (
    req: NextRequest,
    ctx: { params: Promise<{ path: string[] }> },
  ) => Promise<Response>;
  DELETE: (
    req: NextRequest,
    ctx: { params: Promise<{ path: string[] }> },
  ) => Promise<Response>;
};

let financeRoute: FinanceRouteModule;

beforeEach(async () => {
  vi.restoreAllMocks();
  financeRoute = await import("../../../app/api/finance/[...path]/route");
});

function createRequest(url: string, init: RequestInit): NextRequest {
  return new NextRequest(url, init);
}

describe("/api/finance/[...path] proxy", () => {
  it.each([200, 400])(
    "does not cache Plaid vault responses or log provider error bodies (%s)",
    async (status) => {
      const logger = vi.spyOn(console, "error").mockImplementation(() => {});
      const privateMarker = "synthetic-private-provider-payload";
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ detail: privateMarker }), {
          status,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const response = await financeRoute.POST(
        createRequest("http://localhost:3000/api/finance/plaid/vault/link-token", {
          method: "POST",
          headers: {
            Authorization: "Bearer synthetic-owner",
            "Content-Type": "application/json",
          },
          body: "{}",
        }),
        { params: Promise.resolve({ path: ["plaid", "vault", "link-token"] }) },
      );
      expect(response.status).toBe(status);
      expect(response.headers.get("Cache-Control")).toBe(
        "private, no-store, max-age=0",
      );
      expect(response.headers.get("Pragma")).toBe("no-cache");
      expect(fetchSpy.mock.calls[0]?.[0]).toBe(
        "http://backend.test/api/finance/plaid/vault/link-token",
      );
      expect(JSON.stringify(logger.mock.calls)).not.toContain(privateMarker);
      if (status >= 400) expect(logger).toHaveBeenCalled();
    },
  );

  it("forwards Authorization header for JSON POST routes to /api/finance", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const req = createRequest("http://localhost:3000/api/finance/chat", {
      method: "POST",
      headers: {
        Authorization: "Bearer vault_owner_token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ user_id: "user_123", message: "hello" }),
    });

    const res = await financeRoute.POST(req, {
      params: Promise.resolve({ path: ["chat"] }),
    });

    expect(res.status).toBe(200);
    const [url, options] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe("http://backend.test/api/finance/chat");
    const headers = options?.headers as Headers;
    expect(headers.get("Authorization")).toBe("Bearer vault_owner_token");
    expect(headers.get("Content-Type")).toBe("application/json");
  });

  it("forwards multipart portfolio import without overriding boundary content-type", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const formData = new FormData();
    formData.set("user_id", "user_123");
    formData.set(
      "file",
      new Blob(["symbol,qty\nAAPL,1\n"], { type: "text/csv" }),
      "statement.csv",
    );

    const req = createRequest(
      "http://localhost:3000/api/finance/portfolio/import",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer vault_owner_token",
          "Content-Type": "multipart/form-data; boundary=testboundary",
        },
        body: "--testboundary--",
      },
    );
    vi.spyOn(req, "formData").mockResolvedValue(formData);

    const res = await financeRoute.POST(req, {
      params: Promise.resolve({ path: ["portfolio", "import"] }),
    });

    expect(res.status).toBe(200);
    const [url, options] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe("http://backend.test/api/finance/portfolio/import");
    const headers = options?.headers as Headers;
    expect(headers.get("Authorization")).toBe("Bearer vault_owner_token");
    expect(headers.get("Content-Type")).toBeNull();
    expect(options?.body).toBeInstanceOf(FormData);
  });

  it("passes through SSE stream headers on /api/finance/analyze/stream", async () => {
    const streamBody = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode("event: ping\ndata: {}\n\n"),
        );
        controller.close();
      },
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(streamBody, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "X-Agent-Conversation-Id": "conversation-1",
          "X-Agent-Model": "gemini-4-hydrogen",
        },
      }),
    );

    const req = createRequest(
      "http://localhost:3000/api/finance/analyze/stream?ticker=AAPL&user_id=user_123",
      {
        method: "GET",
        headers: { Authorization: "Bearer vault_owner_token" },
      },
    );

    const res = await financeRoute.GET(req, {
      params: Promise.resolve({ path: ["analyze", "stream"] }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    expect(res.headers.get("Cache-Control")).toBe("no-cache");
    expect(res.headers.get("X-Agent-Conversation-Id")).toBe("conversation-1");
    expect(res.headers.get("X-Agent-Model")).toBe("gemini-4-hydrogen");

    const [url, options] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe(
      "http://backend.test/api/finance/analyze/stream?ticker=AAPL&user_id=user_123",
    );
    const headers = options?.headers as Headers;
    expect(headers.get("Authorization")).toBe("Bearer vault_owner_token");
  });

  it("keeps upstream transport errors opaque", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("connect ECONNREFUSED token=vault_owner_token user_id=user_123"),
    );

    const req = createRequest(
      "http://localhost:3000/api/finance/analyze/stream?ticker=AAPL&user_id=user_123",
      {
        method: "GET",
        headers: { Authorization: "Bearer vault_owner_token" },
      },
    );

    const res = await financeRoute.GET(req, {
      params: Promise.resolve({ path: ["analyze", "stream"] }),
    });

    expect(res.status).toBe(502);
    const payload = await res.json();
    expect(payload).toEqual({
      error: "Upstream request failed",
      message: "The request could not be completed right now. Please try again.",
    });
    expect(JSON.stringify(payload)).not.toContain("vault_owner_token");
  });
});
