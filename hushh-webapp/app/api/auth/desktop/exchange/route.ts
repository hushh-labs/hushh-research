import type { NextRequest } from "next/server";
import { proxyDesktopSignIn } from "@/app/api/_utils/desktop-sign-in-proxy";

export async function POST(request: NextRequest) {
  return proxyDesktopSignIn(request, "exchange");
}
