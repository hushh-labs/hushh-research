import { NextRequest, NextResponse } from "next/server";
import domainAliases from "@/lib/vault/passkey-domain-aliases.json";
import { DARK_STAGE_PRODUCTION_PASSKEY_HOSTS } from "@/lib/vault/passkey-rp";

export const dynamic = "force-dynamic";

/** Each RP authorizes its own environment's spelling alias, never another lane. */
export async function GET(request: NextRequest) {
  const deployEnv = process.env.HUSHH_DEPLOY_ENV;
  const hosts = Object.entries(domainAliases).find(
    ([lane]) => lane === deployEnv,
  )?.[1];
  // Cloud Run preserves the external Host; do not trust x-forwarded-host.
  const host = (request.headers.get("host") ?? request.nextUrl.host).toLowerCase();
  const isDarkStageProductionHost =
    deployEnv === "production" &&
    DARK_STAGE_PRODUCTION_PASSKEY_HOSTS.includes(host);
  if (!hosts || (!hosts.includes(host) && !isDarkStageProductionHost)) {
    return NextResponse.json(
      { error: "Passkey origin is not configured." },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }
  const allowedHosts = isDarkStageProductionHost ? [...hosts, host] : hosts;
  return NextResponse.json(
    { origins: allowedHosts.map((hostname) => `https://${hostname}`) },
    { headers: { "Cache-Control": "public, max-age=300", Vary: "Host" } },
  );
}
