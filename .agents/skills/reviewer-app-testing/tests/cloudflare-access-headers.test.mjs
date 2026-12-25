import assert from "node:assert/strict";
import test from "node:test";

import {
  installCloudflareAccessHeaders,
  resolveCloudflareAccessHeaders,
} from "../scripts/cloudflare-access-headers.mjs";

function createFakeContext() {
  const registered = [];
  const listeners = new Map();
  return {
    registered,
    emit(event, payload) {
      for (const listener of listeners.get(event) || []) {
        listener(payload);
      }
    },
    on(event, listener) {
      const list = listeners.get(event) || [];
      list.push(listener);
      listeners.set(event, list);
    },
    async route(predicate, handler) {
      registered.push({ predicate, handler });
    },
  };
}

test("resolveCloudflareAccessHeaders returns empty object when unset or placeholders", () => {
  assert.deepEqual(resolveCloudflareAccessHeaders({}), {});
  assert.deepEqual(
    resolveCloudflareAccessHeaders({
      CF_ACCESS_CLIENT_ID: "replace_with_id",
      CF_ACCESS_CLIENT_SECRET: "placeholder",
    }),
    {},
  );
});

test("resolveCloudflareAccessHeaders fails closed on half-configured credentials", () => {
  assert.throws(
    () => resolveCloudflareAccessHeaders({ CF_ACCESS_CLIENT_ID: "id-only.access" }),
    /both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET/,
  );
  assert.throws(
    () => resolveCloudflareAccessHeaders({ CF_ACCESS_CLIENT_SECRET: "secret-only" }),
    /both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET/,
  );
});

test("resolveCloudflareAccessHeaders returns canonical headers when both values are set", () => {
  assert.deepEqual(
    resolveCloudflareAccessHeaders({
      CF_ACCESS_CLIENT_ID: "  cid-123.access  ",
      CF_ACCESS_CLIENT_SECRET: "  csec-456  ",
    }),
    {
      "CF-Access-Client-Id": "cid-123.access",
      "CF-Access-Client-Secret": "csec-456",
    },
  );
});

test("installCloudflareAccessHeaders scopes header injection strictly to appOrigin", async () => {
  const fakeContext = createFakeContext();

  const noop = await installCloudflareAccessHeaders(fakeContext, "https://uat.one.hussh.ai", {});
  assert.equal(noop, false);
  assert.equal(fakeContext.registered.length, 0);

  const installed = await installCloudflareAccessHeaders(
    fakeContext,
    "https://uat.one.hussh.ai/login",
    {
      "CF-Access-Client-Id": "cid-123.access",
      "CF-Access-Client-Secret": "csec-456",
    },
  );
  assert.equal(installed, true);
  assert.equal(fakeContext.registered.length, 1);

  const [{ predicate, handler }] = fakeContext.registered;
  assert.equal(predicate(new URL("https://uat.one.hussh.ai/api/consent/active")), true);
  assert.equal(predicate(new URL("https://api.uat.hushh.ai/health")), false);
  assert.equal(predicate(new URL("https://www.google-analytics.com/g/collect")), false);

  let fallbackOptions = null;
  await handler({
    request: () => ({
      headers: () => ({
        authorization: "Bearer firebase-jwt",
        accept: "application/json",
      }),
    }),
    async fallback(options) {
      fallbackOptions = options;
    },
  });

  assert.deepEqual(fallbackOptions, {
    headers: {
      authorization: "Bearer firebase-jwt",
      accept: "application/json",
      "CF-Access-Client-Id": "cid-123.access",
      "CF-Access-Client-Secret": "csec-456",
    },
  });
});

test("installCloudflareAccessHeaders fails the run on cross-origin redirect and allows same-origin redirect", async () => {
  const fakeContext = createFakeContext();
  const errors = [];
  const originalError = console.error;
  const originalExitCode = process.exitCode;
  process.exitCode = undefined;
  console.error = (...args) => errors.push(args.join(" "));

  try {
    await installCloudflareAccessHeaders(fakeContext, "https://uat.one.hussh.ai", {
      "CF-Access-Client-Id": "cid-123.access",
      "CF-Access-Client-Secret": "csec-456",
    });

    // Same-origin redirect inside the app must not fail the run.
    fakeContext.emit("request", {
      url: () => "https://uat.one.hussh.ai/one",
      redirectedFrom: () => ({ url: () => "https://uat.one.hussh.ai/login" }),
    });
    assert.equal(process.exitCode, undefined);
    assert.deepEqual(errors, []);

    // Redirect originating from another site must not fail the run.
    fakeContext.emit("request", {
      url: () => "https://accounts.google.com/o/oauth2/v2/auth",
      redirectedFrom: () => ({ url: () => "https://id.hussh.ai/start" }),
    });
    assert.equal(process.exitCode, undefined);
    assert.deepEqual(errors, []);

    // Cross-origin redirect from appOrigin carries the token in Chromium and must fail the run.
    fakeContext.emit("request", {
      url: () => "https://other.example/landing",
      redirectedFrom: () => ({ url: () => "https://uat.one.hussh.ai/login" }),
    });
    assert.equal(process.exitCode, 1);
    assert.equal(errors.length, 1);
    assert.match(
      errors[0],
      /redirected to https:\/\/other\.example with the Cloudflare Access token\. Replace the token\./,
    );
  } finally {
    console.error = originalError;
    process.exitCode = originalExitCode;
  }
});
