/**
 * POST /api/one/location/sos-email
 *
 * The second channel for a Save my Soul alert.
 *
 * The push notification is the first, and it reaches nobody when a contact has
 * notifications off or has uninstalled — the flow already knows that and, until
 * this existed, could only report it after the fact. An inbox survives a closed
 * app.
 *
 * WHY THIS IS A REAL ROUTE AND NOT THE `/api/one/[...path]` PROXY
 * Every other `/api/one/*` path proxies straight to the protocol backend. This
 * one deliberately shadows the catch-all, because the mail has to be sent from
 * here: `MAIL_API_KEY` / `MAIL_API_ENDPOINT` are bound in the webapp lane only,
 * and `hushh-mail-api` is the existing SOS delivery authority. Account and
 * support notices use the separate delegated One mailbox.
 *
 * So the work splits:
 *   backend  →  authorization + recipient resolution (only it can validate the
 *               grants, and only it knows the addresses)
 *   here     →  render + send, through the shared mail service
 *
 * Contact addresses come back to THIS server and go no further. A sender does
 * not necessarily know their emergency contacts' email addresses, and this must
 * not be where they learn them — nothing in the response body names one.
 *
 * COORDINATES
 * They arrive in the request because the server cannot read them anywhere else:
 * `one_location_envelopes` keeps coordinates inside the ciphertext, so only the
 * sender's device holds the plaintext. They are used to render one message and
 * are never stored or logged here.
 *
 * A failure is never an error. The alert has already gone out by the time this
 * runs, so every problem is reported as a count.
 */

import { NextRequest, NextResponse } from "next/server";

import { getPythonApiUrl } from "@/app/api/_utils/backend";
import { isMailConfigured, sendMail } from "@/lib/mail/mail-client";
import {
  resolveRuntimeFrontendUrl,
  resolveServerAppFrontendOrigin,
} from "@/lib/runtime/settings";

export const dynamic = "force-dynamic";

const RECIPIENT_TIMEOUT_MS = 10_000;
const MAX_GRANT_IDS = 20;
const MAX_NOTE_LENGTH = 300;
const DEFAULT_PUBLIC_ORIGIN = "https://one.hussh.ai";
const DEFAULT_OPEN_IN_ONE_PATH = "/one/location?section=shared";

type Recipient = {
  grantId: string;
  recipientUserId: string;
  email: string;
  displayName: string;
  expiresAt: string | null;
};

function noStore(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store", Pragma: "no-cache" },
  });
}

const EMPTY = {
  emailed: 0,
  attempted: 0,
  configured: false,
  withoutEmail: [] as string[],
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function mapsUrl(latitude: number, longitude: number): string {
  return `https://www.google.com/maps/search/?api=1&query=${latitude.toFixed(6)},${longitude.toFixed(6)}`;
}

function firstName(value: string): string {
  return value.trim().split(/\s+/)[0] ?? "";
}

function normalizePublicOrigin(raw: string | null | undefined): string {
  const first = String(raw ?? "").split(",")[0]?.trim().replace(/\/+$/, "") ?? "";
  if (!first) return "";
  const candidate = first.includes("://") ? first : `https://${first}`;
  try {
    const parsed = new URL(candidate);
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname &&
      parsed.hostname !== "0.0.0.0"
    ) {
      return parsed.origin;
    }
  } catch {
    return "";
  }
  return "";
}

function resolveRequestPublicOrigin(
  request?: Pick<Request, "headers" | "url">,
): string {
  if (!request) return "";
  const forwardedHost =
    request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() ?? "";
  const host =
    forwardedHost || request.headers.get("host")?.split(",")[0]?.trim() || "";
  if (host) {
    const forwardedProto =
      request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase() ??
      "";
    const proto =
      forwardedProto === "http" || forwardedProto === "https"
        ? forwardedProto
        : host.startsWith("localhost") || host.startsWith("127.0.0.1")
          ? "http"
          : "https";
    const fromHost = normalizePublicOrigin(`${proto}://${host}`);
    if (fromHost) return fromHost;
  }
  if (request.url) {
    return normalizePublicOrigin(request.url);
  }
  return "";
}

/**
 * Guarantee an absolute HTTP(S) URL for email clients.
 *
 * Mail clients (notably Gmail) turn relative `/one/...` hrefs into broken
 * `http:///one/...` links with an empty host. Resolve relative paths against
 * the canonical app origin (`APP_FRONTEND_ORIGIN` -> `NEXT_PUBLIC_APP_URL` ->
 * request host -> `https://one.hussh.ai`) so an emergency email never ships a
 * dead link.
 */
export function resolveOpenInOneUrl(
  rawUrl: string | null | undefined,
  request?: Pick<Request, "headers" | "url">,
): string {
  const trimmed = String(rawUrl ?? "").trim();
  if (trimmed && !trimmed.startsWith("/")) {
    try {
      const parsed = new URL(trimmed);
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        parsed.hostname
      ) {
        return parsed.toString();
      }
    } catch {
      // Fall through to canonical origin resolution below.
    }
  }

  const origin =
    normalizePublicOrigin(resolveServerAppFrontendOrigin()) ||
    normalizePublicOrigin(resolveRuntimeFrontendUrl()) ||
    resolveRequestPublicOrigin(request) ||
    DEFAULT_PUBLIC_ORIGIN;

  if (!trimmed) {
    return `${origin}${DEFAULT_OPEN_IN_ONE_PATH}`;
  }
  const normalizedPath = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return `${origin}${normalizedPath}`;
}

/**
 * ", measured at 21:42 UTC" — or "" for a position taken moments ago.
 *
 * Empty for a fresh fix so the ordinary emergency, which is nearly all of
 * them, reads exactly as it did. The stamp appears only when there is
 * something the reader genuinely needs to know.
 */
export function sosFixAgeLabel(capturedAt: string | null | undefined): string {
  if (!capturedAt) return "";
  const capturedMs = Date.parse(capturedAt);
  if (!Number.isFinite(capturedMs)) return "";
  const ageMs = Date.now() - capturedMs;
  // Two minutes: below it, a stamp is noise on a message that has to be read
  // in a hurry. A clock-skewed future timestamp is treated as current rather
  // than reported as negative.
  if (ageMs < 0 || ageMs <= 2 * 60 * 1_000) return "";
  const time = new Date(capturedMs).toISOString().slice(11, 16);
  const minutes = Math.round(ageMs / 60_000);
  const ago = minutes < 60
    ? `${minutes} min ago`
    : `${Math.round(minutes / 60)} hr ago`;
  return ` — measured ${ago}, at ${time} UTC`;
}

export function renderSosEmail(input: {
  recipientDisplayName: string;
  ownerDisplayName: string;
  note: string | null;
  latitude?: number | null;
  longitude?: number | null;
  accuracyM: number | null;
  /**
   * When the position was measured.
   *
   * Present so the email can stop claiming "live" for a fix it is not sure
   * about. Save my Soul sends the last known position rather than nothing when
   * the device will not produce a new one — the right call in an emergency,
   * but only if the person reading it is told how old it is. An unstamped
   * twenty-minute-old coordinate presented as "now" sends help to the wrong
   * place with complete confidence.
   */
  capturedAt?: string | null;
  openInOneUrl: string;
  emergencyNumber: string | null;
  expiresAtLabel: string | null;
}): { subject: string; text: string; html: string } {
  const owner = input.ownerDisplayName || "Someone";
  const greetingName = firstName(input.recipientDisplayName);
  const greeting = greetingName ? `${greetingName}, ` : "";
  const hasCoordinates =
    typeof input.latitude === "number" &&
    typeof input.longitude === "number" &&
    Number.isFinite(input.latitude) &&
    Number.isFinite(input.longitude);
  const coords = hasCoordinates
    ? `${input.latitude!.toFixed(6)}, ${input.longitude!.toFixed(6)}`
    : null;
  const accuracy =
    hasCoordinates && typeof input.accuracyM === "number" && input.accuracyM > 0
      ? ` (accurate to about ${Math.round(input.accuracyM)} m)`
      : "";
  const map = hasCoordinates ? mapsUrl(input.latitude!, input.longitude!) : null;
  const note = input.note?.trim() || "";
  const measuredAt = hasCoordinates ? sosFixAgeLabel(input.capturedAt) : "";
  const expiry = hasCoordinates
    ? input.expiresAtLabel
      ? `Live location stays shared until ${input.expiresAtLabel}.`
      : "Live location is shared with you now."
    : "Location was unavailable when this SMS (Save My Soul) alert was sent.";
  const emergency = input.emergencyNumber
    ? `If this is an emergency where you are, call ${input.emergencyNumber}.`
    : "If this is an emergency, call your local emergency number.";

  const subject = `${owner} needs help — Save my Soul`;

  const isStaleFix = Boolean(measuredAt);
  const preheader = hasCoordinates
    ? isStaleFix
      ? `${owner} triggered an SMS (Save My Soul) alert with their last known location${measuredAt}.`
      : `${owner} triggered an SMS (Save My Soul) alert and shared their live location.`
    : `${owner} triggered an SMS (Save My Soul) alert without a location fix.`;
  const openingDetail = hasCoordinates
    ? isStaleFix
      ? `and included their last known location${measuredAt}.`
      : "and shared their live location with you."
    : "without a location fix.";
  const textOpening = hasCoordinates
    ? isStaleFix
      ? `${greeting}${owner} triggered a Save my Soul alert and included their last known location${measuredAt}.`
      : `${greeting}${owner} triggered a Save my Soul alert and shared their live location with you.`
    : `${greeting}${owner} triggered a Save my Soul alert without a location fix.`;

  const openInOneUrl = resolveOpenInOneUrl(input.openInOneUrl);
  const text = [
    textOpening,
    note ? `\n  "${note}"\n` : "",
    coords ? `Location: ${coords}${accuracy}${measuredAt}` : "Location: Unavailable (sent without location)",
    map ? `Map: ${map}` : "",
    "",
    expiry,
    hasCoordinates
      ? `Open in One for their live position: ${openInOneUrl}`
      : `Open alert in One: ${openInOneUrl}`,
    "",
    emergency,
  ]
    .filter((line) => line !== "")
    .join("\n");

  const fontStack =
    "-apple-system,BlinkMacSystemFont,'SF Pro Display','SF Pro Text','Segoe UI',Roboto,Helvetica,Arial,sans-serif";
  const monoStack =
    "'SF Mono',ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace";
  let privacyUrl = `${DEFAULT_PUBLIC_ORIGIN}/privacy`;
  try {
    privacyUrl = `${new URL(openInOneUrl).origin}/privacy`;
  } catch {
    privacyUrl = `${DEFAULT_PUBLIC_ORIGIN}/privacy`;
  }

  const wrapStyle =
    "overflow-wrap:anywhere;word-wrap:break-word;word-break:break-word;";

  const noteRowHtml = note
    ? `
          <tr>
            <td class="one-gutter" style="padding:0 40px 22px 40px;${wrapStyle}">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;table-layout:fixed;">
                <tr>
                  <td style="border-left:3px solid #dc2626;padding:4px 0 4px 16px;${wrapStyle}">
                    <div class="one-ink" style="font-family:${fontStack};font-size:16px;line-height:24px;font-weight:600;color:#14171f;max-width:100%;${wrapStyle}">&ldquo;${escapeHtml(note)}&rdquo;</div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>`
    : "";

  const measuredMeta = measuredAt.replace(/^\s*—\s*/, "").trim();
  const locationDetailHtml = coords
    ? `<div class="one-muted" style="font-family:${fontStack};font-size:11px;line-height:15px;font-weight:600;letter-spacing:0.07em;text-transform:uppercase;color:#5c6370;margin-bottom:4px;">Last known location</div>` +
      `<div class="one-ink" style="font-family:${monoStack};font-size:14.5px;line-height:22px;font-weight:600;color:#14171f;${wrapStyle}">${escapeHtml(coords)}</div>` +
      `<div class="one-body" style="font-family:${fontStack};font-size:13.5px;line-height:20px;color:#5c6370;margin-top:2px;${wrapStyle}">${escapeHtml([accuracy.trim(), measuredMeta, expiry].filter(Boolean).join(" · "))}</div>`
    : `<div class="one-muted" style="font-family:${fontStack};font-size:11px;line-height:15px;font-weight:600;letter-spacing:0.07em;text-transform:uppercase;color:#5c6370;margin-bottom:4px;">Location</div>` +
      `<div class="one-ink" style="font-family:${fontStack};font-size:15px;line-height:22px;font-weight:600;color:#14171f;${wrapStyle}">Unavailable (sent without location)</div>` +
      `<div class="one-body" style="font-family:${fontStack};font-size:13.5px;line-height:20px;color:#5c6370;margin-top:2px;${wrapStyle}">${escapeHtml(expiry)}</div>`;

  const mapRowHtml = map
    ? `
          <tr>
            <td align="left" class="one-gutter" style="padding:0 40px 14px 40px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="max-width:100%;">
                <tr>
                  <td align="center" bgcolor="#dc2626" class="one-cta-alert-td" style="background-color:#dc2626;background-image:linear-gradient(#dc2626,#dc2626);border-radius:999px;">
                    <a href="${escapeHtml(map)}" class="one-cta-a" style="display:inline-block;padding:13px 24px;font-family:${fontStack};font-size:15px;line-height:20px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:999px;">Open in Google Maps&nbsp;&nbsp;<span style="font-weight:400;">&rarr;</span></a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>`
    : "";

  const html = `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="X-UA-Compatible" content="IE=edge" />
  <meta name="color-scheme" content="light dark" />
  <meta name="supported-color-schemes" content="light dark" />
  <title>${escapeHtml(subject)}</title>
  <style type="text/css">
    :root { color-scheme: light dark; supported-color-schemes: light dark; }
    *, *::before, *::after { box-sizing: border-box; }
    body, table, td, p, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
    table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
    @media (prefers-color-scheme: dark) {
      body, .one-bg { background-color: #090b10 !important; color: #f4f6fb !important; }
      .one-shell { background-color: #141720 !important; border-color: #242a38 !important; }
      .one-ink { color: #f4f6fb !important; }
      .one-body { color: #b4bfd4 !important; }
      .one-muted { color: #8c97ae !important; }
      .one-divider { border-color: #242a38 !important; }
      .one-eyebrow-crimson { color: #f87171 !important; }
      .one-cta-alert-td { background-color: #dc2626 !important; background-image: linear-gradient(#dc2626,#dc2626) !important; }
      .one-cta-a { color: #ffffff !important; }
      .one-link { color: #60a5fa !important; }
      .one-footer { background-color: #0f1219 !important; border-top-color: #222736 !important; }
      .one-sig-hu { color: #ffffff !important; }
      .one-sig-ssh { color: #d4a96a !important; }
      .one-sig-one { color: #8e96a8 !important; }
      .one-sig-legal { color: #8e96a8 !important; }
      .one-sig-link { color: #cbd5e1 !important; }
    }
    [data-ogsc] .one-bg, [data-ogsb] .one-bg { background-color: #090b10 !important; color: #f4f6fb !important; }
    [data-ogsc] .one-shell, [data-ogsb] .one-shell { background-color: #141720 !important; border-color: #242a38 !important; }
    [data-ogsc] .one-ink { color: #f4f6fb !important; }
    [data-ogsc] .one-body { color: #b4bfd4 !important; }
    [data-ogsc] .one-muted { color: #8c97ae !important; }
    [data-ogsc] .one-divider, [data-ogsb] .one-divider { border-color: #242a38 !important; }
    [data-ogsc] .one-eyebrow-crimson { color: #f87171 !important; }
    [data-ogsc] .one-cta-alert-td, [data-ogsb] .one-cta-alert-td { background-color: #dc2626 !important; background-image: linear-gradient(#dc2626,#dc2626) !important; }
    [data-ogsc] .one-cta-a { color: #ffffff !important; }
    [data-ogsc] .one-link { color: #60a5fa !important; }
    [data-ogsc] .one-footer, [data-ogsb] .one-footer { background-color: #0f1219 !important; border-top-color: #222736 !important; }
    [data-ogsc] .one-sig-hu { color: #ffffff !important; }
    [data-ogsc] .one-sig-ssh { color: #d4a96a !important; }
    [data-ogsc] .one-sig-one { color: #8e96a8 !important; }
    [data-ogsc] .one-sig-legal { color: #8e96a8 !important; }
    [data-ogsc] .one-sig-link { color: #cbd5e1 !important; }
    @media only screen and (max-width: 600px) {
      .one-outer-pad { padding: 0 !important; }
      .one-shell { width: 100% !important; max-width: 100% !important; border-radius: 0 !important; border: none !important; }
      .one-gutter { padding-left: 24px !important; padding-right: 24px !important; }
      .one-headline { font-size: 26px !important; line-height: 32px !important; }
    }
  </style>
</head>
<body class="one-bg" style="margin:0;padding:0;background-color:#f2f4f8;color:#14171f;font-family:${fontStack};-webkit-font-smoothing:antialiased;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeHtml(preheader)}&zwnj;&nbsp;&zwnj;&nbsp;</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="one-bg" style="width:100%;table-layout:fixed;background-color:#f2f4f8;">
    <tr>
      <td align="center" class="one-outer-pad" style="padding:28px 14px;">
        <!--[if mso]><table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td><![endif]-->
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="one-shell" style="width:100%;max-width:600px;table-layout:fixed;background-color:#ffffff;border:1px solid #e4e8f0;border-radius:16px;overflow:hidden;">
          <tr><td style="height:4px;line-height:4px;font-size:0;background-color:#dc2626;">&nbsp;</td></tr>
          <tr>
            <td align="left" class="one-gutter one-ink" style="padding:28px 40px 14px 40px;font-family:${fontStack};font-size:26px;line-height:30px;font-weight:700;letter-spacing:-0.03em;color:#14171f;">
              One<span style="color:#0070e2;">.</span>
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-eyebrow-crimson" style="padding:0 40px 8px 40px;font-family:${fontStack};font-size:12px;line-height:16px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#dc2626;">
              SMS (Save My Soul) Alert
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-headline one-ink" style="padding:0 40px 14px 40px;font-family:${fontStack};font-size:30px;line-height:36px;font-weight:700;letter-spacing:-0.025em;color:#14171f;${wrapStyle}">
              ${escapeHtml(owner)} needs help
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-body" style="padding:0 40px 20px 40px;font-family:${fontStack};font-size:16px;line-height:25px;color:#374151;${wrapStyle}">
              ${escapeHtml(greeting)}${escapeHtml(owner)} triggered an SMS (Save My Soul) alert ${escapeHtml(openingDetail)}
            </td>
          </tr>${noteRowHtml}
          <tr>
            <td class="one-gutter" style="padding:0 40px 24px 40px;${wrapStyle}">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="one-divider" style="width:100%;table-layout:fixed;border-top:1px solid #eef1f6;border-bottom:1px solid #eef1f6;">
                <tr>
                  <td style="padding:14px 0;${wrapStyle}">
                    ${locationDetailHtml}
                  </td>
                </tr>
              </table>
            </td>
          </tr>${mapRowHtml}
          <tr>
            <td align="left" class="one-gutter" style="padding:0 40px 22px 40px;font-family:${fontStack};font-size:15px;line-height:22px;${wrapStyle}">
              <a href="${escapeHtml(openInOneUrl)}" class="one-link" style="color:#0070e2;font-weight:600;text-decoration:none;">${hasCoordinates ? "See their live position in One" : "Open alert in One"} &rarr;</a>
            </td>
          </tr>
          <tr>
            <td align="left" class="one-gutter one-muted" style="padding:0 40px 28px 40px;font-family:${fontStack};font-size:13.5px;line-height:20px;color:#5c6370;${wrapStyle}">
              ${escapeHtml(emergency)}
            </td>
          </tr>
          <tr>
            <td class="one-footer one-gutter" style="background-color:#faf9f6;border-top:1px solid #ece8e0;padding:18px 40px 20px 40px;${wrapStyle}">
              <span class="one-sig-hu" style="font-family:${fontStack};font-size:15px;line-height:20px;font-weight:700;letter-spacing:-0.025em;color:#14171f;">hu<span class="one-sig-ssh" style="color:#b8894d;">ssh</span><span class="one-sig-one" style="font-weight:500;font-size:12px;color:#5c6370;">&nbsp;&middot;&nbsp;one</span></span>
              <span class="one-sig-legal" style="font-family:${fontStack};font-size:11.5px;line-height:18px;color:#5c6370;">&nbsp;&nbsp;&bull;&nbsp;&nbsp;SMS (Save My Soul) alert&nbsp;&middot;&nbsp;<a href="${escapeHtml(privacyUrl)}" class="one-sig-link" style="color:#374151;text-decoration:underline;">Privacy</a></span>
            </td>
          </tr>
        </table>
        <!--[if mso]></td></tr></table><![endif]-->
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { subject, text, html };
}

export async function POST(request: NextRequest) {
  // The caller sends the SAME credential every other /api/one/location/* call
  // sends: a VAULT_OWNER consent token, via jsonAuthHeaders() in
  // lib/one-location/service.ts. This route used to run that through the
  // Firebase ID-token validator, which cannot accept a consent token, so every
  // real request was rejected 401 before reaching the backend — the SOS alert
  // went out and the email leg never even tried.
  //
  // There is exactly one authority for this call and it is the backend:
  // /api/one/location/sos-email-recipients validates the token with
  // require_vault_owner_token AND checks the grants belong to that caller.
  // Re-validating here with a different credential type was not defence in
  // depth, it was a second, wrong opinion. The header is forwarded untouched
  // and a non-2xx upstream means "no recipients".
  const authHeader = request.headers.get("authorization");
  if (!authHeader) {
    return noStore({ error: "Unauthorized" }, 401);
  }
  if (!isMailConfigured()) {
    // A missing binding must never look like a failed emergency.
    return noStore(EMPTY);
  }

  let payload: {
    grantIds?: unknown;
    latitude?: unknown;
    longitude?: unknown;
    accuracyM?: unknown;
    capturedAt?: unknown;
    note?: unknown;
    emergencyNumber?: unknown;
    withoutLocation?: unknown;
  };
  try {
    payload = await request.json();
  } catch {
    return noStore({ ...EMPTY, configured: true });
  }

  const grantIds = Array.isArray(payload.grantIds)
    ? payload.grantIds
        .map((value) => String(value ?? "").trim())
        .filter(Boolean)
        .slice(0, MAX_GRANT_IDS)
    : [];
  const withoutLocation = payload.withoutLocation === true;
  const rawLatitude = payload.latitude === null || payload.latitude === undefined ? NaN : Number(payload.latitude);
  const rawLongitude = payload.longitude === null || payload.longitude === undefined ? NaN : Number(payload.longitude);
  const validCoordinates =
    Number.isFinite(rawLatitude) &&
    Number.isFinite(rawLongitude) &&
    Math.abs(rawLatitude) <= 90 &&
    Math.abs(rawLongitude) <= 180;
  const latitude = validCoordinates ? rawLatitude : null;
  const longitude = validCoordinates ? rawLongitude : null;

  if (!grantIds.length || (!validCoordinates && !withoutLocation)) {
    return noStore({ ...EMPTY, configured: true });
  }

  const accuracyM = Number.isFinite(Number(payload.accuracyM))
    ? Number(payload.accuracyM)
    : null;
  const note = String(payload.note ?? "")
    .trim()
    .slice(0, MAX_NOTE_LENGTH);
  const emergencyNumber = String(payload.emergencyNumber ?? "")
    .trim()
    .slice(0, 16);
  const capturedAt = String(payload.capturedAt ?? "").trim() || null;

  // The backend is the authorization: it returns contacts only for live SOS
  // grants this caller's own account just created.
  let resolved: {
    ownerDisplayName?: string;
    openInOneUrl?: string;
    recipients?: Recipient[];
    withoutEmail?: string[];
  };
  try {
    const upstream = await fetch(
      `${getPythonApiUrl(request)}/api/one/location/sos-email-recipients`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(authHeader ? { authorization: authHeader } : {}),
        },
        body: JSON.stringify({ grantIds }),
        signal: AbortSignal.timeout(RECIPIENT_TIMEOUT_MS),
      },
    );
    if (!upstream.ok) return noStore({ ...EMPTY, configured: true });
    resolved = await upstream.json();
  } catch {
    return noStore({ ...EMPTY, configured: true });
  }

  // Contacts on this alert who have no address anywhere. Named so the sender
  // can act on it, rather than being shown a bare "Emailed 0".
  const withoutEmail = Array.isArray(resolved.withoutEmail)
    ? resolved.withoutEmail.map((name) => String(name ?? "")).filter(Boolean)
    : [];

  const recipients = Array.isArray(resolved.recipients)
    ? resolved.recipients
    : [];
  if (!recipients.length) {
    return noStore({ ...EMPTY, configured: true, withoutEmail });
  }

  const openInOneUrl = resolveOpenInOneUrl(resolved.openInOneUrl, request);
  const results = await Promise.all(
    recipients.map(async (recipient) => {
      const { subject, text, html } = renderSosEmail({
        recipientDisplayName: String(recipient.displayName ?? ""),
        ownerDisplayName: String(resolved.ownerDisplayName ?? ""),
        note: note || null,
        latitude,
        longitude,
        accuracyM,
        capturedAt,
        openInOneUrl,
        emergencyNumber: emergencyNumber || null,
        expiresAtLabel: recipient.expiresAt
          ? new Date(recipient.expiresAt).toUTCString()
          : null,
      });
      const outcome = await sendMail({
        to: String(recipient.email ?? ""),
        subject,
        html,
        text,
        // One alert, one mail per contact, even if the client retries.
        idempotencyKey: `sos:${recipient.grantId}`,
      });
      return outcome.status === "sent";
    }),
  );

  return noStore({
    emailed: results.filter(Boolean).length,
    attempted: results.length,
    configured: true,
    withoutEmail,
  });
}
