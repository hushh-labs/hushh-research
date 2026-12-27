import type { Metadata } from "next";

import { PUBLIC_ROUTE_SEMANTICS, SITE_URL } from "./site";

const home = PUBLIC_ROUTE_SEMANTICS["/"];
const image = { url: "/brand/share-card.png", width: 1200, height: 630, alt: home.title };

// Invite previews are public. Never put a slug, attribution or owner in the card.
export function oneShareMetadata(surface: "home" | "invite", titlePrefix = ""): Metadata {
  const title = surface === "invite" ? `You're invited to ${home.title}` : home.title;
  const description = surface === "invite"
    ? "Meet your private personal agent. Plan your day and catch up on mail. You decide what One can access."
    : home.description;
  return {
    // Child routes inherit the root template. Social cards keep the canonical copy.
    title: surface === "home" && titlePrefix
      ? { default: `${titlePrefix} ${title}`, template: `${titlePrefix} %s` }
      : title,
    description,
    openGraph: {
      title,
      description,
      siteName: home.title,
      type: "website",
      ...(surface === "home" ? { url: SITE_URL } : {}),
      images: [image],
    },
    twitter: { card: "summary_large_image", title, description, images: [image] },
  };
}
