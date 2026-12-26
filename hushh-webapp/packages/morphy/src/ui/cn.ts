/**
 * Morphy-UX Class Name Utility
 * 
 * Self-contained utility for merging Tailwind classes.
 * This makes morphy-ux fully portable without external dependencies.
 */

import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

const ONE_TYPE_TEXT_UTILITIES = [
  "one-title",
  "one-heading",
  "one-label",
  "one-body",
  "one-caption",
  "one-action",
] as const;

const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [{ text: ONE_TYPE_TEXT_UTILITIES }],
    },
  },
});

/**
 * Merge class names using clsx and tailwind-merge.
 * Handles conditional classes and prevents Tailwind conflicts.
 * 
 * @example
 * cn("px-4 py-2", isActive && "bg-blue-500", "text-white")
 * // Returns: "px-4 py-2 bg-blue-500 text-white" (if isActive)
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
