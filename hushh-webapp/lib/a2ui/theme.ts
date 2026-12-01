import {
  SEMANTIC_ROLE_CLASSES,
  type SemanticRole,
  type SemanticRoleClasses,
} from "@/lib/morphy-ux/tokens/semantic-roles";
import type { SurfaceAccent, SurfaceTone } from "@/lib/morphy-ux/surfaces";

export const A2UI_CAPABILITY_ACCENTS = [
  "neutral",
  "finance",
  "ria",
  "consent",
  "mail",
  "calendar",
  "wallet",
  "location",
  "pkm",
  "marketplace",
  "browser",
] as const;

export type A2uiCapabilityAccent = (typeof A2UI_CAPABILITY_ACCENTS)[number];

export const A2UI_SEMANTIC_ROLES = [
  "action",
  "success",
  "warning",
  "danger",
  "people",
  "neutral",
] as const;

export type A2uiSemanticRole = (typeof A2UI_SEMANTIC_ROLES)[number];

export const A2UI_SURFACE_TONES = ["default", "glass", "inset"] as const;
export type A2uiSurfaceTone = (typeof A2UI_SURFACE_TONES)[number];

export const A2UI_DENSITIES = ["compact", "default", "prominent"] as const;
export type A2uiDensity = (typeof A2UI_DENSITIES)[number];

export interface A2uiInstitutionBadge {
  name: string;
  subtitle?: string;
  monogram?: string;
}

export function isA2uiCapabilityAccent(value: unknown): value is A2uiCapabilityAccent {
  return typeof value === "string" && (A2UI_CAPABILITY_ACCENTS as readonly string[]).includes(value);
}

export function isA2uiSemanticRole(value: unknown): value is A2uiSemanticRole {
  return typeof value === "string" && (A2UI_SEMANTIC_ROLES as readonly string[]).includes(value);
}

export function isA2uiSurfaceTone(value: unknown): value is A2uiSurfaceTone {
  return typeof value === "string" && (A2UI_SURFACE_TONES as readonly string[]).includes(value);
}

export function isA2uiDensity(value: unknown): value is A2uiDensity {
  return typeof value === "string" && (A2UI_DENSITIES as readonly string[]).includes(value);
}

export function resolveMorphySurfaceAccent(
  accent: A2uiCapabilityAccent | undefined,
): SurfaceAccent {
  switch (accent) {
    case "finance":
      return "kai";
    case "ria":
      return "ria";
    case "consent":
      return "consent";
    case "marketplace":
      return "marketplace";
    case "browser":
      return "developers";
    case "mail":
      return "rose";
    case "calendar":
    case "location":
      return "sky";
    case "wallet":
      return "amber";
    case "pkm":
      return "violet";
    case "neutral":
    default:
      return "neutral";
  }
}

export function resolveMorphySurfaceTone(
  tone: A2uiSurfaceTone | undefined,
  role: A2uiSemanticRole | undefined,
): SurfaceTone {
  if (role === "danger") return "critical";
  if (role === "warning") return "warning";
  if (role === "success") return "success";
  if (tone === "glass") return "feature";
  return "default";
}

export function resolveSurfaceToneClass(tone: A2uiSurfaceTone | undefined): string {
  switch (tone) {
    case "glass":
      return "bg-[color:var(--app-card-surface-hero)] backdrop-blur-md";
    case "inset":
      return "bg-[color:var(--app-card-surface-compact)] shadow-none";
    default:
      return "";
  }
}

export function resolveCapabilityStripeClass(
  accent: A2uiCapabilityAccent | undefined,
): string {
  switch (accent) {
    case "finance":
      return "border-l-2 border-l-emerald-500/70";
    case "ria":
      return "border-l-2 border-l-violet-500/70";
    case "consent":
      return "border-l-2 border-l-orange-500/70";
    case "mail":
      return "border-l-2 border-l-rose-500/70";
    case "calendar":
      return "border-l-2 border-l-sky-500/70";
    case "wallet":
      return "border-l-2 border-l-amber-500/70";
    case "location":
      return "border-l-2 border-l-[color:var(--app-accent)]";
    case "pkm":
      return "border-l-2 border-l-indigo-500/70";
    case "marketplace":
      return "border-l-2 border-l-emerald-600/70";
    case "browser":
      return "border-l-2 border-l-cyan-500/70";
    case "neutral":
    default:
      return "";
  }
}

export function resolveCapabilityLabel(accent: A2uiCapabilityAccent | undefined): string | null {
  switch (accent) {
    case "finance":
      return "Finance";
    case "ria":
      return "Advisor";
    case "consent":
      return "Consent";
    case "mail":
      return "Mail";
    case "calendar":
      return "Calendar";
    case "wallet":
      return "Wallet";
    case "location":
      return "Location";
    case "pkm":
      return "Memory";
    case "marketplace":
      return "Marketplace";
    case "browser":
      return "Confidential Browser";
    case "neutral":
    default:
      return null;
  }
}

export function resolveSemanticRoleClasses(
  role: A2uiSemanticRole | undefined,
): SemanticRoleClasses {
  return SEMANTIC_ROLE_CLASSES[(role ?? "neutral") as SemanticRole];
}

export function resolveMorphyButtonSize(
  density: A2uiDensity | undefined,
): "sm" | "default" | "lg" {
  switch (density) {
    case "compact":
      return "sm";
    case "prominent":
      return "lg";
    case "default":
    default:
      return "default";
  }
}

export function resolveStockButtonSize(
  density: A2uiDensity | undefined,
): "compact" | "standard" | "prominent" {
  switch (density) {
    case "compact":
      return "compact";
    case "prominent":
      return "prominent";
    case "default":
    default:
      return "standard";
  }
}
