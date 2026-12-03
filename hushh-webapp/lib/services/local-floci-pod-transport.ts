"use client";

/**
 * Transport helpers for optional localhost Floci slim-pod development loops.
 * Lives in `lib/services/` so all browser HTTP transport stays inside the
 * canonical service boundary rather than leaking direct `fetch()` into client
 * feature modules.
 */

export async function fetchLocalFlociPodReadiness(
  podBaseUrl: string,
  signal?: AbortSignal,
): Promise<Response> {
  return fetch(`${podBaseUrl}/api/one/pod/live/readiness`, {
    method: "GET",
    headers: {
      Accept: "application/json",
    },
    signal,
  });
}

export async function mintLocalFlociPodSession(
  podBaseUrl: string,
  userId?: string | null,
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (userId) {
    headers["X-Hussh-Local-Uid"] = userId;
  }
  return fetch(`${podBaseUrl}/api/one/pod/live/session`, {
    method: "POST",
    headers,
    body: JSON.stringify({}),
  });
}
