import type { ComponentType } from "react";
import {
  AirplaneTilt,
  Briefcase,
  Car,
  Cloud,
  CreditCard,
  FileText,
  ForkKnife,
  GraduationCap,
  Heart,
  Home,
  Landmark,
  Percent,
  Play,
  Receipt,
  ShoppingBag,
  Star,
  type IconWeight,
} from "@/components/icons";
import {
  fnv1aHash,
  resolveReceiptIconHint,
  type ReceiptIconHint,
} from "./receipt-category-contract";

export {
  RECEIPT_ICON_HINTS,
  isReceiptIconHint,
  isValidDynamicCategory,
  merchantMonogram,
  resolveReceiptIconHint,
  sanitizeCategoryLabel,
  type ReceiptIconHint,
} from "./receipt-category-contract";

export type ReceiptIconComponent = ComponentType<{
  className?: string;
  weight?: IconWeight;
}>;

export interface ReceiptCategoryVisual {
  iconHint: ReceiptIconHint;
  icon: ReceiptIconComponent;
  label: string;
  toneClass: string;
  monogramBgClass: string;
}

const HASHED_TONES: ReadonlyArray<{ toneClass: string; monogramBgClass: string }> = [
  { toneClass: "text-blue-500 dark:text-blue-400", monogramBgClass: "bg-blue-500/12 text-blue-700 dark:text-blue-300" },
  { toneClass: "text-emerald-500 dark:text-emerald-400", monogramBgClass: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300" },
  { toneClass: "text-indigo-500 dark:text-indigo-400", monogramBgClass: "bg-indigo-500/12 text-indigo-700 dark:text-indigo-300" },
  { toneClass: "text-cyan-600 dark:text-cyan-400", monogramBgClass: "bg-cyan-500/12 text-cyan-700 dark:text-cyan-300" },
  { toneClass: "text-violet-500 dark:text-violet-400", monogramBgClass: "bg-violet-500/12 text-violet-700 dark:text-violet-300" },
  { toneClass: "text-sky-600 dark:text-sky-400", monogramBgClass: "bg-sky-500/12 text-sky-700 dark:text-sky-300" },
  { toneClass: "text-amber-600 dark:text-amber-400", monogramBgClass: "bg-amber-500/12 text-amber-700 dark:text-amber-300" },
  { toneClass: "text-rose-500 dark:text-rose-400", monogramBgClass: "bg-rose-500/12 text-rose-700 dark:text-rose-300" },
  { toneClass: "text-teal-600 dark:text-teal-400", monogramBgClass: "bg-teal-500/12 text-teal-700 dark:text-teal-300" },
  { toneClass: "text-orange-600 dark:text-orange-400", monogramBgClass: "bg-orange-500/12 text-orange-700 dark:text-orange-300" },
];

export const RECEIPT_ICON_CATALOG: Record<ReceiptIconHint, ReceiptCategoryVisual> = {
  shopping: { iconHint: "shopping", icon: ShoppingBag, label: "Shopping", ...HASHED_TONES[0]! },
  food: { iconHint: "food", icon: ForkKnife, label: "Food", ...HASHED_TONES[1]! },
  travel: { iconHint: "travel", icon: AirplaneTilt, label: "Travel", ...HASHED_TONES[2]! },
  transport: { iconHint: "transport", icon: Car, label: "Transport", ...HASHED_TONES[3]! },
  software: { iconHint: "software", icon: CreditCard, label: "Software", ...HASHED_TONES[4]! },
  cloud: { iconHint: "cloud", icon: Cloud, label: "Cloud", ...HASHED_TONES[5]! },
  bills: { iconHint: "bills", icon: FileText, label: "Bills", ...HASHED_TONES[6]! },
  health: { iconHint: "health", icon: Heart, label: "Health", ...HASHED_TONES[7]! },
  entertainment: { iconHint: "entertainment", icon: Play, label: "Entertainment", ...HASHED_TONES[4]! },
  education: { iconHint: "education", icon: GraduationCap, label: "Education", ...HASHED_TONES[2]! },
  finance: { iconHint: "finance", icon: Landmark, label: "Finance", ...HASHED_TONES[8]! },
  home: { iconHint: "home", icon: Home, label: "Home", ...HASHED_TONES[9]! },
  donations: { iconHint: "donations", icon: Star, label: "Donations", ...HASHED_TONES[7]! },
  taxes: { iconHint: "taxes", icon: Percent, label: "Taxes", ...HASHED_TONES[6]! },
  services: { iconHint: "services", icon: Briefcase, label: "Services", ...HASHED_TONES[5]! },
  general: {
    iconHint: "general",
    icon: Receipt,
    label: "General",
    toneClass: "text-slate-500 dark:text-slate-400",
    monogramBgClass: "bg-slate-500/12 text-slate-700 dark:text-slate-300",
  },
};

export function getReceiptCategoryVisual(
  hint: ReceiptIconHint | null | undefined,
  category?: string | null,
): ReceiptCategoryVisual {
  const resolved = resolveReceiptIconHint(hint, category);
  const base = RECEIPT_ICON_CATALOG[resolved];
  if (
    resolved === "general" &&
    category &&
    category !== "Other" &&
    category !== "Uncategorized"
  ) {
    const tone = HASHED_TONES[fnv1aHash(category.toLowerCase()) % HASHED_TONES.length]!;
    return { ...base, ...tone };
  }
  return base;
}
