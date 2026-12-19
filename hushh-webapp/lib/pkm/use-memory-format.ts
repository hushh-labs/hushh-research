"use client";

import { useEffect, useState } from "react";
import { peekMemoryFormat, resolveMemoryFormat, type MemoryFormat } from "@/lib/pkm/memory-format";

/** Which memory screens this owner gets. Null while hosting is still being checked. */
export function useMemoryFormat(userId: string | null | undefined, unlocked: boolean): MemoryFormat | null {
  const [state, setState] = useState<{ userId: string; format: MemoryFormat } | null>(null);
  useEffect(() => {
    if (!userId || !unlocked) return;
    let active = true;
    void resolveMemoryFormat(userId).then((format) => {
      if (active) setState({ userId, format });
    });
    return () => {
      active = false;
    };
  }, [userId, unlocked]);
  return (userId && state?.userId === userId ? state.format : null) ?? peekMemoryFormat(userId);
}
