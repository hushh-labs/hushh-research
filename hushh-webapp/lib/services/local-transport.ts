// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import {
  getLocalPrincipal,
  isLocalWorkspaceActive,
  setLocalWorkspaceActive,
} from "@/lib/desktop/local-principal";

export { isLocalWorkspaceActive, setLocalWorkspaceActive };

type LocalHandler = (path: string, options: RequestInit) => Promise<Response> | Response;

const routes: { method: string; path: RegExp; handler: LocalHandler }[] = [];

/** Answers a request on this computer while One is used without an account or inside an active local workspace. */
export function registerLocalRoute(method: string, path: RegExp, handler: LocalHandler): () => void {
  const route = { method, path, handler };
  routes.push(route);
  return () => void routes.splice(routes.indexOf(route), 1);
}

/**
 * True when requests must stay on this computer:
 * - signed out on desktop while the profile is known local, loading, or unreadable
 * - signed in on desktop after explicitly entering the local workspace
 */
export function isLocalSession(signedIn: boolean): boolean {
  if (getLocalPrincipal().status === "none") return false;
  return !signedIn || isLocalWorkspaceActive();
}

/** A request without a local answer is refused. It is never sent to the cloud instead. */
export async function answerLocally(path: string, options: RequestInit): Promise<Response> {
  const method = (options.method || "GET").toUpperCase();
  const pathname = path.split("?", 1)[0] ?? "";
  const route = routes.find((entry) => entry.method === method && entry.path.test(pathname));
  if (route) return route.handler(path, options);
  return Response.json({ code: "not_available_locally" }, { status: 501 });
}
