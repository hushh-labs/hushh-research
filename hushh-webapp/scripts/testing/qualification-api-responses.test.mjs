import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { observeQualificationApiResponses } from "./qualification-api-responses.mjs";
import { verifyReviewerRoute } from "./reviewer-route-outcomes.mjs";

const origin = "https://app.example";
function response({
  url = origin + "/api/consent/pending?userId=private",
  type = "application/json; charset=utf-8",
  status = 200,
  method = "GET",
  body = async () => Buffer.from('{"pending":[],"degraded":true,"reason":"private"}'),
} = {}) {
  return {
    url: () => url,
    status: () => status,
    headers: () => ({ "content-type": type }),
    request: () => ({ method: () => method }),
    body,
  };
}

test("the signed-in route waits for delayed degraded consent JSON before reporting a pass", async () => {
  const page = new EventEmitter();
  const observer = observeQualificationApiResponses(page, origin, 1000);
  const { promise, resolve } = Promise.withResolvers();
  const result = verifyReviewerRoute({}, async () => {
    page.emit("response", response({ body: () => promise }));
    await observer.assertHealthy();
  });
  await new Promise((done) => setImmediate(done));
  resolve(await response().body());
  await assert.rejects(result, { message: "HTTP 200 /api/consent/pending degraded upstream read" });
  observer.dispose();
  assert.equal(page.listenerCount("response"), 0);
});

test("empty successful reads and non-boolean or nested flags stay healthy", async () => {
  const page = new EventEmitter();
  const observer = observeQualificationApiResponses(page, origin, 1000);
  for (const value of [{ pending: [] }, { degraded: false }, { degraded: "true" }, { child: { degraded: true } }]) {
    page.emit("response", response({ body: async () => Buffer.from(JSON.stringify(value)) }));
  }
  await observer.assertHealthy();
  observer.dispose();
});

test("vendor JSON is inspected without exposing dynamic paths or payloads", async () => {
  const page = new EventEmitter();
  const observer = observeQualificationApiResponses(page, origin, 1000);
  page.emit("response", response({ url: origin + "/api/people/private", type: "Application/Problem+JSON" }));
  await assert.rejects(observer.assertHealthy(), { message: "HTTP 200 /api/* degraded upstream read" });
  observer.dispose();
});

test("streams, third parties, non-API, bodyless methods and HTTP errors are never read", async () => {
  const page = new EventEmitter();
  const observer = observeQualificationApiResponses(page, origin, 1000);
  let reads = 0;
  for (const options of [
    { type: "text/event-stream" }, { type: "application/x-ndjson" }, { type: "text/html" },
    { url: "https://other.example/api/consent/pending" }, { url: origin + "/asset.json" },
    { method: "HEAD" }, { method: "OPTIONS" }, { status: 504 },
  ]) {
    page.emit("response", response({ ...options, body: async () => { reads++; } }));
  }
  await observer.assertHealthy();
  assert.equal(reads, 0);
  observer.dispose();
});

test("unreadable JSON is unverified without leaking parse details or asserting degradation", async () => {
  const page = new EventEmitter();
  const observer = observeQualificationApiResponses(page, origin, 1000);
  page.emit("response", response({ body: async () => Buffer.from("private") }));
  await assert.rejects(observer.assertHealthy(), { message: "HTTP 200 /api/consent/pending JSON health unverified" });
  observer.dispose();
});

test("a stalled JSON read cannot hang qualification or silently pass", async () => {
  const page = new EventEmitter();
  const observer = observeQualificationApiResponses(page, origin, 10);
  page.emit("response", response({ body: () => new Promise(() => {}) }));
  await assert.rejects(observer.assertHealthy(), /inspection timed out/);
  observer.dispose();
});
