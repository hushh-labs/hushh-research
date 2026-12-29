import { getAuthSessionGeneration } from "@/lib/auth/session-owner";
import type { PersonalAgentStatus } from "@/lib/services/personal-agent-status";
import { withDeadline } from "@/lib/utils/with-deadline";

// Covers the reply body too, on native bridges that ignore abort. A normal read takes under a second.
const STATUS_BUDGET_MS = 10_000;

type OwnerFetch = (path: string, options: RequestInit) => Promise<Response>;

const statusInFlightGlobal = new Map<string, Promise<PersonalAgentStatus>>();

async function readOwnerHosting(
  token: string | undefined,
  fetchOwner: OwnerFetch,
  path: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const response = await fetchOwner(path, {
    method: "GET",
    cache: "no-store",
    signal,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!response.ok)
    throw new Error(`AGENT_STATUS_UNAVAILABLE:${response.status}`);
  return response.json();
}

export async function readPersonalAgentStatus(
  token: string | undefined,
  fetchOwner: OwnerFetch,
  options?: { signal?: AbortSignal },
): Promise<PersonalAgentStatus> {
  if (options?.signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  const key = `${getAuthSessionGeneration() ?? "ssr"}:${token ?? "__anonymous__"}`;
  let pending = statusInFlightGlobal.get(key);
  if (!pending) {
    const controller = new AbortController();
    pending = withDeadline(
      readOwnerHosting(
        token,
        fetchOwner,
        "/api/one/personal-agent/status",
        controller.signal,
      ) as Promise<PersonalAgentStatus>,
      Date.now() + STATUS_BUDGET_MS,
    ).finally(() => {
      controller.abort();
      if (statusInFlightGlobal.get(key) === pending) {
        statusInFlightGlobal.delete(key);
      }
    });
    statusInFlightGlobal.set(key, pending);
  }
  if (!options?.signal) {
    return pending;
  }
  const signal = options.signal;
  return new Promise<PersonalAgentStatus>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    pending!
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export async function readCloudRemovalAvailability(
  token: string | undefined,
  fetchOwner: OwnerFetch,
  options?: { signal?: AbortSignal },
) {
  const data = (await readOwnerHosting(
    token,
    fetchOwner,
    "/api/one/personal-agent/removal",
    options?.signal,
  )) as Record<string, unknown> | null;
  if (
    typeof data?.available !== "boolean" ||
    (data.provider !== null &&
      data.provider !== "gcp" &&
      data.provider !== "azure") ||
    (data.available && !data.provider)
  )
    throw new Error("CLOUD_REMOVAL_UNAVAILABLE");
  return data as { available: boolean; provider: "gcp" | "azure" | null };
}

export type HostingInspection = {
  status:
    | "connected"
    | "starting"
    | "absent"
    | "unverified"
    | "ownership_unverified"
    | "cleanup_pending";
  previousHomes: number;
  needsPreviousReview: boolean;
};
export async function readHostingInspection(
  token: string | undefined,
  fetchOwner: OwnerFetch,
): Promise<HostingInspection> {
  const data = (await readOwnerHosting(
    token,
    fetchOwner,
    "/api/one/personal-agent/hosting/inspection",
  )) as Record<string, unknown> | null;
  const states = [
    "connected",
    "starting",
    "absent",
    "unverified",
    "ownership_unverified",
    "cleanup_pending",
  ];
  if (
    !data ||
    !states.includes(String(data.status)) ||
    !Number.isInteger(data.previousHomes) ||
    Number(data.previousHomes) < 0 ||
    Number(data.previousHomes) > 32 ||
    typeof data.needsPreviousReview !== "boolean"
  )
    throw new Error("HOSTING_INSPECTION_UNAVAILABLE");
  return data as HostingInspection;
}
