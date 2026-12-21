import type { ComponentPropsWithRef } from "react";

type Props = ComponentPropsWithRef<"section"> & {
  expanded: boolean;
  contentHeight: number;
};

// The web camera centers without padding. Reserve the lower attribution
// strip plus a 32px radius around the center pin even with a long list.
export function MapPeopleTray({ expanded, contentHeight, style, ...props }: Props) {
  const bottom = "max(40px, env(safe-area-inset-bottom, 0px))";
  return (
    <section
      {...props}
      className="absolute left-1/2 z-20 isolate flex min-h-0 flex-col overflow-hidden border border-[var(--app-accent-border)] bg-background/95 shadow-[0_18px_60px_color-mix(in_oklab,var(--app-accent)_18%,transparent)] backdrop-blur-xl motion-reduce:transition-none"
      data-testid="one-location-map-people-tray"
      data-state={expanded ? "expanded" : "collapsed"}
      style={{
        ...style,
        bottom,
        transform: "translateX(-50%)",
        width: expanded
          ? "min(34rem, calc(100vw - 1.5rem - env(safe-area-inset-left) - env(safe-area-inset-right)))"
          : "3.5rem",
        height: expanded
          ? `clamp(72px, ${contentHeight}px, min(29.5rem, calc(50dvh - ${bottom} - 32px)))`
          : "3.5rem",
      }}
    />
  );
}
