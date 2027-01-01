// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { net, protocol } from "electron";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { inlineScriptHashes } from "./inline-scripts";
import { pageFile } from "./page-files";
import {
  buildDesktopCsp,
  DEFAULT_LOCAL_APP_ORIGIN,
  isAllowedWindowNavigation,
} from "./security-policy.mjs";

const SCHEME = new URL(DEFAULT_LOCAL_APP_ORIGIN).protocol.slice(0, -1);

/** Must run before the app is ready. */
export function registerPageScheme() {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        codeCache: true,
      },
    },
  ]);
}

/** Serves One's static export from `root`. Its /api requests go to `answerApi`. */
export function servePages(root: string, answerApi: (request: Request) => Promise<Response>) {
  protocol.handle(SCHEME, async (request) => {
    const isOne = isAllowedWindowNavigation(request.url);
    if (isOne && new URL(request.url).pathname.startsWith("/api/")) return answerApi(request);
    const file = isOne && pageFile(root, request.url);
    if (!file) return new Response(null, { status: 404 });
    if (file.endsWith(".html")) return page(root, file);
    return net
      .fetch(pathToFileURL(file).href, { headers: request.headers })
      .catch(() => new Response(null, { status: 404 }));
  });
}

async function page(root: string, file: string) {
  const found = await readFile(file, "utf8").catch(() => null);
  const html = found ?? (await readFile(path.join(root, "404.html"), "utf8"));
  return new Response(html, {
    status: found === null ? 404 : 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": buildDesktopCsp({ scriptHashes: inlineScriptHashes(html) }),
      "x-content-type-options": "nosniff",
    },
  });
}
