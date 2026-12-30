"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { Check, Plus } from "@/components/icons";
import { Input } from "@/components/ui/input";
import { MailActionButton as Button } from "../mail-action-button";
import {
  getReceiptCategoryVisual,
  RECEIPT_ICON_CATALOG,
  RECEIPT_ICON_HINTS,
  resolveReceiptIconHint,
  sanitizeCategoryLabel,
  type ReceiptIconHint,
} from "@/lib/mail/receipt-icon-system";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { normalizeStaticExportPathname } from "@/lib/navigation/routes";
import { cn } from "@/lib/utils";

export interface CategoryPickerOption {
  label: string;
  count: number;
  iconHint: ReceiptIconHint;
}

export function ReceiptCategoryPicker({
  open,
  onOpenChange,
  currentCategory,
  currentIconHint,
  merchantName,
  merchantReceiptCount,
  options,
  onSave,
  saveError = null,
  onClearSaveError,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentCategory: string | null;
  currentIconHint: ReceiptIconHint | null;
  merchantName: string | null;
  merchantReceiptCount: number;
  options: readonly CategoryPickerOption[];
  onSave: (choice: {
    category: string;
    iconHint: ReceiptIconHint;
    scope: "merchant" | "receipt";
  }) => Promise<void> | void;
  saveError?: string | null;
  onClearSaveError?: () => void;
}) {
  const pathname = normalizeStaticExportPathname(usePathname() || "/one/gmail");
  const canApplyMerchant = Boolean(merchantName && merchantName !== "Receipt");
  const [scope, setScope] = useState<"merchant" | "receipt">(
    canApplyMerchant && merchantReceiptCount > 1 ? "merchant" : "receipt",
  );
  const [creating, setCreating] = useState(false);
  const [customName, setCustomName] = useState("");
  const [customIcon, setCustomIcon] = useState<ReceiptIconHint>(
    resolveReceiptIconHint(currentIconHint, currentCategory),
  );
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setScope(canApplyMerchant && merchantReceiptCount > 1 ? "merchant" : "receipt");
    setCreating(false);
    setCustomName("");
    setCustomIcon(resolveReceiptIconHint(currentIconHint, currentCategory));
    setError(null);
  }, [open, canApplyMerchant, merchantReceiptCount, currentCategory, currentIconHint]);

  useBackLayer(pathname, open ? 3 : 0, () => {
    onOpenChange(false);
    return true;
  });

  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen);
  };

  const handleSelect = (category: string, iconHint: ReceiptIconHint) => {
    const clean = sanitizeCategoryLabel(category);
    if (!clean) {
      setError("Use 2–40 plain letters or numbers (up to 4 words).");
      return;
    }
    setError(null);
    onClearSaveError?.();
    onOpenChange(false);
    void Promise.resolve(
      onSave({ category: clean, iconHint, scope: canApplyMerchant ? scope : "receipt" }),
    ).catch(() => undefined);
  };

  return (
    <AdaptiveDetailSurface
      open={open}
      onOpenChange={handleOpenChange}
      title="Choose category"
      description={merchantName || undefined}
      headerTextOverflow="wrap"
      mobilePresentation="sheet"
      desktopMaxWidthClassName="sm:!max-w-[440px]"
      bodyClassName="py-3"
    >
      <div className="min-w-0 space-y-4" data-testid="receipt-category-picker">
        {canApplyMerchant ? (
          <div
            className="grid min-w-0 grid-cols-2 gap-2 rounded-full border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)] p-1"
            role="radiogroup"
            aria-label="Apply category change to"
          >
            <button
              type="button"
              role="radio"
              aria-checked={scope === "merchant"}
              onClick={() => setScope("merchant")}
              title={`All ${merchantName} (${Math.max(1, merchantReceiptCount)})`}
              data-testid="category-scope-merchant"
              className={cn(
                "min-h-11 min-w-0 break-words rounded-full px-3 py-1.5 text-xs font-medium transition-colors [unicode-bidi:isolate]",
                scope === "merchant"
                  ? "bg-foreground text-background"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              All {merchantName} ({Math.max(1, merchantReceiptCount)})
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={scope === "receipt"}
              onClick={() => setScope("receipt")}
              data-testid="category-scope-receipt"
              className={cn(
                "min-h-11 min-w-0 break-words rounded-full px-3 py-1.5 text-xs font-medium transition-colors",
                scope === "receipt"
                  ? "bg-foreground text-background"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              This receipt
            </button>
          </div>
        ) : null}

        {error || saveError ? (
          <p className="text-xs text-destructive" role="alert">
            {error || saveError}
          </p>
        ) : null}

        <ul className="divide-y divide-border/60 rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)]">
          {options.map((option) => {
            const visual = getReceiptCategoryVisual(option.iconHint, option.label);
            const Icon = visual.icon;
            const selected =
              currentCategory?.toLowerCase() === option.label.toLowerCase();
            return (
              <li key={option.label}>
                <button
                  type="button"
                  onClick={() => handleSelect(option.label, option.iconHint)}
                  data-testid={`category-option-${option.label}`}
                  className="flex min-h-11 w-full items-center justify-between gap-3 px-4 py-2.5 text-left text-sm transition-colors hover:bg-foreground/[0.04]"
                >
                  <span className="flex min-w-0 items-center gap-3">
                    <Icon className={cn("size-[18px] shrink-0", visual.toneClass)} weight="regular" />
                    <span className="min-w-0 break-words font-medium text-foreground [unicode-bidi:isolate]">{option.label}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                    {option.count > 0 ? <span>{option.count}</span> : null}
                    {selected ? <Check className="size-4 text-[color:var(--app-accent)]" /> : null}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>

        {!creating ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11 w-full gap-2"
            data-testid="create-category-trigger"
            onClick={() => setCreating(true)}
          >
            <Plus className="size-4" />
            Create category
          </Button>
        ) : (
          <div
            className="min-w-0 space-y-3 rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)] p-3.5"
            data-testid="create-category-form"
          >
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">Category name</span>
              <Input
                value={customName}
                onChange={(event) => {
                  setCustomName(event.target.value);
                  setError(null);
                  onClearSaveError?.();
                }}
                maxLength={40}
                placeholder="e.g. AI Tools, Fitness, Pets"
                data-testid="create-category-input"
                className="h-11 text-[12px]"
              />
            </label>
            <div className="space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">Icon</span>
              <div className="grid grid-cols-4 gap-2 sm:grid-cols-8 sm:gap-1.5" role="radiogroup" aria-label="Category icon">
                {RECEIPT_ICON_HINTS.map((token) => {
                  const visual = RECEIPT_ICON_CATALOG[token];
                  const Icon = visual.icon;
                  const active = customIcon === token;
                  return (
                    <button
                      key={token}
                      type="button"
                      role="radio"
                      aria-label={visual.label}
                      aria-checked={active}
                      onClick={() => setCustomIcon(token)}
                      data-testid={`category-icon-${token}`}
                      className={cn(
                        "inline-flex min-h-11 w-full items-center justify-center rounded-[10px] border transition-colors",
                        active
                          ? "border-[color:var(--app-accent)] bg-[color:var(--app-accent-tint)]"
                          : "border-transparent bg-background/60 hover:border-border",
                      )}
                    >
                      <Icon className={cn("size-[18px]", visual.toneClass)} weight="regular" />
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setCreating(false);
                  setError(null);
                  onClearSaveError?.();
                }}
              >
                Cancel
              </Button>
              <Button
                type="button"
                disabled={!customName.trim()}
                data-testid="create-category-save"
                onClick={() => handleSelect(customName, customIcon)}
              >
                Save category
              </Button>
            </div>
          </div>
        )}
      </div>
    </AdaptiveDetailSurface>
  );
}
