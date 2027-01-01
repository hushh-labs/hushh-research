import type { NextRequest, NextResponse } from "next/server";

const WEB_PERMISSIONS_POLICY = [
  "accelerometer=()",
  "autoplay=(self)",
  "camera=(self)",
  "display-capture=()",
  "geolocation=(self)",
  "gyroscope=()",
  "magnetometer=()",
  "microphone=(self)",
  "payment=()",
  "usb=()",
].join(", ");

const API_CONTENT_SECURITY_POLICY = "default-src 'none'; frame-ancestors 'none'";

const ONE_COPY_CONTENT_API_PATH =
  /^\/api\/connectors\/google_drive\/sharing\/requests\/[0-9a-f-]{36}\/one-copy\/files\/[0-9a-f-]{36}\/content$/i;

const FIREBASE_CUSTOM_AUTH_ORIGINS = [
  "https://id.hussh.ai",
  "https://id.hussh.si",
  "https://id.hushh.ai",
  "https://id.hushh.si",
] as const;

const TRUSTED_AUTH_HOST_PATTERN =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:hussh\.ai|hussh\.si|hushh\.ai|hushh\.si|firebaseapp\.com|web\.app)$/i;

function resolveFirebaseAuthFrameOrigins(): string[] {
  const origins: string[] = [...FIREBASE_CUSTOM_AUTH_ORIGINS];
  const configured = (process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || "").trim().toLowerCase();
  if (configured && TRUSTED_AUTH_HOST_PATTERN.test(configured)) {
    const origin = `https://${configured}`;
    if (!origins.includes(origin)) {
      origins.push(origin);
    }
  }
  return origins;
}

export const CSP_NONCE_HEADER = "x-nonce";

export function generateCspNonce(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return globalThis.btoa(binary);
}

export function isHttpsRequest(request: NextRequest): boolean {
  const forwardedProto = (request.headers.get("x-forwarded-proto") || "")
    .split(",")[0]
    ?.trim()
    .toLowerCase();
  return request.nextUrl.protocol === "https:" || forwardedProto === "https";
}

export function buildWebContentSecurityPolicy({
  isProduction,
  isHttps,
  nonce,
}: {
  isProduction: boolean;
  isHttps: boolean;
  nonce?: string;
}): string {
  const scriptSrc = [
    "'self'",
    ...(nonce ? [`'nonce-${nonce}'`] : []),
    "'wasm-unsafe-eval'",
    ...(isProduction ? [] : ["'unsafe-eval'"]),
    "https://accounts.google.com",
    "https://apis.google.com",
    "https://maps.googleapis.com",
    "https://maps.gstatic.com",
    "https://cdn.plaid.com",
    "https://www.googletagmanager.com",
    "https://www.google.com",
    "https://www.gstatic.com",
    "https://www.recaptcha.net",
    "https://appleid.cdn-apple.com",
  ];
  const connectSrc = [
    "'self'",
    "https://*.hushh.ai",
    "https://*.hussh.ai",
    "https://*.hussh.si",
    "https://*.hushh.si",
    "wss://*.hushh.ai",
    "wss://*.hussh.ai",
    "wss://*.hussh.si",
    "wss://*.hushh.si",
    "https://*.run.app",
    "wss://*.run.app",
    "https://*.azurecontainerapps.io",
    "wss://*.azurecontainerapps.io",
    "https://*.googleapis.com",
    "https://*.google.com",
    "https://*.gstatic.com",
    "https://*.firebaseio.com",
    "wss://*.firebaseio.com",
    "https://*.firebaseapp.com",
    "https://*.google-analytics.com",
    "https://*.analytics.google.com",
    "https://*.googletagmanager.com",
    "https://*.plaid.com",
    "https://*.stripe.com",
    "blob:",
    "data:",
    ...(isProduction
      ? []
      : ["http://localhost:*", "http://127.0.0.1:*", "ws://localhost:*", "ws://127.0.0.1:*"]),
  ];
  const authFrameOrigins = resolveFirebaseAuthFrameOrigins();
  const frameSrc = [
    "'self'",
    ...authFrameOrigins,
    "https://accounts.google.com",
    "https://apis.google.com",
    "https://content.googleapis.com",
    "https://*.firebaseapp.com",
    "https://*.web.app",
    "https://www.google.com",
    "https://www.recaptcha.net",
    "https://maps.google.com",
    "https://drive.google.com",
    "https://docs.google.com",
    "https://cdn.plaid.com",
    "https://*.plaid.com",
    "https://connect.stripe.com",
    "https://js.stripe.com",
    "https://verify.stripe.com",
    "https://appleid.apple.com",
    "https://login.microsoftonline.com",
  ];
  const formAction = [
    "'self'",
    ...authFrameOrigins,
    "https://accounts.google.com",
    "https://appleid.apple.com",
    "https://login.microsoftonline.com",
  ];
  const directives = [
    "default-src 'self'",
    `script-src ${scriptSrc.join(" ")}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com https://maps.gstatic.com",
    "font-src 'self' data: https://fonts.gstatic.com https://maps.gstatic.com",
    "img-src 'self' data: blob: https:",
    "media-src 'self' data: blob: https:",
    "worker-src 'self' blob:",
    `frame-src ${frameSrc.join(" ")}`,
    `connect-src ${connectSrc.join(" ")}`,
    "object-src 'none'",
    "base-uri 'self'",
    `form-action ${formAction.join(" ")}`,
    "frame-ancestors 'self'",
    ...(isProduction && isHttps ? ["upgrade-insecure-requests"] : []),
  ];
  return directives.join("; ");
}

export function applyWebSecurityHeaders(
  request: NextRequest,
  response: NextResponse,
  options?: { nonce?: string },
): void {
  const pathname = request.nextUrl.pathname;
  const isProduction = process.env.NODE_ENV === "production";
  const isHttps = isHttpsRequest(request);

  if (!response.headers.has("X-Content-Type-Options")) {
    response.headers.set("X-Content-Type-Options", "nosniff");
  }
  if (!response.headers.has("X-Frame-Options")) {
    response.headers.set("X-Frame-Options", "SAMEORIGIN");
  }
  if (!response.headers.has("Referrer-Policy")) {
    response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  }
  if (!response.headers.has("Permissions-Policy")) {
    response.headers.set("Permissions-Policy", WEB_PERMISSIONS_POLICY);
  }
  if (!response.headers.has("Content-Security-Policy")) {
    if (pathname.startsWith("/api")) {
      if (!ONE_COPY_CONTENT_API_PATH.test(pathname)) {
        response.headers.set("Content-Security-Policy", API_CONTENT_SECURITY_POLICY);
      }
    } else {
      response.headers.set(
        "Content-Security-Policy",
        buildWebContentSecurityPolicy({ isProduction, isHttps, nonce: options?.nonce }),
      );
    }
  }
  if (
    !response.headers.has("Strict-Transport-Security") &&
    (isProduction || isHttps)
  ) {
    response.headers.set(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains",
    );
  }
}
