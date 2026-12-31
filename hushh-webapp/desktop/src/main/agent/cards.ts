// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import catalog from "@/contracts/a2ui/morphy-one.v1.catalog.json";

import type { LocalCard } from "../../../../lib/desktop/agent";

interface CardParts {
  title: string;
  /** The body. A card needs one, or its own `body`. */
  text?: string;
  role?: "success" | "neutral";
  body?: Record<string, unknown>[];
  actions?: { label: string; intent: string; variant: "primary" | "outline" | "ghost" }[];
}

/** One card in the shared Morphy-One A2UI catalog, laid out like `_compose_card_surface` in morphy_a2ui.py. */
export function card({ title, text, role, body = [], actions }: CardParts): LocalCard {
  const id = `local-${crypto.randomUUID()}`;
  const parts = text ? [{ component: "TextBlock", text }, ...body] : body;
  const children: Record<string, unknown>[] = parts.map((part, index) => ({
    id: `body${index}`,
    ...part,
  }));
  if (actions) children.push({ id: "actions", component: "ActionRow", align: "end", actions });
  const root = {
    id: "root",
    component: "SurfaceCard",
    title,
    capabilityAccent: "neutral",
    children: children.map((child) => child.id),
    ...(role && { semanticRole: role }),
  };
  const components = [root, ...children];
  return {
    id,
    surface: {
      version: "1.0",
      createSurface: { surfaceId: id, catalogId: catalog.catalogId, components },
    },
  };
}
