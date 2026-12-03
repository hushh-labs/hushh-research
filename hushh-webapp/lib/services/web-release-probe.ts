// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

const RELEASE_HEADER_NAME = "x-hushh-web-release";
const SHA_RE = /^[a-f0-9]{40}$/;

/**
 * Performs a lightweight same-origin `HEAD /` probe to read the currently
 * serving web deploy SHA without downloading any document payload.
 */
export async function probeLiveWebRelease(): Promise<string | null> {
  try {
    const response = await fetch("/", {
      method: "HEAD",
      cache: "no-store",
      credentials: "same-origin",
    });
    const live = response.headers.get(RELEASE_HEADER_NAME)?.trim();
    return live && SHA_RE.test(live) ? live : null;
  } catch {
    return null;
  }
}
