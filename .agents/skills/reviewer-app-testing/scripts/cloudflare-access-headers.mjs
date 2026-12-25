const PLACEHOLDER_PATTERN = /replace_with_|placeholder|your_[a-z0-9_]+_here/i;

function configuredValue(value) {
  const trimmed = String(value || "").trim();
  return !trimmed || PLACEHOLDER_PATTERN.test(trimmed) ? "" : trimmed;
}

/**
 * Resolve optional Cloudflare Zero Trust Access service-token headers.
 *
 * Returns an empty object when neither variable is configured so local and
 * un-gated environments stay a no-op. Fails closed if only half of the pair is
 * set so misconfiguration is never silently ignored.
 */
export function resolveCloudflareAccessHeaders(env = process.env) {
  const clientId = configuredValue(env?.CF_ACCESS_CLIENT_ID);
  const clientSecret = configuredValue(env?.CF_ACCESS_CLIENT_SECRET);
  if (!clientId && !clientSecret) {
    return {};
  }
  if (!clientId || !clientSecret) {
    throw new Error(
      "Cloudflare Access service-token configuration requires both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET.",
    );
  }
  return {
    "CF-Access-Client-Id": clientId,
    "CF-Access-Client-Secret": clientSecret,
  };
}

/**
 * Add the Cloudflare Access service-token headers to requests to `appOrigin`.
 *
 * Playwright repeats these headers on every redirect of such a request, and a
 * redirect cannot be routed again. If the app ever redirects to another site,
 * that site receives the token, so the run fails and says to replace it.
 *
 * Register this AFTER other context.route() handlers (such as the read-only
 * mutation guard): Playwright evaluates routes LIFO, so calling route.fallback
 * merges the Access headers and hands the request down to earlier handlers.
 */
export async function installCloudflareAccessHeaders(
  context,
  appOrigin,
  headers = resolveCloudflareAccessHeaders(),
) {
  if (!headers || Object.keys(headers).length === 0) {
    return false;
  }
  const targetOrigin = new URL(appOrigin).origin;
  context.on("request", (request) => {
    const before = request.redirectedFrom();
    if (!before) return;
    let beforeOrigin;
    let origin;
    try {
      beforeOrigin = new URL(before.url()).origin;
      origin = new URL(request.url()).origin;
    } catch {
      return;
    }
    if (beforeOrigin !== targetOrigin || origin === targetOrigin) return;
    console.error(
      `The app redirected to ${origin} with the Cloudflare Access token. Replace the token.`,
    );
    process.exitCode = 1;
  });
  await context.route(
    (url) => url.origin === targetOrigin,
    async (route) => {
      await route.fallback({
        headers: {
          ...route.request().headers(),
          ...headers,
        },
      });
    },
  );
  return true;
}
