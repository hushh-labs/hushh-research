// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

export const secret = () => crypto.randomBytes(32).toString("base64url");

export function sameText(a: string, b: string) {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function respond(
  response: http.ServerResponse,
  status: number,
  headers: http.OutgoingHttpHeaders = {},
  body = "",
) {
  response.writeHead(status, {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    connection: "close",
    ...headers,
  });
  response.end(body);
}

/** What the person sees in the browser. It also takes the code out of the tab's address. */
export function respondWithPage(
  response: http.ServerResponse,
  status: number,
  title: string,
  text: string,
) {
  const html = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>${title}</title>
<style>
  :root { color-scheme: light dark }
  body { font: 17px/1.5 system-ui; display: grid; place-content: center; min-height: 90vh; margin: 0; padding: 24px; text-align: center }
  h1 { font-size: 24px; margin: 0 0 8px }
  p { margin: 0 }
</style>
<h1>${title}</h1>
<p>${text}</p>
<script>history.replaceState(null, "", "/")</script>
</html>`;
  respond(response, status, { "content-type": "text/html; charset=utf-8" }, html);
}

export interface Loopback {
  port: number;
  close(): void;
}

/**
 * Listens on this computer only, for answers from the system browser. Not an app link, because any
 * installed program can claim a link name and read what it carries.
 */
export async function listenOnLoopback(
  handle: (url: URL, response: http.ServerResponse) => void,
): Promise<Loopback> {
  const server = http.createServer((request, response) => {
    const host = `127.0.0.1:${request.socket.localPort}`;
    // The host check stops a website from getting here through a rebound name.
    if (request.method !== "GET" || request.headers.host !== host) return respond(response, 403);
    try {
      handle(new URL(request.url ?? "/", `http://${host}`), response);
    } catch {
      if (!response.headersSent) respond(response, 400);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return { port: (server.address() as AddressInfo).port, close: () => server.close() };
}
