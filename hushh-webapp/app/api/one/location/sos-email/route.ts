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

export const dynamic = "force-dynamic";

const RECIPIENT_TIMEOUT_MS = 10_000;
const MAX_GRANT_IDS = 20;
const MAX_NOTE_LENGTH = 300;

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

  const text = [
    `${greeting}${owner} triggered a Save my Soul alert.`,
    note ? `\n  "${note}"\n` : "",
    coords ? `Location: ${coords}${accuracy}${measuredAt}` : "Location: Unavailable (sent without location)",
    map ? `Map: ${map}` : "",
    "",
    expiry,
    hasCoordinates
      ? `Open in One for their live position: ${input.openInOneUrl}`
      : `Open alert in One: ${input.openInOneUrl}`,
    "",
    emergency,
  ]
    .filter((line) => line !== "")
    .join("\n");

  const noteHtml = note
    ? `<p style="margin:0 0 20px;padding:12px 16px;border-left:3px solid #ff3b30;background:#faf7f7;font-size:16px;line-height:1.5;color:#1d1d1f;">&ldquo;${escapeHtml(note)}&rdquo;</p>`
    : "";

  const locationHtml = coords
    ? `<p style="margin:0 0 8px;font-size:16px;line-height:1.5;"><strong>Location:</strong> ${escapeHtml(coords)}${escapeHtml(accuracy)}${escapeHtml(measuredAt)}</p>`
    : `<p style="margin:0 0 16px;font-size:16px;line-height:1.5;"><strong>Location:</strong> Unavailable (sent without location)</p>`;
  const mapHtml = map
    ? `<p style="margin:0 0 24px;"><a href="${escapeHtml(map)}" style="display:inline-block;padding:12px 20px;border-radius:9999px;background:#ff3b30;color:#ffffff;text-decoration:none;font-weight:600;font-size:16px;">Open in Google Maps</a></p>`
    : "";

  const html = [
    `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#1d1d1f;">`,
    `<p style="margin:0 0 4px;font-size:13px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:#ff3b30;">SMS (Save My Soul) Alert</p>`,
    `<h1 style="margin:0 0 16px;font-size:24px;line-height:1.2;">${escapeHtml(owner)} needs help</h1>`,
    `<p style="margin:0 0 20px;font-size:16px;line-height:1.5;">${escapeHtml(greeting)}${escapeHtml(owner)} ${hasCoordinates ? "triggered an SMS (Save My Soul) alert and shared their live location with you." : "triggered an SMS (Save My Soul) alert without a location fix."}</p>`,
    noteHtml,
    locationHtml,
    mapHtml,
    `<p style="margin:0 0 8px;font-size:15px;line-height:1.5;color:#3c3c43;">${escapeHtml(expiry)}</p>`,
    `<p style="margin:0 0 24px;font-size:15px;"><a href="${escapeHtml(input.openInOneUrl)}" style="color:#007aff;">${hasCoordinates ? "See their live position in One" : "Open alert in One"}</a></p>`,
    `<p style="margin:0;font-size:15px;line-height:1.5;color:#3c3c43;">${escapeHtml(emergency)}</p>`,
    `</div>`,
  ].join("");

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
        openInOneUrl: String(resolved.openInOneUrl ?? ""),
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
