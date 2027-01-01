// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { load } from "./load.mjs";

const { Identity } = await load("notifications/identity.ts");
const { Inbox } = await load("notifications/inbox.ts");

const box = (available = true) => ({
  available: () => available,
  seal: (text) => Buffer.from(text).reverse(),
  open: (sealed) => Buffer.from(sealed).reverse().toString(),
});

/** Seals a chat preview the way One's server does. */
function sealed({ keyId, publicKey }, preview, context) {
  const pair = createECDH("prime256v1");
  pair.generateKeys();
  const secret = pair.computeSecret(Buffer.from(publicKey, "base64url"));
  const key = Buffer.from(hkdfSync("sha256", secret, "", `hussh-chat-preview-v1:${keyId}`, 32));
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`${keyId}:${context}`));
  const body = Buffer.concat([cipher.update(JSON.stringify(preview)), cipher.final(), cipher.getAuthTag()]);
  const parts = [pair.getPublicKey(), iv, body].map((part) => part.toString("base64url"));
  return { chat_preview: JSON.stringify([keyId, ...parts]), preview_context: context };
}

test("a computer keeps one identity per person, and only where it can be encrypted", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "one-notifications-"));
  t.after(() => rm(folder, { recursive: true }));
  const file = path.join(folder, "notifications");

  const first = new Identity(file, box());
  const registered = first.prepare("ada", "device");
  assert.match(registered.token, /^desktop:[\w-]{43}$/);
  assert.ok(!registered.token.includes(first.current.credential));
  assert.deepEqual(first.prepare("ada", "device"), registered);
  first.setStarted(true);

  const restarted = new Identity(file, box());
  assert.equal(restarted.load().started, true);
  assert.ok(restarted.belongsTo("ada") && !restarted.belongsTo("bob"));
  assert.notEqual(restarted.prepare("bob", "device").token, registered.token);

  const open = path.join(folder, "open");
  new Identity(open, box(false)).prepare("ada", "device");
  await assert.rejects(readFile(open));
});

test("only this computer can open a chat preview", () => {
  const [mine, other] = [new Identity("/dev/null/a", box(false)), new Identity("/dev/null/b", box(false))];
  const data = sealed(mine.prepare("ada", "one"), { text: "Lunch?", sender: "Bob" }, "chat-1");
  other.prepare("ada", "two");
  assert.deepEqual(mine.openPreview(data), { text: "Lunch?", sender: "Bob" });
  assert.equal(other.openPreview(data), null);
  assert.equal(mine.openPreview({ ...data, preview_context: "chat-2" }), null);
});

/** An inbox on a server that gives out `items` until they are confirmed. */
function open(items, { status = 200, signal } = {}) {
  const heard = { shown: [], reads: [], refused: 0 };
  let more = [];
  const request = async (address, { body, headers }) => {
    if (address === signal) {
      return new Response(
        new ReadableStream({
          start: (stream) => (heard.signal = (text) => stream.enqueue(new TextEncoder().encode(text))),
        }),
      );
    }
    const { received } = JSON.parse(body);
    heard.reads.push({ received, credential: headers.authorization });
    items = [...items, ...more].filter(({ id }) => !received.includes(id));
    more = [];
    return Response.json({ items, signal }, { status });
  };
  const inbox = new Inbox({
    address: "https://one.example/inbox",
    request,
    allowsSignal: () => true,
    onItems: async (fresh) => void heard.shown.push(...fresh.map(({ id }) => id)),
    onRefused: () => heard.refused++,
  });
  return { inbox, heard, arrive: (item) => more.push(item) };
}
const until = async (done) => {
  for (let tries = 0; !done() && tries < 200; tries++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(done());
};

test("each notification is shown once and confirmed, and a signal brings the next one", async (t) => {
  const { inbox, heard, arrive } = open([{ id: 1, data: {} }], { signal: "https://signal.example/" });
  t.after(() => inbox.stop());
  inbox.start("secret");
  await until(() => heard.reads.length === 2 && heard.signal);
  assert.deepEqual(heard.reads.map(({ received }) => received), [[], [1]]);
  assert.equal(heard.reads[0].credential, "Desktop secret");

  arrive({ id: 2, data: {} });
  heard.signal("event: put\ndata: 1\n\n");
  await until(() => heard.shown.length === 2);
  assert.deepEqual(heard.shown, [1, 2]);
});

test("the inbox stops once One no longer knows this computer", async () => {
  const { inbox, heard } = open([], { status: 401 });
  inbox.start("secret");
  await until(() => heard.refused === 1);
  assert.equal(heard.reads.length, 1);
});
