// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import catalog from "@/contracts/a2ui/morphy-one.v1.catalog.json";

import type { LocalCard } from "../../../../lib/desktop/agent";

interface CardParts {
  title: string;
  text?: string;
  role?: "success" | "neutral";
  body?: Record<string, unknown>[];
  actions?: { label: string; intent: string; variant: "primary" | "outline" | "ghost" }[];
}

type Node = { id: string } & Record<string, unknown>;

/**
 * One card in the shared Morphy-One A2UI catalog. A short result has its action beside the text;
 * a card with a body has a header and its actions below.
 */
export function card({ title, text, role, body, actions }: CardParts): LocalCard {
  const id = `local-${crypto.randomUUID()}`;
  const words: Node[] = text
    ? [{ id: "text", component: "TextBlock", text, ...(!body && { emphasis: "muted" }) }]
    : [];
  const buttons: Node[] = actions
    ? [
        {
          id: "actions",
          component: "ActionRow",
          align: "end",
          actions: actions.map((action) => ({ ...action, density: "compact" })),
        },
      ]
    : [];
  const ids = (nodes: Node[]) => nodes.map((node) => node.id);
  const stack = (stackId: string, nodes: Node[], look: object): Node[] => [
    { id: stackId, component: "SectionStack", children: ids(nodes), ...look },
    ...nodes,
  ];

  let children: string[];
  let nodes: Node[];
  if (body) {
    nodes = [...words, ...body.map((part, index) => ({ id: `body${index}`, ...part })), ...buttons];
    children = ids(nodes);
  } else {
    words.unshift({ id: "title", component: "TextBlock", text: title, emphasis: "title" });
    const [column, ...rest] = stack("words", words, { gap: "tight" });
    nodes = [...stack("row", [column!, ...buttons], { direction: "horizontal" }), ...rest];
    children = ["row"];
  }
  const root = {
    id: "root",
    component: "SurfaceCard",
    ...(body && { title }),
    capabilityAccent: "neutral",
    children,
    ...(role && { semanticRole: role }),
  };
  return {
    id,
    surface: {
      version: "1.0",
      createSurface: { surfaceId: id, catalogId: catalog.catalogId, components: [root, ...nodes] },
    },
  };
}
