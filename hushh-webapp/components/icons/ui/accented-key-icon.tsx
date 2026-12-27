"use client";

import { forwardRef, useId } from "react";
import { Key } from "@phosphor-icons/react";
import type { CanonicalIconProps } from "../legacy-ui-icons";
import { cn } from "@/lib/utils";

type AccentedKeyIconProps = CanonicalIconProps & {
  /** Use the enclosing control's foreground for the entire glyph. */
  inheritColor?: boolean;
};

/** One outline key palette for password fields and every public key alias. */
export const AccentedKeyIcon = forwardRef<SVGSVGElement, AccentedKeyIconProps>(function AccentedKeyIcon(
  { className, style, inheritColor = false, weight = "regular", strokeWidth: _strokeWidth, absoluteStrokeWidth: _absoluteStrokeWidth, ...props },
  ref,
) {
  const toneId = useId();
  return (
    <Key
      aria-hidden="true"
      {...props}
      ref={ref}
      weight={weight === "duotone" ? "regular" : weight}
      data-canonical-icon="true"
      data-profile-motion="key"
      className={cn(inheritColor ? undefined : "text-[color:var(--ios-account-label)]", className)}
      style={
        inheritColor
          ? style
          : {
              ...style,
              color: "var(--ios-account-label)",
            }
      }
      fill={inheritColor ? "currentColor" : `url(#${toneId})`}
    >
      {inheritColor ? null : (
        <defs>
          <pattern id={toneId} patternUnits="userSpaceOnUse" width="256" height="256">
            <rect width="256" height="256" fill="currentColor" />
            {/* This is the existing pinpoint in Phosphor's combined key path. */}
            <circle cx="180" cy="76" r="12" fill="var(--app-key-accent)" />
          </pattern>
        </defs>
      )}
    </Key>
  );
});
