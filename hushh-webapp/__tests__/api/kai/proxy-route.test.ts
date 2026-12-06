import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/app/api/_utils/backend", () => ({
  getPythonApiUrl: () => "http://backend.test",
}));

type KaiRouteModule = {
  GET: (req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) => Promise<Response>;
  POST: (req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) => Promise<Response>;
  DELETE: (req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) => Promise<Response>;
};

let kaiRoute: KaiRouteModule;

beforeEach(async () => {
  vi.restoreAllMocks();
  kaiRoute = await import("../../../app/api/kai/[...path]/route");
});

function createRequest(url: string, init: RequestInit): NextRequest {
  return new NextRequest(url, init);
}

describe("/api/kai/[...path] proxy", () => {
  it.each([
    ["GMAIL_RECEIPT_CONTRACT_MISMATCH", true, false],
    ["GMAIL_RECEIPT_CHECKPOINT_EXPIRED", false, false],
    ["GMAIL_RECEIPT_ACCOUNT_CHANGED", false, false],
    ["GMAIL_PROVIDER_UNAVAILABLE", false, false],
    ["GMAIL_PROVIDER_UNAVAILABLE", undefined, true],
  ])("sanitizes receipt %s and preserves retry policy", async (code, retryable, expected) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      detail: { code, retryable, message: "private receipt content", errors: [{ input: "private" }] },
    }), { status: 500, headers: { "Content-Type": "application/json" } }));
    const response = await kaiRoute.POST(createRequest("http://localhost:3000/api/kai/gmail/receipts/scan", {
      method: "POST", headers: { "X-Request-ID": "receipt-contract-test", "Content-Type": "application/json" }, body: "{}",
    }), { params: Promise.resolve({ path: ["gmail", "receipts", "scan"] }) });
    expect(response.headers.get("x-request-id")).toBe("receipt-contract-test");
    const body = await response.json();
    expect(body.detail).toMatchObject({ code, retryable: expected });
    expect(JSON.stringify(body)).not.toContain("private");
  });

  it("returns a safe typed receipt transport error with correlation", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("private provider token"));
    const response = await kaiRoute.POST(createRequest("http://localhost:3000/api/kai/gmail/receipts/scan", {
      method: "POST", headers: { "X-Request-ID": "receipt-transport-test", "Content-Type": "application/json" }, body: "{}",
    }), { params: Promise.resolve({ path: ["gmail", "receipts", "scan"] }) });
    expect(response.status).toBe(502);
    expect(response.headers.get("x-request-id")).toBe("receipt-transport-test");
    expect(await response.json()).toEqual({ detail: {
      code: "GMAIL_RECEIPT_UNAVAILABLE", message: "Receipts are temporarily unavailable. Please try again.", retryable: false,
    } });
  });

  it.each([200, 400])("does not cache Plaid vault responses or record provider error bodies (%s)", async (status) => {
    const logger = vi.spyOn(console, "error").mockImplementation(() => {});
    const privateMarker = "synthetic-private-provider-payload";
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ detail: privateMarker }), {
      status, headers: { "Content-Type": "application/json" },
    }));
    const response = await kaiRoute.POST(createRequest("http://localhost:3000/api/kai/plaid/vault/link-token", {
      method: "POST", headers: { Authorization: "Bearer synthetic-owner", "Content-Type": "application/json" }, body: "{}",
    }), { params: Promise.resolve({ path: ["plaid", "vault", "link-token"] }) });
    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
    expect(response.headers.get("Pragma")).toBe("no-cache");
    expect(JSON.stringify(logger.mock.calls)).not.toContain(privateMarker);
    if (status >= 400) expect(logger).toHaveBeenCalled();
  });

  it("forwards both receipt auth planes and makes live scan responses no-store", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          items: [],
          page: 1,
          per_page: 6,
          returned_count: 0,
          has_more: false,
          coverage: {},
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      ),
    );
    const req = createRequest(
      "http://localhost:3000/api/kai/gmail/receipts/scan",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer firebase-id-token",
          "X-Hushh-Consent": "Bearer vault-owner-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ user_id: "owner-uid", page: 1, per_page: 6 }),
      },
    );

    const res = await kaiRoute.POST(req, {
      params: Promise.resolve({ path: ["gmail", "receipts", "scan"] }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe(
      "private, no-store, max-age=0",
    );
    expect(res.headers.get("Pragma")).toBe("no-cache");
    const [url, options] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe("http://backend.test/api/kai/gmail/receipts/scan");
    expect(options?.cache).toBe("no-store");
    const headers = options?.headers as Headers;
    expect(headers.get("Authorization")).toBe("Bearer firebase-id-token");
    expect(headers.get("X-Hushh-Consent")).toBe("Bearer vault-owner-token");
  });

  it("does not log or relay unsafe live receipt error bodies", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          detail:
            "provider body owner@example.test order=SECRET-ORDER amount=999",
        }),
        {
          status: 502,
          headers: { "Content-Type": "application/json" },
        },
      ),
    );
    const req = createRequest(
      "http://localhost:3000/api/kai/gmail/receipts/detail",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer firebase-id-token",
          "X-Hushh-Consent": "Bearer vault-owner-token",
          "Content-Type": "application/json",
          // A random correlation ID can contain the fixture's private amount.
          "X-Request-ID": "f5bdeb51-4bc4-4567-8bac-cb64b5d1df2a",
        },
        body: JSON.stringify({
          user_id: "owner-uid",
          source_id: "gmail_live_opaque.signature",
        }),
      },
    );

    const res = await kaiRoute.POST(req, {
      params: Promise.resolve({ path: ["gmail", "receipts", "detail"] }),
    });

    expect(res.status).toBe(502);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    await expect(res.json()).resolves.toEqual({
      error: "Receipt detail unavailable",
      message:
        "We couldn't load that Mail receipt right now. Please try again in a moment.",
    });
    const logged = JSON.stringify(consoleError.mock.calls);
    expect(logged).not.toContain("owner@example.test");
    expect(logged).not.toContain("SECRET-ORDER");
    expect(logged).not.toContain("999");
  });

  it("keeps One's mailbox check private: no-store, safe copy, nothing from the body relayed", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const call = async (body: unknown, status: number) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }),
      );
      const res = await kaiRoute.POST(
        createRequest("http://localhost:3000/api/kai/gmail/receipts/notice", {
          method: "POST",
          headers: { Authorization: "Bearer firebase-id-token", "X-Hushh-Consent": "Bearer vault-owner-token", "Content-Type": "application/json" },
          body: JSON.stringify({ user_id: "owner-uid", account_key: "a@x.test", receipt_keys: ["grs1_" + "a".repeat(40)] }),
        }),
        { params: Promise.resolve({ path: ["gmail", "receipts", "notice"] }) },
      );
      return { res, json: await res.json() };
    };
    const timeout = await call({ detail: { code: "GMAIL_RECEIPT_NOTICE_TIMEOUT", message: "Netflix said SECRET to owner@example.test" } }, 504);
    expect(timeout.res.status).toBe(504);
    expect(timeout.res.headers.get("Cache-Control")).toContain("no-store");
    expect(timeout.json).toEqual({ detail: { code: "GMAIL_RECEIPT_NOTICE_TIMEOUT", message: "One couldn't finish checking in time.", retryable: true } });
    const busy = await call({ detail: { code: "GMAIL_RECEIPT_NOTICE_IN_PROGRESS", message: "x" } }, 409);
    expect(busy.json).toEqual({ detail: { code: "GMAIL_RECEIPT_NOTICE_IN_PROGRESS", message: "One is already checking.", retryable: true } });
    const invalid = await call({ detail: { code: "GMAIL_RECEIPT_NOTICE_INVALID", message: "x" } }, 502);
    expect(invalid.json.detail).toMatchObject({ code: "GMAIL_RECEIPT_NOTICE_INVALID", retryable: false });
    const unsafe = await call({ detail: "provider body owner@example.test order=SECRET-ORDER" }, 502);
    expect(JSON.stringify(unsafe.json)).not.toContain("owner@example.test");
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("SECRET");
  });

  it("uses its own safe copy for recognized live receipt errors", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          detail: {
            code: "GMAIL_RECEIPT_NOT_FOUND",
            message: "private-message-id should never be relayed",
          },
        }),
        { status: 404, headers: { "Content-Type": "application/json" } },
      ),
    );
    const req = createRequest(
      "http://localhost:3000/api/kai/gmail/receipts/detail",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer firebase-id-token",
          "X-Hushh-Consent": "Bearer vault-owner-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          user_id: "owner-uid",
          source_id: "gmail_live_opaque.signature",
        }),
      },
    );

    const res = await kaiRoute.POST(req, {
      params: Promise.resolve({ path: ["gmail", "receipts", "detail"] }),
    });

    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    await expect(res.json()).resolves.toEqual({
      detail: {
        code: "GMAIL_RECEIPT_NOT_FOUND",
        message: "The selected receipt is not available.",
        retryable: false,
      },
    });
  });

  it("forwards Authorization header for JSON POST routes", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const req = createRequest("http://localhost:3000/api/kai/chat", {
      method: "POST",
      headers: {
        Authorization: "Bearer vault_owner_token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ user_id: "user_123", message: "hello" }),
    });

    const res = await kaiRoute.POST(req, {
      params: Promise.resolve({ path: ["chat"] }),
    });

    expect(res.status).toBe(200);

    const [url, options] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe("http://backend.test/api/kai/chat");

    const headers = options?.headers as Headers;
    expect(headers.get("Authorization")).toBe("Bearer vault_owner_token");
    expect(headers.get("Content-Type")).toBe("application/json");
  });

  it("lets Gmail OAuth completion finish within its server timeout after the popup closes", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ connected: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const controller = new AbortController();
    const req = createRequest("http://localhost:3000/api/kai/gmail/connect/complete", {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: "Bearer id-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ user_id: "user_123", code: "code", state: "state" }),
    });

    const res = await kaiRoute.POST(req, {
      params: Promise.resolve({ path: ["gmail", "connect", "complete"] }),
    });

    expect(res.status).toBe(200);
    const [, options] = fetchSpy.mock.calls[0] ?? [];
    expect(options?.signal).not.toBe(req.signal);
  });

  it("reports the Gmail completion deadline as a timeout, not a user cancellation", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new DOMException(
        "The operation was aborted due to timeout",
        "AbortError",
      ),
    );

    const req = createRequest("http://localhost:3000/api/kai/gmail/connect/complete", {
      method: "POST",
      headers: {
        Authorization: "Bearer id-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ user_id: "user_123", code: "code", state: "state" }),
    });

    const res = await kaiRoute.POST(req, {
      params: Promise.resolve({ path: ["gmail", "connect", "complete"] }),
    });

    expect(res.status).toBe(504);
    const payload = await res.json();
    expect(payload).toEqual({
      error: "Gmail temporarily unavailable",
      message: "Gmail is taking too long to respond right now. Please try again in a moment.",
    });
  });

  it("forwards Authorization for import multipart path without overriding multipart content-type", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const formData = new FormData();
    formData.set("user_id", "user_123");
    formData.set(
      "file",
      new Blob(["symbol,qty\nAAPL,1\n"], { type: "text/csv" }),
      "statement.csv"
    );

    const req = createRequest("http://localhost:3000/api/kai/portfolio/import", {
      method: "POST",
      headers: {
        Authorization: "Bearer vault_owner_token",
        "Content-Type": "multipart/form-data; boundary=testboundary",
      },
      body: "--testboundary--",
    });
    vi.spyOn(req, "formData").mockResolvedValue(formData);

    const res = await kaiRoute.POST(req, {
      params: Promise.resolve({ path: ["portfolio", "import"] }),
    });

    expect(res.status).toBe(200);

    const [url, options] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe("http://backend.test/api/kai/portfolio/import");

    const headers = options?.headers as Headers;
    expect(headers.get("Authorization")).toBe("Bearer vault_owner_token");
    expect(headers.get("Content-Type")).toBeNull();
    expect(options?.body).toBeInstanceOf(FormData);
  });

  it("forwards import statement stream multipart requests without losing SSE headers", async () => {
    const streamBody = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("event: stage\\ndata: {}\\n\\n"));
        controller.close();
      },
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(streamBody, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      })
    );

    const formData = new FormData();
    formData.set("user_id", "user_123");
    formData.set(
      "file",
      new Blob(["symbol,qty\nAAPL,1\n"], { type: "text/csv" }),
      "statement.csv"
    );

    const req = createRequest("http://localhost:3000/api/kai/portfolio/import/stream", {
      method: "POST",
      headers: {
        Accept: "text/event-stream",
        Authorization: "Bearer vault_owner_token",
        "Content-Type": "multipart/form-data; boundary=testboundary",
      },
      body: "--testboundary--",
    });
    vi.spyOn(req, "formData").mockResolvedValue(formData);

    const res = await kaiRoute.POST(req, {
      params: Promise.resolve({ path: ["portfolio", "import", "stream"] }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");

    const [url, options] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe("http://backend.test/api/kai/portfolio/import/stream");

    const headers = options?.headers as Headers;
    expect(headers.get("Authorization")).toBe("Bearer vault_owner_token");
    expect(headers.get("Accept")).toBe("text/event-stream");
    expect(headers.get("Content-Type")).toBeNull();
    expect(options?.body).toBeInstanceOf(FormData);
  });

  it("passes through SSE stream headers and forwards Authorization on stream path", async () => {
    const streamBody = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("event: ping\\ndata: {}\\n\\n"));
        controller.close();
      },
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(streamBody, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "X-Agent-Conversation-Id": "conversation-1",
          "X-Agent-Model": "gemini-3.5-flash",
        },
      })
    );

    const req = createRequest(
      "http://localhost:3000/api/kai/analyze/stream?ticker=AAPL&user_id=user_123",
      {
        method: "GET",
        headers: { Authorization: "Bearer vault_owner_token" },
      }
    );

    const res = await kaiRoute.GET(req, {
      params: Promise.resolve({ path: ["analyze", "stream"] }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    expect(res.headers.get("Cache-Control")).toBe("no-cache");
    expect(res.headers.get("Connection")).toBe("keep-alive");
    expect(res.headers.get("X-Agent-Conversation-Id")).toBe("conversation-1");
    expect(res.headers.get("X-Agent-Model")).toBe("gemini-3.5-flash");

    const [url, options] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe("http://backend.test/api/kai/analyze/stream?ticker=AAPL&user_id=user_123");
    const headers = options?.headers as Headers;
    expect(headers.get("Authorization")).toBe("Bearer vault_owner_token");
  });

  it("keeps SSE upstream failures opaque to clients", async () => {
    const upstreamError = new Error(
      "connect ECONNREFUSED backend.test token=vault_owner_token user_id=user_123"
    );
    vi.spyOn(globalThis, "fetch").mockRejectedValue(upstreamError);

    const req = createRequest(
      "http://localhost:3000/api/kai/analyze/stream?ticker=AAPL&user_id=user_123",
      {
        method: "GET",
        headers: {
          Accept: "text/event-stream",
          Authorization: "Bearer vault_owner_token",
        },
      }
    );

    const res = await kaiRoute.GET(req, {
      params: Promise.resolve({ path: ["analyze", "stream"] }),
    });

    expect(res.status).toBe(502);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expect(res.headers.get("Content-Type")).not.toContain("text/event-stream");

    const payload = await res.json();
    expect(payload).toEqual({
      error: "Upstream request failed",
      message: "The request could not be completed right now. Please try again.",
    });
    expect(JSON.stringify(payload)).not.toContain("vault_owner_token");
    expect(JSON.stringify(payload)).not.toContain("user_123");
    expect(JSON.stringify(payload)).not.toContain("ECONNREFUSED");
  });

  it("does not bypass missing auth in production-sensitive flows and preserves backend 401", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ detail: "Missing Authorization header" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      })
    );

    const req = createRequest("http://localhost:3000/api/kai/portfolio/import/stream", {
      method: "POST",
      body: JSON.stringify({ user_id: "user_123" }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await kaiRoute.POST(req, {
      params: Promise.resolve({ path: ["portfolio", "import", "stream"] }),
    });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ detail: "Missing Authorization header" });

    const [, options] = fetchSpy.mock.calls[0] ?? [];
    const headers = options?.headers as Headers;
    expect(headers.get("Authorization")).toBeNull();
  });

  it("forwards auth headers with no-store and sanitized errors for gmail/receipts/resolve", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ status: "resolved", item: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const okRes = await kaiRoute.POST(
      createRequest("http://localhost:3000/api/kai/gmail/receipts/resolve", {
        method: "POST",
        headers: {
          Authorization: "Bearer firebase-id-token",
          "X-Hushh-Consent": "Bearer vault-owner-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          user_id: "owner-uid",
          source_id: "gmail_live_opaque.sig",
          owner_category_vocabulary: ["Travel"],
          owner_merchant_overrides: [],
        }),
      }),
      { params: Promise.resolve({ path: ["gmail", "receipts", "resolve"] }) },
    );

    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
    expect(okRes.headers.get("Pragma")).toBe("no-cache");
    const [url, options] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe("http://backend.test/api/kai/gmail/receipts/resolve");
    expect(options?.cache).toBe("no-store");
    const headers = options?.headers as Headers;
    expect(headers.get("Authorization")).toBe("Bearer firebase-id-token");
    expect(headers.get("X-Hushh-Consent")).toBe("Bearer vault-owner-token");

    // Negative control: raw upstream error details never leak to client or logs.
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ detail: "SECRET_EMAIL_BODY owner@example.test amount=4200" }),
        { status: 502, headers: { "Content-Type": "application/json" } },
      ),
    );
    const errRes = await kaiRoute.POST(
      createRequest("http://localhost:3000/api/kai/gmail/receipts/resolve", {
        method: "POST",
        headers: {
          Authorization: "Bearer firebase-id-token",
          "X-Hushh-Consent": "Bearer vault-owner-token",
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      { params: Promise.resolve({ path: ["gmail", "receipts", "resolve"] }) },
    );
    expect(errRes.status).toBe(502);
    expect(errRes.headers.get("Cache-Control")).toContain("no-store");
    expect(await errRes.json()).toEqual({
      detail: {
        code: "GMAIL_RECEIPT_RESOLVE_UNAVAILABLE",
        message: "Receipt details couldn't be checked right now. Please try again.",
        retryable: true,
      },
    });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("SECRET_EMAIL_BODY");

    // Recognized GMAIL_RECEIPT_RESOLVE_BUSY is preserved as retryable with safe copy.
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ detail: { code: "GMAIL_RECEIPT_RESOLVE_BUSY", message: "internal detail" } }),
        { status: 503, headers: { "Content-Type": "application/json" } },
      ),
    );
    const busyRes = await kaiRoute.POST(
      createRequest("http://localhost:3000/api/kai/gmail/receipts/resolve", {
        method: "POST",
        headers: {
          Authorization: "Bearer firebase-id-token",
          "X-Hushh-Consent": "Bearer vault-owner-token",
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      { params: Promise.resolve({ path: ["gmail", "receipts", "resolve"] }) },
    );
    expect(busyRes.status).toBe(503);
    expect(await busyRes.json()).toEqual({
      detail: {
        code: "GMAIL_RECEIPT_RESOLVE_BUSY",
        message: "Deep receipt resolution is busy. Please try again shortly.",
        retryable: true,
      },
    });
  });

});
