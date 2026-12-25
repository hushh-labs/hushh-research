// Match the web API client's MAX_RESPONSE_BYTES. Playwright exposes a buffered
// body, so check both the declared length and the decoded size before parsing.
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

export function observeQualificationApiResponses(page, appOrigin, timeoutMs) {
  const origin = new URL(appOrigin).origin;
  const pending = new Set();
  let failure;

  async function inspect(response) {
    if (response.status() !== 200) return;
    const { origin: source, pathname } = new URL(response.url());
    if (source !== origin || !pathname.startsWith("/api/")) return;
    const headers = response.headers();
    const type = headers["content-type"]?.split(";")[0].trim();
    if (!/^application\/(?:[\w.+-]+\+)?json$/i.test(type)) return;
    if (["HEAD", "OPTIONS"].includes(response.request().method())) return;

    // Never include dynamic path segments, query parameters or parser errors.
    const route = pathname === "/api/consent/pending" ? pathname : "/api/*";
    try {
      if (Number(headers["content-length"]) > MAX_RESPONSE_BYTES) throw new RangeError();
      const body = await response.body();
      if (body.length > MAX_RESPONSE_BYTES) throw new RangeError();
      if (JSON.parse(body.toString("utf8"))?.degraded === true) {
        failure = `HTTP 200 ${route} degraded upstream read`;
      }
    } catch {
      failure ??= `HTTP 200 ${route} JSON health unverified`;
    }
  }

  function onResponse(response) {
    const check = inspect(response).finally(() => pending.delete(check));
    pending.add(check);
  }
  page.on("response", onResponse);

  return {
    async assertHealthy() {
      // Await bodies for headers already observed, without waiting for future traffic.
      let timer;
      try {
        if (pending.size) {
          await Promise.race([
            Promise.all(pending),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("API response inspection timed out")), timeoutMs);
            }),
          ]);
        }
        if (failure) throw new Error(failure);
      } finally {
        clearTimeout(timer);
      }
    },
    dispose() {
      page.off("response", onResponse);
    },
  };
}
