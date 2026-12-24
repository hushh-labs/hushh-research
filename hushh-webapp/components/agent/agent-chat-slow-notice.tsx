"use client";

import { useEffect, useState } from "react";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";

import { ProgressRowIcon, ResumeRowIcon, SyncRowIcon } from "@/components/icons";
import {
  SLOW_NOTICE_TOAST_ID,
  SlowTurnNotice,
  type SlowNoticePort,
  type SlowNoticeState,
} from "@/lib/agent/agent-chat-slow-notice";

export const SLOW_NOTICE_TEST_ID = "agent-chat-slow-notice";

const GLYPHS: Partial<Record<SlowNoticeState, typeof ProgressRowIcon>> = {
  connecting: SyncRowIcon,
  moving: SyncRowIcon,
  waking: ResumeRowIcon,
};

/**
 * Bare duotone registry glyphs, one per concept: waiting (the hourglass), the
 * connection (the sync arrows), and a sleeping agent resuming (play). Static,
 * so there is no motion to reduce.
 */
function SlowNoticeGlyph({ state }: { state: SlowNoticeState }) {
  const Glyph = GLYPHS[state] ?? ProgressRowIcon;
  return <Glyph size={16} aria-hidden="true" data-slow-notice-glyph={state} />;
}

/**
 * The notice as one sonner toast under a stable id, so a state change updates
 * it in place and it can never stack. It stays until cleared or closed by the
 * person; the Toaster's polite live region announces each change.
 *
 * `toast.message`, not bare `toast()`: in sonner 2.0.7 the bare call appends a
 * new store entry on every call (measured: three updates, three entries), and
 * only the `create` path behind `toast.message` updates an id in place.
 */
export function createSlowNoticeToastPort(onPersonDismiss: () => void): SlowNoticePort {
  return {
    show: (view) => {
      toast.noticeText(view.title, {
        id: SLOW_NOTICE_TOAST_ID,
        duration: Infinity,
        closeButton: true,
        dismissible: true,
        icon: <SlowNoticeGlyph state={view.state} />,
        testId: SLOW_NOTICE_TEST_ID,
        classNames: { title: "leading-5!" },
        onDismiss: onPersonDismiss,
      }, "message");
    },
    clear: () => {
      toast.dismiss(SLOW_NOTICE_TOAST_ID);
    },
  };
}

/** One notice controller per chat surface, taken down when the surface unmounts. */
export function useAgentChatSlowNotice(
  onStateChange?: (state: SlowNoticeState | null) => void,
): SlowTurnNotice {
  const [notice] = useState(() => {
    const basePort = createSlowNoticeToastPort(() => controller.dismissedByPerson());
    const controller: SlowTurnNotice = new SlowTurnNotice({
      show: (view) => {
        onStateChange?.(view.state);
        // Agent Chat uses append-only inline turn states and presence indicators
        // exclusively — never floating or infinite-duration toast notifications over chat.
        basePort.clear();
      },
      clear: () => {
        onStateChange?.(null);
        basePort.clear();
      },
    });
    return controller;
  });
  useEffect(() => () => notice.dispose(), [notice]);
  return notice;
}
