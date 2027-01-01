import { cn } from "@/lib/utils";
import {
  COMPACT_ONBOARDING_DIALOG_SIZE_CLASSNAME,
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
  "h-[clamp(176px,31dvh,264px)] sm:h-[clamp(180px,28dvh,228px)] w-full shrink-0 overflow-hidden",
);

export const READY_CODE_CLASSNAME =
  "select-all whitespace-nowrap font-mono text-[16px] sm:text-[18px] font-bold uppercase leading-tight tracking-[0.06em] sm:tracking-[0.08em] text-[color:var(--app-accent)]";

export const READY_PANEL_CLASSNAME =
  "relative flex min-h-0 min-w-0 flex-col overflow-hidden";

export const READY_PANEL_DIALOG_MIN_WIDTH_PX = 768;
export const READY_PANEL_DIALOG_WIDTH_PX = 390;
