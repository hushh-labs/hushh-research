"use client";

import { SegmentedPill, type SegmentedPillOption } from "@hushh/morphy/ui";
import { useAgentDockState } from "@/components/agent/agent-dock";
import { cn } from "@/lib/utils";

/** One visual slot. The existing Navbar owns navigation and native admission. */
export function BottomNavigationSurface({ native, value, options, onValueChange, selectOnPress }: {
  native: { ready: boolean; reserved?: boolean; height: number };
  value: string;
  options: SegmentedPillOption[];
  onValueChange: (value: string) => void;
  selectOnPress?: (value: string) => boolean;
}) {
  const { composerVisible, suppressed, setChatVoiceHost } = useAgentDockState() ?? {};
  if (native.reserved ?? native.ready) return <div aria-hidden="true" data-native-navigation-reservation
    className="w-full pointer-events-none" style={{ height: native.height }} />;
  // A voice action is not a fifth route. Keep the four radio options and
  // their keyboard order intact, with one focusable command beside the group.
  const showVoiceSeat = composerVisible && !suppressed && value === "chat" && options.length === 4;
  return <div className="relative w-full min-w-0 pointer-events-auto">
    <SegmentedPill hapticFeedback={false} liquidGlide measureScrubSeats={Boolean(showVoiceSeat)} size="compact" layout="stacked" hitArea="segment" ripple={false}
      value={value} options={options} onValueChange={onValueChange} selectOnPress={selectOnPress} ariaLabel="Route navigation"
      className={cn(
        "kai-bottom-nav-pill relative z-10 w-full chrome-bottom-foreground",
        "[&_[role=radio]]:min-h-11",
        "[&_[aria-checked=true]]:text-[color:var(--app-bottom-nav-active-fg,var(--app-accent-deep))] [&_[aria-checked=true]]:font-semibold",
        "[&_[role=radio]>span:last-of-type]:text-[10.5px] [&_[role=radio]>span:last-of-type]:leading-[12px]",
      )} />
    {showVoiceSeat ? <div ref={setChatVoiceHost} data-chat-voice-seat /> : null}
  </div>;
}
