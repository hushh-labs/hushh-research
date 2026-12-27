import { createHash } from "node:crypto";

/** Explicit private-owner rehearsal ports; callers verify the signed endpoint and owner. */
export function requireBoundedConnectorAdmission({ admitMutation, admitOwnerPodConnectorOperation }) {
  if (admitOwnerPodConnectorOperation && typeof admitMutation !== "function")
    throw new Error("Private connector rehearsal requires bounded mutation admission.");
}

export async function admitPrivateReviewerRequest(request, {
  appOrigin, allowMemoryPreparation, admitOwnerPodMemoryPreparation, currentReviewerPage, reviewerUid,
  admitOwnerPodConnectorOperation,
}) {
  const target = new URL(request.url());
  if (request.method().toUpperCase() !== "POST" || target.protocol !== "https:" ||
      target.origin === appOrigin || target.username || target.password ||
      target.search || target.hash) return false;
  const read = /^(?:\/u\/[^/]+)?\/api\/one\/pod\/read-only\/(.+)$/.exec(target.pathname);
  if (read) {
    if (!GOOGLE_QUERIES.has(read[1]) || target.port || !currentReviewerPage || !reviewerUid ||
        !appOrigin?.startsWith("https://") || request.url() !== target.origin + target.pathname)
      return false;
    try {
      const frame = request.frame();
      const current = () => frame === currentReviewerPage()?.mainFrame() && new URL(frame.url()).origin === appOrigin;
      if (!current() || request.isNavigationRequest() || request.redirectedFrom() ||
          !["fetch", "xhr"].includes(request.resourceType())) return false;
      const headers = await request.allHeaders();
      const body = request.postData();
      if (!headers.authorization?.startsWith("Bearer pst1.") ||
          headers["content-type"] !== "application/json" || !body || !current()) return false;
      // Match a single in-flight app request. No bearer or payload in evaluation
      // arguments, diagnostics, URL parameters or persistent state.
      const digest = createHash("sha256").update(JSON.stringify([
        reviewerUid, request.url(), headers.authorization, body,
      ])).digest("hex");
      const matched = await frame.evaluate(value =>
        window.__HUSHH_NATIVE_TEST__?.consumeReviewerGoogleRead?.(value) === true, digest);
      return matched === true && current();
    } catch { return false; }
  }
  let admission;
  if (allowMemoryPreparation && admitOwnerPodMemoryPreparation &&
      target.pathname === "/api/one/pod/memory/proposals") {
    admission = admitOwnerPodMemoryPreparation;
  } else if (process.env.REVIEWER_ALLOW_SHARED_MUTATIONS === "true" &&
      admitOwnerPodConnectorOperation && !target.port &&
      /^\/api\/one\/pod\/agent-chat\/connectors\/custom_[a-f0-9]{32}\/mcp\/(?:catalog|verify|oauth\/(?:begin|complete|cancel))$/.test(target.pathname)) {
    admission = admitOwnerPodConnectorOperation;
  }
  if (!admission || request.isNavigationRequest()) return false;
  try { return await admission(request) === true; }
  catch { return false; }
}

// Only the separate read-only namespace can use proof. Ordinary reads can record a
// rotated login or a reauthentication requirement (pod_connector_tokens).
const GOOGLE_QUERIES = new Set([
  "calendar/events",
  "calendar/schedule/today",
  "calendar/schedule/availability",
  "gmail/followups/account",
  "gmail/followups/inbox",
]);

export function describeBlockedRequest(method, pathname) {
  const pod = /^(\/u\/[^/]+)?\/api\/one\/pod\/(.*)$/.exec(pathname);
  if (pod) {
    const prefix = pod[1] ? "/u/[owner]" : "";
    const operation = pod[2];
    const path = `${method} ${prefix}/api/one/pod/`;
    if (method === "POST" && GOOGLE_QUERIES.has(operation))
      return path + operation + " (Google query may persist login changes)";
    if (method === "POST" && operation === "gmail/followups/brief")
      return path + operation + " (full scan can save findings)";
    if (operation === "agent-chat/migration/import" || operation === "wake") return path + operation;
    return path + "[unclassified]";
  }
  if (/^\/api\/account\/trusted-devices\/[^/]+\/puppy-activation$/.test(pathname))
    return `${method} /api/account/trusted-devices/[device]/puppy-activation`;
  return `${method} ${pathname || "(unknown path)"}`;
}
