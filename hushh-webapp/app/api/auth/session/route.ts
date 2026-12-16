/**
 * Session API Endpoint
 * =====================
 *
 * POST: Create a new session (set httpOnly cookie)
 * DELETE: Destroy session (clear cookie)
 *
 * This endpoint handles secure session management using
 * Firebase Admin SDK to create httpOnly session cookies.
 */

import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import {
  createSessionCookie,
  revokeUserSessions,
  verifyIdToken,
  verifySessionCookie,
} from "@/lib/firebase/admin";

// Session cookie name
const SESSION_COOKIE_NAME = "hushh_session";

// Session duration: 24 hours in milliseconds (CASA AL2 2.2.3 compliance)
const SESSION_DURATION = 24 * 60 * 60 * 1000;

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store",
  Pragma: "no-cache",
} as const;

/**
 * POST /api/auth/session
 * Create a new session from a Firebase ID token
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { idToken } = body;

    if (!idToken) {
      return NextResponse.json(
        { error: "ID token is required" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    // Create session cookie using Firebase Admin SDK
    const { success, sessionCookie } = await createSessionCookie(
      idToken,
      SESSION_DURATION
    );

    if (!success || !sessionCookie) {
      return NextResponse.json(
        { error: "Failed to create session" },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    // Set the httpOnly cookie
    const cookieStore = await cookies();
    cookieStore.set(SESSION_COOKIE_NAME, sessionCookie, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: SESSION_DURATION / 1000, // Convert to seconds
      path: "/",
    });

    return NextResponse.json(
      {
        success: true,
        message: "Session created successfully",
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    if (process.env.NODE_ENV !== "production") {
  console.error("[Session API] Error creating session:", error);
}
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

/**
 * DELETE /api/auth/session
 * Destroy the current session and revoke Firebase refresh tokens server-side (CASA AL2 2.2.1)
 */
export async function DELETE(request?: NextRequest) {
  try {
    const cookieStore = await cookies();
    const existingCookie = cookieStore.get(SESSION_COOKIE_NAME)?.value;
    let uidToRevoke: string | null = null;

    if (existingCookie) {
      const checked = await verifySessionCookie(existingCookie, false);
      if (checked.valid && checked.uid) {
        uidToRevoke = checked.uid;
      }
    }

    if (!uidToRevoke && request) {
      const authHeader = request.headers.get("authorization") || "";
      const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
      if (match?.[1]) {
        const verified = await verifyIdToken(match[1].trim());
        if (verified.valid && verified.uid) {
          uidToRevoke = verified.uid;
        }
      }
    }

    if (uidToRevoke) {
      await revokeUserSessions(uidToRevoke);
    }

    cookieStore.set(SESSION_COOKIE_NAME, "", {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 0,
      path: "/",
    });

    return NextResponse.json(
      {
        success: true,
        revoked: Boolean(uidToRevoke),
        message: "Session destroyed",
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    if (process.env.NODE_ENV !== "production") {
  console.error("[Session API] Error destroying session:", error);
}
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

/**
 * GET /api/auth/session
 * Verify current session
 */
export async function GET() {
  try {
    const cookieStore = await cookies();
    const sessionCookie = cookieStore.get(SESSION_COOKIE_NAME);

    if (!sessionCookie?.value) {
      return NextResponse.json(
        { authenticated: false },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const { valid, uid } = await verifySessionCookie(sessionCookie.value);

    if (!valid) {
      // Clear invalid cookie
      cookieStore.set(SESSION_COOKIE_NAME, "", {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 0,
        path: "/",
      });
      return NextResponse.json(
        { authenticated: false },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      {
        authenticated: true,
        uid,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    if (process.env.NODE_ENV !== "production") {
      console.error("[Session API] Error verifying session:", error);
    }
    return NextResponse.json(
      { authenticated: false, error: "Verification failed" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
