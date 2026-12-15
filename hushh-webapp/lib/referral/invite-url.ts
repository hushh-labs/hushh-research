import { resolveAppEnvironment, type AppEnvironment } from "@/lib/app-env";

const HOST_LANES = new Map<string, AppEnvironment | "stage">();
for (const domain of ["hushh.ai", "hussh.ai", "hussh.si"]) {
  HOST_LANES.set(`one.${domain}`, "production");
  HOST_LANES.set(`uat.one.${domain}`, "uat");
  HOST_LANES.set(`dev.one.${domain}`, "development");
  HOST_LANES.set(`stage.one.${domain}`, "stage");
}

/** Presentation only: keep the server-issued slug and its environment intact.
 * Native/local origins never become share URLs. Unknown links fail closed. */
export function referralInviteUrl(raw: string, environment = resolveAppEnvironment()): string | null {
  try {
    const link = new URL(raw);
    if (link.protocol !== "https:" || link.username || link.password || link.port || link.search || link.hash ||
        !/^\/r\/[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(link.pathname) || link.pathname.length > 131) return null;
    const lane = HOST_LANES.get(link.hostname);
    const location = typeof window === "undefined" ? null : window.location;
    const browserLane = location?.protocol === "https:" && !location.port ? HOST_LANES.get(location.hostname) : undefined;
    // Exact hosted origins own their lane even when an older build omitted
    // environment markers. Native/local documents use the build's fallback.
    if (!lane || lane !== (browserLane ?? environment)) return null;
    const prefix = lane === "production" ? "" : lane === "development" ? "dev." : `${lane}.`;
    return `https://${prefix}one.hussh.si${link.pathname}`;
  } catch { return null; }
}
