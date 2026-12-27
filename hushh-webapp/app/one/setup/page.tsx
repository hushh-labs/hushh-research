"use client";

import { useLayoutEffect } from "react";
import { useRouter } from "next/navigation";

import { buildOneChatEntry } from "@/lib/navigation/routes";

/** Capacitor serves this static page without the web proxy. */
export default function OneSetupRedirect() {
  const router = useRouter();
  useLayoutEffect(() => {
    const url = new URL(window.location.href);
    router.replace(buildOneChatEntry(url.searchParams.get("return_to")));
  }, [router]);
  return null;
}
