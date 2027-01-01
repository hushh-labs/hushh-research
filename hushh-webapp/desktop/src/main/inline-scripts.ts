// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";

const INLINE_SCRIPT = /<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gi;
const QUEUED_SCRIPT = /^\(self\.__next_s=self\.__next_s\|\|\[\]\)\.push\((\[0,.*\])\)$/s;

const sha256 = (script: string) =>
  `'sha256-${createHash("sha256").update(script).digest("base64")}'`;

/**
 * Next.js writes inline scripts into every page, and some of those add one more when they run
 * (next/script's beforeInteractive). The policy names each one, so no other can run.
 */
export function inlineScriptHashes(html: string) {
  const written = [...html.matchAll(INLINE_SCRIPT)].map(([, script]) => script);
  const added = written.flatMap((script) => {
    const queued = QUEUED_SCRIPT.exec(script);
    const child: unknown = queued && JSON.parse(queued[1])[1]?.children;
    return typeof child === "string" ? [child] : [];
  });
  return [...new Set([...written, ...added].map(sha256))];
}
