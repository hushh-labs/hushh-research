import { cn } from "@/lib/utils";
import {
  COMPACT_ONBOARDING_DIALOG_SIZE_CLASSNAME,
  COMPACT_ONBOARDING_INNER_RADIUS_CLASSNAME,
  COMPACT_ONBOARDING_INSETS_CLASSNAME,
  COMPACT_ONBOARDING_SHEET_RADIUS_CLASSNAME,
  SAVE_LOCATION_SURFACE_BORDER_CLASSNAME,
  SAVE_LOCATION_SURFACE_SHADOW_CLASSNAME,
} from "./save-location-sheet-layout";

export const READY_SURFACE_CLASSNAME = cn(
  "grid min-h-0 w-full grid-cols-1 grid-rows-[auto_minmax(0,1fr)] gap-y-3 overflow-hidden bg-[color:var(--app-grouped-background)]",
  "max-sm:!h-full max-sm:!max-h-full sm:border",
  COMPACT_ONBOARDING_SHEET_RADIUS_CLASSNAME,
  COMPACT_ONBOARDING_DIALOG_SIZE_CLASSNAME,
  COMPACT_ONBOARDING_INSETS_CLASSNAME,
  SAVE_LOCATION_SURFACE_BORDER_CLASSNAME,
  SAVE_LOCATION_SURFACE_SHADOW_CLASSNAME,
);

export const READY_MAP_CLASSNAME = cn(
  "h-[clamp(148px,26dvh,224px)] sm:h-[clamp(144px,22dvh,188px)] w-full shrink-0 overflow-hidden border border-black/[0.06] dark:border-white/[0.08]",
  COMPACT_ONBOARDING_INNER_RADIUS_CLASSNAME,
);

export const READY_CODE_CLASSNAME =
  "mt-1.5 select-all whitespace-nowrap font-mono text-[22px] sm:text-2xl font-bold uppercase leading-tight tracking-[0.08em] sm:tracking-[0.12em] text-[color:var(--app-label)]";

export const READY_PANEL_CLASSNAME =
  "relative flex min-h-0 min-w-0 flex-col overflow-hidden";

export const READY_PANEL_DIALOG_MIN_WIDTH_PX = 768;
export const READY_PANEL_DIALOG_WIDTH_PX = 390;
