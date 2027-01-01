// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/**
 * The One website this build signs in to and sends requests to. It must belong to the same
 * environment as the pages, so it comes from the same NEXT_PUBLIC_APP_URL.
 */
export function oneSite(address = process.env.NEXT_PUBLIC_APP_URL || "https://dev.one.hussh.ai") {
  const { protocol, hostname, origin } = new URL(address);
  if (protocol !== "https:" && !(protocol === "http:" && ["localhost", "127.0.0.1"].includes(hostname)))
    throw new Error("NEXT_PUBLIC_APP_URL must be an https address.");
  return origin;
}
