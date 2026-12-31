// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useEffect, useState } from "react";
import { ChatUiDemo } from "@/components/design-system/chat-ui-demo";
import { ReferenceStorybook } from "@/components/design-system/reference-storybook";

export function DesignSystemView() {
  const [view, setView] = useState<string | null>(null);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setView(params.get("view"));
  }, []);

  if (view === "chat-ui") {
    return <ChatUiDemo />;
  }
  return <ReferenceStorybook />;
}
