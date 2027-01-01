// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** What leaves the computer for a web search, and when. The services are stand-ins. */

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { load } from "./load.mjs";

const KEY = "tvly-a-key-for-tests";
let folder;
let vault;
let tools;
let search;

before(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "one-search-"));
  const { LocalVault } = await load("vault/vault.ts");
  tools = await load("agent/tools.ts");
  search = await load("agent/web-search.ts");
  vault = new LocalVault(path.join(folder, "one.db"));
  await vault.create("correct horse battery");
});
after(() => {
  vault.close();
  return rm(folder, { recursive: true, force: true });
});

const choose = async (...choice) => vault.opened.write([await search.choose(vault.opened, ...choice)]);

/** Answers every request the same way, and keeps what it was asked. */
function service(status, answer) {
  const asked = [];
  const request = async (url, init) => {
    asked.push({ url: String(url), ...init });
    return new Response(JSON.stringify(answer), { status });
  };
  const ask = async (query) =>
    tools.runTool("web_search", JSON.stringify({ query }), vault.opened, { request });
  return { asked, ask };
}

test("nothing is searched until the person turns it on, or after they turn it off", async () => {
  const { asked, ask } = service(200, {});
  assert.equal((await ask("weather")).result.code, "WEB_SEARCH_OFF");
  await choose("wikipedia");
  await choose(null);
  assert.equal((await ask("weather")).result.code, "WEB_SEARCH_OFF");
  assert.equal(asked.length, 0);
});

test("Wikipedia gets the words and nothing else, and the best page comes first", async () => {
  await choose("wikipedia");
  const page = (index, title) => ({ index, title, fullurl: `https://en.wikipedia.org/wiki/${title}`, extract: `About\n${title}` });
  const { asked, ask } = service(200, { query: { pages: [page(2, "Second"), page(1, "First")] } });
  const outcome = await ask("  tallest   tower ");
  assert.equal(new URL(asked[0].url).searchParams.get("gsrsearch"), "tallest tower");
  assert.equal(asked[0].credentials, "omit");
  assert.equal(asked[0].headers, undefined);
  assert.deepEqual(outcome.result.results[0], {
    title: "First", url: "https://en.wikipedia.org/wiki/First", text: "About First",
  });
  assert.deepEqual(outcome.search.results.map(({ title }) => title), ["First", "Second"]);
  assert.equal(outcome.search.query, "tallest tower");
});

test("a service with a key needs it, and the key stays in the vault", async () => {
  await assert.rejects(choose("tavily"), /KEY_MISSING/);
  await assert.rejects(choose("tavily", "two words"), /KEY_INVALID/);
  await choose("tavily", ` ${KEY} `);
  assert.deepEqual(await search.readChoice(vault.opened), { service: "tavily", withKey: ["tavily"] });
  for (const file of ["one.db", "one.db-wal"])
    assert.ok(!(await readFile(path.join(folder, file))).includes(KEY));

  const { asked, ask } = service(200, {
    results: [
      { title: "News", url: "https://example.com/a", content: "Today" },
      { title: "Bad link", url: "javascript:alert(1)", content: "x" },
    ],
  });
  const { result } = await ask("news");
  assert.equal(asked[0].headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(result.results.map(({ title }) => title), ["News"]);
  assert.ok(!JSON.stringify(result).includes(KEY));
});

test("Brave reads its longer texts too", async () => {
  await choose("brave", "brave-key");
  const { asked, ask } = service(200, {
    web: { results: [{ title: "T", url: "https://example.com", description: "Short.", extra_snippets: ["More."] }] },
  });
  assert.equal((await ask("x")).result.results[0].text, "Short. More.");
  assert.equal(asked[0].headers["x-subscription-token"], "brave-key");
});

test("each problem has its own words for the model", async () => {
  for (const [status, code] of [[401, "KEY_REFUSED"], [422, "KEY_REFUSED"], [429, "LIMIT_REACHED"], [432, "LIMIT_REACHED"], [500, "FAILED"]])
    assert.equal((await service(status, {}).ask("x")).result.code, `WEB_SEARCH_${code}`);
  const offline = await tools.runTool("web_search", '{"query":"x"}', vault.opened, {
    request: async () => { throw new TypeError("no network"); },
  });
  assert.equal(offline.result.code, "WEB_SEARCH_OFFLINE");
  assert.match(offline.result.message, /name no source\. If you know the answer, give it/);
});

test("a card number is never searched for", async () => {
  const { asked, ask } = service(200, {});
  assert.equal((await ask("4111 1111 1111 1111")).result.code, "SECRET_REFUSED");
  assert.equal(asked.length, 0);
});
